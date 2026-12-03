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

import { describe, expect, test } from "bun:test";

import type { ProviderV3 } from "@ai-sdk/provider";
import { createReActRunner } from "@tuvren/runner-react";
import {
  createRunnerRegistry,
  createTuvrenRuntime as createTuvrenRuntimeCore,
} from "@tuvren/runtime";

import { createFakeKernelHarness } from "../../../runtime/test/fake-kernel.ts";
import {
  createAiSdkProviderBridge,
  createAiSdkProviderBridgeFromProvider,
} from "../src/index.ts";
import {
  collectAsyncIterable,
  createGenerateResult,
  createMockModel,
  createUsage,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

describe("provider-bridge-ai-sdk runtime", () => {
  test("creates a bridge from ProviderV3 model lookup", async () => {
    const model = createMockModel({
      async doGenerate() {
        await Promise.resolve();
        return createGenerateResult({
          content: [
            {
              text: "from provider lookup",
              type: "text",
            },
          ],
        });
      },
    });
    const provider: ProviderV3 = {
      embeddingModel() {
        throw new Error("embeddingModel should not be called");
      },
      imageModel() {
        throw new Error("imageModel should not be called");
      },
      languageModel(modelId: string) {
        expect(modelId).toBe("mock-model");
        return model;
      },
      specificationVersion: "v3",
    };

    const bridge = createAiSdkProviderBridgeFromProvider({
      modelId: "mock-model",
      provider,
    });
    const response = await bridge.generate({
      messages: [
        {
          parts: [{ text: "Hello", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(response.parts).toEqual([
      {
        text: "from provider lookup",
        type: "text",
      },
    ]);
  });

  test("runs through ReAct and runtime-core as a concrete TuvrenProvider", async () => {
    const harness = createFakeKernelHarness();
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "assistant-1",
                type: "text-start",
              },
              {
                delta: "Hello from bridge",
                id: "assistant-1",
                type: "text-delta",
              },
              {
                id: "assistant-1",
                type: "text-end",
              },
              {
                finishReason: {
                  raw: "stop",
                  unified: "stop",
                },
                type: "finish",
                usage: createUsage(4, 3),
              },
            ]),
          };
        },
      }),
    });
    const runtime = createTuvrenRuntimeCore({
      defaultRunnerId: "react",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([createReActRunner()]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        model: bridge,
        name: "primary",
      },
      signal: {
        parts: [{ text: "Say hello", type: "text" }],
      },
      threadId: thread.threadId,
    });

    const events = await collectAsyncIterable(handle.events());
    const committedMessages = await harness.readBranchMessages(thread.branchId);

    const eventTypes = events.map((event) => event.type);
    for (const expectedEventType of [
      "message.done",
      "message.start",
      "text.delta",
      "text.done",
      "turn.end",
      "turn.start",
    ] as const) {
      expect(eventTypes).toContain(expectedEventType);
    }
    const expectedMessage: unknown = expect.objectContaining({
      parts: [{ text: "Hello from bridge", type: "text" }],
      role: "assistant",
    });
    expect(committedMessages).toContainEqual(expectedMessage);
  });

  test("reconciles streamed text with interleaved client tool calls", async () => {
    const harness = createFakeKernelHarness();
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doStream({ prompt }) {
          if (prompt.some((message) => message.role === "tool")) {
            return {
              stream: streamFromParts([
                { id: "summary", type: "text-start" },
                { delta: "Search complete", id: "summary", type: "text-delta" },
                { id: "summary", type: "text-end" },
                {
                  finishReason: { raw: "stop", unified: "stop" },
                  type: "finish",
                  usage: createUsage(4, 2),
                },
              ]),
            };
          }

          return {
            stream: streamFromParts([
              { id: "first", toolName: "search", type: "tool-input-start" },
              { id: "between", type: "text-start" },
              { delta: "Between calls", id: "between", type: "text-delta" },
              { id: "between", type: "text-end" },
              { id: "second", toolName: "search", type: "tool-input-start" },
              { id: "after", type: "text-start" },
              { delta: "After both calls", id: "after", type: "text-delta" },
              { id: "after", type: "text-end" },
              {
                delta: '{"query":"one"}',
                id: "first",
                type: "tool-input-delta",
              },
              { id: "first", type: "tool-input-end" },
              {
                input: '{"query":"one"}',
                toolCallId: "first",
                toolName: "search",
                type: "tool-call",
              },
              {
                delta: '{"query":"two"}',
                id: "second",
                type: "tool-input-delta",
              },
              { id: "second", type: "tool-input-end" },
              {
                input: '{"query":"two"}',
                toolCallId: "second",
                toolName: "search",
                type: "tool-call",
              },
              {
                finishReason: { raw: "tool-calls", unified: "tool-calls" },
                type: "finish",
                usage: createUsage(4, 6),
              },
            ]),
          };
        },
      }),
    });
    const runtime = createTuvrenRuntimeCore({
      defaultRunnerId: "react",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([createReActRunner()]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { model: bridge, name: "primary" },
      signal: { parts: [{ text: "Search twice", type: "text" }] },
      threadId: thread.threadId,
      tools: [
        {
          description: "Search for a query",
          execute(input) {
            return input;
          },
          inputSchema: {
            properties: { query: { type: "string" } },
            required: ["query"],
            type: "object",
          },
          name: "search",
        },
      ],
    });

    const events = await collectAsyncIterable(handle.events());
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(handle.status().phase).toBe("completed");
    expect(
      events
        .filter(
          (event) =>
            event.type.startsWith("tool_call.") ||
            event.type.startsWith("text.")
        )
        .map((event) => event.type)
    ).toEqual([
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "text.delta",
      "text.done",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "text.delta",
      "text.done",
      "text.delta",
      "text.done",
    ]);

    const expectedMessage: unknown = expect.objectContaining({
      parts: [
        expect.objectContaining({ input: { query: "one" }, type: "tool_call" }),
        { text: "Between calls", type: "text" },
        expect.objectContaining({ input: { query: "two" }, type: "tool_call" }),
        { text: "After both calls", type: "text" },
      ],
      role: "assistant",
    });
    expect(await harness.readBranchMessages(thread.branchId)).toContainEqual(
      expectedMessage
    );
  });

  test("preserves streamed reasoning signatures on canonical assistant history", async () => {
    const harness = createFakeKernelHarness();
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "reasoning-1",
                type: "reasoning-start",
              },
              {
                delta: "Thinking",
                id: "reasoning-1",
                providerMetadata: {
                  anthropic: {
                    signature: "sig-stream",
                  },
                },
                type: "reasoning-delta",
              },
              {
                id: "reasoning-1",
                type: "reasoning-end",
              },
              {
                finishReason: {
                  raw: "stop",
                  unified: "stop",
                },
                type: "finish",
                usage: createUsage(4, 3),
              },
            ]),
          };
        },
      }),
    });
    const runtime = createTuvrenRuntimeCore({
      defaultRunnerId: "react",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([createReActRunner()]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        model: bridge,
        name: "primary",
      },
      signal: {
        parts: [{ text: "Think", type: "text" }],
      },
      threadId: thread.threadId,
    });

    await collectAsyncIterable(handle.events());
    const committedMessages = await harness.readBranchMessages(thread.branchId);

    const expectedMessage: unknown = expect.objectContaining({
      parts: [
        expect.objectContaining({
          providerMetadata: {
            anthropic: { signature: "sig-stream" },
          },
          redacted: false,
          text: "Thinking",
          type: "reasoning",
        }),
      ],
      role: "assistant",
    });
    expect(committedMessages).toContainEqual(expectedMessage);
  });

  test("preserves streamed Anthropic redacted thinking on canonical assistant history", async () => {
    const harness = createFakeKernelHarness();
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "reasoning-1",
                providerMetadata: {
                  anthropic: {
                    redactedData: "redacted-stream",
                  },
                },
                type: "reasoning-start",
              },
              {
                id: "reasoning-1",
                type: "reasoning-end",
              },
              {
                finishReason: {
                  raw: "stop",
                  unified: "stop",
                },
                type: "finish",
                usage: createUsage(4, 3),
              },
            ]),
          };
        },
      }),
    });
    const runtime = createTuvrenRuntimeCore({
      defaultRunnerId: "react",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([createReActRunner()]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        model: bridge,
        name: "primary",
      },
      signal: {
        parts: [{ text: "Think", type: "text" }],
      },
      threadId: thread.threadId,
    });

    await collectAsyncIterable(handle.events());
    const committedMessages = await harness.readBranchMessages(thread.branchId);

    const expectedMessage: unknown = expect.objectContaining({
      parts: [
        {
          providerMetadata: {
            anthropic: { redactedData: "redacted-stream" },
          },
          redacted: true,
          text: "",
          type: "reasoning",
        },
      ],
      role: "assistant",
    });
    expect(committedMessages).toContainEqual(expectedMessage);
  });
});
