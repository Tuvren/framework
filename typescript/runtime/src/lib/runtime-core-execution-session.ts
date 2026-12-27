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

import type { HashString } from "@tuvren/core";
import type {
  ContextManifest,
  RuntimeResolution,
} from "@tuvren/core/execution";
import type { ApprovalResponse } from "@tuvren/core/tools";

import type { TurnDeadline } from "./runtime-core-bounds.js";
import type { PositionedRecovery as ExpiredExecutionRecovery } from "./runtime-core-expired-recovery.js";
import { cloneAgentConfigForRequest } from "./runtime-core-facade-utils.js";
import type { LoopState } from "./runtime-core-loop.js";
import type { InterruptedIterationRecoveryPlan } from "./runtime-core-recovery-plan.js";
import type { LoopOutcome } from "./runtime-core-recovery.js";
import {
  createApprovalRejectionResolution,
  createStaleRecoveryContendedError,
} from "./runtime-core-response.js";
import { RuntimeExecutionHandle } from "./runtime-execution-handle.js";
import type { RuntimeExecutionHandleRuntime } from "./runtime-execution-handle.js";
import type {
  ExecutionSessionRequest,
  PauseContext,
} from "./runtime-execution-types.js";

interface ResumedStart {
  completed: boolean;
  pendingStateObservability?: {
    iterationCount: number;
    manifest?: ContextManifest;
    turnNodeHash: HashString;
  };
}

/**
 * Runtime-core operations {@link startRuntimeExecutionSession} sequences.
 *
 * Each member is one already-bound phase of the session (recovery, turn
 * creation, resume/fresh preludes, the iteration loop, completion, failure
 * handling), so the start function owns only the ordering and branching
 * between them.
 */
interface RuntimeExecutionStartDependencies {
  armWallClockBound: (handle: RuntimeExecutionHandle) => TurnDeadline;
  disarmWallClockBound: (handle: RuntimeExecutionHandle) => void;
  checkpointRecoveredPausedCancellation: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    plan: InterruptedIterationRecoveryPlan
  ) => Promise<void>;
  completeExecution: (
    handle: RuntimeExecutionHandle,
    resolution: RuntimeResolution,
    partial: boolean,
    loopState: LoopState,
    enteredIterationLoop: boolean
  ) => Promise<void>;
  completeRecoveredTerminalExecution: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    recoveredExecution: ExpiredExecutionRecovery
  ) => Promise<void>;
  createExecutionLoopState: (
    handle: RuntimeExecutionHandle,
    recoveredExecution?: ExpiredExecutionRecovery
  ) => LoopState;
  createExecutionTurnIfNeeded: (
    handle: RuntimeExecutionHandle,
    branchHeadHash: HashString,
    reuseRecoveredTurn: boolean
  ) => Promise<void>;
  emitRecoveryFailed: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    error: unknown
  ) => void;
  emitRecoveryResumed: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    recoveredExecution: ExpiredExecutionRecovery
  ) => void;
  emitStateObservability: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    turnNodeHash: HashString,
    iterationCount: number,
    manifest?: ContextManifest
  ) => void;
  finishResumedExecutionStart: (
    handle: RuntimeExecutionHandle,
    schemaId: string,
    loopState: LoopState
  ) => Promise<boolean>;
  handleExecutionFailure: (
    handle: RuntimeExecutionHandle,
    error: unknown
  ) => Promise<void>;
  prepareFreshExecutionStart: (
    handle: RuntimeExecutionHandle,
    schemaId: string,
    loopState: LoopState,
    recoveredExecutionMode: ExpiredExecutionRecovery["mode"],
    recoveredIterationCount?: number,
    needsInputReincorporation?: boolean
  ) => Promise<boolean>;
  prepareResumedExecutionStartPrelude: (
    handle: RuntimeExecutionHandle,
    schemaId: string,
    loopState: LoopState
  ) => Promise<ResumedStart | undefined>;
  publishApprovalResolved: (
    handle: RuntimeExecutionHandle,
    response: ApprovalResponse | undefined,
    loopState: LoopState
  ) => void;
  publishPauseOutcome: (
    handle: RuntimeExecutionHandle,
    pauseContext: PauseContext | undefined,
    loopState: LoopState
  ) => boolean;
  publishTurnStart: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState
  ) => void;
  recoverExpiredExecutionBranchIfNeeded: (
    branchId: string,
    signal: ExecutionSessionRequest["signal"]
  ) => Promise<ExpiredExecutionRecovery | undefined>;
  resolveExecutionBranchHead: (
    handle: RuntimeExecutionHandle
  ) => Promise<HashString>;
  resolveExecutionSchemaId: (
    request: ExecutionSessionRequest
  ) => Promise<string>;
  runExecutionLoop: (
    handle: RuntimeExecutionHandle,
    schemaId: string,
    loopState: LoopState
  ) => Promise<LoopOutcome>;
  stopRunLeaseLoop: (handle: RuntimeExecutionHandle) => void;
}

/**
 * Create the {@link RuntimeExecutionHandle} for a fresh execution request.
 *
 * The request is defensively normalized before it reaches the handle: the
 * agent config is cloned for the request, the caller-supplied tools are
 * replaced with a frozen snapshot, and the input signal is normalized. The
 * handle receives a newly generated turn id and the request's schema id (or
 * the default agent schema id when the request names none).
 */
export const createRuntimeExecutionHandle = (
  owner: RuntimeExecutionHandleRuntime,
  request: ExecutionSessionRequest,
  createId: () => string,
  defaultAgentSchemaId: string,
  createFrozenSnapshot: <T>(value: T) => T,
  normalizeInputSignal: (
    signal: ExecutionSessionRequest["signal"],
    label: string
  ) => ExecutionSessionRequest["signal"]
): RuntimeExecutionHandle => {
  const normalizedSignal = normalizeInputSignal(
    request.signal,
    "request.signal"
  );

  return new RuntimeExecutionHandle(
    owner,
    {
      ...request,
      config: cloneAgentConfigForRequest(request.config),
      signal: normalizedSignal,
      tools:
        request.tools === undefined
          ? undefined
          : createFrozenSnapshot(request.tools),
    },
    createId(),
    request.schemaId ?? defaultAgentSchemaId
  );
};

/**
 * Create the {@link RuntimeExecutionHandle} that resumes a paused execution
 * with an approval response.
 *
 * The new handle keeps the previous handle's turn id, schema id, iteration
 * count, and manifest, but adopts the paused agent config and runner id from
 * the pause context and carries a `resumedFrom` record (approval response,
 * pause context, paused run id, paused turn node hash). Runner caches and
 * the steering queue are transferred from the previous handle, resumed
 * cancellation is primed, and the status is reset to the `running` phase.
 */
export const createRuntimeResumedExecutionHandle = (
  owner: RuntimeExecutionHandleRuntime,
  previousHandle: RuntimeExecutionHandle,
  pauseContext: PauseContext,
  response: ApprovalResponse
): RuntimeExecutionHandle => {
  const handle = new RuntimeExecutionHandle(
    owner,
    {
      ...previousHandle.request,
      config: cloneAgentConfigForRequest(pauseContext.activeConfig),
      runnerId: pauseContext.activeRunnerId,
    },
    previousHandle.turnId,
    previousHandle.schemaId,
    {
      approval: response,
      pauseContext,
      pausedRunId: pauseContext.pausedRunId,
      pausedTurnNodeHash: pauseContext.pausedTurnNodeHash,
    }
  );
  handle.reuseRunnerCache(previousHandle);
  previousHandle.moveSteeringQueueTo(handle);
  handle.primeResumedCancellation(pauseContext);
  handle.replaceStatus({
    activeAgent: pauseContext.activeConfig.name,
    iterationCount: previousHandle.status().iterationCount,
    manifest: previousHandle.status().manifest,
    phase: "running",
  });
  return handle;
};

interface RuntimeExecutionStartContext {
  loopState: LoopState;
  recoveredExecution: ExpiredExecutionRecovery | undefined;
  schemaId: string;
}

const shouldSkipRuntimeExecutionStart = async (
  handle: RuntimeExecutionHandle
): Promise<boolean> => {
  const pendingPausedCancellation = handle.getPendingPausedCancellation();

  if (pendingPausedCancellation !== undefined) {
    await pendingPausedCancellation;
    return true;
  }

  if (handle.status().phase !== "running") {
    return true;
  }

  return handle.resumedFrom === undefined && handle.abortSignal.aborted;
};

const recoverExpiredExecution = async (
  dependencies: RuntimeExecutionStartDependencies,
  handle: RuntimeExecutionHandle
): Promise<ExpiredExecutionRecovery | undefined> => {
  let recoveredExecution: ExpiredExecutionRecovery | undefined;

  try {
    recoveredExecution =
      await dependencies.recoverExpiredExecutionBranchIfNeeded(
        handle.request.branchId,
        handle.request.signal
      );
  } catch (error: unknown) {
    dependencies.emitRecoveryFailed(
      handle,
      dependencies.createExecutionLoopState(handle),
      error
    );
    throw error;
  }

  if (recoveredExecution?.recoveryContended !== true) {
    return recoveredExecution;
  }

  const error = createStaleRecoveryContendedError();
  dependencies.emitRecoveryFailed(
    handle,
    dependencies.createExecutionLoopState(handle, recoveredExecution),
    error
  );
  throw error;
};

const prepareRuntimeExecutionStartContext = async (
  dependencies: RuntimeExecutionStartDependencies,
  handle: RuntimeExecutionHandle
): Promise<RuntimeExecutionStartContext> => {
  const schemaId = await dependencies.resolveExecutionSchemaId(handle.request);
  handle.setSchemaId(schemaId);
  const initialBranchHeadHash =
    await dependencies.resolveExecutionBranchHead(handle);
  const recoveredExecution = await recoverExpiredExecution(
    dependencies,
    handle
  );

  if (recoveredExecution?.turnId !== undefined) {
    handle.setTurnId(recoveredExecution.turnId);
  }

  const branchHeadHash =
    recoveredExecution?.recoveredHeadHash ??
    (recoveredExecution?.preempted === true
      ? await dependencies.resolveExecutionBranchHead(handle)
      : initialBranchHeadHash);
  await dependencies.createExecutionTurnIfNeeded(
    handle,
    branchHeadHash,
    recoveredExecution?.turnId !== undefined
  );
  const loopState = dependencies.createExecutionLoopState(
    handle,
    recoveredExecution
  );

  loopState.knownHeadHash =
    handle.resumedFrom?.pausedTurnNodeHash ?? branchHeadHash;

  if (recoveredExecution?.preempted === true) {
    loopState.pendingInputMetadata = recoveredExecution.pendingInputMetadata;
    dependencies.emitRecoveryResumed(handle, loopState, recoveredExecution);
  }

  return { loopState, recoveredExecution, schemaId };
};

const publishResumedStart = (
  dependencies: RuntimeExecutionStartDependencies,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  resumedStart: ResumedStart
): void => {
  dependencies.publishApprovalResolved(
    handle,
    handle.resumedFrom?.approval,
    loopState
  );
  const { pendingStateObservability } = resumedStart;
  if (pendingStateObservability !== undefined) {
    dependencies.emitStateObservability(
      handle,
      loopState,
      pendingStateObservability.turnNodeHash,
      pendingStateObservability.iterationCount,
      pendingStateObservability.manifest
    );
  }
  loopState.deadline = dependencies.armWallClockBound(handle);
};

const completeRuntimeExecutionPrelude = async (
  dependencies: RuntimeExecutionStartDependencies,
  handle: RuntimeExecutionHandle,
  context: RuntimeExecutionStartContext
): Promise<boolean> => {
  const { loopState, recoveredExecution, schemaId } = context;
  const resumedStart = await dependencies.prepareResumedExecutionStartPrelude(
    handle,
    schemaId,
    loopState
  );

  if (resumedStart?.completed === true) {
    return true;
  }

  dependencies.publishTurnStart(handle, loopState);

  if (resumedStart !== undefined) {
    publishResumedStart(dependencies, handle, loopState, resumedStart);
    return await dependencies.finishResumedExecutionStart(
      handle,
      schemaId,
      loopState
    );
  }

  const plan = recoveredExecution?.interruptedIterationPlan;
  if (
    plan?.disposition === "cancel_paused_batch" ||
    plan?.disposition === "finish_paused_cancellation"
  ) {
    handle.updateStatus({
      activeAgent: loopState.activeConfig.name,
      iterationCount: recoveredExecution?.iterationCount ?? 1,
    });
    // A stale finalize_turn_status run means the previous owner already ran afterTurn.
    const needsCleanup = plan.disposition === "cancel_paused_batch";
    if (needsCleanup && plan.assistantMessage !== undefined) {
      await dependencies.checkpointRecoveredPausedCancellation(
        handle,
        loopState,
        plan
      );
    }
    dependencies.disarmWallClockBound(handle);
    await dependencies.completeExecution(
      handle,
      createApprovalRejectionResolution(),
      false,
      loopState,
      needsCleanup
    );
    return true;
  }

  if (recoveredExecution?.mode === "complete_terminal_status") {
    await dependencies.completeRecoveredTerminalExecution(
      handle,
      loopState,
      recoveredExecution
    );
    return true;
  }

  return await dependencies.prepareFreshExecutionStart(
    handle,
    schemaId,
    loopState,
    recoveredExecution?.mode,
    recoveredExecution?.iterationCount,
    recoveredExecution?.needsInputReincorporation ?? false
  );
};

const completeRuntimeExecutionLoop = async (
  dependencies: RuntimeExecutionStartDependencies,
  handle: RuntimeExecutionHandle,
  context: RuntimeExecutionStartContext
): Promise<void> => {
  const { loopState, schemaId } = context;
  const outcome = await dependencies.runExecutionLoop(
    handle,
    schemaId,
    loopState
  );

  if (
    dependencies.publishPauseOutcome(handle, outcome.pauseContext, loopState)
  ) {
    return;
  }

  await dependencies.completeExecution(
    handle,
    outcome.resolution,
    outcome.partial ?? false,
    loopState,
    loopState.enteredIterationLoop
  );
};

/**
 * Drive a runtime execution session from start to terminal outcome.
 *
 * Linear phases: honor a pending paused-cancellation or an already-settled or
 * pre-aborted handle; resolve the schema id and branch head; recover an
 * expired execution on the branch (emitting `recovery failed` and rethrowing
 * on error or on contended recovery, adopting the recovered turn id and
 * re-resolving the branch head after preemption); create the kernel turn when
 * needed; run the resumed or fresh prelude (either of which may complete the
 * session early, including recovered terminal-status completion); publish
 * `turn.start`, the resolved approval, and any deferred state observability;
 * then run the iteration loop and either publish a pause outcome or complete
 * the execution with the loop's resolution.
 *
 * Any error thrown by these phases is routed to
 * `dependencies.handleExecutionFailure`, and the run-lease loop is stopped
 * and the handle finished unconditionally in the `finally` block, so the
 * returned promise never rejects.
 */
export const startRuntimeExecutionSession = async (
  dependencies: RuntimeExecutionStartDependencies,
  handle: RuntimeExecutionHandle
): Promise<void> => {
  try {
    const deadline =
      handle.resumedFrom === undefined && !handle.abortSignal.aborted
        ? dependencies.armWallClockBound(handle)
        : undefined;
    if (await shouldSkipRuntimeExecutionStart(handle)) {
      return;
    }

    const context = await prepareRuntimeExecutionStartContext(
      dependencies,
      handle
    );

    context.loopState.deadline = deadline;
    if (await completeRuntimeExecutionPrelude(dependencies, handle, context)) {
      return;
    }

    await completeRuntimeExecutionLoop(dependencies, handle, context);
  } catch (error: unknown) {
    dependencies.disarmWallClockBound(handle);
    await dependencies.handleExecutionFailure(handle, error);
  } finally {
    dependencies.disarmWallClockBound(handle);
    dependencies.stopRunLeaseLoop(handle);
    handle.finish();
  }
};
