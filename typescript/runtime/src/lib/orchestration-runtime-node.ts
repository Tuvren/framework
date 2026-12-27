/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { TuvrenRuntimeError } from "@tuvren/core";
import type { EpochMs } from "@tuvren/core";
import type {
  TuvrenErrorProjection,
  TuvrenStreamEvent,
} from "@tuvren/core/events";
import type {
  AgentConfig,
  ExecutionHandle,
  ExecutionResult,
  ExecutionStatus,
  InputSignal,
} from "@tuvren/core/execution";
import type { ApprovalResponse } from "@tuvren/core/tools";

import { createSingleConsumerLazyStream } from "./orchestration-runtime-lazy-stream.js";
import {
  AsyncEventQueue,
  cloneValue,
  createDeferred,
  detachPromise,
  normalizeError,
  normalizeInputSignal,
  projectError,
  projectionToError,
} from "./runtime-core-shared.js";

/**
 * The concrete framework execution an {@link OrchestrationNode} is bound to:
 * the live execution handle plus the identifiers (agent, thread, branch,
 * schema, runner, tools) needed to derive child bindings and decorate events.
 */
export interface ExecutionBinding {
  /** Name of the agent this execution runs as. */
  agent: string;
  /** Branch the execution advances. */
  branchId: string;
  /** The live framework execution handle. */
  handle: ExecutionHandle;
  /** Runner id the execution was started with, when explicitly chosen. */
  runnerId?: string;
  /** Turn-tree schema id, when explicitly chosen; children inherit it. */
  schemaId?: string;
  /** Thread the execution belongs to. */
  threadId: string;
  /** Tools carried on the execution request; children inherit them. */
  tools?: AgentConfig["tools"];
  /** Present on child bindings: the id the parent keys this child's events
   * and results by. */
  workerId?: string;
}

/** A request to spawn a child agent execution from a running node. */
export interface ChildSpawnRequest {
  /** Name of the agent to run as the child. */
  agent: string;
  /** The input signal the child turn starts from. */
  signal: InputSignal;
}

/**
 * The services an {@link OrchestrationNode} needs from its owning
 * orchestration runtime: provisioning a child execution binding for `spawn`
 * and generating worker ids.
 */
export interface OrchestrationRuntimeNodeHost {
  /** Creates the child's thread and execution, inheriting schema/runner/tools
   * from the parent binding. */
  createChildBinding: (
    parentBinding: ExecutionBinding,
    workerId: string,
    input: ChildSpawnRequest
  ) => Promise<ExecutionBinding>;
  /** Generates a unique id (used for child worker ids). */
  createId: () => string;
}

const createResultObservers = () => ({
  count: 0,
  settled: createDeferred<ExecutionBinding | undefined>(),
});

interface BindingGeneration {
  binding?: ExecutionBinding;
  ready: Promise<ExecutionBinding>;
  pendingSteering: InputSignal[];
  forwarding: "idle" | "scheduled" | "starting" | "active" | "ended";
  cancelledBeforeReady: boolean;
  predecessor?: Promise<void>;
  forwarded: ReturnType<typeof createDeferred<void>>;
  watcherFailure?: TuvrenErrorProjection;
  observingTerminal: boolean;
  results: ReturnType<typeof createResultObservers>;
  selfEventsClaimed: boolean;
  selfEventsQueue?: AsyncEventQueue<TuvrenStreamEvent>;
  subtreeEventsClaimed: boolean;
  subtreeEventsQueue?: AsyncEventQueue<TuvrenStreamEvent>;
}

const createBindingGeneration = (
  binding: ExecutionBinding | Promise<ExecutionBinding>,
  previous?: BindingGeneration
): BindingGeneration => ({
  binding: binding instanceof Promise ? undefined : binding,
  ready: Promise.resolve(binding),
  pendingSteering: [],
  forwarding: "idle",
  cancelledBeforeReady: false,
  predecessor:
    previous &&
    previous.forwarding !== "idle" &&
    previous.forwarding !== "ended"
      ? previous.forwarded.promise
      : undefined,
  forwarded: createDeferred<void>(),
  observingTerminal: false,
  results: createResultObservers(),
  selfEventsClaimed: false,
  subtreeEventsClaimed: previous?.subtreeEventsQueue !== undefined,
  subtreeEventsQueue: previous?.subtreeEventsQueue,
});

const closeSelfEvents = (generation: BindingGeneration): void => {
  generation.forwarding = "ended";
  generation.selfEventsQueue?.close();
  generation.forwarded.resolve();
};

/**
 * One node of the orchestration execution tree, wrapping a framework
 * execution (its {@link ExecutionBinding}) and the node's spawned children.
 *
 * Child bindings are lazy: queued steering is replayed after the bound handle
 * starts, while pre-ready cancellation is honored when the binding arrives.
 * The node also owns single-consumer self/subtree event fan-out, approval
 * generations, child tracking, and cancellation of unobserved execution.
 */
export class OrchestrationNode {
  private activeSubtreeStreams = 0;
  private readonly childForwarders = new Map<
    OrchestrationNode,
    AsyncIterator<TuvrenStreamEvent>
  >();
  private readonly children = new Set<OrchestrationNode>();
  private bindingGeneration: BindingGeneration;
  private readonly now: () => EpochMs;
  private readonly nodeResults = createResultObservers();
  private readonly runtime: OrchestrationRuntimeNodeHost;
  private terminal = false;
  private startedExecution = false;
  private readonly subtreeEventSubscribers = new Set<
    AsyncEventQueue<TuvrenStreamEvent>
  >();
  private readonly workerId?: string;
  private readonly localAgent: string;
  private readonly localHandleStatus: ExecutionStatus;

  constructor(
    runtime: OrchestrationRuntimeNodeHost,
    agent: string,
    now: () => EpochMs,
    options: {
      binding?: ExecutionBinding;
      bindingPromise?: Promise<ExecutionBinding>;
      workerId?: string;
    }
  ) {
    this.runtime = runtime;
    this.localAgent = agent;
    this.now = now;
    this.workerId = options.workerId;
    this.localHandleStatus = {
      activeAgent: agent,
      iterationCount: 0,
      phase: "running",
    };

    const binding = options.binding ?? options.bindingPromise;
    if (binding === undefined) {
      throw new Error("orchestration nodes require an execution binding");
    }
    this.bindingGeneration = createBindingGeneration(binding);
  }

  /**
   * Returns the single-consumer stream of this node's events plus every
   * descendant's, lazily started on first `next()`. Child events are
   * forwarded as long as at least one subtree consumer is active.
   *
   * @throws {TuvrenRuntimeError} With code `event_stream_already_consumed` when
   *   claimed twice within one binding generation.
   */
  allEvents(assertActive: () => void): AsyncIterable<TuvrenStreamEvent> {
    const generation = this.bindingGeneration;
    return createSingleConsumerLazyStream({
      alreadyConsumedCode: "event_stream_already_consumed",
      alreadyConsumedMessage:
        "allEvents() can only be consumed once for an orchestration handle",
      isClaimed: () => {
        assertActive();
        return generation.subtreeEventsClaimed;
      },
      onClaim: () => {
        generation.subtreeEventsClaimed = true;
      },
      onClose: async () => {
        this.bindingGeneration.subtreeEventsQueue = undefined;
        await this.closeSubtreeConsumer(
          this.bindingGeneration.watcherFailure === undefined
        );
      },
      onStart: (queue) => {
        generation.subtreeEventsQueue = queue;
        this.startSubtreeConsumer(queue);
        if (generation.watcherFailure !== undefined) {
          queue.close();
        }
      },
    });
  }

  /** The worker id assigned when this node was spawned as a child;
   * `undefined` for a root node. */
  get nodeWorkerId(): string | undefined {
    return this.workerId;
  }

  /**
   * Only parent aggregation follows a node through approval replacements.
   * Host observers await the terminal result of their own generation. When
   * initialization failed before a binding existed, resolves to a synthetic
   * failed result carrying the projected initialization error instead of
   * rejecting.
   */
  async awaitResult(scope: "handle" | "node"): Promise<ExecutionResult> {
    if (!this.startedExecution) {
      throw new TuvrenRuntimeError(
        "awaitResult() requires the orchestration handle to start execution first",
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    this.ensureWatchingCurrentBinding();
    const observers =
      scope === "node" ? this.nodeResults : this.bindingGeneration.results;
    observers.count += 1;

    try {
      const binding = await observers.settled.promise;

      if (binding !== undefined) {
        return await binding.handle.awaitResult();
      }

      // Initialization failed — no binding was ever established.
      const error = projectionToError(this.bindingGeneration.watcherFailure);
      return {
        error,
        executionStatus: this.currentStatus(),
        status: "failed",
      };
    } finally {
      observers.count -= 1;
      this.maybeCancelUnobservedExecution();
    }
  }

  /**
   * Cancels the bound execution, or — when the binding has not resolved yet —
   * records the intent so the handle is cancelled as soon as it exists.
   */
  cancel(): void {
    const generation = this.bindingGeneration;
    const { binding } = generation;
    if (binding !== undefined) {
      const paused = binding.handle.status().phase === "paused";
      binding.handle.cancel();
      if (paused) {
        this.observeTerminal(generation, binding);
      }
      return;
    }

    generation.cancelledBeforeReady = true;
    this.ensureWatchingCurrentBinding();
  }

  /**
   * Returns the bound execution's live status; before the binding resolves it
   * reports this node's local status (`running`, or `failed` after an
   * initialization failure).
   */
  currentStatus(): ExecutionStatus {
    const { binding, watcherFailure } = this.bindingGeneration;
    if (binding !== undefined) {
      return binding.handle.status();
    }

    if (watcherFailure !== undefined) {
      return {
        ...this.localHandleStatus,
        phase: "failed",
      };
    }

    return this.localHandleStatus;
  }

  /**
   * Returns the single-consumer stream of this node's own events (children
   * excluded), lazily starting execution on first `next()`.
   *
   * @throws {TuvrenRuntimeError} With code `event_stream_already_consumed` when
   *   claimed twice within one binding generation.
   */
  events(assertActive: () => void): AsyncIterable<TuvrenStreamEvent> {
    const generation = this.bindingGeneration;
    return createSingleConsumerLazyStream({
      alreadyConsumedCode: "event_stream_already_consumed",
      alreadyConsumedMessage:
        "events() can only be consumed once for an orchestration handle",
      isClaimed: () => {
        assertActive();
        return generation.selfEventsClaimed;
      },
      onClaim: () => {
        generation.selfEventsClaimed = true;
      },
      onClose: () => {
        generation.selfEventsQueue = undefined;
        if (
          generation === this.bindingGeneration &&
          generation.forwarding !== "ended"
        ) {
          this.maybeCancelUnobservedExecution();
        }
      },
      onStart: (queue) => {
        generation.selfEventsQueue = queue;
        if (generation.forwarding === "ended") {
          queue.close();
          return;
        }
        this.startExecution();
      },
    });
  }

  /** Whether execution has been started (explicitly or by a lazy-start
   * consumer). */
  hasStartedExecution(): boolean {
    return this.startedExecution;
  }

  /**
   * Tracks a child node: watches its settlement (to drop it and possibly
   * close the subtree) and, when a subtree stream is being consumed, starts
   * forwarding the child's events into it.
   */
  registerChild(child: OrchestrationNode): void {
    this.children.add(child);
    detachPromise(this.observeChildSettlement(child));

    if (this.activeSubtreeStreams > 0) {
      this.startChildForwarding(child);
    }
  }

  /**
   * Sends a steering signal to the bound execution. Before the binding
   * resolves, a running node queues the signal for replay once the handle
   * exists.
   *
   * @throws {TuvrenRuntimeError} With code `orchestration_parent_not_started`
   *   when execution has not started, or `orchestration_parent_inactive`
   *   when the node is no longer running.
   */
  steer(signal: InputSignal): void {
    const normalizedSignal = normalizeInputSignal(
      signal,
      "orchestration steering signal"
    );

    const { binding, forwarding, pendingSteering } = this.bindingGeneration;
    if (binding !== undefined && forwarding !== "starting") {
      binding.handle.steer(normalizedSignal);
      return;
    }

    if (!this.startedExecution) {
      throw new TuvrenRuntimeError(
        "steer() requires the orchestration handle to start execution first",
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    const { phase } = this.currentStatus();
    if (phase !== "running") {
      throw new TuvrenRuntimeError(
        "steer() requires a running orchestration handle",
        {
          code: "orchestration_parent_inactive",
          details: { phase },
        }
      );
    }

    pendingSteering.push(normalizedSignal);
  }

  /**
   * Resumes a paused execution with an approval response, in place: swaps the
   * resumed handle into the binding, retires the previous self stream and
   * starts watching a fresh generation without interrupting subtree streams.
   *
   * @returns This node (the caller wraps it in a fresh handle).
   * @throws {TuvrenRuntimeError} With code `orchestration_parent_not_started`
   *   when no binding exists yet, or `invalid_approval_resolution` when the
   *   execution is not paused.
   */
  replaceAfterApproval(response: ApprovalResponse): this {
    const binding = this.requireCurrentBinding("resolveApproval");
    const status = binding.handle.status();

    if (status.phase !== "paused") {
      throw new TuvrenRuntimeError(
        "resolveApproval() is only valid while execution is paused",
        {
          code: "invalid_approval_resolution",
        }
      );
    }

    const handle = binding.handle.resolveApproval(response);
    this.bindingGeneration = createBindingGeneration(
      { ...binding, handle },
      this.bindingGeneration
    );
    this.ensureWatchingCurrentBinding();
    return this;
  }

  /**
   * Spawns a child node running another agent. The child binding is
   * provisioned asynchronously by the host ({@link OrchestrationRuntimeNodeHost.createChildBinding})
   * after verifying this parent is `running`; the child is registered on this
   * node and its execution starts immediately.
   *
   * @throws {TuvrenRuntimeError} With code `orchestration_parent_not_started`
   *   when execution has not started; a non-running parent surfaces
   *   `orchestration_parent_inactive` (synchronously when the binding is
   *   ready, otherwise through the child's failed initialization).
   */
  spawn(input: ChildSpawnRequest): OrchestrationNode {
    if (!this.startedExecution) {
      throw new TuvrenRuntimeError(
        "spawn() requires the orchestration handle to start execution first",
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    const workerId = this.runtime.createId();
    const { binding: currentBinding } = this.bindingGeneration;
    if (currentBinding !== undefined) {
      OrchestrationNode.assertRunningParent(currentBinding);
    }

    const childBindingPromise =
      currentBinding === undefined
        ? this.createChildBindingWhenParentReady(workerId, input)
        : this.createChildBinding(currentBinding, workerId, input);
    const childNode = new OrchestrationNode(
      this.runtime,
      input.agent,
      this.now,
      {
        bindingPromise: childBindingPromise,
        workerId,
      }
    );
    this.registerChild(childNode);
    childNode.startExecution();
    return childNode;
  }

  /**
   * Marks execution as started and ensures the current binding generation is
   * being watched; idempotent.
   */
  startExecution(): void {
    this.startedExecution = true;
    this.ensureWatchingCurrentBinding();
  }

  /**
   * Stamps child events with `source` attribution (agent, thread, worker id)
   * without overwriting attribution the event already carries; root-node
   * events (no worker id) pass through unchanged.
   */
  private static decorateEvent(
    event: TuvrenStreamEvent,
    binding: ExecutionBinding
  ): TuvrenStreamEvent {
    if (binding.workerId === undefined) {
      return event;
    }

    return {
      ...event,
      source: {
        ...event.source,
        agent: event.source?.agent ?? binding.agent,
        threadId: event.source?.threadId ?? binding.threadId,
        workerId: event.source?.workerId ?? binding.workerId,
      },
    };
  }

  /**
   * Starts (at most once per binding generation) the detached watcher that
   * consumes the bound handle's events and settles this node.
   */
  private ensureWatchingCurrentBinding(): void {
    const generation = this.bindingGeneration;
    if (generation.forwarding !== "idle") {
      return;
    }
    generation.forwarding = "scheduled";
    detachPromise(this.watchCurrentBinding(generation));
  }

  private static assertRunningParent(binding: ExecutionBinding): void {
    const { handle } = binding;
    const { phase } = handle.status();

    if (phase !== "running") {
      throw new TuvrenRuntimeError(
        "spawn() requires a running orchestration handle",
        {
          code: "orchestration_parent_inactive",
          details: {
            phase,
          },
        }
      );
    }
  }

  private async createChildBindingWhenParentReady(
    workerId: string,
    input: ChildSpawnRequest
  ): Promise<ExecutionBinding> {
    const binding = await this.bindingGeneration.ready;
    OrchestrationNode.assertRunningParent(binding);
    return await this.createChildBinding(binding, workerId, input);
  }

  private async createChildBinding(
    binding: ExecutionBinding,
    workerId: string,
    input: ChildSpawnRequest
  ): Promise<ExecutionBinding> {
    return await this.runtime.createChildBinding(binding, workerId, input);
  }

  private observeTerminal(
    generation: BindingGeneration,
    binding: ExecutionBinding
  ): void {
    if (generation.observingTerminal) {
      return;
    }
    generation.observingTerminal = true;
    const observe = async (): Promise<void> => {
      try {
        await binding.handle.awaitResult();
      } catch {
        // Cancellation rejects; only the bound terminal phase authorizes settlement.
      }
      await generation.forwarded.promise;
      this.finalizeCurrentBinding(generation);
    };
    detachPromise(observe());
  }

  private finalizeCurrentBinding(generation: BindingGeneration): void {
    if (generation !== this.bindingGeneration || this.terminal) {
      return;
    }
    const { binding } = generation;
    if (binding !== undefined) {
      const { phase } = binding.handle.status();
      if (phase === "paused") {
        return;
      }
      if (phase === "running") {
        this.observeTerminal(generation, binding);
        return;
      }
    }
    this.terminal = true;
    generation.results.settled.resolve(binding);
    this.nodeResults.settled.resolve(binding);
    this.maybeCloseSubtree();
  }

  private get subtreeSettled(): boolean {
    return this.terminal && this.children.size === 0;
  }

  private maybeCloseSubtree(): void {
    if (this.subtreeSettled) {
      this.closeSubtreeEventStreams();
    }
  }

  private async closeSubtreeConsumer(abandoned = true): Promise<void> {
    this.activeSubtreeStreams -= 1;

    if (this.activeSubtreeStreams === 0) {
      await this.stopAllChildForwarders();
    }

    if (abandoned) {
      this.maybeCancelUnobservedExecution();
    }
  }

  /**
   * Cancels a running execution once nothing observes it anymore (no event
   * streams, no subtree streams, no result awaiters), so an abandoned handle
   * does not keep burning model/tool work.
   */
  private maybeCancelUnobservedExecution(): void {
    if (
      !this.startedExecution ||
      this.currentStatus().phase !== "running" ||
      this.bindingGeneration.selfEventsQueue !== undefined ||
      this.activeSubtreeStreams > 0 ||
      this.bindingGeneration.results.count > 0 ||
      this.nodeResults.count > 0
    ) {
      return;
    }

    this.cancel();
  }

  private requireCurrentBinding(methodName: string): ExecutionBinding {
    const { binding } = this.bindingGeneration;
    if (binding === undefined) {
      throw new TuvrenRuntimeError(
        `${methodName}() requires the orchestration handle to start execution first`,
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    return binding;
  }

  private async observeChildSettlement(
    child: OrchestrationNode
  ): Promise<void> {
    await child.waitUntilSettled();
    await this.stopChildForwarding(child);
    this.children.delete(child);
    this.maybeCloseSubtree();
  }

  private startChildForwarding(child: OrchestrationNode): void {
    if (this.childForwarders.has(child) || this.activeSubtreeStreams === 0) {
      return;
    }

    const iterator = child.subscribeInternalSubtreeEvents();
    this.childForwarders.set(child, iterator);
    detachPromise(this.forwardChildEvents(child, iterator));
  }

  private async forwardChildEvents(
    child: OrchestrationNode,
    iterator: AsyncIterator<TuvrenStreamEvent>
  ): Promise<void> {
    try {
      await this.forwardNextChildEvent(iterator);
    } finally {
      if (this.childForwarders.get(child) === iterator) {
        this.childForwarders.delete(child);
      }
    }
  }

  private async forwardNextChildEvent(
    iterator: AsyncIterator<TuvrenStreamEvent>
  ): Promise<void> {
    const completion = Promise.withResolvers<boolean>();
    const forwardNext = async (): Promise<void> => {
      try {
        const nextEvent = await iterator.next();

        if (nextEvent.done === true) {
          completion.resolve(true);
          return;
        }

        this.publishSubtreeEvent(nextEvent.value);
        detachPromise(forwardNext());
      } catch (error: unknown) {
        completion.reject(error);
      }
    };

    detachPromise(forwardNext());
    await completion.promise;
  }

  private startChildForwardingForAllChildren(): void {
    for (const child of this.children) {
      this.startChildForwarding(child);
    }
  }

  private closeSubtreeEventStreams(): void {
    this.bindingGeneration.subtreeEventsQueue?.close();

    for (const subscriber of this.subtreeEventSubscribers) {
      subscriber.close();
    }
  }

  private publishSubtreeEvent(
    event: TuvrenStreamEvent,
    generation = this.bindingGeneration
  ): void {
    generation.subtreeEventsQueue?.push(cloneValue(event));

    for (const subscriber of this.subtreeEventSubscribers) {
      subscriber.push(cloneValue(event));
    }
  }

  private startSubtreeConsumer(
    queue: AsyncEventQueue<TuvrenStreamEvent>
  ): void {
    this.activeSubtreeStreams += 1;
    this.startExecution();

    if (this.subtreeSettled) {
      queue.close();
      return;
    }

    this.startChildForwardingForAllChildren();
  }

  private subscribeInternalSubtreeEvents(): AsyncIterator<TuvrenStreamEvent> {
    const subscription: {
      closed: boolean;
      queue?: AsyncEventQueue<TuvrenStreamEvent>;
    } = { closed: false };
    const close = async (): Promise<void> => {
      if (subscription.closed) {
        return;
      }

      subscription.closed = true;
      if (subscription.queue !== undefined) {
        this.subtreeEventSubscribers.delete(subscription.queue);
      }
      await this.closeSubtreeConsumer();
    };
    const queue = new AsyncEventQueue<TuvrenStreamEvent>(() => {
      detachPromise(close());
    });
    subscription.queue = queue;

    this.subtreeEventSubscribers.add(queue);
    this.startSubtreeConsumer(queue);
    return queue[Symbol.asyncIterator]();
  }

  private async stopAllChildForwarders(): Promise<void> {
    const iterators = [...this.childForwarders.values()];
    this.childForwarders.clear();
    const stopTasks: Promise<IteratorResult<TuvrenStreamEvent>>[] = [];

    for (const iterator of iterators) {
      if (iterator.return !== undefined) {
        stopTasks.push(iterator.return());
      }
    }

    await Promise.allSettled(stopTasks);
  }

  private async stopChildForwarding(child: OrchestrationNode): Promise<void> {
    const iterator = this.childForwarders.get(child);

    if (iterator === undefined) {
      return;
    }

    this.childForwarders.delete(child);

    if (iterator.return !== undefined) {
      await iterator.return();
    }
  }

  /**
   * The per-generation watcher: awaits the binding, mirrors every handle
   * event into the self stream and the subtree fan-out (with attribution),
   * then settles the node only if still current. A superseded watcher owns
   * its remaining events through the paused turn.end, never the replacement.
   */
  private async watchCurrentBinding(
    generation: BindingGeneration
  ): Promise<void> {
    try {
      const { binding, iterator, first } =
        await this.startForwarding(generation);
      let next = await first;
      while (!next.done && generation.forwarding === "active") {
        const event = OrchestrationNode.decorateEvent(next.value, binding);
        generation.selfEventsQueue?.push(cloneValue(event));
        this.publishSubtreeEvent(event, generation);
        if (event.type === "turn.end" && event.status === "paused") {
          closeSelfEvents(generation);
        }
        next = await iterator.next();
      }
    } catch (error: unknown) {
      if (generation === this.bindingGeneration) {
        this.reportWatcherFailure(generation, error);
      }
    } finally {
      closeSelfEvents(generation);
      this.finalizeCurrentBinding(generation);
    }
  }

  private reportWatcherFailure(
    generation: BindingGeneration,
    error: unknown
  ): void {
    generation.watcherFailure = projectError(normalizeError(error));
    const event: TuvrenStreamEvent = {
      error: generation.watcherFailure,
      fatal: true,
      source:
        this.workerId === undefined
          ? { agent: this.localAgent }
          : { agent: this.localAgent, workerId: this.workerId },
      timestamp: this.now(),
      type: "error",
    };
    generation.selfEventsQueue?.push(cloneValue(event));
    this.publishSubtreeEvent(event, generation);
    generation.subtreeEventsQueue?.close();
  }

  private async startForwarding(generation: BindingGeneration) {
    try {
      const binding = await generation.ready;
      generation.binding = binding;
      generation.forwarding = "starting";
      const iterator = binding.handle.events()[Symbol.asyncIterator]();
      if (generation.cancelledBeforeReady) {
        generation.pendingSteering.length = 0;
        binding.handle.cancel();
      }

      const first = iterator.next();
      detachPromise(first);
      for (const signal of generation.pendingSteering) {
        binding.handle.steer(signal);
      }
      return { binding, iterator, first };
    } finally {
      generation.pendingSteering.length = 0;
      generation.forwarding = "active";
      // Gate publication (including startup errors), never the first pull.
      if (generation.predecessor) {
        await generation.predecessor;
      }
    }
  }

  private async waitUntilSettled(): Promise<void> {
    await this.nodeResults.settled.promise;
  }
}
