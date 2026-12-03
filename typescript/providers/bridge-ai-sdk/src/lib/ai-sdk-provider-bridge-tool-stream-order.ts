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

type ToolStreamChunk = Extract<
  ProviderStreamChunk,
  { type: "tool_call_start" | "tool_call_args_delta" | "tool_call_done" }
>;

/**
 * Emits each client tool call in first-start order so the live assistant
 * sequence matches the durable message. The first tool's chunks stay live
 * while any later calls wait for it to finish.
 */
const createOrderedToolStream = (): ((
  chunk: ProviderStreamChunk
) => ProviderStreamChunk[]) => {
  const pending = new Map<string, ToolStreamChunk[]>();

  return (chunk) => {
    if (
      chunk.type !== "tool_call_start" &&
      chunk.type !== "tool_call_args_delta" &&
      chunk.type !== "tool_call_done"
    ) {
      return [chunk];
    }

    const { providerCallId } = chunk;
    const first = pending.keys().next();
    if (first.done === true) {
      if (chunk.type === "tool_call_start") {
        pending.set(providerCallId, []);
      }
      return [chunk];
    }

    if (first.value !== providerCallId) {
      const buffered = pending.get(providerCallId);
      if (buffered === undefined) {
        pending.set(providerCallId, [chunk]);
      } else {
        buffered.push(chunk);
      }
      return [];
    }

    if (chunk.type !== "tool_call_done") {
      return [chunk];
    }

    pending.delete(providerCallId);
    const ready: ToolStreamChunk[] = [chunk];
    for (const [id, buffered] of pending) {
      const finished = buffered.at(-1)?.type === "tool_call_done";
      for (const item of buffered) {
        ready.push(item);
      }
      if (!finished) {
        buffered.length = 0;
        break;
      }
      pending.delete(id);
    }
    return ready;
  };
};

export const readProviderStream = async function* readProviderStream(
  reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart>,
  map: (part: LanguageModelV3StreamPart) => ProviderStreamChunk[]
): AsyncIterable<ProviderStreamChunk> {
  const orderToolChunk = createOrderedToolStream();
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
      for (const chunk of map(part)) {
        yield* orderToolChunk(chunk);
      }
    }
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
