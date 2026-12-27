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
import type { HashString } from "@tuvren/core";
import type { ClientEndpointBoundary } from "@tuvren/core/capabilities";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  ContextManifest,
  HandoffContextBuilder,
  HandoffContextPlan,
  RuntimeResolution,
} from "@tuvren/core/execution";
import type {
  ToolCallPart,
  ToolResultPart,
  TuvrenMessage,
} from "@tuvren/core/messages";
import type { TuvrenModelResponse } from "@tuvren/core/provider";
import type { RunnerExecutionContext } from "@tuvren/core/runner";
import type { ToolRegistry } from "@tuvren/core/tools";

import { isClientEndpointTool } from "./binding-resolver.js";
import { buildCapabilityMetadataFromTools } from "./capability-policy-engine.js";
import { runAfterIterationHooks } from "./extension-runtime.js";
import { projectMessagesForRunner } from "./runtime-core-context.js";
import type { InterruptedToolBatchDescriptor } from "./runtime-core-interrupted-metadata.js";
import type { HeadState, LoopState } from "./runtime-core-loop.js";
import {
  createCancelledResolution,
  isRunLeaseLostError,
} from "./runtime-core-recovery.js";
import type { LoopOutcome } from "./runtime-core-recovery.js";
import { composeResolutions } from "./runtime-core-response.js";
import {
  cloneValue,
  createFrozenSnapshot,
  normalizeError,
} from "./runtime-core-shared.js";
import type { RuntimeExecutionHandle } from "./runtime-execution-handle.js";
import { executeToolBatch } from "./tool-execution.js";
import type { ToolBatchOutcome, ToolExecutionMode } from "./tool-execution.js";

/**
 * Host capabilities required by the runner-facing helpers in this module:
 * artifact staging (messages, manifests, runtime status, iteration trees),
 * run completion and failure, event publication, tool-batch environment
 * construction, and snapshot/handoff building. Implemented by the
 * runtime-core orchestration layer.
 */
export interface RuntimeCoreRunnerHost {
  completeIterationRun: (
    handle: RuntimeExecutionHandle,
    runId: string,
    resolution: RuntimeResolution,
    manifest: ContextManifest,
    iterationCount: number,
    loopState: LoopState,
    nextTreeHash: HashString | undefined
  ) => Promise<HashString | undefined>;
  createIterationTree: (
    schemaId: string,
    baseTurnTreeHash: HashString,
    baseMessageHashes: HashString[],
    appendedMessageHashes: HashString[],
    manifestHash: HashString,
    runtimeStatusHash?: HashString,
    turnLineageHash?: HashString
  ) => Promise<HashString>;
  createReadonlyRunnerToolRegistry: (registry: ToolRegistry) => ToolRegistry;
  createRunnerAgentConfigSnapshot: (
    config: LoopState["activeConfig"]
  ) => LoopState["activeConfig"];
  createRunnerHandoffContextPlan: (
    input: {
      builder?: HandoffContextBuilder;
      mode?: string;
      payload?: unknown;
      reason: string;
      targetAgent: string;
    },
    headState: HeadState,
    loopState: LoopState
  ) => HandoffContextPlan;
  createRunnerPublishedEvent: (
    handle: RuntimeExecutionHandle,
    event: TuvrenStreamEvent,
    loopState: LoopState
  ) => TuvrenStreamEvent;
  createToolBatchEnvironment: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    manifest: ContextManifest,
    iterationCount: number,
    runId: string
  ) => Parameters<typeof executeToolBatch>[1];
  failTrackedRunWithoutBranchAdvance: (
    handle: RuntimeExecutionHandle,
    runId: string,
    stableHeadTurnNodeHash: HashString
  ) => Promise<void>;
  now: () => number;
  publishCustomEvent: (
    handle: RuntimeExecutionHandle,
    event: { data: unknown; name: string },
    loopState: LoopState
  ) => void;
  publishProjectedError: (
    handle: RuntimeExecutionHandle,
    error: Error,
    fatal: boolean,
    loopState: LoopState
  ) => void;
  stageManifest: (
    runId: string,
    manifest: ContextManifest,
    warningContext?: {
      handle: RuntimeExecutionHandle;
      loopState: LoopState;
    },
    taskId?: string
  ) => Promise<HashString>;
  stageMessage: (
    runId: string,
    message: TuvrenMessage,
    taskId: string
  ) => Promise<HashString>;
  stageRuntimeStatus: (
    runId: string,
    status: {
      activeAgent?: string;
      pauseReason?: string;
      state: "completed" | "failed" | "paused" | "running";
    },
    taskId: string
  ) => Promise<HashString>;
  stageTurnLineage: (
    runId: string,
    turnId: string,
    taskId: string,
    interruptedToolBatch?: InterruptedToolBatchDescriptor
  ) => Promise<HashString>;
}

// ---------------------------------------------------------------------------
// Exposure-time filtering helpers (BB001)
// ---------------------------------------------------------------------------

/**
 * Collects the names of client-endpoint tools whose endpoint is currently
 * unavailable on the client boundary, feeding the exposure policy context.
 *
 * @returns The unavailable capability ids, or `undefined` when no boundary
 * is configured or every client-endpoint tool is available.
 */
const buildUnavailableCapabilityIds = (
  tools: ReturnType<ToolRegistry["list"]>,
  boundary: ClientEndpointBoundary | undefined
): ReadonlySet<string> | undefined => {
  if (boundary === undefined) {
    return undefined;
  }
  const unavailable = new Set<string>();
  for (const tool of tools) {
    if (isClientEndpointTool(tool) && !boundary.isAvailable(tool.name)) {
      unavailable.add(tool.name);
    }
  }
  return unavailable.size > 0 ? unavailable : undefined;
};

/**
 * Wraps a tool registry so lookups, listing, and definitions only see the
 * exposed subset while `register` still writes through to the base registry.
 */
const createFilteredToolRegistry = (
  base: ToolRegistry,
  filteredTools: ReturnType<ToolRegistry["list"]>
): ToolRegistry => {
  const byName = new Map(filteredTools.map((t) => [t.name, t]));
  return {
    get: (name) => byName.get(name),
    has: (name) => byName.has(name),
    list: () => [...filteredTools],
    register: (tool) => {
      base.register(tool);
    },
    toDefinitions: () => base.toDefinitions().filter((d) => byName.has(d.name)),
  };
};

/**
 * Builds the frozen, read-only execution context handed to a runner for one
 * iteration.
 *
 * When a capability policy engine is configured, exposure decisions are
 * evaluated first (BB001) and denied tools are filtered out of the registry
 * snapshot so neither the runner nor the model (via the provider bridge)
 * ever sees withheld capabilities. Head messages are projected without
 * host-owned admission keys, then exposed with the manifest as frozen
 * snapshots. `runtime.emit` clones each runner-emitted event (rejecting
 * non-cloneable events with `invalid_stream_event`), records the published
 * form in `emittedRunnerEvents` for post-execution validation, and publishes
 * it on the handle.
 */
export const createRunnerExecutionContext = (
  host: RuntimeCoreRunnerHost,
  handle: RuntimeExecutionHandle,
  schemaId: string,
  loopState: LoopState,
  headState: HeadState,
  iterationCount: number,
  emittedRunnerEvents: TuvrenStreamEvent[]
): RunnerExecutionContext => {
  // BB001: Apply exposure-time policy filtering before building the readonly
  // runner snapshot. When a policy engine is configured, evaluate exposure
  // decisions over all surfaces and filter out denied tools so the runner
  // (and the model via the provider bridge) never sees withheld capabilities.
  let registryForRunner = loopState.activeToolRegistry;
  const policyEngine = loopState.activeConfig.capabilityPolicyEngine;
  if (policyEngine !== undefined) {
    const allTools = loopState.activeToolRegistry.list();
    // Exposure surfaces use a stub inputSchema because the baseline engine
    // only reads surface.name/capabilityId. Custom policy engines that
    // inspect inputSchema at exposure time should receive the tool's real
    // schema — extend this when a host-engine use case requires it.
    const surfaces = allTools.map((tool) => ({
      capabilityId: tool.name,
      description: tool.description,
      inputSchema: { type: "object" as const },
      name: tool.name,
    }));
    const policyContextInputs =
      loopState.activeConfig.policyContextInputs ?? {};
    const capabilityMetadata = buildCapabilityMetadataFromTools(allTools);
    const exposureContext = {
      allowedResidencies: policyContextInputs.allowedResidencies,
      availableCredentialScopes: policyContextInputs.availableCredentialScopes,
      capabilityMetadata,
      modelId:
        typeof loopState.activeConfig.model === "string"
          ? loopState.activeConfig.model
          : "",
      permissions: [],
      providerId: "",
      // Wired path: only client-endpoint tools are checked here via
      // clientEndpointBoundary. Non-client requiresActiveEndpoint tools
      // cannot reach this dimension through policyContextInputs — they
      // must be filtered by a custom engine or a host-supplied context
      // extension in a future ADR.
      unavailableCapabilityIds: buildUnavailableCapabilityIds(
        allTools,
        loopState.clientEndpointBoundary
      ),
      userPresent: policyContextInputs.userPresent,
    };
    const decisions = policyEngine.evaluateExposure(surfaces, exposureContext);
    const exposedNames = new Set(
      decisions.filter((d) => d.exposed).map((d) => d.surfaceName)
    );
    if (exposedNames.size < allTools.length) {
      const filteredTools = allTools.filter((t) => exposedNames.has(t.name));
      registryForRunner = createFilteredToolRegistry(
        loopState.activeToolRegistry,
        filteredTools
      );
    }
  }

  const toolRegistrySnapshot =
    host.createReadonlyRunnerToolRegistry(registryForRunner);
  const runnerMessages = projectMessagesForRunner(headState.messages);
  const runnerHeadState = {
    ...headState,
    messages: runnerMessages,
  };

  return {
    branchId: handle.request.branchId,
    config: host.createRunnerAgentConfigSnapshot(loopState.activeConfig),
    handoff: {
      createContextPlan: (input) =>
        host.createRunnerHandoffContextPlan(input, runnerHeadState, loopState),
    },
    iterationCount,
    manifest: createFrozenSnapshot(headState.manifest),
    messages: createFrozenSnapshot(runnerMessages),
    runtime: {
      emit: (event) => {
        let clonedEvent: TuvrenStreamEvent;

        try {
          clonedEvent = cloneValue(event);
        } catch (error: unknown) {
          throw new TuvrenRuntimeError(
            "runner-emitted stream events must be cloneable",
            {
              code: "invalid_stream_event",
              details: {
                error: normalizeError(error).message,
              },
            }
          );
        }

        const publishedEvent = host.createRunnerPublishedEvent(
          handle,
          clonedEvent,
          loopState
        );
        emittedRunnerEvents.push(publishedEvent);
        handle.publish(publishedEvent);
      },
      now: () => host.now(),
    },
    schemaId,
    signal: handle.abortSignal,
    threadId: handle.request.threadId,
    toolRegistry: toolRegistrySnapshot,
    turnId: handle.turnId,
  };
};

/**
 * Stages each runner-returned durable message in order and returns their
 * content hashes; staging task ids encode the iteration count and message
 * index.
 */
export const stageRunnerMessages = async (
  host: RuntimeCoreRunnerHost,
  runId: string,
  messages: TuvrenMessage[],
  iterationCount: number
): Promise<HashString[]> => {
  const messageEntries = messages.entries();
  const stagedMessageHashes: HashString[] = [];

  const stageNextMessage = async (): Promise<HashString[]> => {
    const entry = messageEntries.next();
    if (entry.done === true) {
      return stagedMessageHashes;
    }
    const [index, runnerMessage] = entry.value;
    stagedMessageHashes.push(
      await host.stageMessage(
        runId,
        runnerMessage,
        `message_${iterationCount}_${index}`
      )
    );
    return await stageNextMessage();
  };

  return await stageNextMessage();
};

/** Close interrupted batches as failed iterations; keep the existing fence for other errors. */
export const failToolBatch = async (
  host: Pick<
    RuntimeCoreRunnerHost,
    "completeIterationRun" | "failTrackedRunWithoutBranchAdvance"
  >,
  input: {
    handle: RuntimeExecutionHandle;
    headState: HeadState;
    iterationCount: number;
    loopState: LoopState;
    runId: string;
  },
  error: unknown
): Promise<LoopOutcome> => {
  const { handle, headState, iterationCount, loopState, runId } = input;
  const aborted = createCancelledResolution(handle);
  if (
    aborted !== undefined &&
    !isRunLeaseLostError(handle.abortSignal.reason)
  ) {
    await host.completeIterationRun(
      handle,
      runId,
      aborted,
      headState.manifest,
      iterationCount,
      loopState,
      undefined
    );
    return { resolution: aborted };
  }
  await host.failTrackedRunWithoutBranchAdvance(
    handle,
    runId,
    headState.branchHeadHash
  );
  return {
    resolution: aborted ?? {
      error: normalizeError(error),
      fatality: "hard",
      type: "fail",
    },
  };
};

/**
 * Runs the tool batch and closes its tracked run before returning a hard failure.
 */
const executeRequestedToolBatch = async (
  host: RuntimeCoreRunnerHost,
  input: {
    handle: RuntimeExecutionHandle;
    headState: HeadState;
    iterationCount: number;
    loopState: LoopState;
    requestedToolCalls: ToolCallPart[];
    runId: string;
    toolExecutionMode: ToolExecutionMode;
  }
): Promise<ToolBatchOutcome | { outcome: LoopOutcome }> => {
  try {
    return await executeToolBatch(
      input.requestedToolCalls,
      host.createToolBatchEnvironment(
        input.handle,
        input.loopState,
        input.headState.manifest,
        input.iterationCount,
        input.runId
      ),
      input.toolExecutionMode
    );
  } catch (error: unknown) {
    return { outcome: await failToolBatch(host, input, error) };
  }
};

/**
 * Executes the runner's requested tool batch when the resolution is
 * "continue_iteration" and tool calls exist; otherwise returns the input
 * resolution unchanged.
 *
 * On success the batch's results, staged result hashes, and extension state
 * updates are pushed into the caller's accumulators and each result is
 * appended as a staged tool-role message. A batch that requires approval
 * converts the resolution into a "pause" with reason "approval_required".
 * A batch that throws fails the tracked run and returns a hard-fail {@link LoopOutcome}.
 */
export const applyRequestedToolBatchIfNeeded = async (
  host: RuntimeCoreRunnerHost,
  input: {
    handle: RuntimeExecutionHandle;
    headState: HeadState;
    iterationCount: number;
    loopState: LoopState;
    requestedToolCalls: ToolCallPart[];
    resolution: RuntimeResolution;
    runId: string;
    stagedMessageHashes: HashString[];
    stagedMessages: TuvrenMessage[];
    toolExecutionMode: ToolExecutionMode;
    toolResults: ToolResultPart[];
  }
): Promise<LoopOutcome | RuntimeResolution> => {
  if (
    input.resolution.type !== "continue_iteration" ||
    input.requestedToolCalls.length === 0
  ) {
    return input.resolution;
  }

  const toolBatch = await executeRequestedToolBatch(host, input);

  if ("outcome" in toolBatch) {
    return toolBatch.outcome;
  }

  input.toolResults.push(...toolBatch.results);
  input.stagedMessageHashes.push(...toolBatch.resultHashes);
  input.loopState.carriedStateUpdates.push(...toolBatch.updates);

  for (const result of toolBatch.results) {
    input.stagedMessages.push({
      parts: [result],
      role: "tool",
    });
  }

  if (toolBatch.approval === undefined) {
    return input.resolution;
  }

  return {
    approval: toolBatch.approval,
    reason: "approval_required",
    type: "pause",
  };
};

/**
 * Commits the durable artifacts for a finished iteration: stages the
 * manifest, stages a paused runtime status when the resolution is a pause,
 * creates the next iteration tree (skipped for hard failures, which must not
 * advance the branch), and completes the tracked run.
 *
 * @returns The committed turn node hash, or `undefined` when the run did not
 * advance the branch.
 */
export const completeIterationArtifacts = async (
  host: RuntimeCoreRunnerHost,
  handle: RuntimeExecutionHandle,
  schemaId: string,
  loopState: LoopState,
  headState: HeadState,
  iterationCount: number,
  runId: string,
  resolution: RuntimeResolution,
  manifest: ContextManifest,
  appendedMessageHashes: HashString[],
  interruptedToolBatch?: InterruptedToolBatchDescriptor
): Promise<HashString | undefined> => {
  const manifestHash = await host.stageManifest(runId, manifest, {
    handle,
    loopState,
  });
  const runtimeStatusHash =
    resolution.type === "pause"
      ? await host.stageRuntimeStatus(
          runId,
          {
            activeAgent: loopState.activeConfig.name,
            pauseReason: resolution.reason,
            state: "paused",
          },
          "runtime_status"
        )
      : undefined;
  const turnLineageHash = await host.stageTurnLineage(
    runId,
    handle.turnId,
    "turn_lineage_checkpoint",
    resolution.type === "pause" ? interruptedToolBatch : undefined
  );
  const nextTreeHash =
    resolution.type === "fail" && resolution.fatality === "hard"
      ? undefined
      : await host.createIterationTree(
          schemaId,
          headState.turnNode.turnTreeHash,
          headState.messageHashes,
          appendedMessageHashes,
          manifestHash,
          runtimeStatusHash,
          turnLineageHash
        );

  return await host.completeIterationRun(
    handle,
    runId,
    resolution,
    manifest,
    iterationCount,
    loopState,
    nextTreeHash
  );
};

/**
 * Runs the after-iteration extension hooks and folds their resolution into
 * the iteration's resolution via {@link composeResolutions}.
 *
 * Hook-carried state updates are appended to the loop state, soft failures
 * are surfaced as non-fatal projected errors, and a "continue_iteration"
 * resolution is converted to "end_turn" with reason "max_iterations" once
 * the configured iteration budget is reached.
 */
export const applyAfterIterationResolution = async (
  host: RuntimeCoreRunnerHost,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  iterationCount: number,
  runId: string,
  resolution: RuntimeResolution,
  response: TuvrenModelResponse,
  toolResults: ToolResultPart[],
  headMessages: TuvrenMessage[],
  stagedMessages: TuvrenMessage[],
  manifest: ContextManifest
): Promise<RuntimeResolution> => {
  const afterIteration = await runAfterIterationHooks({
    emit: (event) => {
      host.publishCustomEvent(handle, event, loopState);
    },
    extensions: loopState.activeConfig.extensions ?? [],
    iterationCount,
    manifest,
    messages: [...headMessages, ...stagedMessages],
    resolution,
    response,
    runId,
    throwIfInvalidated: loopState.throwIfInvalidated,
    toolResults,
    turnId: handle.turnId,
  });
  let nextResolution = composeResolutions(
    resolution,
    afterIteration.resolution
  );
  loopState.carriedStateUpdates.push(...afterIteration.updates);

  if (nextResolution.type === "fail" && nextResolution.fatality === "soft") {
    host.publishProjectedError(handle, nextResolution.error, false, loopState);
  }

  if (
    loopState.activeConfig.maxIterations !== undefined &&
    iterationCount >= loopState.activeConfig.maxIterations &&
    nextResolution.type === "continue_iteration"
  ) {
    nextResolution = {
      reason: "max_iterations",
      type: "end_turn",
    };
  }

  return nextResolution;
};
