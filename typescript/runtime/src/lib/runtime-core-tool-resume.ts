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

import { TuvrenRecoveryError, TuvrenRuntimeError } from "@tuvren/core";
import type { HashString } from "@tuvren/core";
import type {
  ContextManifest,
  RuntimeResolution,
} from "@tuvren/core/execution";
import type { ToolCallPart, TuvrenMessage } from "@tuvren/core/messages";

import { buildCapabilityMetadataFromTools } from "./capability-policy-engine.js";
import {
  createContextManifest,
  updateContextManifest,
} from "./context-manifest.js";
import { runAfterIterationHooks } from "./extension-runtime.js";
import type { ExtensionStateUpdate } from "./extension-runtime.js";
import type { InterruptedToolBatchDescriptor } from "./runtime-core-interrupted-metadata.js";
import type { HeadState, LoopState } from "./runtime-core-loop.js";
import type { InterruptedIterationRecoveryPlan } from "./runtime-core-recovery-plan.js";
import { createCancelledResolution } from "./runtime-core-recovery.js";
import type { LoopOutcome } from "./runtime-core-recovery.js";
import {
  composeResolutions,
  createApprovalRejectionResolution,
  createRejectedApprovalResponse,
  formatToolResultTaskId,
} from "./runtime-core-response.js";
import { createSandboxExecutorResolver } from "./runtime-core-runner-support.js";
import {
  completeIterationArtifacts,
  stageRunnerMessages,
} from "./runtime-core-runner.js";
import type { RuntimeCoreRunnerHost } from "./runtime-core-runner.js";
import { normalizeError } from "./runtime-core-shared.js";
import {
  finalizeToolBatchProjection,
  withCompletedToolResults,
} from "./runtime-core-tool-batch-finalization.js";
import type { RuntimeExecutionHandle } from "./runtime-execution-handle.js";
import type { PauseContext, ResumeContext } from "./runtime-execution-types.js";
import { ToolBatchStagingError } from "./tool-execution-errors.js";
import { createPendingToolCall } from "./tool-execution-helpers.js";
import {
  applySanitizeHookToPart,
  createRejectedToolResult,
} from "./tool-execution-staging.js";
import { resumeToolBatch } from "./tool-execution.js";
import type {
  StagedToolResult,
  ToolBatchEnvironment,
  ToolBatchOutcome,
} from "./tool-execution.js";

/**
 * Host capabilities needed to resume a paused tool batch: run tracking and
 * completion, head-state loading, artifact staging (messages, manifests,
 * runtime status, iteration trees), event and error publication,
 * fencing-token access, and checkpointed-pause resolution. Implemented by
 * the runtime-core orchestration layer.
 */
export interface RuntimeCoreToolResumeHost {
  beginIterationStep: (runId: string, stepId: string) => Promise<void>;
  completeIterationRun: (
    handle: RuntimeExecutionHandle,
    runId: string,
    resolution: RuntimeResolution,
    manifest: ContextManifest,
    iterationCount: number,
    loopState: LoopState,
    nextTreeHash: HashString | undefined
  ) => Promise<HashString | undefined>;
  createId: () => string;
  createIterationTree: (
    schemaId: string,
    baseTurnTreeHash: HashString,
    baseMessageHashes: HashString[],
    appendedMessageHashes: HashString[],
    manifestHash: HashString,
    runtimeStatusHash?: HashString,
    turnLineageHash?: HashString
  ) => Promise<HashString>;
  createTrackedRun: (
    handle: RuntimeExecutionHandle,
    runId: string,
    turnId: string,
    branchId: string,
    schemaId: string,
    startTurnNodeHash: HashString,
    steps: {
      deterministic: boolean;
      id: string;
      sideEffects: boolean;
    }[]
  ) => Promise<void>;
  failTrackedRunWithoutBranchAdvance: (
    handle: RuntimeExecutionHandle,
    runId: string,
    stableHeadTurnNodeHash: HashString
  ) => Promise<void>;
  loadHeadState: (branchId: string) => Promise<HeadState>;
  now: () => number;
  publishCustomEvent: (
    handle: RuntimeExecutionHandle,
    event: { data: unknown; name: string },
    loopState: LoopState
  ) => void;
  publishEvent: (
    handle: RuntimeExecutionHandle,
    event: {
      messageId?: HashString;
      timestamp: number;
      type: string;
    },
    loopState: LoopState
  ) => void;
  publishProjectedError: (
    handle: RuntimeExecutionHandle,
    error: Error,
    fatal: boolean,
    loopState: LoopState
  ) => void;
  resolveActiveMaxParallelToolCalls: (loopState: LoopState) => number;
  resolveCheckpointedPausedRun: (
    runId: string,
    turnId: string,
    resolution: RuntimeResolution
  ) => Promise<void>;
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

/** Keeps durable Turn boundaries attached to their messages after projection. */
const remapTurnBoundaries = (
  sourceHashes: HashString[],
  sourceBoundaries: number[],
  targetHashes: HashString[]
): number[] => {
  const targetOffsets: number[] = [];

  for (const boundary of sourceBoundaries) {
    const boundaryHash = sourceHashes[boundary];
    if (boundaryHash === undefined) {
      continue;
    }

    let occurrence = 0;
    for (let index = 0; index <= boundary; index += 1) {
      if (sourceHashes[index] === boundaryHash) {
        occurrence += 1;
      }
    }

    let matchingOccurrence = 0;
    for (const [index, hash] of targetHashes.entries()) {
      if (hash !== boundaryHash) {
        continue;
      }
      matchingOccurrence += 1;
      if (matchingOccurrence === occurrence) {
        targetOffsets.push(index);
        break;
      }
    }
  }

  return targetOffsets;
};

interface AdmittedResult extends StagedToolResult {
  orderIndex: number;
  updates: ExtensionStateUpdate[];
}

/**
 * Assembles the tool-batch environment for the resume path. Mirrors the
 * iteration-time environment but stages each result as a tool-role message
 * keyed by {@link formatToolResultTaskId}, and includes the capability
 * policy engine and context so resume-path invocation checks can
 * re-evaluate policy (BB005, see inline note).
 */
const createToolBatchEnvironment = (
  host: RuntimeCoreToolResumeHost,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  manifest: ContextManifest,
  pauseContext: PauseContext,
  runId: string,
  admitted?: AdmittedResult[]
): ToolBatchEnvironment => {
  // BB005: include capability policy engine and context so the resume-path
  // invocation check in resolveResumeDecision can re-evaluate policy when
  // context may have changed between the initial pause and the resumed approval.
  const policyEngine = loopState.activeConfig.capabilityPolicyEngine;
  const policyCapabilityMetadata =
    policyEngine === undefined
      ? undefined
      : buildCapabilityMetadataFromTools(loopState.activeToolRegistry.list());
  const policyContextInputs =
    loopState.activeConfig.policyContextInputs ?? undefined;
  const stateUpdatesByOrder = new Map<number, ExtensionStateUpdate[]>();
  let resultStagingQueue: Promise<unknown> = Promise.resolve();

  return {
    activeAgent: loopState.activeConfig.name,
    branchId: handle.request.branchId,
    capabilityPolicyEngine: policyEngine ?? undefined,
    deadline: loopState.deadline,
    extensions: loopState.activeConfig.extensions ?? [],
    iterationCount: pauseContext.pausedIteration.iterationCount,
    manifest,
    maxParallelToolCalls: host.resolveActiveMaxParallelToolCalls(loopState),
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
    resolveSandboxExecutor: createSandboxExecutorResolver(
      loopState.activeConfig.sandboxExecutors
    ),
    runId,
    sanitizeToolResult: loopState.activeConfig.sanitizeToolResult,
    serverExecutionRateLimiter: loopState.serverExecutionRateLimiter,
    signal: handle.abortSignal,
    stageResult: async (result, orderIndex, updates = []) => {
      const previousStage = resultStagingQueue;
      const stage = (async () => {
        await previousStage;
        if (updates.length > 0) {
          stateUpdatesByOrder.set(orderIndex, updates);
          const orderedUpdates = [...stateUpdatesByOrder.entries()]
            .toSorted(([left], [right]) => left - right)
            .flatMap(([, callUpdates]) => callUpdates);
          const durableManifest = updateContextManifest(
            manifest,
            [],
            orderedUpdates,
            []
          );
          await host.stageManifest(
            runId,
            durableManifest,
            { handle, loopState },
            `around_tool_state_${orderIndex.toString()}`
          );
        }
        const hash = await host.stageMessage(
          runId,
          {
            parts: [result],
            role: "tool",
          },
          formatToolResultTaskId(orderIndex, result.callId)
        );
        admitted?.push({ hash, result, orderIndex, updates });
        return hash;
      })();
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

const readPausedBatch = (
  head: HeadState,
  { pausedIteration }: PauseContext
) => {
  const batch = head.turnLineage?.interruptedToolBatch;
  const hash = batch?.assistantMessageHash;
  const assistant =
    hash === undefined
      ? undefined
      : head.messages[head.messageHashes.lastIndexOf(hash)];
  if (batch?.executable !== true || assistant?.role !== "assistant") {
    throw new TuvrenRecoveryError("missing assistant for an open tool batch", {
      code: "runtime_recovery_interrupted_iteration_unreadable",
    });
  }
  if (pausedIteration.toolExecutionMode !== "sequential") {
    return { batch, remaining: undefined };
  }
  const completed = new Set(
    pausedIteration.toolResults.map((result) => result.callId)
  );
  const remaining = assistant.parts.filter(
    (part): part is ToolCallPart =>
      part.type === "tool_call" && !completed.has(part.callId)
  );
  return { batch, remaining };
};

interface ResumedBatch extends ToolBatchOutcome {
  stagingFailure?: ToolBatchStagingError;
}

const admittedBeforeFailure = (
  error: unknown,
  admitted: AdmittedResult[],
  signal: AbortSignal
): ResumedBatch | undefined => {
  if (
    !(error instanceof ToolBatchStagingError) ||
    admitted.length === 0 ||
    signal.aborted
  ) {
    return undefined;
  }
  admitted.sort((left, right) => left.orderIndex - right.orderIndex);
  return {
    stagingFailure: error,
    resultHashes: admitted.map(({ hash }) => hash),
    results: admitted.map(({ result }) => result),
    updates: admitted.flatMap(({ updates }) => updates),
  };
};

const resumedBatchResolution = (
  { approval, stagingFailure }: ResumedBatch,
  mode: PauseContext["pausedIteration"]["toolExecutionMode"],
  results: ToolBatchOutcome["results"]
): RuntimeResolution => {
  if (stagingFailure !== undefined) {
    return { type: "fail", fatality: "hard", error: stagingFailure };
  }
  if (approval === undefined) {
    return { type: "continue_iteration" };
  }
  const pause: RuntimeResolution = {
    approval,
    reason: "approval_required",
    type: "pause",
  };
  return mode === "sequential"
    ? withCompletedToolResults(pause, results)
    : pause;
};

/**
 * Resumes a paused tool batch with the caller-supplied approval response and
 * commits the resulting iteration artifacts.
 *
 * A fresh tracked run is created against the reloaded branch head, the
 * paused batch is resumed via `resumeToolBatch`, and the resulting tool-role
 * messages, manifest, optional paused runtime status, and iteration tree are
 * staged and committed. The after-iteration hooks then run against the
 * latest head state and may compose a stronger resolution.
 *
 * When the resumed batch (or a hook) requires another approval, the returned
 * outcome carries a refreshed {@link PauseContext} anchored to the committed
 * pause checkpoint, with the new tool results appended to the paused
 * iteration's results; a pause resolution without a committed checkpoint is
 * a hard `missing_pause_checkpoint` error. Terminal non-continue resolutions
 * resolve the checkpointed paused run, surfacing soft failures as non-fatal
 * projected errors. A later staging failure checkpoints already admitted
 * results before closing the run as failed.
 */
export const resumePausedToolExecution = async (
  host: RuntimeCoreToolResumeHost,
  handle: RuntimeExecutionHandle,
  schemaId: string,
  loopState: LoopState,
  resumeContext: ResumeContext
): Promise<LoopOutcome> => {
  const { pausedIteration } = resumeContext.pauseContext;

  loopState.enteredIterationLoop = true;
  const headState = await host.loadHeadState(handle.request.branchId);
  const { batch: interruptedToolBatch, remaining } = readPausedBatch(
    headState,
    resumeContext.pauseContext
  );
  const pendingDecisions = new Map(pausedIteration.pendingDecisions);
  const runId = host.createId();

  await host.createTrackedRun(
    handle,
    runId,
    handle.turnId,
    handle.request.branchId,
    schemaId,
    headState.branchHeadHash,
    [
      {
        deterministic: false,
        id: "iterate",
        sideEffects: true,
      },
    ]
  );
  await host.beginIterationStep(runId, "iterate");
  await host.stageTurnLineage(
    runId,
    handle.turnId,
    "interrupted_tool_batch_resume",
    interruptedToolBatch
  );

  let toolBatch: ResumedBatch | undefined;
  const admitted: AdmittedResult[] = [];

  try {
    toolBatch = await resumeToolBatch(
      resumeContext.pauseContext.approval,
      resumeContext.approval,
      createToolBatchEnvironment(
        host,
        handle,
        loopState,
        headState.manifest,
        resumeContext.pauseContext,
        runId,
        admitted
      ),
      pausedIteration.toolExecutionMode,
      remaining,
      pendingDecisions
    );
  } catch (error: unknown) {
    toolBatch = admittedBeforeFailure(error, admitted, handle.abortSignal);
    if (toolBatch === undefined) {
      await host.failTrackedRunWithoutBranchAdvance(
        handle,
        runId,
        headState.branchHeadHash
      );
      return {
        resolution: {
          error: normalizeError(error),
          fatality: "hard",
          type: "fail",
        },
      };
    }
  }
  const resumedMessages = toolBatch.results.map((result) => ({
    parts: [result],
    role: "tool",
  })) satisfies TuvrenMessage[];
  const finalizedProjection = finalizeToolBatchProjection(
    headState,
    interruptedToolBatch.assistantMessageHash,
    toolBatch.resultHashes,
    resumedMessages,
    [...pausedIteration.toolResults, ...toolBatch.results]
  );
  const finalizedHeadState = finalizedProjection.headState;
  const manifest = updateContextManifest(
    createContextManifest(
      finalizedHeadState.messages,
      headState.manifest.extensions,
      remapTurnBoundaries(
        headState.messageHashes,
        headState.manifest.turnBoundaries,
        finalizedHeadState.messageHashes
      )
    ),
    [],
    toolBatch.updates,
    []
  );
  const manifestHash = await host.stageManifest(runId, manifest, {
    handle,
    loopState,
  });

  let resolution =
    loopState.deadline?.resolution ??
    resumedBatchResolution(
      toolBatch,
      pausedIteration.toolExecutionMode,
      finalizedProjection.toolResults
    );
  const runtimeStatusHash =
    resolution.type === "pause"
      ? await host.stageRuntimeStatus(
          runId,
          {
            activeAgent: loopState.activeConfig.name,
            pauseReason: resolution.reason,
            state: "paused",
          },
          "runtime_status_paused"
        )
      : undefined;
  const turnLineageHash = await host.stageTurnLineage(
    runId,
    handle.turnId,
    "turn_lineage_resume_checkpoint",
    toolBatch.approval === undefined ? undefined : interruptedToolBatch
  );
  const nextTreeHash = await host.createIterationTree(
    schemaId,
    headState.turnNode.turnTreeHash,
    finalizedHeadState.messageHashes,
    [],
    manifestHash,
    runtimeStatusHash,
    turnLineageHash
  );

  const turnNodeHash = await host.completeIterationRun(
    handle,
    runId,
    resolution,
    manifest,
    pausedIteration.iterationCount,
    loopState,
    nextTreeHash
  );

  handle.updateStatus({
    activeAgent: loopState.activeConfig.name,
    iterationCount: pausedIteration.iterationCount,
    manifest,
  });

  const latestHeadState = await host.loadHeadState(handle.request.branchId);
  const checkpointedPause = resolution.type === "pause";
  const afterIteration = await runAfterIterationHooks({
    deadline: loopState.deadline,
    emit: (event) => {
      host.publishCustomEvent(handle, event, loopState);
    },
    extensions: loopState.activeConfig.extensions ?? [],
    iterationCount: pausedIteration.iterationCount,
    manifest: latestHeadState.manifest,
    messages: finalizedHeadState.messages,
    resolution,
    response: pausedIteration.response,
    runId,
    toolResults: finalizedProjection.toolResults,
    turnId: handle.turnId,
  });
  resolution = composeResolutions(resolution, afterIteration.resolution);
  if (resolution.type === "pause") {
    resolution = createCancelledResolution(handle) ?? resolution;
  }
  loopState.carriedStateUpdates.push(...afterIteration.updates);
  handle.updateStatus({
    manifest: latestHeadState.manifest,
  });

  if (resolution.type === "pause") {
    if (turnNodeHash === undefined) {
      throw new TuvrenRuntimeError(
        "paused approval resumes must commit a durable pause checkpoint",
        {
          code: "missing_pause_checkpoint",
        }
      );
    }

    return {
      pauseContext: {
        activeConfig: loopState.activeConfig,
        activeRunnerId: loopState.activeRunnerId,
        activeToolRegistry: loopState.activeToolRegistry,
        approval: resolution.approval,
        carriedStateUpdates: [...loopState.carriedStateUpdates],
        clientEndpointBoundary: loopState.clientEndpointBoundary,
        pauseReason: resolution.reason,
        pausedIteration: {
          iterationCount: pausedIteration.iterationCount,
          pendingDecisions,
          response: pausedIteration.response,
          toolExecutionMode: pausedIteration.toolExecutionMode,
          toolResults: finalizedProjection.toolResults,
        },
        pausedRunId: runId,
        pausedTurnNodeHash: turnNodeHash,
      },
      resolution,
    };
  }

  if (resolution.type !== "continue_iteration") {
    if (
      !checkpointedPause &&
      (toolBatch.stagingFailure !== undefined ||
        loopState.deadline?.resolution !== undefined)
    ) {
      return { resolution };
    }
    await host.resolveCheckpointedPausedRun(runId, handle.turnId, resolution);

    if (resolution.type === "fail" && resolution.fatality === "soft") {
      host.publishProjectedError(handle, resolution.error, false, loopState);
    }
  }

  return {
    resolution,
  };
};

const beginPausedCancellation = async (
  host: RuntimeCoreToolResumeHost,
  handle: RuntimeExecutionHandle
) => {
  const headState = await host.loadHeadState(handle.request.branchId);
  const runId = host.createId();
  await host.createTrackedRun(
    handle,
    runId,
    handle.turnId,
    handle.request.branchId,
    handle.schemaId,
    headState.branchHeadHash,
    [{ deterministic: false, id: "iterate", sideEffects: true }]
  );
  await host.beginIterationStep(runId, "iterate");
  return { headState, runId };
};

export const checkpointRecoveredPausedCancellation = async (
  host: RuntimeCoreToolResumeHost,
  runnerHost: RuntimeCoreRunnerHost,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  plan: InterruptedIterationRecoveryPlan
): Promise<void> => {
  const { headState, runId } = await beginPausedCancellation(host, handle);
  const { iterationCount } = handle.status();
  const hook = loopState.activeConfig.sanitizeToolResult;
  const rejections = plan.missingToolCalls.map((call): TuvrenMessage => {
    const result = createRejectedToolResult(
      createPendingToolCall(call, call.input),
      {
        type: "reject",
        callId: call.callId,
      }
    );
    return {
      role: "tool",
      parts: [
        hook === undefined
          ? result
          : applySanitizeHookToPart(hook, result, undefined),
      ],
    };
  });
  const hashes = await stageRunnerMessages(
    runnerHost,
    runId,
    rejections,
    iterationCount
  );
  const manifest = updateContextManifest(
    createContextManifest(
      [...headState.messages, ...plan.stagedMessages],
      headState.manifest.extensions
    ),
    rejections,
    loopState.carriedStateUpdates,
    []
  );
  await completeIterationArtifacts(
    runnerHost,
    handle,
    handle.schemaId,
    loopState,
    headState,
    iterationCount,
    runId,
    createApprovalRejectionResolution(),
    manifest,
    [...plan.stagedMessageHashes, ...hashes]
  );
  handle.updateStatus({ manifest });
};

/**
 * Finalizes a paused tool batch whose approval is being rejected wholesale
 * (for example when the pause is cancelled instead of resumed).
 *
 * The paused batch is resumed with a synthesized approval response that
 * rejects every pending call so each records a rejection result, and the
 * rejection results, manifest, and iteration tree are committed under a
 * fresh tracked run. The outcome always carries the shared
 * approval-rejection resolution (end_turn with reason "approval_rejected").
 */
export const finalizeRejectedPausedToolCancellation = async (
  host: RuntimeCoreToolResumeHost,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  pauseContext: PauseContext
): Promise<LoopOutcome> => {
  const { pausedIteration } = pauseContext;

  loopState.enteredIterationLoop = true;
  const { headState, runId } = await beginPausedCancellation(host, handle);

  let toolBatch: ToolBatchOutcome;

  try {
    toolBatch = await resumeToolBatch(
      pauseContext.approval,
      createRejectedApprovalResponse(pauseContext.approval),
      createToolBatchEnvironment(
        host,
        handle,
        loopState,
        headState.manifest,
        pauseContext,
        runId
      ),
      pausedIteration.toolExecutionMode
    );
  } catch (resumeError: unknown) {
    await host.failTrackedRunWithoutBranchAdvance(
      handle,
      runId,
      headState.branchHeadHash
    );
    return {
      resolution: {
        error: normalizeError(resumeError),
        fatality: "hard",
        type: "fail",
      },
    };
  }

  const resumedMessages = toolBatch.results.map((result) => ({
    parts: [result],
    role: "tool",
  })) satisfies TuvrenMessage[];
  const rejectionUpdates = [
    ...loopState.carriedStateUpdates,
    ...toolBatch.updates,
  ];
  const manifest = updateContextManifest(
    headState.manifest,
    resumedMessages,
    rejectionUpdates,
    []
  );
  const manifestHash = await host.stageManifest(runId, manifest, {
    handle,
    loopState,
  });
  const turnLineageHash = await host.stageTurnLineage(
    runId,
    handle.turnId,
    "turn_lineage_approval_rejection"
  );
  const nextTreeHash = await host.createIterationTree(
    handle.schemaId,
    headState.turnNode.turnTreeHash,
    headState.messageHashes,
    toolBatch.resultHashes,
    manifestHash,
    undefined,
    turnLineageHash
  );

  await host.completeIterationRun(
    handle,
    runId,
    createApprovalRejectionResolution(),
    manifest,
    pausedIteration.iterationCount,
    loopState,
    nextTreeHash
  );
  handle.updateStatus({
    activeAgent: loopState.activeConfig.name,
    iterationCount: pausedIteration.iterationCount,
    manifest,
  });

  return {
    resolution: createApprovalRejectionResolution(),
  };
};
