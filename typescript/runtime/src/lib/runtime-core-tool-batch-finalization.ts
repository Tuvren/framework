/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 */

import type { HashString } from "@tuvren/core";
import type {
  ContextManifest,
  RuntimeResolution,
} from "@tuvren/core/execution";
import type {
  ToolCallPart,
  ToolResultPart,
  TuvrenMessage,
} from "@tuvren/core/messages";

interface ToolBatchHistoryState {
  branchHeadHash: HashString;
  manifest: ContextManifest;
  messageHashes: HashString[];
  messages: TuvrenMessage[];
  turnNode: { turnTreeHash: HashString };
}

export interface FinalizedToolBatchProjection {
  headState: ToolBatchHistoryState;
  toolResults: ToolResultPart[];
}

export const withCompletedToolResults = (
  resolution: RuntimeResolution,
  completedResults: ToolResultPart[]
): RuntimeResolution => {
  if (resolution.type !== "pause") {
    return resolution;
  }
  const completed = new Map(
    completedResults.map((result) => [result.callId, result])
  );
  for (const result of resolution.approval.completedResults) {
    completed.set(result.callId, result);
  }
  const toolCalls = resolution.approval.toolCalls.filter(
    ({ callId }) => !completed.has(callId)
  );
  return {
    ...resolution,
    approval: { toolCalls, completedResults: [...completed.values()] },
  };
};

interface BatchResultMatches {
  additionalResults: ToolResultPart[];
  resultByCallId: Map<string, ToolResultPart>;
  resultHashByCallId: Map<string, HashString>;
  resultIndexes: Set<number>;
}

// Earlier turns can have byte-identical assistant messages and results.
export const latestBatchIndexes = (
  hashes: HashString[],
  batchHashes: HashString[]
): Set<number> => {
  const batch = new Set(batchHashes);
  const latest = new Map<HashString, number>();
  if (batch.size > 0) {
    for (const [index, hash] of hashes.entries()) {
      if (batch.has(hash)) {
        latest.set(hash, index);
      }
    }
  }
  return new Set(latest.values());
};

export const collectBatchResults = (
  hashes: HashString[],
  messagesByHash: Map<HashString, TuvrenMessage>,
  assistantIndex: number,
  originalCalls: ToolCallPart[],
  stagedHashes: HashString[] = [],
  recovered = true
): BatchResultMatches => {
  const callIds = new Set(originalCalls.map((call) => call.callId));
  const matches: BatchResultMatches = {
    additionalResults: [],
    resultByCallId: new Map(),
    resultHashByCallId: new Map(),
    resultIndexes: new Set(),
  };

  const indexes = latestBatchIndexes(hashes, stagedHashes);
  for (let index = assistantIndex + 1; index < hashes.length; index += 1) {
    if (!recovered && messagesByHash.get(hashes[index])?.role === "assistant") {
      break;
    }
    indexes.add(index);
  }
  for (const index of indexes) {
    const hash = hashes[index];
    const message = messagesByHash.get(hash);
    if (message?.role !== "tool") {
      continue;
    }

    for (const part of message.parts) {
      if (!callIds.has(part.callId)) {
        matches.additionalResults.push(part);
        continue;
      }
      if (matches.resultHashByCallId.has(part.callId)) {
        continue;
      }
      matches.resultHashByCallId.set(part.callId, hash);
      matches.resultByCallId.set(part.callId, part);
      matches.resultIndexes.add(index);
    }
  }

  return matches;
};

/**
 * Projects a recovered or approval-resumed tool batch into original call
 * order once all newly completed results have joined the durable history.
 */
export const finalizeToolBatchProjection = (
  headState: ToolBatchHistoryState,
  assistantMessageHash: HashString | undefined,
  appendedHashes: HashString[],
  appendedMessages: TuvrenMessage[],
  fallbackToolResults: ToolResultPart[],
  recovered: boolean,
  recoveredResultHashes?: HashString[]
): FinalizedToolBatchProjection => {
  if (assistantMessageHash === undefined) {
    return { headState, toolResults: fallbackToolResults };
  }

  const hashes = [...headState.messageHashes, ...appendedHashes];
  const messagesByHash = new Map<HashString, TuvrenMessage>();
  for (const [index, hash] of headState.messageHashes.entries()) {
    const message = headState.messages[index];
    if (message !== undefined) {
      messagesByHash.set(hash, message);
    }
  }
  for (const [index, hash] of appendedHashes.entries()) {
    const message = appendedMessages[index];
    if (message !== undefined) {
      messagesByHash.set(hash, message);
    }
  }

  const assistant = messagesByHash.get(assistantMessageHash);
  if (assistant?.role !== "assistant") {
    return { headState, toolResults: fallbackToolResults };
  }
  // Identical assistant messages can share a content hash across Turns. The
  // interrupted batch is the latest matching occurrence in the active path.
  const assistantIndex = hashes.lastIndexOf(assistantMessageHash);
  if (assistantIndex === -1) {
    return { headState, toolResults: fallbackToolResults };
  }
  const originalCalls = assistant.parts.filter(
    (part): part is ToolCallPart => part.type === "tool_call"
  );
  const batchResults = collectBatchResults(
    hashes,
    messagesByHash,
    assistantIndex,
    originalCalls,
    recoveredResultHashes,
    recovered
  );

  const orderedResultHashes = originalCalls.flatMap((call) => {
    const hash = batchResults.resultHashByCallId.get(call.callId);
    return hash === undefined ? [] : [hash];
  });
  const uniqueResultHashes = [...new Set(orderedResultHashes)];
  const projectedHashes = projectBatchHashes(
    hashes,
    assistantIndex,
    batchResults,
    uniqueResultHashes,
    recovered
  );
  const messages = projectedHashes.flatMap((hash) => {
    const message = messagesByHash.get(hash);
    return message === undefined ? [] : [message];
  });
  const toolResults = originalCalls.flatMap((call) => {
    const result = batchResults.resultByCallId.get(call.callId);
    return result === undefined ? [] : [result];
  });

  return {
    headState: {
      ...headState,
      messageHashes: projectedHashes,
      messages,
    },
    toolResults,
  };
};

const projectBatchHashes = (
  hashes: HashString[],
  assistantIndex: number,
  batchResults: BatchResultMatches,
  uniqueResultHashes: HashString[],
  recovered: boolean
): HashString[] => {
  if (!recovered) {
    const withoutResults: HashString[] = [];
    for (const [index, hash] of hashes.entries()) {
      if (index === assistantIndex) {
        withoutResults.push(hash, ...uniqueResultHashes);
        continue;
      }
      if (!batchResults.resultIndexes.has(index)) {
        withoutResults.push(hash);
      }
    }
    return withoutResults;
  }

  // Preserve intervening messages. Only results staged before their assistant need new slots.
  const projectedHashes: HashString[] = [];
  let nextResult = 0;
  for (const [index, hash] of hashes.entries()) {
    if (batchResults.resultIndexes.has(index)) {
      if (index > assistantIndex) {
        projectedHashes.push(uniqueResultHashes[nextResult]);
      }
      nextResult += 1;
    } else {
      projectedHashes.push(hash);
      if (index === assistantIndex) {
        projectedHashes.push(...uniqueResultHashes.slice(0, nextResult));
      }
    }
  }
  return projectedHashes;
};
