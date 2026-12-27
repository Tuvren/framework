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

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { TuvrenProviderError } from "@tuvren/core";
import { assertProviderFinishChunk } from "@tuvren/provider-testkit";

import { createAiSdkProviderBridge } from "../src/index.ts";
import {
  collectAsyncIterable,
  createGenerateResult,
  createMockModel,
  createUsage,
  captureRejection,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

const trackedStream = (parts: LanguageModelV3StreamPart[]) => {
  const state = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<LanguageModelV3StreamPart>(
    {
      pull(controller) {
        const part = parts.at(state.pulls);
        state.pulls += 1;
        if (part === undefined) {
          controller.close();
        } else {
          controller.enqueue(part);
        }
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  const bridge = createAiSdkProviderBridge({
    model: createMockModel({ doStream: () => ({ stream }) }),
  });
  return { chunks: bridge.stream({ messages: [] }), state, stream };
};

describe("provider-bridge-ai-sdk tool-call normalization", () => {
  test.each(["finish", "EOF"])(
    "streams resumed blocks in arrival order around text and tools through %s",
    async (terminal) => {
      const tail: LanguageModelV3StreamPart[] =
        terminal === "EOF"
          ? []
          : [
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: createUsage(3, 2),
              },
            ];
      const bridge = createAiSdkProviderBridge({
        model: createMockModel({
          doStream: () => ({
            stream: streamFromParts([
              { type: "reasoning-delta", id: "a", delta: "a1" },
              { type: "reasoning-delta", id: "b", delta: "b1" },
              { type: "text-delta", id: "t", delta: "answer" },
              {
                type: "tool-call",
                toolName: "lookup",
                toolCallId: "call",
                input: "{}",
              },
              { type: "reasoning-delta", id: "b", delta: "b2" },
              { type: "reasoning-end", id: "b" },
              { type: "reasoning-delta", id: "a", delta: "a2" },
              { type: "reasoning-delta", id: "c", delta: "c1" },
              ...tail,
            ]),
          }),
        }),
      });
      const chunks = await collectAsyncIterable(
        bridge.stream({ messages: [] })
      );
      expect(
        chunks.map((chunk) => ("text" in chunk ? chunk.text : chunk.type))
      ).toEqual([
        "a1",
        "reasoning_done",
        "b1",
        "answer",
        "tool_call_start",
        "tool_call_args_delta",
        "tool_call_done",
        "reasoning_done",
        "b2",
        "reasoning_done",
        "a2",
        "reasoning_done",
        "c1",
        "reasoning_done",
        ...tail.map(() => "finish"),
      ]);
    }
  );

  test("delivers overlapping reasoning, text and tools before pulling another SDK part", async () => {
    const { chunks, state } = trackedStream([
      { type: "reasoning-start", id: "a" },
      { type: "reasoning-delta", id: "a", delta: "thinking" },
      { type: "text-delta", id: "t", delta: "answer" },
      { type: "tool-call", toolName: "lookup", toolCallId: "c", input: "{}" },
      { type: "reasoning-delta", id: "b", delta: "next" },
      { type: "text-delta", id: "u", delta: "queued" },
      { type: "reasoning-end", id: "a" },
      { type: "text-delta", id: "u", delta: "live" },
      { type: "reasoning-end", id: "b" },
    ]);
    const observed = [];
    for await (const chunk of chunks) {
      observed.push([chunk.type, state.pulls]);
    }
    expect(observed).toEqual([
      ["reasoning_delta", 2],
      ["text_delta", 3],
      ["tool_call_start", 4],
      ["tool_call_args_delta", 4],
      ["tool_call_done", 4],
      ["reasoning_done", 5],
      ["reasoning_delta", 5],
      ["text_delta", 6],
      ["text_delta", 8],
      ["reasoning_done", 9],
    ]);
  });

  test.each(["return", "file"])(
    "stops pulling overlapping reasoning on %s",
    async (reason) => {
      const { chunks, state, stream } = trackedStream([
        { type: "reasoning-delta", id: "a", delta: "one" },
        { type: "reasoning-delta", id: "b", delta: "two" },
        { type: "file", data: "Zm9v", mediaType: "text/plain" },
        { type: "error", error: new Error("too late") },
      ]);
      const iterator = chunks[Symbol.asyncIterator]();
      await iterator.next();
      const pending = iterator.next();
      if (reason === "return") {
        await Promise.all([pending, iterator.return?.()]);
        expect(state.pulls).toBe(2);
      } else {
        await pending;
        await iterator.next();
        const error = await captureRejection(iterator.next());
        expect(error).toMatchObject({ code: "unsupported_ai_sdk_stream_part" });
        expect(state.pulls).toBe(3);
      }
      expect(state.cancelled).toBe(true);
      expect(stream.locked).toBe(false);
    }
  );

  test("control: sequential reasoning deltas and ends stream before the next SDK part", async () => {
    const stream = new TransformStream<
      LanguageModelV3StreamPart,
      LanguageModelV3StreamPart
    >();
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({ doStream: () => ({ stream: stream.readable }) }),
    });
    const writer = stream.writable.getWriter();
    const iterator = bridge.stream({ messages: [] })[Symbol.asyncIterator]();
    const first = iterator.next();
    await writer.write({ type: "reasoning-start", id: "a" });
    await writer.write({ type: "reasoning-delta", id: "a", delta: "first" });
    const delta = await first;
    expect(delta.value).toEqual({
      type: "reasoning_delta",
      text: "first",
    });
    const end = iterator.next();
    await writer.write({ type: "reasoning-end", id: "a" });
    const done = await end;
    expect(done.value).toEqual({ type: "reasoning_done" });
    await writer.close();
    const terminal = await iterator.next();
    expect(terminal.done).toBe(true);
  });

  test("keeps call-start order when a later streamed tool call finishes first", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              { id: "first", toolName: "search", type: "tool-input-start" },
              { id: "second", toolName: "lookup", type: "tool-input-start" },
              { delta: '{"id":"two"}', id: "second", type: "tool-input-delta" },
              { id: "second", type: "tool-input-end" },
              {
                input: '{"id":"two"}',
                toolCallId: "second",
                toolName: "lookup",
                type: "tool-call",
              },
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
                finishReason: { raw: "tool-calls", unified: "tool-calls" },
                type: "finish",
                usage: createUsage(4, 2),
              },
            ]),
          };
        },
      }),
    });

    const chunks = await collectAsyncIterable(bridge.stream({ messages: [] }));

    expect(
      chunks.map((chunk) => [
        chunk.type,
        "providerCallId" in chunk ? chunk.providerCallId : undefined,
      ])
    ).toEqual([
      ["tool_call_start", "first"],
      ["tool_call_args_delta", "first"],
      ["tool_call_done", "first"],
      ["tool_call_start", "second"],
      ["tool_call_args_delta", "second"],
      ["tool_call_done", "second"],
      ["finish", undefined],
    ]);
  });

  test("allows tool-call-only generate turns when structured output is requested", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate() {
          await Promise.resolve();
          return createGenerateResult({
            content: [
              {
                input: '{"query":"docs"}',
                toolCallId: "call-1",
                toolName: "search",
                type: "tool-call",
              },
            ],
            finishReason: {
              raw: "tool-calls",
              unified: "tool-calls",
            },
          });
        },
      }),
    });

    const response = await bridge.generate({
      messages: [
        {
          parts: [{ text: "Search", type: "text" }],
          role: "user",
        },
      ],
      responseFormat: {
        name: "answer",
        schema: {
          properties: {
            answer: {
              type: "string",
            },
          },
          required: ["answer"],
          type: "object",
        },
      },
    });

    expect(response.finishReason).toBe("tool_call");
    expect(response.parts).toHaveLength(1);
    const [part] = response.parts;
    expect(part?.type).toBe("tool_call");
    if (part?.type !== "tool_call") {
      throw new TypeError("expected a tool_call response part");
    }
    expect(typeof part.callId).toBe("string");
    expect(part.input).toEqual({ query: "docs" });
    expect(part.name).toBe("search");
    expect(part.providerMetadata).toEqual({ providerCallId: "call-1" });
  });

  test("normalizes generated tool-call finish reasons when a provider reports stop", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate() {
          await Promise.resolve();
          return createGenerateResult({
            content: [
              {
                input: '{"query":"docs"}',
                toolCallId: "call-1",
                toolName: "search",
                type: "tool-call",
              },
            ],
            finishReason: {
              raw: "STOP",
              unified: "stop",
            },
          });
        },
        provider: "google",
      }),
    });

    const response = await bridge.generate({
      messages: [
        {
          parts: [{ text: "Search", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(response.finishReason).toBe("tool_call");
  });

  test("marks generated Anthropic redacted thinking as redacted reasoning", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate() {
          await Promise.resolve();
          return createGenerateResult({
            content: [
              {
                providerMetadata: {
                  anthropic: {
                    redactedData: "redacted-thinking",
                  },
                },
                text: "",
                type: "reasoning",
              },
            ],
          });
        },
      }),
    });

    const response = await bridge.generate({
      messages: [
        {
          parts: [{ text: "Think", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(response.parts).toEqual([
      {
        providerMetadata: {
          anthropic: {
            redactedData: "redacted-thinking",
          },
        },
        redacted: true,
        text: "",
        type: "reasoning",
      },
    ]);
  });

  test("allows tool-call-only streamed turns when structured output is requested", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "call-1",
                providerMetadata: {
                  google: {
                    thoughtSignature: "tool-thought-1",
                  },
                },
                toolName: "search",
                type: "tool-input-start",
              },
              {
                delta: '{"query":"docs"}',
                id: "call-1",
                type: "tool-input-delta",
              },
              {
                id: "call-1",
                type: "tool-input-end",
              },
              {
                finishReason: {
                  raw: "tool-calls",
                  unified: "tool-calls",
                },
                type: "finish",
                usage: createUsage(4, 2),
              },
            ]),
          };
        },
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [
          {
            parts: [{ text: "Search", type: "text" }],
            role: "user",
          },
        ],
        responseFormat: {
          name: "answer",
          schema: {
            properties: {
              answer: {
                type: "string",
              },
            },
            required: ["answer"],
            type: "object",
          },
        },
      })
    );

    expect(chunks.slice(0, 3)).toEqual([
      {
        name: "search",
        providerCallId: "call-1",
        type: "tool_call_start",
      },
      {
        delta: '{"query":"docs"}',
        providerCallId: "call-1",
        type: "tool_call_args_delta",
      },
      {
        input: {
          query: "docs",
        },
        name: "search",
        providerCallId: "call-1",
        providerMetadata: {
          google: {
            thoughtSignature: "tool-thought-1",
          },
        },
        type: "tool_call_done",
      },
    ]);
    expect(chunks[3]).toMatchObject({
      finishReason: "tool_call",
      providerMetadata: {
        aiSdkBridge: {
          rawParts: [],
          rawUsage: {
            inputTokens: {
              cacheRead: 1,
              cacheWrite: 0,
              noCache: 3,
              total: 4,
            },
            outputTokens: {
              reasoning: 0,
              text: 2,
              total: 2,
            },
            raw: {
              provider: "mock-provider",
            },
          },
          response: {},
          sources: [],
          streamPartMetadata: [
            {
              id: "call-1",
              providerMetadata: {
                google: {
                  thoughtSignature: "tool-thought-1",
                },
              },
              type: "tool-input-start",
            },
          ],
          warnings: [],
        },
      },
      type: "finish",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
      },
    });
  });

  test("normalizes streamed Gemini function-call finish reasons from provider fallbacks", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "call-1",
                toolName: "search",
                type: "tool-input-start",
              },
              {
                delta: '{"query":"docs"}',
                id: "call-1",
                type: "tool-input-delta",
              },
              {
                id: "call-1",
                type: "tool-input-end",
              },
              {
                finishReason: {
                  raw: "FUNCTION_CALL",
                  unified: "other",
                },
                type: "finish",
                usage: createUsage(3, 1),
              },
            ]),
          };
        },
        provider: "google",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [
          {
            parts: [{ text: "Search", type: "text" }],
            role: "user",
          },
        ],
      })
    );

    expect(assertProviderFinishChunk(chunks, "tool_call").usage).toEqual({
      inputTokens: 3,
      outputTokens: 1,
    });
  });

  test("preserves incremental tool-call metadata when the closing tool-call omits it", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "call-1",
                providerMetadata: {
                  google: {
                    thoughtSignature: "tool-thought-1",
                  },
                },
                toolName: "search",
                type: "tool-input-start",
              },
              {
                delta: '{"query":"docs"}',
                id: "call-1",
                type: "tool-input-delta",
              },
              {
                input: '{"query":"docs"}',
                toolCallId: "call-1",
                toolName: "search",
                type: "tool-call",
              },
              {
                finishReason: {
                  raw: "FUNCTION_CALL",
                  unified: "other",
                },
                type: "finish",
                usage: createUsage(3, 1),
              },
            ]),
          };
        },
        provider: "google",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [
          {
            parts: [{ text: "Search", type: "text" }],
            role: "user",
          },
        ],
      })
    );

    expect(chunks.slice(0, 3)).toEqual([
      {
        name: "search",
        providerCallId: "call-1",
        type: "tool_call_start",
      },
      {
        delta: '{"query":"docs"}',
        providerCallId: "call-1",
        type: "tool_call_args_delta",
      },
      {
        input: {
          query: "docs",
        },
        name: "search",
        providerCallId: "call-1",
        providerMetadata: {
          google: {
            thoughtSignature: "tool-thought-1",
          },
        },
        type: "tool_call_done",
      },
    ]);
    expect(assertProviderFinishChunk(chunks, "tool_call").usage).toEqual({
      inputTokens: 3,
      outputTokens: 1,
    });
  });

  test("merges late tool-call metadata after tool-input-end before emitting done", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "call-1",
                toolName: "search",
                type: "tool-input-start",
              },
              {
                delta: '{"query":"docs"}',
                id: "call-1",
                type: "tool-input-delta",
              },
              {
                id: "call-1",
                type: "tool-input-end",
              },
              {
                input: '{"query":"docs"}',
                providerMetadata: {
                  google: {
                    thoughtSignature: "tool-thought-2",
                  },
                },
                toolCallId: "call-1",
                toolName: "search",
                type: "tool-call",
              },
              {
                finishReason: {
                  raw: "FUNCTION_CALL",
                  unified: "other",
                },
                type: "finish",
                usage: createUsage(3, 1),
              },
            ]),
          };
        },
        provider: "google",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [
          {
            parts: [{ text: "Search", type: "text" }],
            role: "user",
          },
        ],
      })
    );

    expect(chunks.slice(0, 3)).toEqual([
      {
        name: "search",
        providerCallId: "call-1",
        type: "tool_call_start",
      },
      {
        delta: '{"query":"docs"}',
        providerCallId: "call-1",
        type: "tool_call_args_delta",
      },
      {
        input: {
          query: "docs",
        },
        name: "search",
        providerCallId: "call-1",
        providerMetadata: {
          google: {
            thoughtSignature: "tool-thought-2",
          },
        },
        type: "tool_call_done",
      },
    ]);
    expect(chunks[3]).toMatchObject({
      finishReason: "tool_call",
      providerMetadata: {
        aiSdkBridge: {
          streamPartMetadata: [
            {
              toolCallId: "call-1",
              type: "tool-call",
            },
          ],
        },
      },
      type: "finish",
    });
  });

  test("does not normalize malformed function-call errors into tool-call finishes", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "call-1",
                toolName: "search",
                type: "tool-input-start",
              },
              {
                delta: '{"query":',
                id: "call-1",
                type: "tool-input-delta",
              },
              {
                finishReason: {
                  raw: "MALFORMED_FUNCTION_CALL",
                  unified: "error",
                },
                type: "finish",
                usage: createUsage(3, 1),
              },
            ]),
          };
        },
        provider: "google",
      }),
    });

    const rejection = await captureRejection(
      collectAsyncIterable(
        bridge.stream({
          messages: [
            {
              parts: [{ text: "Search", type: "text" }],
              role: "user",
            },
          ],
        })
      )
    );
    expect(rejection).toBeInstanceOf(TuvrenProviderError);
  });

  test("preserves streamed Google reasoning thought signatures in reasoning chunks", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doStream() {
          await Promise.resolve();
          return {
            stream: streamFromParts([
              {
                id: "reasoning-1",
                providerMetadata: {
                  google: {
                    thoughtSignature: "thought-2",
                  },
                },
                type: "reasoning-start",
              },
              {
                delta: "Reasoning",
                id: "reasoning-1",
                providerMetadata: {
                  google: {
                    thoughtSignature: "thought-2",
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
                usage: createUsage(3, 2),
              },
            ]),
          };
        },
        provider: "google",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [
          {
            parts: [{ text: "Think", type: "text" }],
            role: "user",
          },
        ],
      })
    );

    expect(chunks).toEqual([
      {
        signature: "thought-2",
        text: "Reasoning",
        type: "reasoning_delta",
      },
      {
        type: "reasoning_done",
      },
      {
        finishReason: "stop",
        providerMetadata: {
          aiSdkBridge: {
            rawParts: [],
            rawUsage: {
              inputTokens: {
                cacheRead: 1,
                cacheWrite: 0,
                noCache: 2,
                total: 3,
              },
              outputTokens: {
                reasoning: 0,
                text: 2,
                total: 2,
              },
              raw: {
                provider: "mock-provider",
              },
            },
            requestBody: undefined,
            response: {
              headers: undefined,
              metadata: undefined,
            },
            sources: [],
            streamPartMetadata: [
              {
                id: "reasoning-1",
                providerMetadata: {
                  google: {
                    thoughtSignature: "thought-2",
                  },
                },
                type: "reasoning-start",
              },
              {
                id: "reasoning-1",
                providerMetadata: {
                  google: {
                    thoughtSignature: "thought-2",
                  },
                },
                type: "reasoning-delta",
              },
            ],
            warnings: [],
          },
          reasoningDeltaBindings: {
            blocks: [{ deltas: 1, fields: [["google", "thoughtSignature"]] }],
            format: "tuvren.reasoning.v1",
          },
        },
        type: "finish",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
        },
      },
    ]);
  });
});
