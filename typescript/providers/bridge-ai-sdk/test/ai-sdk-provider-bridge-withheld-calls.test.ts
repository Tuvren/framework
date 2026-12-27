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

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createReActRunner } from "@tuvren/runner-react";
import { createRunnerRegistry, createTuvrenRuntime } from "@tuvren/runtime";

import { createFakeKernelHarness } from "../../../runtime/test/fake-kernel.ts";
import { createAiSdkProviderBridge } from "../src/index.ts";
import { stop } from "./ai-sdk-provider-bridge-runtime-helpers.ts";
import {
  collectAsyncIterable,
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

const runTurn = async (
  parts: LanguageModelV3StreamPart[],
  localName?: string,
  structured = true
) => {
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "react",
    kernel: createFakeKernelHarness().kernel,
    runnerRegistry: createRunnerRegistry([createReActRunner()]),
  });
  const thread = await runtime.createThread({});
  let iterations = 0;
  const model = createAiSdkProviderBridge({
    model: createMockModel({
      provider: "openai",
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
      ...(structured ? { responseFormat: { schema: { type: "object" } } } : {}),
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
  "ReAct rejects undecided input at EOF after a completed %s",
  async (_, parts) => {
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

test("control: ReAct executes a completed withheld client call once at EOF", async () => {
  const turn = await runTurn([start, delta, end, call], "patch");
  expect(turn.phase).toBe("completed");
  expect(turn.executions).toEqual([input]);
  expect(turn.assistant).toMatchObject({
    parts: [{ type: "tool_call", name: "patch", input }],
  });
});

test.each(["text", "reasoning"] as const)(
  "control: ReAct closes open %s before a withheld client call",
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
        { type: kind, text: "before" },
        { type: "tool_call", name: "patch", input },
      ],
    });
    expect(turn.executions).toEqual([input]);
  }
);

test("control: stopping during undecided input cancels the reader without EOF validation", async () => {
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
  expect(first.value).toEqual({
    type: "structured_delta",
    delta: document.delta,
  });
  await iterator.return?.();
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
  "ReAct keeps a structured document together across a withheld client call (%s)",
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
      "structured.delta",
      "structured.done",
      "tool_call.start",
      "tool_call.args_delta",
      "tool_call.done",
      "structured.delta",
      "structured.done",
    ]);
    expect(turn.assistant).toMatchObject({
      parts: [
        { type: "structured", data: { ok: true } },
        {
          type: "tool_call",
          name: "patch",
          input,
          providerMetadata: { providerCallId: input.callId },
        },
      ],
    });
    expect(turn.executions).toEqual(local === undefined ? [] : [input]);
  }
);
