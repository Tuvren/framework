/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { ContextPolicy } from "@tuvren/core/execution";
import type { AroundToolHandler } from "@tuvren/core/extensions";
import { IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { ToolResultPart, TuvrenMessage } from "@tuvren/core/messages";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { ApprovalDecision } from "@tuvren/core/tools";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createRunnerRegistry, createTuvrenRuntime } from "../src/index.ts";
import { interruptAfter } from "./runtime-core-cold-recovery-test-helpers.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractToolMessages,
  fromSynchronousVariadicAwaited,
  textSignal,
  toKrakenMessages,
  toOptionalRecord,
} from "./runtime-core-test-helpers.ts";

const lookup = (callId: string) => ({ callId, name: "lookup", input: {} });
const approve = (...ids: string[]) => ({
  decisions: ids.map((callId) => ({ callId, type: "approve" as const })),
});
const results = (messages: readonly unknown[]) =>
  extractToolMessages(messages).flatMap(({ parts }) => parts);
const eventIds = (
  events: TuvrenStreamEvent[],
  type: "tool.start" | "tool.result"
) => events.flatMap((e) => (e.type === type ? [e.callId] : []));

const batch = async (
  calls: [string, ...string[]],
  gates: string[],
  middleware: AroundToolHandler[],
  toolExecutionMode: "sequential" | "parallel" = "sequential",
  provider?: TuvrenMessage,
  maxParallelToolCalls = 2,
  position: "before" | "after" = "after"
) => {
  let clock = 1000;
  const now = () => clock;
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
      now,
    }),
    now,
  });
  const dispatches: string[] = [];
  const inputs: (readonly TuvrenMessage[])[] = [];
  const hooks: ToolResultPart[][] = [];
  const assistant = assistantToolCalls([
    lookup(calls[0]),
    ...calls.slice(1).map(lookup),
  ]);
  const response = provider ? [assistant, provider] : [assistant];
  if (position === "before") {
    response.reverse();
  }
  const responses = [response];
  const runner: RuntimeRunner = {
    id: "batch",
    execute: fromSynchronousVariadicAwaited(({ messages }) => {
      inputs.push(messages);
      const next = responses.shift();
      return next
        ? {
            messages: next,
            resolution: { type: "continue_iteration" },
            toolExecutionMode,
          }
        : {
            messages: [assistantText("done")],
            resolution: { type: "end_turn", reason: "done" },
          };
    }),
  };
  const runtimeFor = (executionOwnerId: string) =>
    createTuvrenRuntime({
      kernel,
      now,
      runLiveness: { executionOwnerId, leaseDurationMs: 50_000 },
      defaultRunnerId: runner.id,
      payloadCodec: IDENTITY_PAYLOAD_CODEC,
      runnerRegistry: createRunnerRegistry([runner]),
    });
  let runtime = runtimeFor("original");
  const { branchId, threadId } = await runtime.createThread({});
  const start = (contextPolicy?: ContextPolicy) =>
    runtime.executeTurn({
      branchId,
      threadId,
      signal: textSignal("batch"),
      config: {
        name: "primary",
        contextPolicy,
        maxParallelToolCalls,
        extensions: middleware.map((aroundTool, index) => ({
          name: `review-${index}`,
          aroundTool,
          afterIteration({ toolResults = [] }) {
            hooks.push([...toolResults]);
          },
        })),
        tools: [
          {
            name: "lookup",
            description: "lookup",
            inputSchema: { type: "object" },
            approval: (_input, { callId }) => gates.includes(callId),
            execute(input, { callId }) {
              dispatches.push(callId);
              return toOptionalRecord(input)?.edited === true
                ? "edited"
                : callId;
            },
          },
        ],
      },
    });
  const history = async () => {
    const { messages } = await runtime.readBranchMessages({ branchId });
    return toKrakenMessages(messages);
  };
  const blocked: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const block = async () => {
    blocked.resolve();
    await release.promise;
  };
  const replace = async (
    stale: ReturnType<typeof start>,
    events: TuvrenStreamEvent[],
    prepare: () => void,
    contextPolicy?: ContextPolicy
  ) => {
    const draining = collectEvents(stale.events());
    try {
      expect(await Promise.race([blocked.promise, draining])).toBeUndefined();
      clock += 60_000;
      prepare();
      runtime = runtimeFor("replacement");
      const handle = start(contextPolicy);
      const recovered = await collectEvents(handle.events());
      release.resolve();
      return { handle, events: [...events, ...(await draining), ...recovered] };
    } finally {
      release.resolve();
    }
  };
  const takeover = async (
    before: string,
    approvals: string[] = [],
    contextPolicy?: ContextPolicy
  ) => {
    let interrupted = false;
    middleware.unshift(async ({ callId }, next) => {
      if (!interrupted && callId !== before) {
        return await next();
      }
      interrupted = true;
      await block();
      return {
        verdict: "pause",
        approval: { toolCalls: [], completedResults: [] },
      };
    });
    let stale = start();
    const events: TuvrenStreamEvent[] = [];
    if (approvals.length > 0) {
      events.push(...(await collectEvents(stale.events())));
      expect(stale.status().approval?.toolCalls.map((c) => c.callId)).toEqual(
        approvals
      );
      stale = stale.resolveApproval(approve(...approvals));
    }
    return await replace(
      stale,
      events,
      () => {
        middleware.shift();
      },
      contextPolicy
    );
  };
  const interrupt = async (): Promise<never> => {
    await block();
    throw new Error("preempted owner");
  };
  return {
    start,
    takeover,
    history,
    dispatches,
    inputs,
    hooks,
    responses,
    interruptAt: (point: string) => {
      interruptAfter({ kernel, interrupt }, point);
    },
    replace,
  };
};

test.each(["held gate", "between decisions"])(
  "cancellation after a renewed gate: %s",
  async (point) => {
    const held: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const calls: [string, ...string[]] = ["a", "b", "c"];
    const { start, history, dispatches, inputs } = await batch(
      calls,
      [],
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
      gate === undefined ? [] : [gate],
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

const supplied = (
  callId: string,
  output: unknown = callId
): ToolResultPart => ({
  type: "tool_result",
  callId,
  name: "lookup",
  output,
});

const siblings = {
  earlier: supplied("a"),
  current: supplied("a"),
  provider: provider.parts[0],
  approve: supplied("c"),
  edit: supplied("c", {
    approval: {
      type: "edit",
      originalInput: {},
      editedInput: { edited: true },
    },
    result: "edited",
  }),
  reject: {
    ...supplied("c", { decisionType: "reject", error: "denied" }),
    isError: true,
  },
  open: supplied("c", "cached"),
};
const sources = [
  "earlier",
  "current",
  "provider",
  "approve",
  "edit",
  "reject",
  "open",
] as const;
const moments = ["first", "resumed", "renewed", "takeover"] as const;
const modes = ["sequential", "parallel"] as const;
const rows = modes.flatMap((mode) =>
  moments.flatMap((moment) =>
    sources.flatMap((source) => {
      const decided =
        source === "approve" || source === "edit" || source === "reject";
      if (
        (moment === "first" && source === "earlier") ||
        (decided && (moment === "first" || moment === "takeover"))
      ) {
        return [];
      }
      return [{ mode, moment, source, decided }];
    })
  )
);

const schedule = ({ mode, moment, source, decided }: (typeof rows)[number]) => {
  const parallel = mode === "parallel";
  const resumed = moment === "resumed";
  const renewed = moment === "renewed";
  const prefix = resumed && !parallel;
  const sibling = siblings[source];
  const calls: [string, ...string[]] = ["b"];
  const completed: ToolResultPart[] = [sibling];
  if (source === "current") {
    calls.unshift("a");
  }
  if (prefix) {
    calls.unshift("x");
    completed.unshift(supplied("x"));
  }
  if (source === "earlier") {
    calls.unshift("a");
    completed.reverse();
  }
  // Parallel resume has no unvisited model calls; an open result is supplementary.
  if (decided || (source === "open" && !(parallel && (resumed || renewed)))) {
    calls.push("c");
  }
  let gates: string[] = [];
  if (prefix) {
    gates = decided ? calls : ["x"];
  } else if (resumed || renewed) {
    gates = calls.filter(
      (id) =>
        id === "b" ||
        (id === "a" && source === "current") ||
        (id === "c" && decided)
    );
  }
  let passed = false;
  const review: AroundToolHandler = async (
    { callId, approvalDecision },
    next
  ) => {
    if (!approvalDecision && gates.includes(callId) && (renewed || !parallel)) {
      const toolCalls = (parallel ? [callId] : gates).map((id) => ({
        ...lookup(id),
        decisions: ["approve", "edit", "reject"],
        message: "Review",
      }));
      return {
        verdict: "pause",
        approval: { toolCalls, completedResults: [] },
      };
    }
    if (callId !== "b" || passed) {
      return await next();
    }
    passed = true;
    const copy = { ...sibling, output: "cached" };
    return {
      verdict: "pause",
      approval: { toolCalls: [], completedResults: [copy] },
    };
  };
  const decisions = gates.map((callId): ApprovalDecision => {
    if (callId === "c" && source === "edit") {
      return { callId, type: "edit", editedInput: { edited: true } };
    }
    if (callId === "c" && source === "reject") {
      return { callId, type: "reject", message: "denied" };
    }
    return { callId, type: "approve" };
  });
  return {
    calls,
    review,
    decisions,
    completed,
    declarative: parallel && resumed ? gates : [],
  };
};

const byId = (a: { callId: string }, b: { callId: string }) =>
  a.callId.localeCompare(b.callId);

test.each(rows)("middleware completion: $mode $moment $source", async (row) => {
  const { calls, review, decisions, completed, declarative } = schedule(row);
  const { start, takeover, history, dispatches, inputs } = await batch(
    calls,
    declarative,
    [async (_, next) => await next(), review],
    row.mode,
    row.source === "provider" ? provider : undefined,
    row.decided ? 2 : 1
  );
  const begin = async () => {
    if (row.moment === "takeover") {
      return await takeover(row.source === "current" ? "a" : "b");
    }
    const handle = start();
    return { handle, events: await collectEvents(handle.events()) };
  };
  const { events, handle: first } = await begin();
  let handle = first;
  if (decisions.length > 0) {
    handle = handle.resolveApproval({ decisions });
    events.push(...(await collectEvents(handle.events())));
  }
  const request = handle.status().approval;
  expect(request?.toolCalls.map(({ callId }) => callId)).toEqual(["b"]);
  expect(request?.completedResults).toEqual(completed);
  expect(
    events.findLast((event) => event.type === "approval.requested")?.request
  ).toEqual(request);
  expect(handle.status().manifest?.toolResults.total).toBe(completed.length);
  expect(results(await history()).toSorted(byId)).toEqual(
    completed.toSorted(byId)
  );
  expect(inputs).toHaveLength(1);
  const last = handle.resolveApproval(approve("b"));
  events.push(...(await collectEvents(last.events())));
  const expected = [...completed, supplied("b")];
  const ids = expected.map(({ callId }) => callId);
  const executed = ids.filter(
    (id) =>
      id !== "p" &&
      !(id === "c" && (row.source === "open" || row.source === "reject"))
  );
  expect(dispatches).toEqual(executed);
  expect(eventIds(events, "tool.start")).toEqual(
    row.source === "provider" ? ["p", ...executed] : executed
  );
  const emitted = events.filter((event) => event.type === "tool.result");
  expect(
    emitted.toSorted(byId).map(({ callId, output }) => [callId, output])
  ).toEqual(
    expected.toSorted(byId).map(({ callId, output }) => [callId, output])
  );
  const stored = await history();
  expect(results(stored).toSorted(byId)).toEqual(expected.toSorted(byId));
  expect(last.status().manifest).toMatchObject({
    toolCalls: { total: calls.length },
    toolResults: { total: ids.length },
  });
  expect(inputs[1]).toEqual(stored.slice(0, -1));
  expect(await start().awaitResult()).toMatchObject({ status: "completed" });
  expect(inputs[2].slice(0, -1)).toEqual(stored);
  expect(dispatches).toEqual(executed);
});

test.each(
  modes.flatMap((mode) =>
    ["summarize", "retain"].map((policy) => ({ mode, policy }))
  )
)(
  "$mode takeover after manifest: $policy completed batch without leaking earlier results to afterIteration",
  async ({ mode, policy }) => {
    const review: AroundToolHandler = async ({ callId }, next) => {
      if (callId === "b") {
        interruptAt("manifest");
      }
      return await next();
    };
    const {
      start,
      history,
      dispatches,
      inputs,
      hooks,
      responses,
      interruptAt,
      replace,
    } = await batch(["z"], [], [review], mode);
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    const first = await history();
    expect(results(first)).toEqual([supplied("z")]);
    const assistant = assistantToolCalls([lookup("a"), lookup("b")]);
    responses.push([assistant]);
    const summary = assistantText("A and B completed");
    const completed = [supplied("a"), supplied("b")];
    const exchange = [
      assistant,
      ...completed.map((part): TuvrenMessage => ({
        role: "tool",
        parts: [part],
      })),
    ];
    const summarize = policy === "summarize";
    const { handle, events } = await replace(
      start(),
      [],
      () => {
        expect(dispatches).toEqual(["z", "a", "b"]);
      },
      {
        evaluate(manifest) {
          if (!summarize || manifest.toolResults.total !== 3) {
            return { action: "none" };
          }
          return {
            action: "summarize",
            execute({ messageHashes, helpers }) {
              return [
                ...messageHashes.slice(0, -exchange.length),
                helpers.storeMessage(summary),
              ];
            },
          };
        },
      }
    );
    expect(handle.status().phase).toBe("completed");
    expect(eventIds(events, "tool.start")).toEqual(["a", "b"]);
    const stored = await history();
    expect(stored).toEqual([
      ...first,
      { role: "user", ...textSignal("batch") },
      ...(summarize ? [summary] : exchange),
      assistantText("done"),
    ]);
    const total = summarize ? 1 : 3;
    expect(handle.status().manifest).toMatchObject({
      messageCount: stored.length,
      toolCalls: { total },
      toolResults: { total },
    });
    expect(inputs).toHaveLength(4);
    expect(inputs[3]).toEqual(stored.slice(0, -1));
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    expect(inputs[4].slice(0, -1)).toEqual(stored);
    expect(dispatches).toEqual(["z", "a", "b"]);
    expect(hooks).toEqual([[supplied("z")], [], completed, [], []]);
  }
);

const auxiliaryCalls = modes.flatMap((mode) =>
  ["pause", "resume"].flatMap((point) =>
    ["approve", "reject", "new"].map((action) => ({ mode, point, action }))
  )
);

test.each(auxiliaryCalls)(
  "$mode takeover at B $point: $action auxiliary X",
  async ({ mode, point, action }) => {
    const fresh = action === "new";
    let replacing = false;
    const review: AroundToolHandler = async (
      { callId, approvalDecision },
      next
    ) => {
      if (approvalDecision && (callId !== "b" || replacing)) {
        return await next();
      }
      const initialB =
        mode === "parallel" && callId === "b" && !approvalDecision;
      const ids = replacing || !(fresh || initialB) ? [callId, "x"] : [callId];
      const toolCalls = ids.map((id) => ({
        ...lookup(id),
        decisions: ["approve", "reject"],
        message: "Review",
      }));
      return {
        verdict: "pause",
        approval: { toolCalls, completedResults: [] },
      };
    };
    const { start, history, dispatches, inputs, hooks, interruptAt, replace } =
      await batch(["a", "b"], [], [review], mode, undefined, 1);
    let paused = start();
    const original = await collectEvents(paused.events());
    const group = fresh ? ["a"] : ["a", "x"];
    if (mode === "parallel") {
      group.push("b");
    }
    expect(paused.status().approval?.toolCalls.map((c) => c.callId)).toEqual(
      group
    );
    let decisions = group.map((callId): ApprovalDecision =>
      callId === "x" && action === "reject"
        ? { callId, type: "reject", message: "denied" }
        : { callId, type: "approve" }
    );
    if (point === "resume") {
      paused = paused.resolveApproval({ decisions });
      original.push(...(await collectEvents(paused.events())));
      expect(paused.status().approval?.toolCalls.map((c) => c.callId)).toEqual([
        "b",
      ]);
      ({ decisions } = approve("b"));
    }
    interruptAt(
      point === "pause"
        ? "checkpoint:iterate"
        : "checkpoint:resume_running_status"
    );
    const { handle: current, events } = await replace(
      paused.resolveApproval({ decisions }),
      original,
      () => {
        replacing = true;
        hooks.length = 0;
      }
    );
    expect(hooks).toEqual([[supplied("a")]]);
    const request = current.status().approval;
    const pending = fresh ? ["b", "x"] : ["b"];
    expect(request?.toolCalls.map((c) => c.callId)).toEqual(pending);
    expect(request?.completedResults).toEqual([supplied("a")]);
    expect(
      events.findLast((e) => e.type === "approval.requested")?.request
    ).toEqual(request);
    const x =
      action === "reject" ? { ...siblings.reject, callId: "x" } : supplied("x");
    const prefix = fresh ? [supplied("a")] : [supplied("a"), x];
    expect(results(await history())).toEqual(prefix);
    expect(current.status().manifest?.toolResults.total).toBe(prefix.length);
    expect(inputs).toHaveLength(1);
    const last = current.resolveApproval(approve(...pending));
    events.push(...(await collectEvents(last.events())));
    const expected = [...prefix, ...pending.map((id) => supplied(id))];
    const executed = expected
      .filter((r) => r.isError !== true)
      .map((r) => r.callId);
    expect(dispatches).toEqual(executed);
    expect(eventIds(events, "tool.start")).toEqual(executed);
    const emitted = events.filter((e) => e.type === "tool.result");
    expect(emitted.toSorted(byId).map((e) => [e.callId, e.output])).toEqual(
      expected.toSorted(byId).map((r) => [r.callId, r.output])
    );
    expect(hooks[1]).toEqual([supplied("a"), supplied("b")]);
    const stored = await history();
    expect(results(stored)).toEqual(expected);
    expect(last.status().manifest).toMatchObject({
      toolCalls: { total: 2 },
      toolResults: { total: 3 },
    });
    expect(inputs[1]).toEqual(stored.slice(0, -1));
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    expect(inputs[2].slice(0, -1)).toEqual(stored);
    expect(dispatches).toEqual(executed);
  }
);

const takeovers = modes.flatMap((mode) =>
  (["before", "after"] as const).flatMap((position) =>
    ["before", "after"].flatMap((timing) =>
      ["retain", "remove", "shorten"].map((policy) => ({
        mode,
        position,
        timing,
        policy,
      }))
    )
  )
);

test.each(takeovers)(
  "$mode takeover $timing approval: $policy provider result $position assistant across renewed gates",
  async ({ mode, position, timing, policy }) => {
    const pending = mode === "parallel" ? ["a", "b"] : ["a"];
    const gates = timing === "before" ? [] : pending;
    const a = supplied("a");
    const [native] = provider.parts;
    let pauses = 0;
    const repeat: AroundToolHandler = async ({ callId }, next) => {
      if (callId !== "b" || pauses === 2) {
        return await next();
      }
      pauses += 1;
      const completedResults = [a, native];
      if (pauses === 2) {
        completedResults.push(supplied("foreign"));
      }
      return {
        verdict: "pause",
        approval: { toolCalls: [], completedResults },
      };
    };
    const { start, takeover, history, dispatches, inputs } = await batch(
      ["a", "b"],
      gates,
      [repeat],
      mode,
      provider,
      1,
      position
    );
    const retained =
      policy === "remove"
        ? []
        : [
            {
              ...native,
              output: policy === "shorten" ? "short" : "native",
            },
          ];
    let rewritten = false;
    const replacement = await takeover("a", gates, {
      evaluate() {
        if (policy === "retain" || rewritten) {
          return { action: "none" };
        }
        return {
          action: policy,
          execute({ messageHashes, messages, helpers }) {
            rewritten = true;
            return messageHashes.flatMap((hash, index) =>
              messages[index].role === "tool"
                ? retained.map((part) =>
                    helpers.storeMessage({ role: "tool", parts: [part] })
                  )
                : [hash]
            );
          },
        };
      },
    });
    expect(rewritten).toBe(policy !== "retain");
    const { events } = replacement;
    let { handle } = replacement;
    const resume = async (ids: string[], completed: ToolResultPart[]) => {
      const request = handle.status().approval;
      expect(request?.toolCalls.map((c) => c.callId)).toEqual(ids);
      expect(results(await history())).toEqual([...retained, ...completed]);
      expect(request?.completedResults).toEqual(
        position === "after" && completed.length > 0
          ? [...completed, ...retained]
          : completed
      );
      expect(
        events.findLast((e) => e.type === "approval.requested")?.request
      ).toEqual(request);
      expect(handle.status().manifest?.toolResults.total).toBe(
        retained.length + completed.length
      );
      expect(inputs).toHaveLength(1);
      handle = handle.resolveApproval(approve(...ids));
      events.push(...(await collectEvents(handle.events())));
    };
    if (gates.length > 0) {
      await resume(gates, []);
    }
    await resume(["b"], [a]);
    await resume(["b"], [a]);
    expect(dispatches).toEqual(["a", "b"]);
    expect(eventIds(events, "tool.start")).toEqual(["p", "a", "b"]);
    expect(
      events
        .filter((e) => e.type === "tool.result")
        .map((e) => [e.callId, e.output])
    ).toEqual([
      ["p", "native"],
      ["a", "a"],
      ["b", "b"],
    ]);
    const stored = await history();
    expect(results(stored)).toEqual([...retained, a, supplied("b")]);
    expect(handle.status().manifest).toMatchObject({
      toolCalls: { total: 2 },
      toolResults: { total: retained.length + 2 },
    });
    expect(inputs[1]).toEqual(stored.slice(0, -1));
    expect(await start().awaitResult()).toMatchObject({ status: "completed" });
    expect(inputs[2].slice(0, -1)).toEqual(stored);
    expect(dispatches).toEqual(["a", "b"]);
  }
);

test.each(["sequential", "parallel"] as const)(
  "ordinary %s approval projects local results before a pre-staged provider result",
  async (mode) => {
    const { start, history, dispatches, inputs } = await batch(
      ["a", "b"],
      ["b"],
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
