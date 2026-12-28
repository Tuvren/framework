/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

import { expect, test } from "bun:test";

import { createMemoryBackend } from "@tuvren/backend-memory";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { AroundToolHandler } from "@tuvren/core/extensions";
import { IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { ToolResultPart, TuvrenMessage } from "@tuvren/core/messages";
import type { RuntimeRunner } from "@tuvren/core/runner";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createRunnerRegistry, createTuvrenRuntime } from "../src/index.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractToolMessages,
  fromSynchronousVariadicAwaited,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

const lookup = (callId: string) => ({ callId, name: "lookup", input: {} });
const approve = (callId: string) => ({
  decisions: [{ callId, type: "approve" as const }],
});
const results = (messages: readonly unknown[]) =>
  extractToolMessages(messages).flatMap(({ parts }) => parts);
const eventIds = (
  events: TuvrenStreamEvent[],
  type: "tool.start" | "tool.result"
) => events.flatMap((e) => (e.type === type ? [e.callId] : []));

const batch = async (
  calls: [string, ...string[]],
  gate: string | undefined,
  middleware: AroundToolHandler[],
  toolExecutionMode: "sequential" | "parallel" = "sequential",
  provider?: TuvrenMessage
) => {
  const kernel = createRuntimeKernel({ backend: createMemoryBackend() });
  const dispatches: string[] = [];
  const inputs: (readonly TuvrenMessage[])[] = [];
  const assistant = assistantToolCalls([
    lookup(calls[0]),
    ...calls.slice(1).map(lookup),
  ]);
  const runner: RuntimeRunner = {
    id: "batch",
    execute: fromSynchronousVariadicAwaited(({ messages }) => {
      inputs.push(messages);
      return inputs.length === 1
        ? {
            messages: provider ? [assistant, provider] : [assistant],
            resolution: { type: "continue_iteration" },
            toolExecutionMode,
          }
        : {
            messages: [assistantText("done")],
            resolution: { type: "end_turn", reason: "done" },
          };
    }),
  };
  const runtime = createTuvrenRuntime({
    kernel,
    defaultRunnerId: runner.id,
    payloadCodec: IDENTITY_PAYLOAD_CODEC,
    runnerRegistry: createRunnerRegistry([runner]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const start = () =>
    runtime.executeTurn({
      branchId,
      threadId,
      signal: textSignal("batch"),
      config: {
        name: "primary",
        extensions: middleware.map((aroundTool, index) => ({
          name: `review-${index}`,
          aroundTool,
        })),
        tools: [
          {
            name: "lookup",
            description: "lookup",
            inputSchema: { type: "object" },
            approval: (_input, { callId }) => gate === callId,
            execute(_input, { callId }) {
              dispatches.push(callId);
              return callId;
            },
          },
        ],
      },
    });
  const history = async () => {
    const { messages } = await runtime.readBranchMessages({ branchId });
    return toKrakenMessages(messages);
  };
  return { start, history, dispatches, inputs };
};

test.each(["held gate", "between decisions"])(
  "cancellation after a renewed gate: %s",
  async (point) => {
    const held: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const calls: [string, ...string[]] = ["a", "b", "c"];
    const { start, history, dispatches, inputs } = await batch(
      calls,
      undefined,
      [
        async ({ callId, approvalDecision }, next) => {
          if (!approvalDecision) {
            const toolCalls = calls.map((id) => ({
              ...lookup(id),
              decisions: ["edit"],
              message: "Review",
            }));
            return {
              verdict: "pause",
              approval: { toolCalls, completedResults: [] },
            };
          }
          if (callId === "a") {
            if (point === "held gate") {
              held.resolve();
              await release.promise;
            }
            return {
              verdict: "pause",
              approval: { toolCalls: [], completedResults: [] },
            };
          }
          return await next();
        },
      ]
    );
    const first = start();
    const events = await collectEvents(first.events());
    const resumed = first.resolveApproval({
      decisions: calls.map((callId) => ({
        callId,
        type: "edit",
        editedInput: { callId },
      })),
    });
    if (point === "held gate") {
      const draining = collectEvents(resumed.events());
      await held.promise;
      resumed.cancel();
      release.resolve();
      events.push(...(await draining));
    } else {
      for await (const event of resumed.events()) {
        events.push(event);
        if (event.type === "tool.result" && event.callId === "b") {
          resumed.cancel();
        }
      }
    }
    const admitted = point === "held gate" ? [] : ["b"];
    expect(dispatches).toEqual(admitted);
    expect(eventIds(events, "tool.start")).toEqual(admitted);
    expect(eventIds(events, "tool.result")).toEqual(admitted);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      fatal: true,
      error: { code: "runtime_execution_cancelled" },
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.end", status: "failed" });
    const stored = await history();
    expect(results(stored).map((r) => r.callId)).toEqual(admitted);
    expect(resumed.status().manifest).toMatchObject({
      toolCalls: { total: 3 },
      toolResults: { total: admitted.length },
    });
    expect(inputs).toHaveLength(1);
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    expect(inputs[1].slice(0, -1)).toEqual(stored);
    expect(dispatches).toEqual(admitted);
  }
);

test.each([
  ["fresh", undefined],
  ["resumed", "a"],
  ["renewed", "b"],
] as const)(
  "middleware echoes a completed result: %s",
  async (_segment, gate) => {
    const earlier: ToolResultPart[] = [];
    const extra: ToolResultPart = {
      callId: "c",
      name: "lookup",
      type: "tool_result",
      output: "supplied",
    };
    let paused = false;
    const review: AroundToolHandler = async ({ callId }, invoke) => {
      if (callId === "b" && !paused) {
        paused = true;
        return {
          verdict: "pause",
          approval: { toolCalls: [], completedResults: [...earlier, extra] },
        };
      }
      const result = await invoke();
      earlier.push(result);
      return result;
    };
    const { start, history, dispatches, inputs } = await batch(
      ["a", "b", "c"],
      gate,
      gate === "b" ? [async (_, next) => await next(), review] : [review]
    );
    let handle = start();
    const events = await collectEvents(handle.events());
    if (gate !== undefined) {
      handle = handle.resolveApproval(approve(gate));
      events.push(...(await collectEvents(handle.events())));
    }
    expect(eventIds(events, "tool.result")).toEqual(["a", "c"]);
    expect(handle.status().approval?.completedResults).toEqual([
      earlier[0],
      extra,
    ]);
    expect(results(await history())).toEqual([earlier[0], extra]);
    expect(handle.status().manifest?.toolResults.total).toBe(2);
    const last = handle.resolveApproval(approve("b"));
    events.push(...(await collectEvents(last.events())));
    expect(eventIds(events, "tool.start")).toEqual(["a", "b"]);
    expect(eventIds(events, "tool.result")).toEqual(["a", "c", "b"]);
    expect(last.status().manifest).toMatchObject({
      toolCalls: { total: 3 },
      toolResults: { total: 3 },
    });
    const stored = await history();
    expect(results(stored)).toEqual([...earlier, extra]);
    expect(inputs[1]).toEqual(stored.slice(0, -1));
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    expect(dispatches).toEqual(["a", "b"]);
  }
);

const provider: TuvrenMessage = {
  role: "tool",
  parts: [
    {
      type: "tool_result",
      callId: "p",
      name: "search",
      output: "native",
      providerMetadata: {
        owner: "provider",
        executionClass: "provider-native",
        providerCallId: "p",
      },
    },
  ],
};

test.each(["sequential", "parallel"] as const)(
  "ordinary %s approval projects local results before a pre-staged provider result",
  async (mode) => {
    const { start, history, dispatches, inputs } = await batch(
      ["a", "b"],
      "b",
      [],
      mode,
      provider
    );
    const first = start();
    const events = await collectEvents(first.events());
    const last = first.resolveApproval(approve("b"));
    events.push(...(await collectEvents(last.events())));
    expect(eventIds(events, "tool.start")).toEqual(["p", "a", "b"]);
    expect(eventIds(events, "tool.result")).toEqual(["p", "a", "b"]);
    const stored = await history();
    expect(results(stored).map((r) => r.callId)).toEqual(["a", "b", "p"]);
    expect(last.status().manifest).toMatchObject({
      toolCalls: { total: 2 },
      toolResults: { total: 3 },
    });
    expect(inputs[1]).toEqual(stored.slice(0, -1));
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    expect(dispatches).toEqual(["a", "b"]);
  }
);
