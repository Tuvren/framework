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

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { ProviderStreamChunk } from "@tuvren/core/provider";

interface PendingReasoningBlock {
  id: string;
  parts: LanguageModelV3StreamPart[];
  ended: boolean;
}

/** Only the head block streams live: canonical reasoning chunks have no id. */
class ReasoningOrder {
  private readonly open = new Map<string, PendingReasoningBlock>();
  private readonly pending = new Set<
    PendingReasoningBlock | { part: LanguageModelV3StreamPart }
  >();

  *push(part: LanguageModelV3StreamPart): Iterable<LanguageModelV3StreamPart> {
    if (part.type === "finish") {
      yield* this.drain(true);
      yield part;
      return;
    }
    if (
      part.type === "reasoning-start" ||
      part.type === "reasoning-delta" ||
      part.type === "reasoning-end"
    ) {
      let block = this.open.get(part.id);
      if (block === undefined) {
        block = { id: part.id, parts: [], ended: false };
        this.open.set(part.id, block);
        this.pending.add(block);
      }
      block.parts.push(part);
      if (part.type === "reasoning-end") {
        block.ended = true;
        this.open.delete(part.id);
      }
      yield* this.drain(false);
      return;
    }
    if (
      this.pending.size <= 1 ||
      part.type === "error" ||
      part.type === "raw" ||
      part.type === "source" ||
      part.type === "response-metadata" ||
      part.type === "stream-start"
    ) {
      yield part;
      return;
    }
    this.pending.add({ part });
  }

  *drain(final: boolean): Iterable<LanguageModelV3StreamPart> {
    let active = false;
    for (const item of this.pending) {
      if ("part" in item) {
        yield item.part;
      } else {
        if (active) {
          return;
        }
        yield* item.parts;
        item.parts.length = 0;
        if (!item.ended) {
          if (!final) {
            active = true;
            continue;
          }
          this.open.delete(item.id);
          yield { id: item.id, type: "reasoning-end" };
        }
      }
      this.pending.delete(item);
    }
  }
}

type ToolStreamChunk = Extract<
  ProviderStreamChunk,
  { type: "tool_call_start" | "tool_call_args_delta" | "tool_call_done" }
>;

interface PendingToolBlock {
  chunks: ToolStreamChunk[];
  providerCallId: string;
}

type PendingStreamItem =
  | PendingToolBlock
  | Exclude<ProviderStreamChunk, ToolStreamChunk>;

/**
 * Keeps client tool calls contiguous so the live assistant sequence matches
 * the durable message. The first open call streams live while later calls
 * and assistant content wait in arrival order.
 */
const createOrderedToolStream = (): ((
  chunk: ProviderStreamChunk
) => ProviderStreamChunk[]) => {
  const pending = new Map<number, PendingStreamItem>();
  const pendingTools = new Map<string, PendingToolBlock>();
  let head = 0;
  let activeToolId: string | undefined;

  const enqueue = (item: PendingStreamItem): void => {
    // The queue occupies consecutive positions starting at head.
    pending.set(head + pending.size, item);
  };

  const completeActiveTool = (
    chunk: ToolStreamChunk
  ): ProviderStreamChunk[] => {
    const ready: ProviderStreamChunk[] = [chunk];
    activeToolId = undefined;

    let item = pending.get(head);
    while (item !== undefined) {
      pending.delete(head);
      head += 1;

      if ("chunks" in item) {
        pendingTools.delete(item.providerCallId);
        for (const buffered of item.chunks) {
          ready.push(buffered);
        }
        if (item.chunks.at(-1)?.type !== "tool_call_done") {
          activeToolId = item.providerCallId;
          break;
        }
      } else {
        ready.push(item);
      }

      item = pending.get(head);
    }
    return ready;
  };

  return (chunk) => {
    if (
      chunk.type === "error" ||
      chunk.type === "finish" ||
      chunk.type === "provider_tool_result"
    ) {
      return [chunk];
    }

    if (!("providerCallId" in chunk)) {
      if (activeToolId === undefined) {
        return [chunk];
      }
      enqueue(chunk);
      return [];
    }

    const { providerCallId } = chunk;
    if (activeToolId === undefined) {
      if (chunk.type === "tool_call_start") {
        activeToolId = providerCallId;
      }
      return [chunk];
    }

    if (activeToolId === providerCallId) {
      return chunk.type === "tool_call_done"
        ? completeActiveTool(chunk)
        : [chunk];
    }

    const pendingTool = pendingTools.get(providerCallId);
    if (pendingTool === undefined) {
      const block = { chunks: [chunk], providerCallId };
      pendingTools.set(providerCallId, block);
      enqueue(block);
    } else {
      pendingTool.chunks.push(chunk);
    }
    return [];
  };
};

export const readProviderStream = async function* readProviderStream(
  reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart>,
  map: (part: LanguageModelV3StreamPart) => ProviderStreamChunk[]
): AsyncIterable<ProviderStreamChunk> {
  const orderToolChunk = createOrderedToolStream();
  const reasoning = new ReasoningOrder();
  const ordered = function* ordered(
    parts: Iterable<LanguageModelV3StreamPart>
  ): Iterable<ProviderStreamChunk> {
    for (const part of parts) {
      for (const chunk of map(part)) {
        yield* orderToolChunk(chunk);
      }
    }
  };
  let complete = false;

  try {
    const parts: AsyncIterable<LanguageModelV3StreamPart> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            const part = await reader.read();
            complete = part.done;
            return part.done
              ? { done: true, value: undefined }
              : { done: false, value: part.value };
          },
        };
      },
    };

    for await (const part of parts) {
      yield* ordered(reasoning.push(part));
    }
    yield* ordered(reasoning.drain(true));
  } finally {
    if (!complete) {
      try {
        await reader.cancel();
      } catch {
        // Keep the stream's original outcome if cancellation also fails.
      }
    }
    reader.releaseLock();
  }
};
