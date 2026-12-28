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

import { TuvrenRecoveryError } from "@tuvren/core";
import type { HashString } from "@tuvren/core";
import type {
  ToolCallPart,
  ToolResultPart,
  TuvrenMessage,
} from "@tuvren/core/messages";
import type {
  RecoveryState,
  RuntimeKernel,
  StagedResult,
} from "@tuvren/kernel-protocol";
import { decodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";

import type { PayloadCodecBinding } from "./payload-codec-seam.js";
import { readMessage } from "./runtime-core-head-state.js";
import type { InterruptedToolBatchDescriptor } from "./runtime-core-interrupted-metadata.js";
import type { HeadState } from "./runtime-core-loop.js";
import { isTurnLineageRecord } from "./runtime-core-response.js";
import { collectBatchResults } from "./runtime-core-tool-batch-finalization.js";

/** Durable action the runtime should take for a recovered iterate step. */
export type InterruptedIterationRecoveryDisposition =
  | "re_infer"
  | "resume_tool_batch"
  | "completed_tool_batch"
  | "cancel_paused_batch"
  | "finish_paused_cancellation";

/**
 * Durable reconstruction of the tool batch interrupted by process death.
 *
 * This plan deliberately retains the decoded assistant message and its
 * original tool-call parts. KRT-CR003 consumes it to resume the missing calls
 * without asking the model to mint replacement identities.
 */
export interface InterruptedIterationRecoveryPlan {
  /** Hash anchoring the original assistant without adding it a second time. */
  assistantMessageHash?: HashString;
  /** Original durable assistant message, absent for model-stream crashes. */
  assistantMessage?: Extract<TuvrenMessage, { role: "assistant" }>;
  /** Durable identity and execution policy carried across replacement runs. */
  descriptor?: InterruptedToolBatchDescriptor;
  /** Original call IDs that already have a durable decoded tool result. */
  completedCallIds: string[];
  /** Hashes for completed results in original tool-call order. */
  completedToolResultHashes: HashString[];
  /** True when current durable message order differs from call order. */
  completedToolResultsOutOfOrder: boolean;
  /** Results carried with the response outside its local call list. */
  additionalResults?: ToolResultPart[];
  /** Durable results already committed for original calls, in call order. */
  completedToolResults: ToolResultPart[];
  /** Whether to re-infer, resume missing calls, or continue past a full batch. */
  disposition: InterruptedIterationRecoveryDisposition;
  /** Original tool-call parts without a matching durable result. */
  missingToolCalls: ToolCallPart[];
  /** Every original tool-call part in assistant-message order. */
  originalToolCalls: ToolCallPart[];
  /** Recovered message occurrences not yet present in the branch head. */
  stagedMessages: TuvrenMessage[];
  /** Hashes for {@link stagedMessages}, in the same order. */
  stagedMessageHashes: HashString[];
}

/** Inputs needed to reconstruct one interrupted iterate step. */
export interface InterruptedIterationRecoveryPlanInput {
  /** Message path at the paused_run_cancelled node, before any rejections. */
  cancelledPause?: HashString[];
  kernel: RuntimeKernel;
  payloadCodecBinding: PayloadCodecBinding;
  recoveredHeadState: HeadState;
  recoveryState: RecoveryState;
  staleRunId: string;
  turnId: string;
}

interface ResolvedInterruptedAssistant {
  assistantMessageHash?: HashString;
  descriptor?: InterruptedToolBatchDescriptor;
  hashes: HashString[];
}

/**
 * Wrap a durable-message read failure with the stable recovery error exposed
 * to hosts. The original failure remains available as `cause`.
 */
export const createInterruptedIterationUnreadableError = (
  turnId: string,
  staleRunId: string,
  cause: unknown,
  stagedResult?: StagedResult
): TuvrenRecoveryError =>
  new TuvrenRecoveryError(
    `interrupted iteration for turn "${turnId}" from stale run "${staleRunId}" could not be read`,
    {
      cause,
      code: "runtime_recovery_interrupted_iteration_unreadable",
      details: {
        ...(stagedResult === undefined
          ? {}
          : {
              objectHash: stagedResult.objectHash,
              taskId: stagedResult.taskId,
            }),
        staleRunId,
        turnId,
      },
    }
  );

const readInterruptedMessages = async (
  input: InterruptedIterationRecoveryPlanInput
): Promise<{
  interruptedMessageHashes: Set<string>;
  messagesByHash: Map<string, TuvrenMessage>;
  runMessageHashes: HashString[];
  stagedMessages: TuvrenMessage[];
  stagedMessageHashes: HashString[];
}> => {
  const messagesByHash = new Map<string, TuvrenMessage>();

  for (const [
    index,
    hash,
  ] of input.recoveredHeadState.messageHashes.entries()) {
    const message = input.recoveredHeadState.messages[index];

    if (message !== undefined) {
      messagesByHash.set(hash, message);
    }
  }

  const stagedResults = [
    ...input.recoveryState.consumedStagedResults,
    ...input.recoveryState.uncommittedStagedResults,
  ];
  const interruptedMessageHashes = new Set<string>();
  const stagedMessages: TuvrenMessage[] = [];
  const stagedMessageHashes: HashString[] = [];
  const seenHashes = new Set<string>();

  const readStagedResult = async (index: number): Promise<void> => {
    let nextIndex = index;
    let stagedResult = stagedResults[nextIndex];
    while (stagedResult !== undefined) {
      nextIndex += 1;
      if (stagedResult.objectType !== "message") {
        stagedResult = stagedResults[nextIndex];
        continue;
      }
      if (stagedResult.status === "interrupted") {
        interruptedMessageHashes.add(stagedResult.objectHash);
        stagedResult = stagedResults[nextIndex];
        continue;
      }
      if (seenHashes.has(stagedResult.objectHash)) {
        stagedResult = stagedResults[nextIndex];
        continue;
      }

      seenHashes.add(stagedResult.objectHash);
      if (
        !messagesByHash.has(stagedResult.objectHash) ||
        nextIndex > input.recoveryState.consumedStagedResults.length
      ) {
        break;
      }
      stagedResult = stagedResults[nextIndex];
    }

    if (stagedResult === undefined) {
      return;
    }

    try {
      const message =
        messagesByHash.get(stagedResult.objectHash) ??
        (await readMessage(
          input.kernel,
          input.payloadCodecBinding,
          stagedResult.objectHash
        ));
      messagesByHash.set(stagedResult.objectHash, message);
      stagedMessages.push(message);
      stagedMessageHashes.push(stagedResult.objectHash);
    } catch (error: unknown) {
      throw createInterruptedIterationUnreadableError(
        input.turnId,
        input.staleRunId,
        error,
        stagedResult
      );
    }
    await readStagedResult(nextIndex);
  };

  await readStagedResult(0);

  return {
    interruptedMessageHashes,
    messagesByHash,
    runMessageHashes: [...seenHashes],
    stagedMessageHashes,
    stagedMessages,
  };
};

const readRecoveryDescriptor = async (
  input: InterruptedIterationRecoveryPlanInput
): Promise<InterruptedToolBatchDescriptor | undefined> => {
  const stagedLineageRecords = [
    ...input.recoveryState.consumedStagedResults,
    ...input.recoveryState.uncommittedStagedResults,
  ].filter(
    (result) =>
      result.objectType === "turn_lineage" && result.status !== "interrupted"
  );

  const reversedLineageRecords = stagedLineageRecords.toReversed();
  const readLineageRecord = async (
    index: number
  ): Promise<InterruptedToolBatchDescriptor | undefined> => {
    const stagedLineage = reversedLineageRecords[index];
    if (stagedLineage === undefined) {
      return input.recoveredHeadState.turnLineage?.interruptedToolBatch;
    }
    const payload = await input.kernel.store.get(stagedLineage.objectHash);
    if (payload === null) {
      return await readLineageRecord(index + 1);
    }
    const lineage: unknown = decodeDeterministicKernelRecord(payload);
    if (
      isTurnLineageRecord(lineage) &&
      lineage.interruptedToolBatch !== undefined
    ) {
      return lineage.interruptedToolBatch;
    }
    return await readLineageRecord(index + 1);
  };

  return await readLineageRecord(0);
};

const isToolCallingAssistantMessage = (
  message: TuvrenMessage | undefined
): message is Extract<TuvrenMessage, { role: "assistant" }> =>
  message?.role === "assistant" &&
  message.parts.some((part) => part.type === "tool_call");

const resolveInterruptedAssistant = async (
  input: InterruptedIterationRecoveryPlanInput,
  recovered: Awaited<ReturnType<typeof readInterruptedMessages>>
): Promise<ResolvedInterruptedAssistant> => {
  const descriptor = await readRecoveryDescriptor(input);
  const assistantHash = descriptor?.assistantMessageHash;

  if (
    assistantHash !== undefined &&
    !recovered.messagesByHash.has(assistantHash) &&
    !input.recoveredHeadState.messageHashes.includes(assistantHash) &&
    !recovered.interruptedMessageHashes.has(assistantHash)
  ) {
    try {
      const assistant = await readMessage(
        input.kernel,
        input.payloadCodecBinding,
        assistantHash
      );
      recovered.messagesByHash.set(assistantHash, assistant);
      recovered.stagedMessages.unshift(assistant);
      recovered.stagedMessageHashes.unshift(assistantHash);
    } catch (error: unknown) {
      throw createInterruptedIterationUnreadableError(
        input.turnId,
        input.staleRunId,
        error
      );
    }
  }

  const hashes = [
    ...input.recoveredHeadState.messageHashes,
    ...recovered.stagedMessageHashes,
  ];
  if (
    assistantHash !== undefined &&
    recovered.interruptedMessageHashes.has(assistantHash)
  ) {
    return { descriptor, hashes };
  }
  const isToolBatch = (hash: HashString) =>
    isToolCallingAssistantMessage(recovered.messagesByHash.get(hash));
  return {
    assistantMessageHash:
      assistantHash !== undefined && isToolBatch(assistantHash)
        ? assistantHash
        : recovered.runMessageHashes.findLast(isToolBatch),
    descriptor,
    hashes,
  };
};

const createEmptyPlan = (
  recovered: Awaited<ReturnType<typeof readInterruptedMessages>>,
  descriptor: InterruptedToolBatchDescriptor | undefined,
  disposition: InterruptedIterationRecoveryDisposition
): InterruptedIterationRecoveryPlan => ({
  completedCallIds: [],
  completedToolResultHashes: [],
  completedToolResults: [],
  completedToolResultsOutOfOrder: false,
  disposition,
  missingToolCalls: [],
  originalToolCalls: [],
  stagedMessageHashes: recovered.stagedMessageHashes,
  stagedMessages: recovered.stagedMessages,
  ...(descriptor === undefined ? {} : { descriptor }),
});

const areResultsOutOfOrder = (
  resultHashes: HashString[],
  durableMessageOrder: HashString[]
): boolean => {
  let previousResultPosition = -1;
  for (const hash of resultHashes) {
    const position = durableMessageOrder.indexOf(hash);
    if (position === -1 || position < previousResultPosition) {
      return true;
    }
    previousResultPosition = position;
  }
  return false;
};

/**
 * Reconstruct an interrupted tool batch from durable committed and staged
 * message objects.
 *
 * The recovery state's consumed results identify messages reactively
 * checkpointed by stale preemption. Uncommitted results cover the wider
 * protocol-valid crash shape. Both are resolved by object hash and decoded
 * through the same payload-codec seam as ordinary branch-head reads.
 * Fulfillment is joined only by decoded `ToolResultPart.callId`; `taskId` is
 * intentionally ignored because different runtime paths spell it differently.
 */
export const deriveInterruptedIterationRecoveryPlan = async (
  input: InterruptedIterationRecoveryPlanInput
): Promise<InterruptedIterationRecoveryPlan> => {
  const recovered = await readInterruptedMessages(input);
  const { assistantMessageHash, descriptor, hashes } =
    await resolveInterruptedAssistant(input, recovered);
  const assistantMessage =
    assistantMessageHash === undefined
      ? undefined
      : recovered.messagesByHash.get(assistantMessageHash);
  if (
    assistantMessageHash === undefined ||
    !isToolCallingAssistantMessage(assistantMessage) ||
    descriptor?.executable === false
  ) {
    const cancellation =
      input.recoveryState.stepSequence[0]?.id === "finalize_turn_status"
        ? "finish_paused_cancellation"
        : "cancel_paused_batch";
    return createEmptyPlan(
      recovered,
      descriptor,
      input.cancelledPause === undefined ? "re_infer" : cancellation
    );
  }

  const originalToolCalls = assistantMessage.parts.filter(
    (part): part is ToolCallPart => part.type === "tool_call"
  );
  const assistantIndex = hashes.lastIndexOf(assistantMessageHash);
  if (assistantIndex === -1) {
    throw createInterruptedIterationUnreadableError(
      input.turnId,
      input.staleRunId,
      new Error("missing interrupted assistant in recovered history")
    );
  }
  const { additionalResults, resultByCallId, resultHashByCallId } =
    collectBatchResults(
      hashes,
      recovered.messagesByHash,
      assistantIndex,
      originalToolCalls,
      recovered.runMessageHashes
    );
  let missingToolCalls = originalToolCalls.filter(
    (toolCall) => !resultByCallId.has(toolCall.callId)
  );
  if (
    input.cancelledPause !== undefined &&
    descriptor?.toolExecutionMode === "sequential"
  ) {
    const paused = collectBatchResults(
      input.cancelledPause,
      recovered.messagesByHash,
      input.cancelledPause.lastIndexOf(assistantMessageHash),
      originalToolCalls
    );
    const gate = originalToolCalls.find(
      (call) => !paused.resultByCallId.has(call.callId)
    );
    missingToolCalls = missingToolCalls.filter((call) => call === gate);
  }
  const batchDisposition =
    missingToolCalls.length === 0
      ? "completed_tool_batch"
      : "resume_tool_batch";
  const completedToolResultHashes = originalToolCalls.flatMap(
    ({ callId }) => resultHashByCallId.get(callId) ?? []
  );
  const completedToolResults = originalToolCalls.flatMap(
    ({ callId }) => resultByCallId.get(callId) ?? []
  );

  return {
    assistantMessage,
    assistantMessageHash,
    additionalResults,
    completedCallIds: [...resultByCallId.keys()],
    completedToolResultHashes,
    completedToolResults,
    completedToolResultsOutOfOrder: areResultsOutOfOrder(
      completedToolResultHashes,
      hashes.slice(assistantIndex + 1)
    ),
    disposition:
      input.cancelledPause === undefined
        ? batchDisposition
        : "cancel_paused_batch",
    missingToolCalls,
    originalToolCalls,
    stagedMessageHashes: recovered.stagedMessageHashes,
    stagedMessages: recovered.stagedMessages,
    ...(descriptor === undefined ? {} : { descriptor }),
  };
};
