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

import type {
  ContextManifest,
  HandoffContextBuilder,
  HandoffContextPlan,
  RuntimeResolution,
} from "@tuvren/core/execution";
import { assertRunnerExecutionResult } from "@tuvren/core/runner";
import type {
  RunnerExecutionContext,
  RuntimeRunner,
} from "@tuvren/core/runner";

import { TUVREN_SANDBOX_ENDPOINT_ID_PREFIX } from "./binding-resolver.js";
import { buildCapabilityMetadataFromTools } from "./capability-policy-engine.js";
import { updateContextManifest } from "./context-manifest.js";
import { awaitBeforeDeadline } from "./execution-timeouts.js";
import type { ExtensionStateUpdate } from "./extension-runtime.js";
import {
  projectContextEngineeringHelpersForRunner,
  projectMessagesForRunner,
} from "./runtime-core-context.js";
import type { HeadState, LoopState } from "./runtime-core-loop.js";
import { formatToolResultTaskId } from "./runtime-core-response.js";
import { normalizeError } from "./runtime-core-shared.js";
import type { RuntimeExecutionHandle } from "./runtime-execution-handle.js";
import { createServerRateLimiter } from "./server-rate-limiter.js";
import { ToolBatchStagingError } from "./tool-execution-errors.js";
import type { ToolBatchEnvironment } from "./tool-execution.js";

/**
 * Host capabilities backing the tool-batch environment and handoff-plan
 * helpers in this module: config cloning and freezing, context-engineering
 * helper construction, parallelism resolution, event and error publication,
 * and tool-result staging. Implemented by the runtime-core orchestration
 * layer.
 */
export interface RuntimeCoreRunnerSupportHost {
  cloneAgentConfigForRequest: (
    config: LoopState["activeConfig"]
  ) => LoopState["activeConfig"];
  createContextEngineeringHelpers: (
    messageHashes: HeadState["messageHashes"],
    messages: HeadState["messages"]
  ) => {
    helpers: HandoffContextPlan["sourceContext"]["helpers"];
  };
  createFrozenSnapshot: <T>(value: T) => T;
  defaultMaxParallelToolCalls: () => number;
  now: () => number;
  publishCustomEvent: (
    handle: RuntimeExecutionHandle,
    event: { data: unknown; name: string },
    loopState: LoopState
  ) => void;
  publishEvent: (
    handle: RuntimeExecutionHandle,
    event: Parameters<RuntimeExecutionHandle["publish"]>[0],
    loopState: LoopState
  ) => void;
  publishProjectedError: (
    handle: RuntimeExecutionHandle,
    error: Error,
    fatal: boolean,
    loopState: LoopState
  ) => void;
  resolveActiveMaxParallelToolCalls: (
    loopState: LoopState,
    defaultMaxParallelToolCalls: number
  ) => number;
  resolveDefaultHandoffContextBuilder: (mode: string) => HandoffContextBuilder;
  resolveTargetAgent: (targetAgent: string) => LoopState["activeConfig"];
  stageToolResultMessage: (
    runId: string,
    result: ToolBatchEnvironment["stageResult"] extends (
      result: infer TResult,
      orderIndex: number
    ) => Promise<unknown>
      ? TResult
      : never,
    orderIndex: number
  ) => Promise<string>;
  stageToolResultManifest: (
    runId: string,
    manifest: ContextManifest,
    taskId: string
  ) => Promise<void>;
}

/**
 * Assembles the {@link ToolBatchEnvironment} passed to `executeToolBatch`
 * for one iteration.
 *
 * The server-execution rate limiter is created lazily on the first iteration
 * and cached on the loop state so a single budget spans the whole turn (it
 * is intentionally not re-evaluated on agent handoff). Capability policy
 * metadata and context inputs are included so the invocation-time policy
 * check can run inside tool-call resolution (BB001–BB004), and sandbox
 * executor lookup strips the "sandbox:" endpoint-id prefix added by the
 * binding resolver so `AgentConfig.sandboxExecutors` stays keyed by raw
 * endpoint ids (AX004).
 */
export const createToolBatchEnvironment = (
  host: RuntimeCoreRunnerSupportHost,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  manifest: ContextManifest,
  iterationCount: number,
  runId: string
): ToolBatchEnvironment => {
  // Create the rate limiter once per turn (lazily on first iteration) and
  // cache it on loopState so the same budget applies across all iterations.
  // Intentional scoping: the limiter is fixed to the initiating agent's config
  // for the turn's lifetime and is not re-evaluated on agent handoff. See the
  // ServerExecutionConfig.rateLimit doc for multi-agent handoff semantics.
  const rateLimitConfig = loopState.activeConfig.serverExecution?.rateLimit;
  if (
    rateLimitConfig !== undefined &&
    loopState.serverExecutionRateLimiter === undefined
  ) {
    loopState.serverExecutionRateLimiter =
      createServerRateLimiter(rateLimitConfig);
  }

  // BB001–BB004: build capability metadata and expose policy context inputs
  // for the wired invocation-time policy check in resolveExecutableToolCall.
  const policyEngine = loopState.activeConfig.capabilityPolicyEngine;
  const policyCapabilityMetadata =
    policyEngine === undefined
      ? undefined
      : buildCapabilityMetadataFromTools(loopState.activeToolRegistry.list());
  const policyContextInputs =
    loopState.activeConfig.policyContextInputs ?? undefined;
  const baseDurableManifest = manifest;
  const stateUpdatesByOrder = new Map<number, ExtensionStateUpdate[]>();
  let resultStagingQueue: Promise<unknown> | undefined;
  const stageResultAfterBarrier = async (
    previousStage: Promise<unknown> | undefined,
    result: Parameters<ToolBatchEnvironment["stageResult"]>[0],
    orderIndex: number,
    updates: ExtensionStateUpdate[]
  ) => {
    if (previousStage !== undefined) {
      await previousStage;
    }
    if (updates.length > 0) {
      stateUpdatesByOrder.set(orderIndex, updates);
      const orderedUpdates = [...stateUpdatesByOrder.entries()]
        .toSorted(([left], [right]) => left - right)
        .flatMap(([, callUpdates]) => callUpdates);
      const durableManifest = updateContextManifest(
        baseDurableManifest,
        [],
        orderedUpdates,
        []
      );
      await host.stageToolResultManifest(
        runId,
        durableManifest,
        `around_tool_state_${orderIndex.toString()}`
      );
    }
    return await host.stageToolResultMessage(runId, result, orderIndex);
  };

  return {
    activeAgent: loopState.activeConfig.name,
    branchId: handle.request.branchId,
    capabilityPolicyEngine: policyEngine ?? undefined,
    deadline: loopState.deadline,
    extensions: loopState.activeConfig.extensions ?? [],
    iterationCount,
    manifest,
    maxParallelToolCalls: host.resolveActiveMaxParallelToolCalls(
      loopState,
      host.defaultMaxParallelToolCalls()
    ),
    now: () => host.now(),
    policyCapabilityMetadata,
    policyContextInputs,
    publishCustom: (event) => {
      host.publishCustomEvent(handle, event, loopState);
    },
    publishEvent: (event) => {
      host.publishEvent(handle, event, loopState);
    },
    reportSoftError: (error) => {
      host.publishProjectedError(handle, error, false, loopState);
    },
    resolveSandboxExecutor:
      loopState.activeConfig.sandboxExecutors === undefined
        ? undefined
        : (endpointId: string) => {
            // binding-resolver prefixes the id with TUVREN_SANDBOX_ENDPOINT_ID_PREFIX
            // ("sandbox:") — strip it so AgentConfig.sandboxExecutors is keyed
            // by the raw endpointId declared in metadata.sandbox.endpointId. (AX004)
            const rawId = endpointId.startsWith(
              TUVREN_SANDBOX_ENDPOINT_ID_PREFIX
            )
              ? endpointId.slice(TUVREN_SANDBOX_ENDPOINT_ID_PREFIX.length)
              : endpointId;
            return loopState.activeConfig.sandboxExecutors?.get(rawId);
          },
    runId,
    sanitizeToolResult: loopState.activeConfig.sanitizeToolResult,
    serverExecutionRateLimiter: loopState.serverExecutionRateLimiter,
    signal: handle.abortSignal,
    stageResult: async (result, orderIndex, updates = []) => {
      const stage = stageResultAfterBarrier(
        resultStagingQueue,
        result,
        orderIndex,
        updates
      );
      resultStagingQueue = stage;
      try {
        return await stage;
      } catch (error: unknown) {
        throw new ToolBatchStagingError(error);
      }
    },
    threadId: handle.request.threadId,
    toolRegistry: loopState.activeToolRegistry,
    turnId: handle.turnId,
  };
};

/**
 * Builds the {@link HandoffContextPlan} a runner receives from
 * `handoff.createContextPlan`.
 *
 * Defaults the mode to "preserve_trace", resolves a default context builder
 * when none is supplied, resolves the target agent config by name, and
 * packages a source context of cloned messages, manifest, and handoff
 * intent plus frozen source/target agent-config snapshots so the plan
 * cannot mutate live loop state.
 */
export const createRunnerHandoffContextPlan = (
  host: RuntimeCoreRunnerSupportHost,
  input: {
    builder?: HandoffContextBuilder;
    mode?: string;
    payload?: unknown;
    reason: string;
    targetAgent: string;
  },
  headState: HeadState,
  loopState: LoopState
): HandoffContextPlan => {
  const mode = input.mode ?? "preserve_trace";
  const builder =
    input.builder ?? host.resolveDefaultHandoffContextBuilder(mode);
  const helperBundle = host.createContextEngineeringHelpers(
    headState.messageHashes,
    headState.messages
  );
  const resolvedTargetAgent = host.resolveTargetAgent(input.targetAgent);

  return {
    builder,
    mode,
    reason: input.reason,
    sourceContext: {
      handoffIntent: {
        payload: structuredClone(input.payload),
        reason: input.reason,
        targetAgent: input.targetAgent,
      },
      helpers: projectContextEngineeringHelpersForRunner(helperBundle.helpers),
      manifest: structuredClone(headState.manifest),
      messages: structuredClone(projectMessagesForRunner(headState.messages)),
      sourceAgent: host.createFrozenSnapshot(
        host.cloneAgentConfigForRequest(loopState.activeConfig)
      ),
      targetAgent: host.createFrozenSnapshot(
        host.cloneAgentConfigForRequest(resolvedTargetAgent)
      ),
    },
    targetAgent: input.targetAgent,
  } satisfies HandoffContextPlan;
};

/**
 * Executes a runner against its execution context and asserts the shape of
 * its result, converting any thrown error (including a result-shape
 * violation) into a hard "fail" resolution instead of propagating the
 * exception into the iteration loop.
 */
export const executeRunner = async (
  runner: RuntimeRunner,
  context: RunnerExecutionContext,
  deadline?: LoopState["deadline"]
): Promise<
  | Awaited<ReturnType<RuntimeRunner["execute"]>>
  | { resolution: RuntimeResolution }
> => {
  try {
    const result = await awaitBeforeDeadline(runner.execute(context), deadline);
    if (deadline?.resolution !== undefined) {
      return { resolution: deadline.resolution };
    }
    assertRunnerExecutionResult(result, "runnerResult");
    return result;
  } catch (error: unknown) {
    return {
      resolution: {
        error: normalizeError(error),
        fatality: "hard",
        type: "fail",
      } satisfies RuntimeResolution,
    };
  }
};

/**
 * Formats the staging task id for a tool result; a thin alias over
 * {@link formatToolResultTaskId} for host wiring.
 */
export const formatToolResultTask = (
  orderIndex: number,
  callId: string
): string => formatToolResultTaskId(orderIndex, callId);
