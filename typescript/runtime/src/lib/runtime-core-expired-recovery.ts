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
import type { EpochMs, HashString } from "@tuvren/core";
import type { InputSignal } from "@tuvren/core/execution";
import type { TuvrenMessage } from "@tuvren/core/messages";
import { decodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import type {
  RunRecord,
  RuntimeKernel,
  RuntimeKernelRunLiveness,
} from "@tuvren/kernel-protocol";

import type { PayloadCodecBinding } from "./payload-codec-seam.js";
import { readMessage } from "./runtime-core-head-state.js";
import type {
  HeadState,
  LoopState,
  RuntimeCoreLoopHost,
} from "./runtime-core-loop.js";
import {
  createInterruptedIterationUnreadableError,
  deriveInterruptedIterationRecoveryPlan,
} from "./runtime-core-recovery-plan.js";
import {
  classifyRecoveredExecutionMode,
  classifyRecoveredTurnSignalState,
  classifyStaleRecoveryRace,
  doesSignalMatchRecoveredTurn,
} from "./runtime-core-recovery.js";
import type {
  DurableRuntimeStatus,
  ExpiredExecutionRecovery,
} from "./runtime-core-recovery.js";
import { toOrderedHashArray } from "./runtime-core-response.js";
import { isRecord } from "./runtime-core-shared.js";
import type { RuntimeExecutionHandle } from "./runtime-execution-handle.js";

export interface PositionedRecovery extends ExpiredExecutionRecovery {
  pendingInputMetadata?: PendingInputMetadata;
  recoveredHeadHash?: HashString;
}

interface RecoveredInput {
  hash: HashString;
  message: TuvrenMessage;
}

type PendingInputMetadata = NonNullable<LoopState["pendingInputMetadata"]> & {
  checkpointHash?: HashString;
  hash?: HashString;
};

/**
 * Options enabling expired-run recovery for a runtime instance.
 */
export interface RuntimeCoreExpiredRecoveryOptions {
  /**
   * Stable owner identifier this execution uses when preempting an expired
   * run's lease.
   */
  executionOwnerId: string;
}

/**
 * Host seam for expired-execution recovery.
 *
 * Supplies the runtime kernel (optionally with run-liveness support), the
 * recovery clock and owner options, branch-head loading, durable
 * status/agent readers, and terminal turn-end publication used by
 * {@link recoverExpiredExecutionBranchIfNeeded} and
 * {@link completeRecoveredTerminalExecution}.
 */
export interface RuntimeCoreExpiredRecoveryHost {
  getNow: () => EpochMs;
  getPayloadCodecBinding: () => PayloadCodecBinding;
  getRunLivenessOptions: () => RuntimeCoreExpiredRecoveryOptions | undefined;
  getRuntimeKernel: () =>
    | (RuntimeKernel & RuntimeKernelRunLiveness)
    | RuntimeKernel;
  loadHeadState: (
    branchId: string,
    checkpointHash?: HashString
  ) => Promise<HeadState>;
  publishTurnEnd: (
    handle: RuntimeExecutionHandle,
    status: "completed" | "failed",
    loopState: LoopState
  ) => void;
  readRecoveredActiveAgentName: (
    turnTreeHash: string
  ) => Promise<string | undefined>;
  readRecoveredRuntimeStatus: (
    turnTreeHash: string
  ) => Promise<DurableRuntimeStatus | undefined>;
}

/**
 * Read the earliest user message incorporated into the recovered turn.
 *
 * A turn's `startTurnNodeHash` is its pre-input boundary. Scan the full lineage
 * back to that boundary for the message staged by `incorporate_input`; a
 * keyed steering message can be the first consumed user message when the
 * initial input was never incorporated, so role and position alone do not
 * establish input provenance.
 */
const readRecoveredTurnInitialInputMessage = async (
  kernel: RuntimeKernel,
  payloadCodecBinding: PayloadCodecBinding,
  turnId: string,
  recoveredHeadTurnNodeHash: HashString
): Promise<RecoveredInput | undefined> => {
  const turn = await kernel.turn.get(turnId);

  if (turn === null) {
    return undefined;
  }

  const turnNodes = kernel.node.walkBack(recoveredHeadTurnNodeHash);
  const turnNodeIterator = turnNodes[Symbol.asyncIterator]();
  let iteratorExhausted = false;

  const readNextTurnNode = async (
    initialInputMessage?: RecoveredInput
  ): Promise<RecoveredInput | undefined> => {
    const nextTurnNode = await turnNodeIterator.next();
    if (nextTurnNode.done === true) {
      iteratorExhausted = true;
      return undefined;
    }
    if (nextTurnNode.value.hash === turn.startTurnNodeHash) {
      return initialInputMessage;
    }

    const stagedInputs = nextTurnNode.value.consumedStagedResults.filter(
      (stagedResult) =>
        stagedResult.objectType === "message" &&
        stagedResult.taskId === "input_message"
    );
    const readStagedInput = async (
      index: number
    ): Promise<RecoveredInput | undefined> => {
      const stagedResult = stagedInputs[index];
      if (stagedResult === undefined) {
        return undefined;
      }

      const message = await readMessage(
        kernel,
        payloadCodecBinding,
        stagedResult.objectHash
      );
      return message.role === "user"
        ? { hash: stagedResult.objectHash, message }
        : await readStagedInput(index + 1);
    };

    const recoveredInput = await readStagedInput(0);
    return await readNextTurnNode(recoveredInput ?? initialInputMessage);
  };

  let initialInputMessage: RecoveredInput | undefined;
  let recoveryError: unknown;
  let recoveryFailed = false;

  try {
    initialInputMessage = await readNextTurnNode();
  } catch (error: unknown) {
    recoveryFailed = true;
    recoveryError = error;
  }

  if (!iteratorExhausted && turnNodeIterator.return !== undefined) {
    try {
      await turnNodeIterator.return();
    } catch (closeError: unknown) {
      if (!recoveryFailed) {
        throw closeError;
      }
    }
  }

  if (recoveryFailed) {
    throw recoveryError;
  }

  return initialInputMessage;
};

const recoverInputStep = async (
  signal: InputSignal,
  head: HeadState,
  turnId: string,
  initialInput?: RecoveredInput
): Promise<PositionedRecovery> => {
  const state = classifyRecoveredTurnSignalState(
    signal,
    head.messages,
    initialInput?.message
  );
  if (state === "mismatch") {
    return { preempted: true };
  }
  const pending =
    state === "match"
      ? await resolvePendingInputMetadata(head, turnId, initialInput)
      : undefined;
  return {
    ...(pending === undefined ? {} : { pendingInputMetadata: pending }),
    iterationCount: 0,
    mode: "reuse_turn",
    needsInputReincorporation: state === "missing",
    recoveredHeadHash: head.branchHeadHash,
    preempted: true,
    turnId,
  };
};

export const resolvePendingInputMetadata = async (
  current: Awaited<ReturnType<RuntimeCoreLoopHost["loadHeadState"]>>,
  turnId: string,
  input?: RecoveredInput | PendingInputMetadata
): Promise<PendingInputMetadata | undefined> => {
  if (current.turnLineage?.activeTurnId === turnId) {
    return undefined;
  }
  if (
    input !== undefined &&
    "checkpointHash" in input &&
    input.checkpointHash === current.branchHeadHash
  ) {
    return input;
  }
  const head = "hydrate" in current ? await current.hydrate() : current;
  const inputHash =
    input?.hash ??
    head.turnNode.consumedStagedResults.find(
      (result) =>
        result.objectType === "message" && result.taskId === "input_message"
    )?.objectHash;
  const message = head.messages.at(-1);
  const missing = head.messages.length - head.manifest.messageCount;
  if (
    inputHash === undefined ||
    inputHash !== head.messageHashes.at(-1) ||
    message?.role !== "user" ||
    (missing !== 0 && missing !== 1)
  ) {
    return undefined;
  }
  return {
    checkpointHash: head.branchHeadHash,
    hash: inputHash,
    message,
    needsManifest: missing === 1,
  };
};

/**
 * Estimate how many iterations the expired execution completed by counting
 * assistant messages appended after the turn's starting message set.
 *
 * Falls back to `1` when the turn or its start node cannot be resolved, when
 * the recovered head does not extend the start messages, or when no
 * assistant messages were appended.
 */
const estimateRecoveredIterationCount = async (
  kernel: RuntimeKernel,
  turnId: string,
  recoveredHeadState: HeadState,
  interruptedAssistantHash: HashString | undefined
): Promise<{
  count: number;
  interruptedAssistantIncluded: boolean;
}> => {
  const turn = await kernel.turn.get(turnId);

  if (turn === null) {
    return { count: 0, interruptedAssistantIncluded: false };
  }

  const startTurnNode = await kernel.node.get(turn.startTurnNodeHash);

  if (startTurnNode === null) {
    return { count: 0, interruptedAssistantIncluded: false };
  }

  const startMessageHashes = toOrderedHashArray(
    await kernel.tree.resolve(startTurnNode.turnTreeHash, "messages")
  );

  if (
    recoveredHeadState.messageHashes.length >= startMessageHashes.length &&
    startMessageHashes.every(
      (hash, index) => recoveredHeadState.messageHashes[index] === hash
    )
  ) {
    const appendedHashes = recoveredHeadState.messageHashes.slice(
      startMessageHashes.length
    );
    const appendedMessages = recoveredHeadState.messages.slice(
      startMessageHashes.length
    );
    const assistantHashes = appendedMessages.flatMap((message, index) =>
      message.role === "assistant" && appendedHashes[index] !== undefined
        ? [appendedHashes[index]]
        : []
    );
    return {
      count: assistantHashes.length,
      interruptedAssistantIncluded:
        interruptedAssistantHash !== undefined &&
        assistantHashes.includes(interruptedAssistantHash),
    };
  }

  return { count: 0, interruptedAssistantIncluded: false };
};

const isResumingBatch = (
  stepId: string | undefined,
  head: HeadState,
  turnId: string
): boolean =>
  stepId === "resume_running_status" &&
  head.turnLineage?.activeTurnId === turnId &&
  head.turnLineage.interruptedToolBatch?.executable === true;

const readCancelledPause = async (
  kernel: RuntimeKernel,
  run: RunRecord,
  status: DurableRuntimeStatus | undefined,
  stepId: string | undefined
): Promise<HashString[] | undefined> => {
  if (
    status?.state !== "paused" ||
    (stepId !== "iterate" && stepId !== "finalize_turn_status")
  ) {
    return undefined;
  }
  for await (const node of kernel.node.walkBack(run.startTurnNodeHash)) {
    const payload =
      node.eventHash === null ? null : await kernel.store.get(node.eventHash);
    const event: unknown =
      payload === null ? undefined : decodeDeterministicKernelRecord(payload);
    if (!isRecord(event)) {
      break;
    }
    if (event.type === "stale_running_preempted") {
      continue;
    }
    if (event.turnId !== run.turnId) {
      break;
    }
    if (event.type === "paused_run_cancelled") {
      return toOrderedHashArray(
        await kernel.tree.resolve(node.turnTreeHash, "messages")
      );
    }
    if (
      event.type !== "iteration_completed" &&
      event.type !== "iteration_step_completed"
    ) {
      break;
    }
  }
  return undefined;
};

/**
 * Detect and preempt an expired run on the branch before starting a new
 * execution.
 *
 * Returns `undefined` when recovery is not applicable: the kernel lacks
 * run-liveness support, liveness options are not configured, or no expired
 * run exists for the branch. Otherwise the expired run is preempted under
 * this owner's ID (`stale_running_recovery`); a lost preemption race is
 * classified into a `recoveryContended` result instead of throwing.
 *
 * After preemption the recovered branch head is classified by the phase the
 * stale run died in (see `classifyRecoveredExecutionMode`):
 *
 * - `reuse_turn`: the incoming signal is compared against the recovered
 *   turn's initial input key when both are keyed, otherwise against its last
 *   user message parts, to decide whether input must be re-incorporated; a
 *   mismatch yields a bare `preempted` result.
 * - Other modes require the signal to match the recovered turn; on match
 *   the recovered agent name, estimated iteration count, and durable
 *   runtime status are returned alongside the mode.
 *
 * @param branchId - Branch whose expired run should be recovered.
 * @param signal - Incoming input signal used to match the recovered turn.
 * @returns The recovery classification, or `undefined` when there is
 *   nothing to recover.
 */
export const recoverExpiredExecutionBranchIfNeeded = async (
  host: RuntimeCoreExpiredRecoveryHost,
  branchId: string,
  signal: InputSignal
): Promise<PositionedRecovery | undefined> => {
  const kernel = host.getRuntimeKernel();
  const livenessOptions = host.getRunLivenessOptions();

  if (!("runLiveness" in kernel) || livenessOptions === undefined) {
    return undefined;
  }

  const expiredRuns = await kernel.runLiveness.listExpired(host.getNow());
  const expiredRun = expiredRuns.find(
    (candidate) => candidate.branchId === branchId
  );

  if (expiredRun === undefined) {
    return undefined;
  }

  let recoveryState: Awaited<
    ReturnType<RuntimeKernelRunLiveness["runLiveness"]["preemptExpired"]>
  >;

  try {
    recoveryState = await kernel.runLiveness.preemptExpired(
      expiredRun.runId,
      livenessOptions.executionOwnerId,
      host.getNow(),
      "stale_running_recovery"
    );
  } catch (error: unknown) {
    const raceResolution = classifyStaleRecoveryRace(error);

    if (raceResolution === undefined) {
      throw error;
    }

    return raceResolution;
  }

  const recoveredMode = classifyRecoveredExecutionMode(recoveryState);
  const recoveredStepId = recoveryState.stepSequence[0]?.id;
  let recoveredHeadState: HeadState;

  try {
    recoveredHeadState = await host.loadHeadState(
      branchId,
      recoveryState.lastTurnNodeHash
    );
  } catch (error: unknown) {
    const interruptedMessage = [
      ...recoveryState.consumedStagedResults,
      ...recoveryState.uncommittedStagedResults,
    ].find((stagedResult) => stagedResult.objectType === "message");

    if (recoveredStepId === "iterate" && interruptedMessage !== undefined) {
      throw createInterruptedIterationUnreadableError(
        expiredRun.turnId,
        expiredRun.runId,
        error,
        interruptedMessage
      );
    }

    throw error;
  }

  const initialInput =
    signal.admissionKey === undefined
      ? undefined
      : await readRecoveredTurnInitialInputMessage(
          kernel,
          host.getPayloadCodecBinding(),
          expiredRun.turnId,
          recoveryState.lastTurnNodeHash
        );

  if (recoveredMode === "reuse_turn") {
    return await recoverInputStep(
      signal,
      recoveredHeadState,
      expiredRun.turnId,
      initialInput
    );
  }

  if (
    !doesSignalMatchRecoveredTurn(
      signal,
      recoveredHeadState.messages,
      initialInput?.message
    )
  ) {
    return {
      preempted: true,
    };
  }

  const runtimeStatus = await host.readRecoveredRuntimeStatus(
    recoveredHeadState.turnNode.turnTreeHash
  );
  const cancelledPause = await readCancelledPause(
    kernel,
    expiredRun,
    runtimeStatus,
    recoveredStepId
  );
  const interruptedIterationPlan =
    recoveredStepId === "iterate" ||
    isResumingBatch(recoveredStepId, recoveredHeadState, expiredRun.turnId) ||
    cancelledPause !== undefined
      ? await deriveInterruptedIterationRecoveryPlan({
          cancelledPause,
          kernel,
          payloadCodecBinding: host.getPayloadCodecBinding(),
          recoveredHeadState,
          recoveryState,
          staleRunId: expiredRun.runId,
          turnId: expiredRun.turnId,
        })
      : undefined;
  const estimatedIterations = await estimateRecoveredIterationCount(
    kernel,
    expiredRun.turnId,
    recoveredHeadState,
    interruptedIterationPlan?.assistantMessageHash
  );
  const iterationCount =
    cancelledPause === undefined
      ? Math.max(
          0,
          estimatedIterations.count -
            Number(estimatedIterations.interruptedAssistantIncluded)
        )
      : Math.max(1, estimatedIterations.count);

  return {
    activeAgentName: await host.readRecoveredActiveAgentName(
      recoveredHeadState.turnNode.turnTreeHash
    ),
    iterationCount,
    ...(interruptedIterationPlan === undefined
      ? {}
      : { interruptedIterationPlan }),
    mode: recoveredMode,
    preempted: true,
    recoveredHeadHash: recoveryState.lastTurnNodeHash,
    runtimeStatus,
    turnId: expiredRun.turnId,
  };
};

/**
 * Replay a recovered execution that had already reached a durable terminal
 * status.
 *
 * Used for `complete_terminal_status` recoveries: the handle's status is
 * replaced with the recovered agent, manifest, and terminal phase, and the
 * matching turn-end event is published — no new iterations run.
 *
 * @throws {TuvrenRuntimeError} With code `missing_recovered_terminal_status`
 *   when the recovery lacks a durable `completed`/`failed` runtime status.
 */
export const completeRecoveredTerminalExecution = async (
  host: RuntimeCoreExpiredRecoveryHost,
  handle: RuntimeExecutionHandle,
  loopState: LoopState,
  recoveredExecution: ExpiredExecutionRecovery
): Promise<void> => {
  const recoveredRuntimeStatus = recoveredExecution.runtimeStatus;

  if (
    recoveredRuntimeStatus === undefined ||
    (recoveredRuntimeStatus.state !== "completed" &&
      recoveredRuntimeStatus.state !== "failed")
  ) {
    throw new TuvrenRuntimeError(
      "recovered terminal execution requires a durable terminal runtime status",
      { code: "missing_recovered_terminal_status" }
    );
  }

  const recoveredHeadState = await host.loadHeadState(
    handle.request.branchId,
    loopState.knownHeadHash
  );
  handle.replaceStatus({
    activeAgent:
      recoveredRuntimeStatus.activeAgent ?? loopState.activeConfig.name,
    iterationCount: handle.status().iterationCount,
    manifest: recoveredHeadState.manifest,
    phase: recoveredRuntimeStatus.state,
  });
  host.publishTurnEnd(handle, recoveredRuntimeStatus.state, loopState);
};
