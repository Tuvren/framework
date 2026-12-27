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

import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  ProviderStreamChunk,
  TuvrenProvider,
} from "@tuvren/core/provider";

import { createReActRunner } from "../src/index.ts";
import {
  createRunnerExecutionContext,
  waitFor,
} from "./react-runner-test-helpers.ts";

const runReasoningStream = async (
  providerMetadata: Record<string, unknown>,
  chunks: ProviderStreamChunk[]
) => {
  const provider: TuvrenProvider = {
    id: "provider",
    generate: () => {
      throw new Error("unexpected generate");
    },
    async *stream() {
      yield* chunks;
      yield { type: "finish", finishReason: "stop", providerMetadata };
    },
  };
  return await createReActRunner({ providerCallMode: "stream" })
    .create()
    .execute(
      createRunnerExecutionContext({
        config: { model: provider, name: "primary" },
        emittedEvents: [],
      })
    );
};

const signedAndEmpty: ProviderStreamChunk[] = [
  { type: "reasoning_delta", text: "first", signature: "A" },
  { type: "reasoning_done" },
  { type: "reasoning_delta", text: "" },
  { type: "reasoning_done" },
];

const signedPart = (text: string, signature: string) => ({
  type: "reasoning" as const,
  text,
  redacted: false,
  providerMetadata: { signature },
});
const sealedPart = (redactedData: string) => ({
  type: "reasoning" as const,
  text: "",
  redacted: true,
  providerMetadata: { anthropic: { redactedData } },
});

const entry = (
  id: string,
  providerMetadata: unknown,
  type = "reasoning-delta"
) => ({ id, type, providerMetadata });
const trail = (id: string, redactedData: string) =>
  entry(
    id,
    {
      anthropic: { redactedData, note: "ignore" },
      trace: { id: "noise" },
    },
    "reasoning-start"
  );
const wrongBlock = entry(
  "signed",
  { anthropic: { signature: "A", redactedData: "not-for-empty" } },
  "reasoning-start"
);

describe("runner-react streamed mapping", () => {
  test("recovers only legacy redacted payloads for empty unsigned blocks in order", async () => {
    const providerMetadata = {
      aiSdkBridge: {
        streamPartMetadata: [
          entry("a", {
            anthropic: { signature: "[redacted]", redactedData: "not-for-b" },
          }),
          trail("b", "sealed-1"),
          entry("c", { google: { thoughtSignature: "wrong" } }),
          trail("d", "sealed-2"),
        ],
      },
    };
    const result = await runReasoningStream(providerMetadata, [
      ...signedAndEmpty,
      { type: "reasoning_delta", text: "last", signature: "B" },
      { type: "reasoning_done" },
      { type: "reasoning_delta", text: "" },
      { type: "reasoning_done" },
    ]);
    expect(result.messages).toEqual([
      {
        role: "assistant",
        providerMetadata,
        parts: [
          signedPart("first", "A"),
          sealedPart("sealed-1"),
          signedPart("last", "B"),
          sealedPart("sealed-2"),
        ],
      },
    ]);
  });

  test("control: screened placeholders cannot restore legacy redacted reasoning", async () => {
    const result = await runReasoningStream(
      { aiSdkBridge: { streamPartMetadata: [trail("b", "[redacted]")] } },
      [{ type: "reasoning_delta", text: "" }, { type: "reasoning_done" }]
    );
    expect(result.resolution).toMatchObject({
      type: "fail",
      error: { code: "react_runner_invalid_provider_stream" },
    });
  });

  test("restores the empty block from a sparse legacy trail", async () => {
    const result = await runReasoningStream(
      {
        aiSdkBridge: {
          streamPartMetadata: [
            entry("a", { anthropic: { signature: "A" } }),
            trail("b", "sealed"),
            entry("c", { trace: { note: "noise" } }),
          ],
        },
      },
      [
        ...signedAndEmpty,
        { type: "reasoning_delta", text: "third" },
        { type: "reasoning_done" },
        { type: "reasoning_delta", text: "last" },
        { type: "reasoning_done" },
      ]
    );
    expect(result.messages?.[0]).toMatchObject({
      role: "assistant",
      parts: [
        signedPart("first", "A"),
        sealedPart("sealed"),
        { type: "reasoning", text: "third", redacted: false },
        { type: "reasoning", text: "last", redacted: false },
      ],
    });
  });

  test.each([
    ["wrong block", [wrongBlock]],
    [
      "control: extra entry",
      [
        wrongBlock,
        entry("empty", { anthropic: { note: "noise" } }, "reasoning-start"),
      ],
    ],
    ["mismatched count", [trail("a", "first"), trail("b", "second")]],
    [
      "late signature",
      [
        trail("a", "wrong"),
        entry("a", { google: { thoughtSignature: "A" } }, "reasoning-end"),
      ],
    ],
  ] as const)(
    "does not restore ambiguous legacy redaction: %s",
    async (_, streamPartMetadata) => {
      const result = await runReasoningStream(
        { aiSdkBridge: { streamPartMetadata } },
        signedAndEmpty
      );
      expect(result.resolution).toMatchObject({
        type: "fail",
        error: { code: "react_runner_invalid_provider_stream" },
      });
    }
  );

  test("does not interpret or delete another provider's opaque reasoningDeltaBindings", async () => {
    const providerMetadata = {
      reasoningDeltaBindings: { 0: { namespace: "other", key: "token" } },
    };
    const result = await runReasoningStream(providerMetadata, [
      { type: "reasoning_delta", text: "one", signature: "A" },
      { type: "reasoning_done" },
    ]);
    expect(result.messages).toEqual([
      {
        role: "assistant",
        providerMetadata,
        parts: [signedPart("one", "A")],
      },
    ]);
  });
  test("streams canonical tool-call events and preserves provider call metadata", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          name: "search",
          providerCallId: "native-call-1",
          type: "tool_call_start",
        } as const;
        yield {
          delta: '{"query":"runtime"}',
          providerCallId: "native-call-1",
          type: "tool_call_args_delta",
        } as const;
        yield {
          input: { query: "runtime" },
          name: "search",
          providerCallId: "native-call-1",
          providerMetadata: {
            google: {
              thoughtSignature: "tool-thought-1",
            },
          },
          type: "tool_call_done",
        } as const;
        yield {
          finishReason: "tool_call",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
      toolExecutionMode: "parallel",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution).toEqual({
      type: "continue_iteration",
    });
    expect(result.toolExecutionMode).toBe("parallel");
    const firstMessage = result.messages?.[0];

    if (firstMessage?.role !== "assistant") {
      throw new Error("expected an assistant message");
    }

    const [firstPart] = firstMessage.parts;

    if (firstPart?.type !== "tool_call") {
      throw new Error("expected a tool call");
    }

    expect(firstPart.input).toEqual({ query: "runtime" });
    expect(firstPart.name).toBe("search");
    expect(firstPart.callId).not.toBe("native-call-1");
    expect(firstPart.providerMetadata).toEqual({
      google: {
        thoughtSignature: "tool-thought-1",
      },
      providerCallId: "native-call-1",
    });
    expect(
      emittedEvents.find(
        (
          event
        ): event is Extract<TuvrenStreamEvent, { type: "tool_call.done" }> =>
          event.type === "tool_call.done"
      )
    ).toMatchObject({
      providerMetadata: {
        google: {
          thoughtSignature: "tool-thought-1",
        },
      },
    });
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "message.done",
    ]);
  });

  test("emits streamed assistant events before the provider stream finishes", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    let settled = false;
    const { promise: streamGate, resolve } = Promise.withResolvers<null>();
    const releaseStream = (): void => {
      resolve(null);
    };
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          text: "live output",
          type: "text_delta",
        } as const;
        await streamGate;
        yield {
          finishReason: "stop",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
    }).create();

    const execution = runner
      .execute(
        createRunnerExecutionContext({
          config: {
            model: provider,
            name: "primary",
          },
          emittedEvents,
        })
      )
      .finally(() => {
        settled = true;
      });

    await waitFor(() =>
      emittedEvents.some((event) => event.type === "text.delta")
    );

    expect(settled).toBe(false);
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "text.delta",
    ]);

    releaseStream();

    const result = await execution;

    expect(result.resolution).toEqual({
      reason: "done",
      type: "end_turn",
    });
  });

  test("maps reasoning and structured parts from streamed provider responses", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          signature: "sig-1",
          text: "internal reasoning",
          type: "reasoning_delta",
        } as const;
        yield {
          type: "reasoning_done",
        } as const;
        yield {
          delta: '{"answer":"ok"}',
          type: "structured_delta",
        } as const;
        yield {
          data: { answer: "ok" },
          name: "answer",
          type: "structured_done",
        } as const;
        yield {
          finishReason: "stop",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution).toEqual({
      reason: "done",
      type: "end_turn",
    });
    expect(result.messages).toEqual([
      {
        parts: [
          {
            providerMetadata: {
              signature: "sig-1",
            },
            redacted: false,
            text: "internal reasoning",
            type: "reasoning",
          },
          {
            data: { answer: "ok" },
            name: "answer",
            type: "structured",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "reasoning.delta",
      "reasoning.done",
      "structured.delta",
      "structured.done",
      "message.done",
    ]);
  });

  test("closes reasoning before streamed tool calls when the provider ends reasoning late", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          text: "thinking through the weather lookup",
          type: "reasoning_delta",
        } as const;
        yield {
          name: "weather",
          providerCallId: "native-call-1",
          type: "tool_call_start",
        } as const;
        yield {
          delta: '{"location":"London","unit":"celsius"}',
          providerCallId: "native-call-1",
          type: "tool_call_args_delta",
        } as const;
        yield {
          input: {
            location: "London",
            unit: "celsius",
          },
          name: "weather",
          providerCallId: "native-call-1",
          type: "tool_call_done",
        } as const;
        yield {
          type: "reasoning_done",
        } as const;
        yield {
          finishReason: "tool_call",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
      toolExecutionMode: "parallel",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution).toEqual({
      type: "continue_iteration",
    });
    const toolCall = result.messages
      ?.flatMap((message) => ("parts" in message ? message.parts : []))
      .find((part) => part.type === "tool_call");

    if (toolCall?.type !== "tool_call") {
      throw new Error("expected a tool call");
    }

    expect(typeof toolCall.callId).toBe("string");

    expect(result.messages).toEqual([
      {
        parts: [
          {
            providerMetadata: undefined,
            redacted: false,
            text: "thinking through the weather lookup",
            type: "reasoning",
          },
          {
            callId: toolCall.callId,
            input: {
              location: "London",
              unit: "celsius",
            },
            name: "weather",
            providerMetadata: {
              providerCallId: "native-call-1",
            },
            type: "tool_call",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "reasoning.delta",
      "reasoning.done",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "message.done",
    ]);
  });

  test("closes reasoning and text before streamed tool calls when the provider ends reasoning late", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          text: "thinking through the weather lookup",
          type: "reasoning_delta",
        } as const;
        yield {
          text: "Checking London before calling the weather tool.",
          type: "text_delta",
        } as const;
        yield {
          name: "weather",
          providerCallId: "native-call-1",
          type: "tool_call_start",
        } as const;
        yield {
          delta: '{"location":"London","unit":"celsius"}',
          providerCallId: "native-call-1",
          type: "tool_call_args_delta",
        } as const;
        yield {
          input: {
            location: "London",
            unit: "celsius",
          },
          name: "weather",
          providerCallId: "native-call-1",
          type: "tool_call_done",
        } as const;
        yield {
          type: "reasoning_done",
        } as const;
        yield {
          finishReason: "tool_call",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
      toolExecutionMode: "parallel",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution).toEqual({
      type: "continue_iteration",
    });
    const toolCall = result.messages
      ?.flatMap((message) => ("parts" in message ? message.parts : []))
      .find((part) => part.type === "tool_call");

    if (toolCall?.type !== "tool_call") {
      throw new Error("expected a tool call");
    }

    expect(typeof toolCall.callId).toBe("string");

    expect(result.messages).toEqual([
      {
        parts: [
          {
            providerMetadata: undefined,
            redacted: false,
            text: "thinking through the weather lookup",
            type: "reasoning",
          },
          {
            providerMetadata: undefined,
            text: "Checking London before calling the weather tool.",
            type: "text",
          },
          {
            callId: toolCall.callId,
            input: {
              location: "London",
              unit: "celsius",
            },
            name: "weather",
            providerMetadata: {
              providerCallId: "native-call-1",
            },
            type: "tool_call",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "reasoning.delta",
      "reasoning.done",
      "text.delta",
      "text.done",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "message.done",
    ]);
  });

  test("creates a new reasoning part after reasoning has already completed", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          text: "first",
          type: "reasoning_delta",
        } as const;
        yield {
          type: "reasoning_done",
        } as const;
        yield {
          text: "second",
          type: "reasoning_delta",
        } as const;
        yield {
          type: "reasoning_done",
        } as const;
        yield {
          finishReason: "stop",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
      toolExecutionMode: "parallel",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.messages).toEqual([
      {
        parts: [
          {
            providerMetadata: undefined,
            redacted: false,
            text: "first",
            type: "reasoning",
          },
          {
            providerMetadata: undefined,
            redacted: false,
            text: "second",
            type: "reasoning",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "reasoning.delta",
      "reasoning.done",
      "reasoning.delta",
      "reasoning.done",
      "message.done",
    ]);
  });

  test("synthesizes structured deltas when provider streams final structured data only", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        const structuredDone = {
          data: { answer: "ok" },
          name: "answer",
          type: "structured_done",
        } satisfies ProviderStreamChunk;
        const finish = {
          finishReason: "stop",
          type: "finish",
        } satisfies ProviderStreamChunk;

        yield structuredDone;
        yield finish;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution).toEqual({
      reason: "done",
      type: "end_turn",
    });
    expect(result.messages).toEqual([
      {
        parts: [
          {
            data: { answer: "ok" },
            name: "answer",
            type: "structured",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "structured.delta",
      "structured.done",
      "message.done",
    ]);
    expect(
      emittedEvents.find(
        (
          event
        ): event is Extract<TuvrenStreamEvent, { type: "structured.delta" }> =>
          event.type === "structured.delta"
      )
    ).toMatchObject({
      delta: '{"answer":"ok"}',
    });
  });

  test("synthesizes tool-call args deltas when provider streams complete tool calls without incremental args chunks", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          name: "search",
          providerCallId: "native-call-1",
          type: "tool_call_start",
        } as const;
        yield {
          input: { query: "runtime" },
          name: "search",
          providerCallId: "native-call-1",
          type: "tool_call_done",
        } as const;
        yield {
          finishReason: "tool_call",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
      toolExecutionMode: "parallel",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution).toEqual({
      type: "continue_iteration",
    });
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "message.done",
    ]);
    expect(
      emittedEvents.find(
        (
          event
        ): event is Extract<
          TuvrenStreamEvent,
          { type: "tool_call.args_delta" }
        > => event.type === "tool_call.args_delta"
      )
    ).toMatchObject({
      delta: '{"query":"runtime"}',
    });
  });

  test("fails hard when a provider stream finishes before tool_call_done", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          name: "search",
          providerCallId: "native-call-1",
          type: "tool_call_start",
        } as const;
        yield {
          finishReason: "tool_call",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution.type).toBe("fail");

    if (result.resolution.type !== "fail") {
      throw new Error("expected a fail resolution");
    }

    expect(result.resolution.fatality).toBe("hard");
    expect(result.resolution.error).toMatchObject({
      code: "react_runner_invalid_provider_stream",
    });
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "tool_call.start",
    ]);
  });

  test("fails hard when a provider stream finishes before structured_done", async () => {
    const emittedEvents: TuvrenStreamEvent[] = [];
    const provider = {
      async generate() {
        await Promise.resolve();
        throw new Error("generate should not be called");
      },
      id: "provider",
      async *stream() {
        yield {
          delta: '{"answer":"yes"}',
          type: "structured_delta",
        } as const;
        yield {
          finishReason: "stop",
          type: "finish",
        } as const;
      },
    } satisfies TuvrenProvider;
    const runner = createReActRunner({
      providerCallMode: "stream",
    }).create();

    const result = await runner.execute(
      createRunnerExecutionContext({
        config: {
          model: provider,
          name: "primary",
        },
        emittedEvents,
      })
    );

    expect(result.resolution.type).toBe("fail");

    if (result.resolution.type !== "fail") {
      throw new Error("expected a fail resolution");
    }

    expect(result.resolution.fatality).toBe("hard");
    expect(result.resolution.error).toMatchObject({
      code: "react_runner_invalid_provider_stream",
    });
    expect(emittedEvents.map((event) => event.type)).toEqual([
      "message.start",
      "structured.delta",
    ]);
  });
});
