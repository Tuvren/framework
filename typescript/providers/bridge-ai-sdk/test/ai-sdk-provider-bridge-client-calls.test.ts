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

import { expect, test } from "bun:test";

import type {
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { createReActRunner } from "@tuvren/runner-react";
import { createRunnerRegistry, createTuvrenRuntime } from "@tuvren/runtime";

import { createFakeKernelHarness } from "../../../runtime/test/fake-kernel.ts";
import { createAiSdkProviderBridge } from "../src/index.ts";
import { stop } from "./ai-sdk-provider-bridge-runtime-helpers.ts";
import {
  captureRejection,
  collectAsyncIterable,
  createGenerateResult,
  createMockModel,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

const declaration = { id: "openai.apply_patch", name: "patch" };
const input = {
  callId: "patch-1",
  operation: { type: "delete_file", path: "old.txt" },
};
const start = {
  type: "tool-input-start",
  toolName: "patch",
  id: input.callId,
} as const;
const delta = {
  type: "tool-input-delta",
  delta: JSON.stringify(input),
  id: input.callId,
} as const;
const end = { type: "tool-input-end", id: input.callId } as const;
const call = {
  type: "tool-call",
  toolCallId: input.callId,
  toolName: "patch",
  input: delta.delta,
} as const;
const document = {
  type: "text-delta",
  id: "doc",
  delta: '{"ok":true}',
} as const;
const textEnd = { type: "text-end", id: "doc" } as const;

const finish = {
  ...stop,
  finishReason: { raw: "tool-calls", unified: "tool-calls" },
} as const;
const responseFormat = { schema: { type: "object" } };

const streamCalls = (parts: LanguageModelV3StreamPart[], structured = true) =>
  createAiSdkProviderBridge({
    model: createMockModel({
      provider: "openai",
      doStream: () => ({ stream: streamFromParts(parts) }),
    }),
  }).stream({
    messages: [],
    providerNativeTools: [declaration],
    ...(structured ? { responseFormat } : {}),
  });

const runTurn = async (
  parts: LanguageModelV3StreamPart[],
  localName?: string,
  structured = true,
  generateContent?: LanguageModelV3GenerateResult["content"]
) => {
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "react",
    kernel: createFakeKernelHarness().kernel,
    runnerRegistry: createRunnerRegistry([
      createReActRunner({
        providerCallMode: generateContent === undefined ? "stream" : "generate",
        toolExecutionMode: "sequential",
      }),
    ]),
  });
  const thread = await runtime.createThread({});
  let iterations = 0;
  const model = createAiSdkProviderBridge({
    model: createMockModel({
      provider: "openai",
      doGenerate() {
        iterations += 1;
        return iterations === 1
          ? createGenerateResult({
              content: generateContent,
              finishReason: finish.finishReason,
            })
          : createGenerateResult({
              content: [{ type: "text", text: document.delta }],
            });
      },
      doStream() {
        iterations += 1;
        return {
          stream: streamFromParts(
            iterations === 1 ? parts : [document, textEnd, stop]
          ),
        };
      },
    }),
  });
  const executions: unknown[] = [];
  const handle = runtime.executeTurn({
    ...thread,
    config: {
      model,
      name: "primary",
      providerNativeTools: [declaration],
      ...(structured ? { responseFormat } : {}),
      tools:
        localName === undefined
          ? []
          : [
              {
                name: localName,
                description: "local tool",
                inputSchema: { type: "object" },
                execute(args) {
                  executions.push(args);
                  return { ok: true };
                },
              },
            ],
    },
    signal: { parts: [{ type: "text", text: "Patch" }] },
  });
  const events = await collectAsyncIterable(handle.events());
  const { messages } = await runtime.readBranchMessages({
    branchId: thread.branchId,
  });
  const assistant = messages.find(
    (message) => "role" in message && message.role === "assistant"
  );
  return {
    assistant,
    events,
    executions,
    iterations,
    phase: handle.status().phase,
  };
};

const localCall = {
  type: "tool-call",
  toolName: "local",
  toolCallId: "local-1",
  input: "{}",
} as const;
const partial = { ...delta, delta: '{"callId":' };

test.each([
  ["client call", [localCall, start, partial]],
  ["document", [document, textEnd, start, partial]],
  ["document and ended input", [document, textEnd, start, delta, end]],
] as const)(
  "control: bridge and ReAct reject unfinished patch input at EOF after a completed %s",
  async (_, parts) => {
    const error = await captureRejection(
      collectAsyncIterable(streamCalls([...parts]))
    );
    expect(error).toMatchObject({
      code: "unsupported_ai_sdk_stream_part",
      details: { providerCallId: input.callId },
    });
    const turn = await runTurn([...parts], "local");
    expect(turn.executions).toEqual([]);
    expect(turn.events.filter((event) => event.type === "error")).toMatchObject(
      [
        {
          error: {
            code: "unsupported_ai_sdk_stream_part",
            message: "AI SDK stream finished before tool call completed",
          },
        },
      ]
    );
    expect(turn.phase).toBe("failed");
    expect(turn.iterations).toBe(1);
    expect(turn.assistant).toBeUndefined();
  }
);

test("bridge and ReAct reject unfinished local input at EOF even after a complete patch call", async () => {
  const parts = [
    start,
    delta,
    end,
    call,
    { ...start, id: "local-1", toolName: "local" },
    { ...partial, id: "local-1" },
  ];
  const turn = await runTurn(parts, "patch");
  expect(turn.phase).toBe("failed");
  expect(turn.executions).toEqual([]);
  const error = await captureRejection(
    collectAsyncIterable(streamCalls(parts))
  );
  expect(error).toMatchObject({
    code: "unsupported_ai_sdk_stream_part",
    details: { providerCallId: "local-1" },
  });
});

const providerOnly = [
  { ...start, providerExecuted: true },
  delta,
  end,
  { ...call, providerExecuted: true },
  {
    type: "tool-result",
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    result: { ok: true },
  },
] as const;

for (const [scenario, parts] of [
  ["no output", []],
  ["provider-only execution", providerOnly],
] as const) {
  test(`bridge rejects missing structured output at EOF after ${scenario}`, async () => {
    const iterator = streamCalls([...parts])[Symbol.asyncIterator]();
    if (parts.length > 0) {
      expect(await iterator.next()).toMatchObject({
        done: false,
        value: {
          type: "provider_tool_result",
          providerCallId: call.toolCallId,
        },
      });
    }
    expect(await captureRejection(iterator.next())).toMatchObject({
      code: "structured_output_validation",
    });
  });
}

for (const [scenario, parts, expected] of [
  ["provider result", providerOnly, ["provider_tool_result"]],
  [
    "partial document",
    [{ ...document, delta: '{"ok":' }],
    ["structured_delta"],
  ],
  [
    "partial tool input",
    [start, partial],
    ["tool_call_start", "tool_call_args_delta"],
  ],
] as const) {
  test(`EOF preserves a provider error after ${scenario}`, async () => {
    const error = { type: "overloaded_error", message: "Try later" };
    const chunks = await collectAsyncIterable(
      streamCalls([...parts, { type: "error", error }])
    );
    expect(chunks.map((chunk) => chunk.type)).toEqual([...expected, "error"]);
    expect(chunks.at(-1)).toEqual({ type: "error", error });
  });
}

test("control: EOF accepts completed client calls, completed documents and unstructured provider results", async () => {
  const client = await collectAsyncIterable(streamCalls([call]));
  expect(client.at(-1)).toMatchObject({ type: "tool_call_done", input });
  const output = await collectAsyncIterable(streamCalls([document, textEnd]));
  expect(output.at(-1)).toMatchObject({
    type: "structured_done",
    data: { ok: true },
  });
  const unstructured = await collectAsyncIterable(
    streamCalls([...providerOnly], false)
  );
  expect(unstructured.map((chunk) => chunk.type)).toEqual([
    "provider_tool_result",
  ]);
});

test("control: abort followed by ordinary EOF does not require a document", async () => {
  const controller = new AbortController();
  const bridge = createAiSdkProviderBridge({
    model: createMockModel({
      doStream() {
        controller.abort();
        return { stream: streamFromParts([]) };
      },
    }),
  });
  const chunks = await collectAsyncIterable(
    bridge.stream({ messages: [], responseFormat, signal: controller.signal })
  );
  expect(chunks).toEqual([]);
});

test("control: ReAct executes a completed client call once at EOF", async () => {
  const turn = await runTurn([start, delta, end, call], "patch");
  expect(turn.phase).toBe("completed");
  expect(turn.executions).toEqual([input]);
  expect(turn.assistant).toMatchObject({
    parts: [{ type: "tool_call", name: "patch", input }],
  });
});

test.each(["text", "reasoning"] as const)(
  "ReAct preserves a live client call before interleaved %s",
  async (kind) => {
    const turn = await runTurn(
      [
        start,
        { type: `${kind}-delta`, id: "a", delta: "before" },
        delta,
        end,
        call,
      ],
      "patch",
      false
    );
    expect(turn.phase).toBe("completed");
    expect(turn.assistant).toMatchObject({
      parts: [
        { type: "tool_call", name: "patch", input },
        { type: kind, text: "before" },
      ],
    });
    expect(turn.executions).toEqual([input]);
  }
);

test("stopping during live patch input cancels the reader without EOF validation", async () => {
  let cancelled = false;
  const stream = new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      controller.enqueue(start);
      controller.enqueue(document);
    },
    cancel() {
      cancelled = true;
    },
  });
  const model = createAiSdkProviderBridge({
    model: createMockModel({
      provider: "openai",
      doStream: () => ({ stream }),
    }),
  });
  const chunks = model.stream({
    messages: [],
    providerNativeTools: [declaration],
    responseFormat: { schema: { type: "object" } },
  });
  const iterator = chunks[Symbol.asyncIterator]();
  const first = await iterator.next();
  await iterator.return?.();
  expect(first.value).toEqual({
    type: "tool_call_start",
    providerCallId: input.callId,
    name: "patch",
  });
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});

test.each([
  ["local", "patch", [call, textEnd, stop]],
  ["no local", undefined, [call, textEnd, stop]],
  ["finish closes document", "patch", [call, stop]],
  ["finish closes document and ended input", "patch", [stop]],
  ["EOF after document", "patch", [call, textEnd]],
] as const)(
  "ReAct keeps a structured document together after live patch input (%s)",
  async (_, local, tail) => {
    const turn = await runTurn([start, delta, document, end, ...tail], local);
    expect(turn.events.filter((event) => event.type === "error")).toEqual([]);
    expect(turn.phase).toBe("completed");
    expect(
      turn.events
        .filter(
          (event) =>
            event.type.startsWith("structured.") ||
            event.type.startsWith("tool_call.")
        )
        .map((event) => event.type)
    ).toEqual([
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "structured.delta",
      "structured.done",
      "structured.delta",
      "structured.done",
    ]);
    expect(turn.assistant).toMatchObject({
      parts: [
        {
          type: "tool_call",
          name: "patch",
          input,
          providerMetadata: { providerCallId: input.callId },
        },
        { type: "structured", data: { ok: true } },
      ],
    });
    expect(turn.executions).toEqual(local === undefined ? [] : [input]);
  }
);

test.each([
  ["generate", false],
  ["generate", true],
  ["stream", false],
  ["stream", true],
] as const)(
  "control: ReAct executes unflagged apply_patch once (%s, document: %s)",
  async (mode, withDocument) => {
    const content: LanguageModelV3GenerateResult["content"] = [call];
    const parts: LanguageModelV3StreamPart[] = [start, delta, end, call];
    const expected = [{ type: "tool_call", name: "patch", input }];
    if (withDocument) {
      content.push({ type: "text", text: document.delta });
      parts.push(document, textEnd);
    }
    const turn = await runTurn(
      [...parts, finish],
      "patch",
      true,
      mode === "generate" ? content : undefined
    );
    expect(turn.phase).toBe("completed");
    expect(turn.iterations).toBe(2);
    expect(turn.executions).toEqual([input]);
    expect(turn.assistant).toMatchObject({
      parts: withDocument
        ? [...expected, { type: "structured", data: { ok: true } }]
        : expected,
    });
  }
);

const replacement = {
  callId: "patch-2",
  operation: { type: "create_file", path: "old.txt", diff: "+new" },
};
const reverseCompletion = [
  start,
  delta,
  end,
  { ...start, id: replacement.callId },
  { ...delta, id: replacement.callId, delta: JSON.stringify(replacement) },
  { ...end, id: replacement.callId },
  document,
  {
    ...call,
    toolCallId: replacement.callId,
    input: JSON.stringify(replacement),
  },
  call,
];

test.each([
  ["text-end", [textEnd, finish]],
  ["finish", [finish]],
  ["bare EOF", []],
] as const)(
  "bridge keeps start order across reverse patch completions beside a document (%s)",
  async (boundary, tail) => {
    const chunks = await collectAsyncIterable(
      streamCalls([...reverseCompletion, ...tail])
    );
    expect(chunks).toMatchObject([
      ...[input, replacement].flatMap((patch) => [
        { type: "tool_call_start", providerCallId: patch.callId },
        {
          type: "tool_call_args_delta",
          providerCallId: patch.callId,
          delta: JSON.stringify(patch),
        },
        { type: "tool_call_done", providerCallId: patch.callId, input: patch },
      ]),
      { type: "structured_delta", delta: document.delta },
      ...(boundary === "bare EOF"
        ? []
        : [
            { type: "structured_done", data: { ok: true } },
            { type: "finish" },
          ]),
    ]);
  }
);

test.each([
  ["text-end", [textEnd, finish]],
  ["finish", [finish]],
] as const)(
  "sequential ReAct executes and persists reverse completions in start order (%s)",
  async (_, tail) => {
    const turn = await runTurn([...reverseCompletion, ...tail], "patch");
    expect(turn.phase).toBe("completed");
    expect(turn.executions).toEqual([input, replacement]);
    expect(turn.assistant).toMatchObject({
      parts: [
        { type: "tool_call", name: "patch", input },
        { type: "tool_call", name: "patch", input: replacement },
        { type: "structured", data: { ok: true } },
      ],
    });
  }
);

test("control: ReAct rejects bare EOF with an open document after completed calls", async () => {
  const turn = await runTurn(reverseCompletion, "patch");
  expect(turn.phase).toBe("failed");
  expect(turn.executions).toEqual([]);
  expect(turn.assistant).toBeUndefined();
});
