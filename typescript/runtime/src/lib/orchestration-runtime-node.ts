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
  activeEventStreams: number;
  forwarded: ReturnType<typeof createDeferred<boolean>>;
  results: ReturnType<typeof createResultObservers>;
  selfEventsClaimed: boolean;
  selfEventsEnded: boolean;
  selfEventsQueue?: AsyncEventQueue<TuvrenStreamEvent>;
  subtreeEventsClaimed: boolean;
  subtreeEventsQueue?: AsyncEventQueue<TuvrenStreamEvent>;
  watching: boolean;
}

const createBindingGeneration = (
  subtreeEventsQueue?: AsyncEventQueue<TuvrenStreamEvent>
): BindingGeneration => ({
  activeEventStreams: 0,
  forwarded: createDeferred<boolean>(),
  results: createResultObservers(),
  selfEventsClaimed: false,
  selfEventsEnded: false,
  subtreeEventsClaimed: subtreeEventsQueue !== undefined,
  subtreeEventsQueue,
  watching: false,
});

const closeSelfEvents = (generation: BindingGeneration): void => {
  generation.selfEventsEnded = true;
  generation.selfEventsQueue?.close();
  generation.forwarded.resolve(true);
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
  private currentBinding?: ExecutionBinding;
  private currentBindingPromise?: Promise<ExecutionBinding>;
  private bindingGeneration = createBindingGeneration();
  private initializationFailed = false;
  private cancelledBeforeReady = false;
  private lastErrorProjection?: TuvrenErrorProjection;
  private readonly now: () => EpochMs;
  private readonly pendingSteering: InputSignal[] = [];
  private readonly nodeResults = createResultObservers();
  private readonly runtime: OrchestrationRuntimeNodeHost;
  private selfPhase: ExecutionStatus["phase"] = "running";
  private selfResultResolved = false;
  private startedExecution = false;
  private readonly subtreeEventSubscribers = new Set<
    AsyncEventQueue<TuvrenStreamEvent>
  >();
  private subtreeSettled = false;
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

    if (options.binding !== undefined) {
      this.currentBinding = options.binding;
      this.currentBindingPromise = Promise.resolve(options.binding);
    } else if (options.bindingPromise === undefined) {
      throw new Error("orchestration nodes require an execution binding");
    } else {
      this.currentBindingPromise = this.captureBindingInitialization(
        options.bindingPromise
      );
    }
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
        await this.closeSubtreeConsumer();
      },
      onStart: (queue) => {
        generation.subtreeEventsQueue = queue;
        this.startSubtreeConsumer(queue);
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
      const error = projectionToError(this.lastErrorProjection);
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
    if (this.currentBinding !== undefined) {
      this.currentBinding.handle.cancel();
      return;
    }

    this.cancelledBeforeReady = true;
    this.ensureWatchingCurrentBinding();
  }

  /**
   * Returns the bound execution's live status; before the binding resolves it
   * reports this node's local status (`running`, or `failed` after an
   * initialization failure).
   */
  currentStatus(): ExecutionStatus {
    if (this.currentBinding !== undefined) {
      return this.currentBinding.handle.status();
    }

    if (this.initializationFailed) {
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
        generation.activeEventStreams -= 1;
        if (generation === this.bindingGeneration) {
          this.maybeCancelUnobservedExecution();
        }
      },
      onStart: (queue) => {
        generation.selfEventsQueue = queue;
        generation.activeEventStreams += 1;
        if (generation.selfEventsEnded) {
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

    if (this.currentBinding !== undefined) {
      this.currentBinding.handle.steer(normalizedSignal);
      return;
    }

    if (!this.startedExecution || this.currentBindingPromise === undefined) {
      throw new TuvrenRuntimeError(
        "steer() requires the orchestration handle to start execution first",
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    if (this.selfPhase !== "running") {
      throw new TuvrenRuntimeError(
        "steer() requires a running orchestration handle",
        {
          code: "orchestration_parent_inactive",
          details: {
            phase: this.selfPhase,
          },
        }
      );
    }

    this.pendingSteering.push(normalizedSignal);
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

    const resumedHandle = binding.handle.resolveApproval(response);
    const nextBinding: ExecutionBinding = {
      ...binding,
      handle: resumedHandle,
    };
    const previous = this.bindingGeneration;
    this.currentBinding = nextBinding;
    this.currentBindingPromise =
      previous.watching && !previous.selfEventsEnded
        ? previous.forwarded.promise.then(() => nextBinding)
        : Promise.resolve(nextBinding);
    this.selfPhase = "running";
    this.bindingGeneration = createBindingGeneration(
      previous.subtreeEventsQueue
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
    const { currentBinding } = this;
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
    if (this.startedExecution) {
      this.ensureWatchingCurrentBinding();
      return;
    }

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
    if (
      this.currentBindingPromise === undefined ||
      this.bindingGeneration.watching
    ) {
      return;
    }

    this.bindingGeneration.watching = true;
    detachPromise(
      this.watchCurrentBinding(
        this.bindingGeneration,
        this.currentBindingPromise
      )
    );
  }

  private async captureBindingInitialization(
    bindingPromise: Promise<ExecutionBinding>
  ): Promise<ExecutionBinding> {
    try {
      return await bindingPromise;
    } catch (error: unknown) {
      this.initializationFailed = true;
      const normalizedError = normalizeError(error);
      this.lastErrorProjection = projectError(normalizedError);
      this.selfPhase = "failed";
      throw normalizedError;
    }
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
    const binding = await this.requireCurrentBindingAsync("spawn");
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

  private finalizeCurrentBinding(binding: ExecutionBinding): void {
    const { phase } = binding.handle.status();
    this.selfPhase = phase;

    if (phase === "paused") {
      return;
    }

    if (phase === "completed") {
      this.settleResult();
      this.maybeCloseSubtree();
      return;
    }

    this.settleResultFailureFromProjection();
    this.maybeCloseSubtree();
  }

  private maybeCloseSubtree(): void {
    if (this.subtreeSettled) {
      return;
    }

    if (this.selfPhase === "paused" || this.children.size > 0) {
      return;
    }

    if (this.selfPhase !== "completed" && this.selfPhase !== "failed") {
      return;
    }

    this.subtreeSettled = true;
    this.closeSubtreeEventStreams();
  }

  private async closeSubtreeConsumer(): Promise<void> {
    this.activeSubtreeStreams -= 1;

    if (this.activeSubtreeStreams === 0) {
      await this.stopAllChildForwarders();
    }

    this.maybeCancelUnobservedExecution();
  }

  /**
   * Cancels a running execution once nothing observes it anymore (no event
   * streams, no subtree streams, no result awaiters), so an abandoned handle
   * does not keep burning model/tool work.
   */
  private maybeCancelUnobservedExecution(): void {
    const currentPhase =
      this.currentBinding?.handle.status().phase ?? this.selfPhase;

    if (
      !this.startedExecution ||
      currentPhase !== "running" ||
      this.bindingGeneration.activeEventStreams > 0 ||
      this.activeSubtreeStreams > 0 ||
      this.bindingGeneration.results.count > 0 ||
      this.nodeResults.count > 0
    ) {
      return;
    }

    this.cancel();
  }

  private requireCurrentBinding(methodName: string): ExecutionBinding {
    if (this.currentBinding === undefined) {
      throw new TuvrenRuntimeError(
        `${methodName}() requires the orchestration handle to start execution first`,
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    return this.currentBinding;
  }

  private async requireCurrentBindingAsync(
    methodName: string
  ): Promise<ExecutionBinding> {
    if (this.currentBindingPromise === undefined) {
      throw new TuvrenRuntimeError(
        `${methodName}() requires the orchestration handle to start execution first`,
        {
          code: "orchestration_parent_not_started",
        }
      );
    }

    return await this.currentBindingPromise;
  }

  private settleResult(error?: Error): void {
    if (this.selfResultResolved) {
      return;
    }

    this.selfResultResolved = true;
    if (error !== undefined) {
      this.lastErrorProjection = projectError(error);
    }
    this.nodeResults.settled.resolve(this.currentBinding);
    this.bindingGeneration.results.settled.resolve(this.currentBinding);
  }

  private settleResultFailureFromProjection(): void {
    const projection =
      this.lastErrorProjection ??
      projectError(new Error("orchestration execution failed"));

    this.settleResult(Object.assign(new Error(projection.message), projection));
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
    generation: BindingGeneration,
    bindingPromise: Promise<ExecutionBinding>
  ): Promise<void> {
    try {
      const binding = await bindingPromise;
      const eventIterator = binding.handle.events()[Symbol.asyncIterator]();

      if (this.cancelledBeforeReady) {
        this.pendingSteering.length = 0;
        this.currentBinding = binding;
        binding.handle.cancel();
      }

      const firstEventPromise = eventIterator.next();
      this.currentBinding = binding;

      for (const pendingSignal of this.pendingSteering) {
        binding.handle.steer(pendingSignal);
      }
      this.pendingSteering.length = 0;

      await this.forwardBindingEvents(
        generation,
        binding,
        eventIterator,
        await firstEventPromise
      );

      closeSelfEvents(generation);
      if (generation === this.bindingGeneration) {
        this.finalizeCurrentBinding(binding);
      }
    } catch (error: unknown) {
      if (generation !== this.bindingGeneration) {
        closeSelfEvents(generation);
        return;
      }

      const normalizedError = normalizeError(error);
      this.lastErrorProjection = projectError(normalizedError);
      const event: TuvrenStreamEvent = {
        error: this.lastErrorProjection,
        fatal: true,
        source:
          this.workerId === undefined
            ? {
                agent: this.localAgent,
              }
            : {
                agent: this.localAgent,
                workerId: this.workerId,
              },
        timestamp: this.now(),
        type: "error",
      };
      generation.selfEventsQueue?.push(cloneValue(event));
      this.publishSubtreeEvent(event);
      closeSelfEvents(generation);
      this.selfPhase = "failed";
      this.settleResult(normalizedError);
      this.maybeCloseSubtree();
    }
  }

  private async forwardBindingEvents(
    generation: BindingGeneration,
    binding: ExecutionBinding,
    eventIterator: AsyncIterator<TuvrenStreamEvent>,
    nextEvent: IteratorResult<TuvrenStreamEvent>
  ): Promise<void> {
    const completion = Promise.withResolvers<boolean>();
    const forwardNext = async (
      currentEvent: IteratorResult<TuvrenStreamEvent>
    ): Promise<void> => {
      try {
        if (currentEvent.done === true || generation.selfEventsEnded) {
          completion.resolve(true);
          return;
        }

        const event = currentEvent.value;
        if (event.type === "error" && generation === this.bindingGeneration) {
          this.lastErrorProjection = event.error;
        }

        const decoratedEvent = OrchestrationNode.decorateEvent(event, binding);
        generation.selfEventsQueue?.push(cloneValue(decoratedEvent));
        this.publishSubtreeEvent(decoratedEvent, generation);
        if (event.type === "turn.end" && event.status === "paused") {
          closeSelfEvents(generation);
        }
        const followingEvent = await eventIterator.next();
        detachPromise(forwardNext(followingEvent));
      } catch (error: unknown) {
        completion.reject(error);
      }
    };

    detachPromise(forwardNext(nextEvent));
    await completion.promise;
  }

  private async waitUntilSettled(): Promise<void> {
    await this.nodeResults.settled.promise;
  }
}
