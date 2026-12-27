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

import type {
  LanguageModelV3StreamPart,
  ProviderV3,
  SharedV3ProviderOptions,
} from "@ai-sdk/provider";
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
  runSearchTurn,
  stop,
  streamAndReplay,
} from "./ai-sdk-provider-bridge-runtime-helpers.ts";
import {
  collectAsyncIterable,
  createGenerateResult,
  createMockModel,
  createUsage,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

const reasoning = <
  Metadata extends SharedV3ProviderOptions | { signature: string },
>(
  text: string,
  providerMetadata: Metadata,
  redacted = false
) => ({
  type: "reasoning" as const,
  redacted,
  text,
  providerMetadata,
});

const delta = (
  id: string,
  text: string,
  providerMetadata: SharedV3ProviderOptions
): LanguageModelV3StreamPart => ({
  type: "reasoning-delta",
  id,
  delta: text,
  providerMetadata,
});

const reasoningThenText = (): LanguageModelV3StreamPart[] => [
  { type: "reasoning-start", id: "a" },
  delta("a", "first", { anthropic: { signature: "A" } }),
  { type: "text-delta", id: "t", delta: "answer" },
];

describe("provider-bridge-ai-sdk runtime", () => {
  test.each(["control: overlap", "same id"])(
    "separates signed thoughts at the delta boundary: %s",
    async (scenario) => {
      const overlap = scenario === "control: overlap";
      const first = { google: { thoughtSignature: "G1" } };
      const second = { google: { thoughtSignature: "G2" } };
      const { assistant, chunks, replayed } = await streamAndReplay([
        delta("a", "one", first),
        delta(overlap ? "b" : "a", "two", second),
        { id: "a", type: "reasoning-end" },
        ...(overlap ? [{ id: "b", type: "reasoning-end" } as const] : []),
        stop,
      ]);
      expect(chunks.slice(0, -1)).toEqual([
        { type: "reasoning_delta", text: "one", signature: "G1" },
        { type: "reasoning_done" },
        { type: "reasoning_delta", text: "two", signature: "G2" },
        { type: "reasoning_done" },
      ]);
      expect([...assistant.parts]).toEqual([
        reasoning("one", first),
        reasoning("two", second),
      ]);
      expect(replayed).toEqual([
        { type: "reasoning", text: "one", providerOptions: first },
        { type: "reasoning", text: "two", providerOptions: second },
      ]);
    }
  );

  test("routes late signatures and encrypted content to the closed block without interrupting the open one", async () => {
    const first = {
      anthropic: { signature: "A" },
      openai: { reasoningEncryptedContent: "secret" },
    };
    const second = { anthropic: { signature: "B" } };
    const { assistant, chunks, replayed } = await streamAndReplay([
      { type: "reasoning-start", id: "a" },
      { type: "reasoning-start", id: "b", providerMetadata: second },
      delta("a", "one", {}),
      delta("b", "two", {}),
      { type: "reasoning-end", id: "a", providerMetadata: first },
      delta("b", "!", {}),
      { type: "reasoning-end", id: "b" },
      stop,
    ]);
    expect(chunks.slice(0, -1)).toEqual([
      { type: "reasoning_delta", text: "one" },
      { type: "reasoning_done" },
      { type: "reasoning_delta", text: "two", signature: "B" },
      { type: "reasoning_delta", text: "!" },
      { type: "reasoning_done" },
    ]);
    expect([...assistant.parts]).toEqual([
      reasoning("one", first),
      reasoning("two!", second),
    ]);
    expect(replayed).toEqual([
      { type: "reasoning", text: "one", providerOptions: first },
      { type: "reasoning", text: "two!", providerOptions: second },
    ]);
  });

  test.each([false, true])(
    "control: keeps a final empty signature delta on its text (replacement: %s)",
    async (replace) => {
      const final = { anthropic: { signature: "final" } };
      const { assistant, replayed } = await streamAndReplay([
        delta(
          "a",
          "one",
          replace ? { anthropic: { signature: "initial" } } : {}
        ),
        delta("a", "two", {}),
        delta("a", "", final),
        { type: "reasoning-end", id: "a", providerMetadata: final },
        stop,
      ]);
      expect([...assistant.parts]).toEqual([reasoning("onetwo", final)]);
      expect(replayed).toEqual([
        { type: "reasoning", text: "onetwo", providerOptions: final },
      ]);
    }
  );

  test("does not invent empty reasoning for a signature-only end", async () => {
    const { assistant, chunks, replayed } = await streamAndReplay([
      { type: "reasoning-start", id: "a" },
      {
        type: "reasoning-end",
        id: "a",
        providerMetadata: { anthropic: { signature: "unused" } },
      },
      { type: "text-delta", id: "t", delta: "answer" },
      stop,
    ]);
    expect(chunks.some((chunk) => chunk.type === "reasoning_delta")).toBe(
      false
    );
    expect([...assistant.parts]).toEqual([{ type: "text", text: "answer" }]);
    expect(replayed).toEqual([{ type: "text", text: "answer" }]);
  });

  test("replays all allowlisted reasoning fields from starts, deltas and ends without diagnostics", async () => {
    const encrypted = "X".repeat(180);
    const { assistant, chunks, replayed } = await streamAndReplay(
      [
        {
          type: "reasoning-start",
          id: "a",
          providerMetadata: {
            vertex: { thoughtSignature: "V", note: "noise" },
            azure: { reasoningEncryptedContent: "azure" },
          },
        },
        {
          type: "reasoning-delta",
          id: "a",
          delta: "one",
          providerMetadata: {
            anthropic: { signature: "A" },
            openai: { reasoningEncryptedContent: "enc-1", note: "noise" },
          },
        },
        {
          type: "reasoning-end",
          id: "a",
          providerMetadata: { google: { thoughtSignature: "G" } },
        },
        { type: "reasoning-start", id: "b" },
        { type: "reasoning-delta", id: "b", delta: "two" },
        {
          type: "reasoning-end",
          id: "b",
          providerMetadata: {
            openai: { reasoningEncryptedContent: encrypted, itemId: "noise" },
          },
        },
        {
          type: "reasoning-start",
          id: "c",
          providerMetadata: { anthropic: { redactedData: "sealed" } },
        },
        {
          type: "reasoning-end",
          id: "c",
          providerMetadata: { anthropic: { redactedData: "sealed-final" } },
        },
        stop,
      ],
      (chunk) => {
        if (chunk.type === "finish") {
          delete chunk.providerMetadata?.aiSdkBridge;
        }
        return chunk;
      }
    );
    const fields = {
      anthropic: { signature: "A" },
      azure: { reasoningEncryptedContent: "azure" },
      google: { thoughtSignature: "G" },
      vertex: { thoughtSignature: "V" },
      openai: { reasoningEncryptedContent: "enc-1" },
    };
    const blocks: {
      text: string;
      providerMetadata: SharedV3ProviderOptions;
    }[] = [
      { text: "one", providerMetadata: fields },
      {
        text: "two",
        providerMetadata: { openai: { reasoningEncryptedContent: encrypted } },
      },
      {
        text: "",
        providerMetadata: { anthropic: { redactedData: "sealed-final" } },
      },
    ];
    expect([...assistant.parts]).toEqual(
      blocks.map((block) => ({
        ...block,
        type: "reasoning",
        redacted: block.text === "",
      }))
    );
    expect(replayed).toEqual(
      blocks.map(({ text, providerMetadata }) => ({
        text,
        type: "reasoning",
        providerOptions: providerMetadata,
      }))
    );
    expect(
      chunks.flatMap((chunk) =>
        chunk.type === "reasoning_delta" && chunk.signature !== undefined
          ? [[chunk.text, chunk.signature]]
          : []
      )
    ).toEqual([
      ["one", "A"],
      ["", "V"],
      ["", "G"],
    ]);
  });

  test("persists live text between reasoning deltas and binds the late end to the right part", async () => {
    const first = { anthropic: { signature: "A" } };
    const second = { google: { thoughtSignature: "B" } };
    const { assistant } = await streamAndReplay([
      ...reasoningThenText(),
      { type: "reasoning-delta", id: "a", delta: "second" },
      { type: "text-delta", id: "t", delta: "more" },
      { type: "reasoning-end", id: "a", providerMetadata: second },
      stop,
    ]);
    expect([...assistant.parts]).toEqual([
      reasoning("first", first),
      { type: "text", text: "answer" },
      reasoning("second", second),
      { type: "text", text: "more" },
    ]);
  });

  test("completes a streamed tool turn when reasoning ends after text and the call", async () => {
    const input = '{"query":"one"}';
    const { calls, events, messages, result } = await runSearchTurn([
      ...reasoningThenText(),
      { type: "tool-input-start", id: "call-1", toolName: "search" },
      { type: "tool-input-delta", id: "call-1", delta: input },
      { type: "tool-input-end", id: "call-1" },
      { type: "tool-call", toolCallId: "call-1", toolName: "search", input },
      { type: "reasoning-end", id: "a" },
      {
        type: "finish",
        finishReason: { raw: "tool-calls", unified: "tool-calls" },
        usage: createUsage(4, 3),
      },
    ]);
    expect(result.status).toBe("completed");
    expect(
      events
        .map((event) => event.type)
        .filter(
          (type) =>
            type.startsWith("message.") ||
            type.startsWith("reasoning.") ||
            type.startsWith("text.") ||
            type.startsWith("tool_call.") ||
            type === "tool.start" ||
            type === "tool.result"
        )
    ).toEqual([
      "message.start",
      "reasoning.delta",
      "reasoning.done",
      "text.delta",
      "text.done",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "message.done",
      "tool.start",
      "tool.result",
      "message.start",
      "text.delta",
      "text.done",
      "message.done",
    ]);
    expect(calls).toEqual([{ query: "one" }]);
    const call = events.find((event) => event.type === "tool_call.start");
    if (!call) {
      throw new Error("missing streamed tool call");
    }
    expect(
      messages.flatMap((message) =>
        "role" in message && message.role === "assistant"
          ? [[...message.parts]]
          : []
      )
    ).toEqual([
      [
        reasoning("first", { anthropic: { signature: "A" } }),
        { type: "text", text: "answer" },
        {
          type: "tool_call",
          name: "search",
          input: { query: "one" },
          callId: call.callId,
          providerMetadata: { providerCallId: "call-1" },
        },
      ],
      [{ type: "text", text: "Done" }],
    ]);
  });

  test.each(["drop", "destination", "malformed", "extra signature"])(
    "rejects an entire binding record after stream mutation: %s",
    async (change) => {
      const { assistant } = await streamAndReplay(
        [
          { type: "reasoning-delta", id: "a", delta: "" },
          delta("a", "one", { anthropic: { signature: "A" } }),
          { type: "reasoning-end", id: "a" },
          delta("b", "two", { google: { thoughtSignature: "B" } }),
          { type: "reasoning-end", id: "b" },
          stop,
        ],
        (chunk) => {
          if (chunk.type === "reasoning_delta" && chunk.text === "") {
            if (change === "drop") {
              return null;
            }
            if (change === "extra signature") {
              return { ...chunk, signature: "extra" };
            }
          }
          if (
            (change === "destination" || change === "malformed") &&
            chunk.type === "finish" &&
            chunk.providerMetadata
          ) {
            const metadata = chunk.providerMetadata;
            metadata.reasoningDeltaBindings = JSON.parse(
              JSON.stringify(metadata.reasoningDeltaBindings).replace(
                '"google"',
                change === "malformed" ? "null" : '"openai"'
              )
            );
          }
          return chunk;
        }
      );
      expect(
        assistant.providerMetadata?.reasoningDeltaBindings
      ).toBeUndefined();
      expect([...assistant.parts]).toEqual([
        reasoning("one", { signature: "A" }),
        reasoning("two", { signature: "B" }),
      ]);
    }
  );

  test.each([false, true])(
    "preserves opaque finish metadata with signed reasoning: %s",
    async (signed) => {
      const opaque = { original: "value" };
      const { assistant, chunks } = await streamAndReplay([
        signed
          ? delta("a", "one", { google: { thoughtSignature: "G" } })
          : { type: "text-delta", id: "a", delta: "one" },
        ...(signed ? [{ id: "a", type: "reasoning-end" } as const] : []),
        { ...stop, providerMetadata: { reasoningDeltaBindings: opaque } },
      ]);
      const finish = chunks.find((chunk) => chunk.type === "finish");
      for (const metadata of [
        finish?.providerMetadata,
        assistant.providerMetadata,
      ]) {
        expect(metadata?.reasoningDeltaBindings).toEqual(opaque);
        expect(Object.keys(metadata ?? {}).toSorted()).toEqual([
          "aiSdkBridge",
          "reasoningDeltaBindings",
        ]);
      }
      if (signed) {
        expect(assistant.parts[0]?.providerMetadata).toEqual({
          signature: "G",
        });
      }
    }
  );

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

  test("replays signed reasoning around a redacted block from durable history, not screened diagnostics", async () => {
    const longSignature = "A".repeat(200);
    const credential = "authorization: Bearer synthetic-credential";
    const redactedData = "redacted-stream";
    const { assistant, chunks, messages, requests, replayed } =
      await streamAndReplay([
        { id: "first", type: "reasoning-start" },
        { delta: "First ", id: "first", type: "reasoning-delta" },
        {
          delta: "thought",
          id: "first",
          providerMetadata: {
            anthropic: {
              note: "diagnostic-only",
              signature: longSignature,
            },
            trace: { header: credential },
          },
          type: "reasoning-delta",
        },
        { id: "first", type: "reasoning-end" },
        {
          id: "hidden",
          providerMetadata: {
            anthropic: { note: "diagnostic-only", redactedData },
          },
          type: "reasoning-start",
        },
        { id: "hidden", type: "reasoning-end" },
        { id: "last", type: "reasoning-start" },
        {
          delta: "Last ",
          id: "last",
          providerMetadata: { google: { thoughtSignature: "sig-last" } },
          type: "reasoning-delta",
        },
        { delta: "thought", id: "last", type: "reasoning-delta" },
        { id: "last", type: "reasoning-end" },
        stop,
      ]);
    const deltas = chunks.filter((chunk) => chunk.type === "reasoning_delta");
    expect(deltas).toEqual([
      { text: "First ", type: "reasoning_delta" },
      { signature: longSignature, text: "thought", type: "reasoning_delta" },
      { text: "", type: "reasoning_delta" },
      { signature: "sig-last", text: "Last ", type: "reasoning_delta" },
      { text: "thought", type: "reasoning_delta" },
    ]);
    const finish = chunks.find((chunk) => chunk.type === "finish");
    const diagnostics = finish?.providerMetadata?.aiSdkBridge;
    expect(diagnostics).toMatchObject({
      streamPartMetadata: [
        {
          id: "first",
          providerMetadata: {
            anthropic: { note: "diagnostic-only", signature: "[redacted]" },
            trace: { header: "[redacted]" },
          },
        },
        { id: "hidden" },
        { id: "last" },
      ],
    });
    expect(JSON.stringify(finish)).not.toContain(longSignature);
    expect(JSON.stringify(chunks)).not.toContain("synthetic-credential");
    expect(JSON.stringify(messages)).not.toContain("synthetic-credential");
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain("synthetic-credential");
    expect(JSON.stringify(requests)).not.toContain("diagnostic-only");
    const signature = deltas[1]?.signature;
    const thoughtSignature = deltas[3]?.signature;
    if (signature === undefined || thoughtSignature === undefined) {
      throw new Error("missing canonical reasoning signatures");
    }
    const blocks = [
      reasoning("First thought", { anthropic: { signature } }),
      reasoning("", { anthropic: { redactedData } }, true),
      reasoning("Last thought", { google: { thoughtSignature } }),
    ];
    expect([...assistant.parts]).toEqual(blocks);
    expect(replayed).toEqual(
      blocks.map(({ providerMetadata, text, type }) => ({
        providerOptions: providerMetadata,
        text,
        type,
      }))
    );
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
