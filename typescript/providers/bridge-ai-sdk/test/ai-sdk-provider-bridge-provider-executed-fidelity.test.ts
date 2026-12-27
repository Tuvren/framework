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

// KRT-BH005 — Bridge providerExecuted/dynamic fidelity audit (ADR-0055).
//
// AI SDK v6 (ai@6.0.142) models a provider-executed tool round-trip as a
// `tool-call` content/stream part carrying `providerExecuted: true` (and, for
// runtime-defined provider tools such as MCP, `dynamic: true`) FOLLOWED BY a
// `tool-result` part. vercel/ai #10888 (open as of 2026-06) is the landmine in
// the AI SDK's own higher-level orchestration: `parseToolCall` — reached only
// through `generateText`/`streamText` — validates these provider-executed
// tool-calls against the USER's function tool map and injects a spurious
// "invalid tool" error when the provider-executed tool name is absent from that
// map (which it always is — the user never declared the provider's built-in).
//
// Tuvren's bridge consumes the LOW-LEVEL `LanguageModelV3.doGenerate`/`doStream`
// contract directly, so `parseToolCall` is never in the path. This audit proves
// that structural immunity behaviourally: a provider-executed tool round-trip is
// driven through the bridge with a user function tool map that deliberately does
// NOT contain the provider-executed tool name (the exact #10888 trigger), and
// the bridge must attribute the round-trip to the provider-native execution
// class WITHOUT injecting a validation error and WITHOUT contaminating the
// client-facing `parts` with a function tool_call the runtime would try to run.

import { describe, expect, test } from "bun:test";

import type {
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { TuvrenProviderError } from "@tuvren/core";
import type { ProviderStreamChunk, TuvrenPrompt } from "@tuvren/provider-api";
import { createReActRunner } from "@tuvren/runner-react";
import { createRunnerRegistry, createTuvrenRuntime } from "@tuvren/runtime";

import { createFakeKernelHarness } from "../../../runtime/test/fake-kernel.ts";
import { createAiSdkProviderBridge } from "../src/index.ts";
import {
  collectAsyncIterable,
  createGenerateResult,
  createMockModel,
  createUsage,
  captureRejection,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

// A user function tool map that does NOT contain the provider-executed tool
// name — the exact configuration that makes AI SDK #10888 fire in generateText.
const USER_FUNCTION_TOOLS = [
  {
    description: "a user-owned function tool",
    inputSchema: { type: "object" as const },
    name: "my_function",
  },
];

// A provider-executed web search, declared to Tuvren as a provider-native tool.
const WEB_SEARCH_DECLARATION = {
  id: "openai.web_search_preview",
  name: "web_search",
};

const MEDIATED_SEARCH = {
  endpoint: "https://example.com/mcp",
  mediationType: "mcp" as const,
  name: "web_search",
};

const LOCAL_SEARCH = {
  description: "local search",
  inputSchema: { type: "object" as const },
  name: "web_search",
};

const WEB_SEARCH_RESULT = {
  results: [{ title: "Tuvren", url: "https://example.com" }],
};

const WEB_SEARCH_ROUND_TRIP = [
  {
    dynamic: true,
    input: JSON.stringify({ query: "tuvren" }),
    providerExecuted: true,
    toolCallId: "ws-1",
    toolName: "web_search",
    type: "tool-call",
  },
  {
    result: WEB_SEARCH_RESULT,
    toolCallId: "ws-1",
    toolName: "web_search",
    type: "tool-result",
  },
] as const;

const UNFLAGGED_START = {
  id: "ws-1",
  toolName: "web_search",
  type: "tool-input-start",
} as const;

const WEB_SEARCH_AFTER_START = [
  { delta: '{"query":', id: "ws-1", type: "tool-input-delta" },
  { delta: '"tuvren"}', id: "ws-1", type: "tool-input-delta" },
  { id: "ws-1", type: "tool-input-end" },
  ...WEB_SEARCH_ROUND_TRIP,
] as const;

const INCREMENTAL_WEB_SEARCH = [
  { ...UNFLAGGED_START, dynamic: true, providerExecuted: true },
  ...WEB_SEARCH_AFTER_START,
] as const;
const UNFLAGGED_WEB_SEARCH = [
  UNFLAGGED_START,
  ...WEB_SEARCH_AFTER_START,
] as const;

const STRUCTURED_PROMPT = {
  messages: [],
  responseFormat: { schema: { type: "object" } },
};

const createToolTurn = (
  content: LanguageModelV3GenerateResult["content"],
  parts: LanguageModelV3StreamPart[]
) => {
  const finishReason = { raw: "tool-calls", unified: "tool-calls" } as const;
  const usage = createUsage(3, 2);
  const source = [...parts, { finishReason, type: "finish", usage } as const];
  let pulls = 0;
  const bridge = createAiSdkProviderBridge({
    model: createMockModel({
      doGenerate: () => createGenerateResult({ content, finishReason, usage }),
      doStream: () => ({
        stream: new ReadableStream<LanguageModelV3StreamPart>(
          {
            pull(controller) {
              const part = source.at(pulls);
              pulls += 1;
              if (part === undefined) {
                controller.close();
              } else {
                controller.enqueue(part);
              }
            },
          },
          { highWaterMark: 0 }
        ),
      }),
      provider: "openai",
    }),
  });
  const observe = async (prompt: TuvrenPrompt) => {
    const observed = [];
    for await (const chunk of bridge.stream(prompt)) {
      observed.push([source.at(pulls - 1)?.type, chunk]);
    }
    return observed;
  };
  return { bridge, observe };
};

const drainStream = async (stream: AsyncIterable<ProviderStreamChunk>) => {
  const chunks = [];
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    return { chunks, streamError: undefined };
  } catch (streamError: unknown) {
    return { chunks, streamError };
  }
};

test("provider-only tool-calls cannot defer structured output in generate or stream", async () => {
  const { bridge } = createToolTurn(
    [...WEB_SEARCH_ROUND_TRIP],
    [...INCREMENTAL_WEB_SEARCH]
  );
  const prompt = {
    ...STRUCTURED_PROMPT,
    providerNativeTools: [WEB_SEARCH_DECLARATION],
  };
  const generateError = await captureRejection(bridge.generate(prompt));
  const { chunks, streamError } = await drainStream(bridge.stream(prompt));
  expect(generateError).toMatchObject({ code: "structured_output_validation" });
  expect(streamError).toMatchObject({ code: "structured_output_validation" });
  expect(chunks.map((chunk) => chunk.type)).toEqual(["provider_tool_result"]);
  expect(chunks[0]).toMatchObject({
    providerCallId: "ws-1",
    providerMetadata: { executionClass: "provider-native" },
  });
});

const native = { providerNativeTools: [WEB_SEARCH_DECLARATION] };
const mediated = { providerMediatedTools: [MEDIATED_SEARCH] };
const lateOwnership = [
  ["native", native, false, "providerExecuted"],
  ["mediated", mediated, false, "dynamic"],
  ["shared name", mediated, true, "providerExecuted"],
] as const;
const lateSearch = (flag: "dynamic" | "providerExecuted") => {
  const [start, first, second, end, call, result] = UNFLAGGED_WEB_SEARCH;
  const { type, toolCallId, toolName, input } = call;
  const complete = { type, toolCallId, toolName, input, [flag]: true };
  return createToolTurn(
    [complete, result],
    [start, first, second, end, complete, result]
  );
};
const ownershipError = {
  code: "unsupported_ai_sdk_stream_part",
  message:
    'AI SDK tool call "ws-1" (web_search) was marked provider-owned after client input started',
};

test.each(lateOwnership)(
  "bridge rejects late provider ownership before client completion (%s)",
  async (_, declaration, shared, flag) => {
    const { bridge } = lateSearch(flag);
    const prompt = {
      ...STRUCTURED_PROMPT,
      ...declaration,
      tools: shared ? [LOCAL_SEARCH] : [],
    };
    expect(await captureRejection(bridge.generate(prompt))).toMatchObject({
      code: "structured_output_validation",
    });
    const { chunks, streamError } = await drainStream(bridge.stream(prompt));
    expect(streamError).toMatchObject(ownershipError);
    expect(chunks).toEqual([
      { name: "web_search", providerCallId: "ws-1", type: "tool_call_start" },
      {
        delta: '{"query":',
        providerCallId: "ws-1",
        type: "tool_call_args_delta",
      },
      {
        delta: '"tuvren"}',
        providerCallId: "ws-1",
        type: "tool_call_args_delta",
      },
    ]);
  }
);

test.each(lateOwnership)(
  "ReAct rejects late provider ownership without local execution (%s)",
  async (_, declaration, shared, flag) => {
    const { bridge } = lateSearch(flag);
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "react",
      kernel: createFakeKernelHarness().kernel,
      runnerRegistry: createRunnerRegistry([createReActRunner()]),
    });
    const thread = await runtime.createThread({});
    let executions = 0;
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        model: bridge,
        name: "primary",
        ...declaration,
        responseFormat: STRUCTURED_PROMPT.responseFormat,
        tools: [
          {
            ...LOCAL_SEARCH,
            name: shared ? LOCAL_SEARCH.name : "local",
            execute() {
              executions += 1;
              return { executed: true };
            },
          },
        ],
      },
      signal: { parts: [{ text: "search", type: "text" }] },
      threadId: thread.threadId,
    });
    const events = await collectAsyncIterable(handle.events());
    expect(executions).toBe(0);
    expect(events.filter((event) => event.type === "error")).toMatchObject([
      { error: ownershipError },
    ]);
    expect(events.some((event) => event.type === "tool_call.done")).toBe(false);
    expect(handle.status().phase).toBe("failed");
  }
);

const PATCH_DECLARATION = { id: "openai.apply_patch", name: "patch" };
const PATCH_INPUT = {
  callId: "patch-1",
  operation: { type: "delete_file", path: "old.txt" },
};
const PATCH_CALL = {
  input: JSON.stringify(PATCH_INPUT),
  providerMetadata: { openai: { itemId: "ap-1" } },
  toolCallId: PATCH_INPUT.callId,
  toolName: PATCH_DECLARATION.name,
  type: "tool-call",
} as const;
const PATCH_PRELUDE = [
  { id: "patch-1", toolName: "patch", type: "tool-input-start" },
  { delta: PATCH_CALL.input, id: "patch-1", type: "tool-input-delta" },
  { id: "patch-1", type: "tool-input-end" },
] as const;
const PATCH_CHUNKS = [
  { name: "patch", providerCallId: "patch-1", type: "tool_call_start" },
  {
    delta: PATCH_CALL.input,
    providerCallId: "patch-1",
    type: "tool_call_args_delta",
  },
  {
    input: PATCH_INPUT,
    name: "patch",
    providerCallId: "patch-1",
    type: "tool_call_done",
  },
] as const;

test.each(["deferred", "document", "ordinary"])(
  "unflagged OpenAI apply_patch is a client call in generate and stream (%s)",
  async (mode) => {
    const text = '{"ok":true}';
    const withDocument = mode === "document";
    const { bridge, observe } = createToolTurn(
      withDocument ? [PATCH_CALL, { type: "text", text }] : [PATCH_CALL],
      withDocument
        ? [
            ...PATCH_PRELUDE,
            PATCH_CALL,
            { type: "text-delta", id: "doc", delta: text },
            { type: "text-end", id: "doc" },
          ]
        : [...PATCH_PRELUDE, PATCH_CALL]
    );
    const prompt = {
      messages: [],
      providerNativeTools: [PATCH_DECLARATION],
      ...(mode === "ordinary" ? {} : STRUCTURED_PROMPT),
    };
    const response = await bridge.generate(prompt);
    expect(response.finishReason).toBe("tool_call");
    expect(response.parts).toMatchObject([
      {
        input: PATCH_INPUT,
        name: "patch",
        providerMetadata: {
          ...PATCH_CALL.providerMetadata,
          providerCallId: "patch-1",
        },
        type: "tool_call",
      },
      ...(withDocument ? [{ type: "structured", data: { ok: true } }] : []),
    ]);
    const observed = await observe(prompt);
    expect(observed).toMatchObject([
      ["tool-input-start", PATCH_CHUNKS[0]],
      ["tool-input-delta", PATCH_CHUNKS[1]],
      ["tool-call", PATCH_CHUNKS[2]],
      ...(withDocument
        ? [
            ["text-delta", { type: "structured_delta", delta: text }],
            ["text-end", { type: "structured_done", data: { ok: true } }],
          ]
        : []),
      ["finish", { finishReason: "tool_call", type: "finish" }],
    ]);
    expect(observed[2]?.[1]).toMatchObject({
      providerMetadata: PATCH_CALL.providerMetadata,
    });
  }
);

test("live patch input precedes interleaved text and a second client call", async () => {
  const client = {
    input: "{}",
    toolCallId: "cl-1",
    toolName: "my_function",
    type: "tool-call",
  } as const;
  const { observe } = createToolTurn(
    [PATCH_CALL, client],
    [
      ...PATCH_PRELUDE,
      { delta: "hello", id: "text-1", type: "text-delta" },
      { id: "cl-1", toolName: client.toolName, type: "tool-input-start" },
      PATCH_CALL,
      { delta: "{}", id: "cl-1", type: "tool-input-delta" },
      { id: "cl-1", type: "tool-input-end" },
      client,
    ]
  );
  const observed = await observe({
    messages: [],
    providerNativeTools: [PATCH_DECLARATION],
    tools: USER_FUNCTION_TOOLS,
  });
  expect(observed).toMatchObject([
    ["tool-input-start", PATCH_CHUNKS[0]],
    ["tool-input-delta", PATCH_CHUNKS[1]],
    ["tool-call", PATCH_CHUNKS[2]],
    ["tool-call", { text: "hello", type: "text_delta" }],
    ["tool-call", { providerCallId: "cl-1", type: "tool_call_start" }],
    [
      "tool-input-delta",
      { providerCallId: "cl-1", type: "tool_call_args_delta" },
    ],
    ["tool-call", { providerCallId: "cl-1", type: "tool_call_done" }],
    ["finish", { type: "finish" }],
  ]);
});

test("finish flushes ended client input but rejects unfinished input", async () => {
  const prompt = {
    ...STRUCTURED_PROMPT,
    providerNativeTools: [PATCH_DECLARATION],
  };
  const ended = createToolTurn([], [...PATCH_PRELUDE]);
  const unfinished = createToolTurn([], PATCH_PRELUDE.slice(0, 2));
  const incomplete = await drainStream(unfinished.bridge.stream(prompt));
  expect(incomplete.chunks).toEqual(PATCH_CHUNKS.slice(0, 2));
  expect(incomplete.streamError).toMatchObject({
    code: "unsupported_ai_sdk_stream_part",
  });
  expect(await ended.observe(prompt)).toMatchObject([
    ["tool-input-start", PATCH_CHUNKS[0]],
    ["tool-input-delta", PATCH_CHUNKS[1]],
    ["finish", PATCH_CHUNKS[2]],
    ["finish", { finishReason: "tool_call", type: "finish" }],
  ]);
});

test.each([
  "control: distinct names",
  "control: explicit client start",
  "shared tool name",
])(
  "only the client call defers structured output in generate and stream (%s)",
  async (scenario) => {
    const shared = scenario !== "control: distinct names";
    const explicit = scenario === "control: explicit client start";
    const toolName = shared ? "web_search" : "my_function";
    const client = {
      input: "{}",
      toolCallId: "cl-1",
      toolName,
      type: "tool-call",
    } as const;
    const { bridge, observe } = createToolTurn(
      [...WEB_SEARCH_ROUND_TRIP, client],
      [
        ...INCREMENTAL_WEB_SEARCH,
        {
          id: "cl-1",
          toolName,
          type: "tool-input-start",
          ...(explicit ? { providerExecuted: false } : {}),
        },
        { delta: "{}", id: "cl-1", type: "tool-input-delta" },
        { id: "cl-1", type: "tool-input-end" },
        client,
      ]
    );
    const prompt = {
      ...STRUCTURED_PROMPT,
      providerNativeTools: [WEB_SEARCH_DECLARATION],
      tools: USER_FUNCTION_TOOLS.map((tool) => ({ ...tool, name: toolName })),
    };
    const response = await bridge.generate(prompt);
    expect(response.finishReason).toBe("tool_call");
    expect(response.parts).toMatchObject([
      {
        input: {},
        name: toolName,
        providerMetadata: { providerCallId: "cl-1" },
        type: "tool_call",
      },
    ]);
    expect(response.providerToolResults).toMatchObject([
      { providerCallId: "ws-1" },
    ]);
    expect(await observe(prompt)).toMatchObject([
      ["tool-result", { providerCallId: "ws-1", type: "provider_tool_result" }],
      [
        "tool-input-start",
        { name: toolName, providerCallId: "cl-1", type: "tool_call_start" },
      ],
      [
        "tool-input-delta",
        { delta: "{}", providerCallId: "cl-1", type: "tool_call_args_delta" },
      ],
      [
        "tool-call",
        {
          input: {},
          name: toolName,
          providerCallId: "cl-1",
          type: "tool_call_done",
        },
      ],
      ["finish", { finishReason: "tool_call", type: "finish" }],
    ]);
  }
);

test("an undeclared provider call flagged only at completion rejects without client completion in both modes", async () => {
  const { bridge } = createToolTurn(
    [...WEB_SEARCH_ROUND_TRIP],
    [...UNFLAGGED_WEB_SEARCH]
  );
  const expected = {
    code: "unsupported_ai_sdk_content",
    details: {
      reason: "provider_owned_tool_execution_unsupported",
      toolName: "web_search",
    },
  };
  expect(
    await captureRejection(bridge.generate(STRUCTURED_PROMPT))
  ).toMatchObject(expected);
  const { chunks, streamError } = await drainStream(
    bridge.stream(STRUCTURED_PROMPT)
  );
  expect(streamError).toMatchObject(ownershipError);
  expect(chunks.map((chunk) => chunk.type)).not.toContain("tool_call_done");
});

describe("KRT-BH005 provider-executed/dynamic fidelity (generate)", () => {
  test("attributes a providerExecuted+dynamic round-trip to provider-native without a spurious validation error", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doGenerate() {
          // Realistic provider-executed round-trip: the provider's own tool-call
          // record (providerExecuted + dynamic) precedes the tool-result.
          return createGenerateResult({
            content: [
              {
                dynamic: true,
                input: JSON.stringify({ query: "tuvren runtime" }),
                providerExecuted: true,
                toolCallId: "ws-1",
                toolName: "web_search",
                type: "tool-call",
              },
              {
                result: WEB_SEARCH_RESULT,
                toolCallId: "ws-1",
                toolName: "web_search",
                type: "tool-result",
              },
              {
                text: "Based on the search, Tuvren is a runtime.",
                type: "text",
              },
            ],
            finishReason: { raw: "stop", unified: "stop" },
          });
        },
        provider: "openai",
      }),
    });

    const response = await bridge.generate({
      messages: [{ parts: [{ text: "search", type: "text" }], role: "user" }],
      providerNativeTools: [WEB_SEARCH_DECLARATION],
      tools: USER_FUNCTION_TOOLS,
    });

    // (1) The provider-executed result is attributed to provider-native.
    expect(response.providerToolResults).toHaveLength(1);
    const record = response.providerToolResults?.[0];
    expect(record?.name).toBe("web_search");
    expect(record?.executionClass).toBe("provider-native");

    // (2) No spurious validation error: the provider-executed tool-call did NOT
    // get mis-validated against the user function tool map (#10888). The
    // assistant text part is produced normally.
    expect(
      response.parts.some(
        (part) => part.type === "text" && part.text.includes("Tuvren")
      )
    ).toBe(true);

    // (3) The provider-executed tool-call does NOT contaminate the client-facing
    // parts with a function tool_call the runtime would attempt to execute.
    expect(
      response.parts.some(
        (part) => part.type === "tool_call" || part.type === "tool_result"
      )
    ).toBe(false);
  });

  test("still rejects an UNDECLARED providerExecuted tool-call (baseline protection)", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doGenerate() {
          return createGenerateResult({
            content: [
              {
                dynamic: true,
                input: "{}",
                providerExecuted: true,
                toolCallId: "ws-2",
                toolName: "undeclared_tool",
                type: "tool-call",
              },
            ],
            finishReason: { raw: "tool-calls", unified: "tool-calls" },
          });
        },
        provider: "openai",
      }),
    });

    // No providerNativeTools declared → the provider-owned execution is genuinely
    // out of scope for the baseline bridge and must still be rejected.
    const rejection = await captureRejection(
      bridge.generate({
        messages: [{ parts: [{ text: "go", type: "text" }], role: "user" }],
      })
    );
    expect(rejection).toBeInstanceOf(TuvrenProviderError);
  });

  test("a DECLARED provider-executed tool-call with no matching result yields no observation (provider bookkeeping, not a silent function call)", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doGenerate() {
          // A declared provider-executed tool-call WITHOUT its tool-result: a
          // truncated/interrupted provider turn. The call is the provider's own
          // bookkeeping — only a tool-result is an attributable observation — so
          // skipping the call produces no provider-native record and no
          // client-facing function tool_call the runtime would execute. It must
          // NOT throw (the prior over-broad rejection did), and assistant text
          // still flows. An orphan call simply yields no observation; a degraded
          // diagnostic record is deferred to the ADR-0055 native-client phases.
          return createGenerateResult({
            content: [
              {
                dynamic: true,
                input: JSON.stringify({ query: "tuvren runtime" }),
                providerExecuted: true,
                toolCallId: "ws-orphan",
                toolName: "web_search",
                type: "tool-call",
              },
              { text: "No results yet.", type: "text" },
            ],
            finishReason: { raw: "stop", unified: "stop" },
          });
        },
        provider: "openai",
      }),
    });

    const response = await bridge.generate({
      messages: [{ parts: [{ text: "search", type: "text" }], role: "user" }],
      providerNativeTools: [WEB_SEARCH_DECLARATION],
      tools: USER_FUNCTION_TOOLS,
    });

    // No matching tool-result → no provider-native observation is fabricated.
    expect(response.providerToolResults ?? []).toHaveLength(0);
    // The orphan call does not contaminate client-facing parts with a function
    // tool_call/tool_result the runtime would attempt to execute.
    expect(
      response.parts.some(
        (part) => part.type === "tool_call" || part.type === "tool_result"
      )
    ).toBe(false);
    // The turn is not aborted: assistant content still flows.
    expect(
      response.parts.some(
        (part) => part.type === "text" && part.text.length > 0
      )
    ).toBe(true);
  });
});

describe("KRT-BH005 provider-executed/dynamic fidelity (stream)", () => {
  test("attributes a streamed providerExecuted+dynamic round-trip to provider-native without a spurious validation error", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doStream() {
          return {
            stream: streamFromParts([
              {
                dynamic: true,
                input: JSON.stringify({ query: "tuvren runtime" }),
                providerExecuted: true,
                toolCallId: "ws-1",
                toolName: "web_search",
                type: "tool-call",
              },
              {
                result: WEB_SEARCH_RESULT,
                toolCallId: "ws-1",
                toolName: "web_search",
                type: "tool-result",
              },
              { delta: "ok", id: "t-1", type: "text-delta" },
              {
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: createUsage(3, 2),
              },
            ]),
          };
        },
        provider: "openai",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [{ parts: [{ text: "search", type: "text" }], role: "user" }],
        providerNativeTools: [WEB_SEARCH_DECLARATION],
        tools: USER_FUNCTION_TOOLS,
      })
    );

    // (1) The provider-executed result surfaces as a provider_tool_result chunk
    // attributed to the provider-native execution class.
    const providerResult = chunks.find(
      (
        chunk
      ): chunk is Extract<
        (typeof chunks)[number],
        { type: "provider_tool_result" }
      > => chunk.type === "provider_tool_result"
    );
    expect(providerResult).toBeDefined();
    expect(providerResult?.name).toBe("web_search");
    expect(providerResult?.providerMetadata?.executionClass).toBe(
      "provider-native"
    );
    // The stream chunk also carries the runtime-facing owner attribution
    // (AY002/AY004): provider-executed results are owned by the provider, never
    // the host. (The generate-side record exposes executionClass at the bridge
    // seam; owner is attached when the runtime maps the result to tool.result.)
    expect(providerResult?.providerMetadata?.owner).toBe("provider");

    // (2) No spurious validation error and no client-facing tool_call chunk for
    // the provider-executed call: only the provider_tool_result carries it.
    expect(
      chunks.some(
        (chunk) =>
          chunk.type === "tool_call_start" || chunk.type === "tool_call_done"
      )
    ).toBe(false);
  });

  test("a DECLARED streamed provider-executed tool-call with no matching result yields no provider_tool_result and no client tool_call", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doStream() {
          // Streamed counterpart of the orphan case: the provider-executed
          // tool-call streams but its tool-result never arrives this turn. The
          // skipped call emits no chunk; no provider_tool_result is fabricated;
          // the stream completes without throwing.
          return {
            stream: streamFromParts([
              {
                dynamic: true,
                input: JSON.stringify({ query: "tuvren runtime" }),
                providerExecuted: true,
                toolCallId: "ws-orphan",
                toolName: "web_search",
                type: "tool-call",
              },
              { delta: "ok", id: "t-1", type: "text-delta" },
              {
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: createUsage(3, 2),
              },
            ]),
          };
        },
        provider: "openai",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [{ parts: [{ text: "search", type: "text" }], role: "user" }],
        providerNativeTools: [WEB_SEARCH_DECLARATION],
        tools: USER_FUNCTION_TOOLS,
      })
    );

    // No matching tool-result → no provider_tool_result chunk is fabricated.
    expect(chunks.some((chunk) => chunk.type === "provider_tool_result")).toBe(
      false
    );
    // The skipped provider-executed call emits no client-facing tool_call chunk.
    expect(
      chunks.some(
        (chunk) =>
          chunk.type === "tool_call_start" || chunk.type === "tool_call_done"
      )
    ).toBe(false);
  });

  test("attributes an INCREMENTALLY-streamed providerExecuted round-trip (tool-input-start → delta → end → tool-call → tool-result) to provider-native without surfacing a client tool_call", async () => {
    // The shape real providers actually emit. @ai-sdk/openai@3.0.53 streams
    // provider-executed Responses tools (web_search, code_interpreter,
    // computer_use, …) as tool-input-start{providerExecuted} → tool-input-delta →
    // tool-input-end → tool-call{providerExecuted} → tool-result. The bridge
    // must recognise the declared provider tool at the START of the input stream
    // and stay silent through the whole prelude — never throwing
    // provider_owned_tool_execution_unsupported (KRT-BH005 regression guard) and
    // never emitting a tool_call_start/args_delta/done the runtime would execute.
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doStream() {
          return {
            stream: streamFromParts([
              ...INCREMENTAL_WEB_SEARCH,
              { delta: "ok", id: "t-1", type: "text-delta" },
              {
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: createUsage(3, 2),
              },
            ]),
          };
        },
        provider: "openai",
      }),
    });

    const chunks = await collectAsyncIterable(
      bridge.stream({
        messages: [{ parts: [{ text: "search", type: "text" }], role: "user" }],
        providerNativeTools: [WEB_SEARCH_DECLARATION],
        tools: USER_FUNCTION_TOOLS,
      })
    );

    // (1) The provider-executed result is attributed to provider-native.
    const providerResult = chunks.find(
      (
        chunk
      ): chunk is Extract<
        (typeof chunks)[number],
        { type: "provider_tool_result" }
      > => chunk.type === "provider_tool_result"
    );
    expect(providerResult).toBeDefined();
    expect(providerResult?.name).toBe("web_search");
    expect(providerResult?.providerMetadata?.executionClass).toBe(
      "provider-native"
    );

    // (2) The entire provider-executed input prelude stays out of the client tool
    // stream: no tool_call_start, no tool_call_args_delta, no tool_call_done.
    expect(
      chunks.some(
        (chunk) =>
          chunk.type === "tool_call_start" ||
          chunk.type === "tool_call_args_delta" ||
          chunk.type === "tool_call_done"
      )
    ).toBe(false);

    // (3) Stream/generate finish-reason parity: the provider finished the turn
    // with `stop`, and the skipped provider-executed tool — even though it seeds a
    // providerOwned tool-state — must NOT push the turn through the tool-call
    // finish-reason normalization. A spurious `tool_call` here would drive a
    // continue/execute-tools iteration with no client call to run (KRT-BH005).
    const finishChunk = chunks.find(
      (chunk): chunk is Extract<(typeof chunks)[number], { type: "finish" }> =>
        chunk.type === "finish"
    );
    expect(finishChunk?.finishReason).toBe("stop");
  });

  test("still rejects an UNDECLARED provider-executed tool-input-start (baseline protection on the incremental path)", async () => {
    // The incremental-path counterpart of the undeclared generate case: a
    // provider-executed tool-input-start whose tool is NOT declared as a provider
    // tool is genuinely out of scope and must still be rejected — the new
    // declared-lookup guard must not become a blanket allow.
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doStream() {
          return {
            stream: streamFromParts([
              {
                dynamic: true,
                id: "u-1",
                providerExecuted: true,
                toolName: "undeclared_tool",
                type: "tool-input-start",
              },
            ]),
          };
        },
        provider: "openai",
      }),
    });

    const rejection = await captureRejection(
      collectAsyncIterable(
        bridge.stream({
          messages: [{ parts: [{ text: "go", type: "text" }], role: "user" }],
        })
      )
    );
    expect(rejection).toBeInstanceOf(TuvrenProviderError);
  });

  test("a lingering provider-owned tool-state never hijacks the client tool-call correlation scan", async () => {
    // Regression guard for the lingering-provider-owned-state correlation hazard:
    // a declared provider-executed tool seeds a tool-state with inputBuffer "" and
    // name "web_search". A later CLIENT tool-call (no provider flags, its own
    // toolCallId) sharing that name must never be content-correlated to the
    // provider tool's bookkeeping. The only input that could collide with the
    // provider state's always-empty inputBuffer is "" — itself invalid client JSON
    // — so the correct outcome is the precise input-validation error, NOT the
    // misleading "mismatched incremental tool-input id" correlation error the
    // lingering provider-owned state produced before the scan excluded it.
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doStream() {
          return {
            stream: streamFromParts([
              // Declared provider-executed tool, incremental — seeds the lingering
              // providerOwned state (name "web_search", inputBuffer "").
              {
                dynamic: true,
                id: "pv-1",
                providerExecuted: true,
                toolName: "web_search",
                type: "tool-input-start",
              },
              { id: "pv-1", type: "tool-input-end" },
              // A client tool-call sharing the name, with empty input and its own id.
              {
                input: "",
                toolCallId: "cl-1",
                toolName: "web_search",
                type: "tool-call",
              },
              {
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: createUsage(3, 2),
              },
            ]),
          };
        },
        provider: "openai",
      }),
    });

    let caught: unknown;
    try {
      await collectAsyncIterable(
        bridge.stream({
          messages: [
            { parts: [{ text: "search", type: "text" }], role: "user" },
          ],
          providerNativeTools: [WEB_SEARCH_DECLARATION],
          tools: USER_FUNCTION_TOOLS,
        })
      );
    } catch (error: unknown) {
      caught = error;
    }

    // The accurate input-validation error — proving the client call reached its
    // own JSON parse rather than being aborted by the provider tool's lingering
    // bookkeeping (which would have thrown `unsupported_ai_sdk_stream_part`).
    expect(caught).toMatchObject({ code: "invalid_ai_sdk_tool_call_input" });
  });
});
