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
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import type { ProviderStreamChunk, TuvrenProvider } from "@tuvren/provider-api";
import { createReActRunner } from "@tuvren/runner-react";
import {
  createRunnerRegistry,
  createTuvrenRuntime as createTuvrenRuntimeCore,
} from "@tuvren/runtime";

import { createFakeKernelHarness } from "../../../runtime/test/fake-kernel.ts";
import { createAiSdkProviderBridge } from "../src/index.ts";
import {
  collectAsyncIterable,
  createMockModel,
  createUsage,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

export const stop = {
  finishReason: { raw: "stop", unified: "stop" },
  type: "finish",
  usage: createUsage(3, 2),
} satisfies LanguageModelV3StreamPart;

const createRuntime = (harness = createFakeKernelHarness()) =>
  createTuvrenRuntimeCore({
    defaultRunnerId: "react",
    kernel: harness.kernel,
    runnerRegistry: createRunnerRegistry([createReActRunner()]),
  });

export const runSearchTurn = async (parts: LanguageModelV3StreamPart[]) => {
  const runtime = createRuntime();
  const thread = await runtime.createThread({});
  const model = createAiSdkProviderBridge({
    model: createMockModel({
      doStream({ prompt }) {
        if (prompt.some((message) => message.role === "tool")) {
          return {
            stream: streamFromParts([
              { type: "text-delta", id: "summary", delta: "Done" },
              stop,
            ]),
          };
        }
        return { stream: streamFromParts(parts) };
      },
    }),
  });
  const calls: unknown[] = [];
  const handle = runtime.executeTurn({
    ...thread,
    config: { model, name: "primary" },
    signal: { parts: [{ text: "Search", type: "text" }] },
    tools: [
      {
        name: "search",
        description: "Search for a query",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        execute(args) {
          calls.push(args);
          return args;
        },
      },
    ],
  });
  const events = await collectAsyncIterable(handle.events());
  const result = await handle.awaitResult();
  const { messages } = await runtime.readBranchMessages({
    branchId: thread.branchId,
  });
  return { calls, events, messages, result };
};

export const streamAndReplay = async (
  parts: LanguageModelV3StreamPart[],
  wrap: (chunk: ProviderStreamChunk) => ProviderStreamChunk | null = (chunk) =>
    chunk
) => {
  const harness = createFakeKernelHarness();
  const runtime = createRuntime(harness);
  const thread = await runtime.createThread({});
  const bridge = createAiSdkProviderBridge({
    model: createMockModel({
      doStream: () => ({ stream: streamFromParts(parts) }),
    }),
  });
  const chunks: ProviderStreamChunk[] = [];
  const model: TuvrenProvider = {
    id: bridge.id,
    generate: async (prompt) => await bridge.generate(prompt),
    async *stream(prompt) {
      for await (const chunk of bridge.stream(prompt)) {
        chunks.push(structuredClone(chunk));
        const forwarded = wrap(chunk);
        if (forwarded !== null) {
          yield forwarded;
        }
      }
    },
  };
  const first = await runtime
    .executeTurn({
      ...thread,
      config: { model, name: "primary" },
      signal: { parts: [{ text: "Think", type: "text" }] },
    })
    .awaitResult();
  if (first.status !== "completed") {
    throw new Error(JSON.stringify(first));
  }
  const { messages } = await runtime.readBranchMessages({
    branchId: thread.branchId,
  });
  const assistant = messages.find(
    (message) => "role" in message && message.role === "assistant"
  );
  if (!assistant || !("role" in assistant) || assistant.role !== "assistant") {
    throw new Error("missing committed assistant");
  }
  const requests: LanguageModelV3CallOptions[] = [];
  const replay = createAiSdkProviderBridge({
    model: createMockModel({
      doStream(options) {
        requests.push(options);
        return {
          stream: streamFromParts([
            { type: "text-delta", id: "answer", delta: "Done" },
            stop,
          ]),
        };
      },
    }),
  });
  const second = await createRuntime(harness)
    .executeTurn({
      ...thread,
      config: { model: replay, name: "primary" },
      signal: { parts: [{ text: "Continue", type: "text" }] },
    })
    .awaitResult();
  if (second.status !== "completed") {
    throw new Error(JSON.stringify(second));
  }
  return {
    assistant,
    chunks,
    messages,
    requests,
    replayed: requests[0]?.prompt.find(
      (message) => message.role === "assistant"
    )?.content,
  };
};
