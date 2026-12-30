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
import type { AgentConfig } from "@tuvren/core/execution";
import { IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { TuvrenMessage } from "@tuvren/core/messages";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type {
  ApprovalDecision,
  TuvrenToolDefinition,
} from "@tuvren/core/tools";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createRunnerRegistry, createTuvrenRuntime } from "../src/index.ts";
import { readRecoveredRuntimeStatus } from "../src/lib/runtime-core-head-state.ts";
import {
  installBatchRewrite,
  interruptAfter,
  lookupResult,
  prepareExpiredToolBatch,
} from "./runtime-core-cold-recovery-test-helpers.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractToolMessages,
  fromSynchronousVariadicAwaited,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

const lookup = (callId: string) => ({ callId, input: {}, name: "lookup" });

test("recovery dispatches missing calls before any context-engineering run", async () => {
  const { kernel, thread } = await prepareExpiredToolBatch(
    "order_repair_window",
    "recover batch",
    [
      assistantToolCalls([
        lookup("first"),
        lookup("second"),
        lookup("missing-third"),
      ]),
      lookupResult("second", {}),
      lookupResult("first", {}),
    ]
  );

  let contextEngineeringRuns = 0;
  const dispatched: string[] = [];
  const beginStep = kernel.run.beginStep.bind(kernel.run);
  kernel.run.beginStep = async (...args) => {
    if (args[1] === "context_engineering") {
      contextEngineeringRuns += 1;
    }
    return await beginStep(...args);
  };
  const runner: RuntimeRunner = {
    execute: fromSynchronousVariadicAwaited(() => ({
      messages: [assistantText("done")],
      resolution: { reason: "done", type: "end_turn" },
    })),
    id: "fake",
  };
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel,
    now: () => 21,
    payloadCodec: IDENTITY_PAYLOAD_CODEC,
    runLiveness: {
      executionOwnerId: "replacement-owner",
      leaseDurationMs: 50_000,
    },
    runnerRegistry: createRunnerRegistry([runner]),
  });
  const handle = runtime.executeTurn({
    branchId: thread.branchId,
    config: {
      name: "primary",
      tools: [
        {
          description: "lookup",
          execute(_input, context) {
            dispatched.push(context.callId);
            return {};
          },
          inputSchema: { type: "object" },
          name: "lookup",
        },
      ],
    },
    signal: textSignal("recover batch"),
    threadId: thread.threadId,
  });
  await collectEvents(handle.events());

  expect(handle.status().phase).toBe("completed");
  expect(dispatched).toEqual(["missing-third"]);
  expect(contextEngineeringRuns).toBe(0);
});

const createBatchTakeover = async (
  gate?: string,
  shortCircuit = false,
  mode: "sequential" | "parallel" = "sequential",
  ids: [string, ...string[]] = ["a", "b"]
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
  const checks: string[] = [];
  const toolInputs: unknown[] = [];
  const inputs: (readonly TuvrenMessage[])[] = [];
  const assistant = assistantToolCalls([
    lookup(ids[0]),
    ...ids.slice(1).map(lookup),
  ]);
  const runner: RuntimeRunner = {
    id: "batch",
    execute: fromSynchronousVariadicAwaited(({ messages }) => {
      inputs.push(messages);
      return inputs.length === 1
        ? {
            messages: [assistant],
            resolution: { type: "continue_iteration" },
            toolExecutionMode: mode,
          }
        : {
            messages: [assistantText("done")],
            resolution: { type: "end_turn", reason: "done" },
          };
    }),
  };
  const tool: TuvrenToolDefinition = {
    name: "lookup",
    description: "lookup",
    inputSchema: { type: "object" },
    approval(_input, { callId }) {
      checks.push(callId);
      return callId === gate;
    },
    execute(input, { callId }) {
      toolInputs.push(structuredClone(input));
      dispatches.push(callId);
      return callId;
    },
  };
  const runtimeFor = (executionOwnerId: string) =>
    createTuvrenRuntime({
      defaultRunnerId: runner.id,
      kernel,
      now,
      payloadCodec: IDENTITY_PAYLOAD_CODEC,
      runLiveness: { executionOwnerId, leaseDurationMs: 50_000 },
      runnerRegistry: createRunnerRegistry([runner]),
    });
  const runtime = runtimeFor("original");
  const { branchId, threadId } = await runtime.createThread({});
  let cleanups = 0;
  const preparations: string[] = [];
  const config: AgentConfig = {
    name: "primary",
    tools: [tool],
    contextPolicy: {
      evaluate() {
        preparations.push("contextPolicy");
        return { action: "none" };
      },
    },
    extensions: [
      {
        name: "cleanup",
        beforeIteration({ messages }) {
          preparations.push("beforeIteration");
          return shortCircuit &&
            messages.some(({ role }) => role === "assistant")
            ? { verdict: "endTurn", reason: "budget exhausted" }
            : undefined;
        },
        afterTurn(): undefined {
          cleanups += 1;
        },
      },
    ],
  };
  const request = {
    branchId,
    threadId,
    config,
    signal: textSignal("batch"),
  };
  const blocked: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const interrupt = async (): Promise<never> => {
    blocked.resolve();
    await release.promise;
    throw new Error("owner lost");
  };
  const history = async () => {
    const { messages } = await runtime.readBranchMessages({ branchId });
    return messages;
  };
  const readHeads = async (turnId: string) => {
    const turn = await kernel.turn.get(turnId);
    const branch = await kernel.branch.get(branchId);
    const status = async (hash: string | undefined) => {
      if (hash === undefined || !hash) {
        return hash;
      }
      const head = await kernel.node.get(hash);
      if (!head) {
        return head;
      }
      const recovered = await readRecoveredRuntimeStatus(
        kernel,
        head.turnTreeHash
      );
      return recovered?.state;
    };
    return {
      turn: await status(turn?.headTurnNodeHash),
      branch: await status(branch?.headTurnNodeHash),
      turnHead: turn?.headTurnNodeHash,
      branchHead: branch?.headTurnNodeHash,
    };
  };
  const recover = async () => {
    await blocked.promise;
    clock += 60_000;
    const [stale] = await kernel.runLiveness.listExpired(clock);
    expect(stale?.branchId).toBe(branchId);
    preparations.length = 0;
    let replacement = runtimeFor("replacement").executeTurn(request);
    const events = await collectEvents(replacement.events());
    if (gate === "b") {
      expect(
        replacement
          .status()
          .approval?.completedResults.map(({ callId }) => callId)
      ).toEqual(["a"]);
      expect(dispatches).toEqual(["a"]);
      replacement = replacement.resolveApproval({
        decisions: [{ callId: "b", type: "approve" }],
      });
      events.push(...(await collectEvents(replacement.events())));
    }
    expect(events.find((event) => event.type === "turn.start")?.turnId).toBe(
      stale?.turnId
    );
    expect(replacement.status().phase).toBe("completed");
    const heads = await readHeads(stale.turnId);
    expect(heads).toMatchObject({ turn: "completed", branch: "completed" });
    expect(cleanups).toBe(1);
    expect(events.at(-1)).toMatchObject({
      type: "turn.end",
      status: "completed",
    });
    return { events, heads, turnId: stale.turnId };
  };
  const takeover = async (draining: Promise<unknown>) => {
    const recovery: {
      finally: (cleanup: () => Promise<void>) => ReturnType<typeof recover>;
    } = recover();
    const { events, heads, turnId } = await recovery.finally(async () => {
      release.resolve();
      await draining;
    });
    expect(await readHeads(turnId)).toEqual(heads);
    expect(cleanups).toBe(1);
    return events;
  };
  return {
    assistant,
    checks,
    config,
    dispatches,
    history,
    inputs,
    interrupt,
    kernel,
    preparations,
    readHeads,
    takeover,
    toolInputs,
    start: () => runtime.executeTurn(request),
    async replace(draining: Promise<unknown>) {
      try {
        expect(await Promise.race([blocked.promise, draining])).toBeUndefined();
        clock += 60_000;
        const replacement = runtimeFor("replacement");
        const current = replacement.executeTurn(request);
        const events = await collectEvents(current.events());
        return {
          current,
          events,
          followUp: () => replacement.executeTurn(request),
        };
      } finally {
        release.resolve();
        await draining;
      }
    },
    rewind: () => {
      clock -= 1;
    },
  };
};

const resultsOf = (messages: readonly unknown[]) =>
  extractToolMessages(messages).flatMap(({ parts }) =>
    parts.map(({ callId, isError }) => [callId, isError === true])
  );

test.each(["clock rollback", "equal time with opaque task id"])(
  "recovers a result ordered before its assistant: %s",
  async (order) => {
    const rollback = order === "clock rollback";
    const batch = await createBatchTakeover(rollback ? undefined : "b");
    const { kernel } = batch;
    const { stage } = kernel.staging;
    kernel.staging.stage = async (...args) => {
      if (!args[2].endsWith("_a")) {
        return await stage(...args);
      }
      kernel.staging.stage = stage;
      if (rollback) {
        batch.rewind();
      } else {
        args[2] = "a_opaque";
      }
      await stage(...args);
      return await batch.interrupt();
    };
    const { preemptExpired } = kernel.runLiveness;
    const recoveredOrder: string[] = [];
    kernel.runLiveness.preemptExpired = async (...args) => {
      const state = await preemptExpired(...args);
      recoveredOrder.push(
        ...state.consumedStagedResults
          .filter((item) => item.objectType === "message")
          .map((item) => item.taskId)
      );
      return state;
    };
    const draining = collectEvents(batch.start().events());
    const events = await batch.takeover(draining);
    expect(recoveredOrder).toEqual([
      rollback ? "tool_result_0_a" : "a_opaque",
      "message_1_0",
    ]);
    expect(batch.dispatches).toEqual(["a", "b"]);
    expect(
      events.flatMap((event) =>
        event.type === "tool.result" ? [event.callId] : []
      )
    ).toEqual(["b"]);
    const results = [
      ["a", false],
      ["b", false],
    ];
    const history = await batch.history();
    expect(
      history.map((message) => ("role" in message ? message.role : "erased"))
    ).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
    expect(resultsOf(history)).toEqual(results);
    expect(batch.inputs.map(resultsOf)).toEqual([[], results]);
  }
);

test("paused cancellation has no takeover candidate between Runs or after terminal completion", async () => {
  const batch = await createBatchTakeover("a");
  const paused = batch.start();
  await collectEvents(paused.events());
  const { kernel } = batch;
  const { complete } = kernel.run;
  const closed: [string, number][] = [];
  const terminal: PromiseWithResolvers<void> = Promise.withResolvers();
  kernel.run.complete = async (...args) => {
    const result = await complete(...args);
    const expired = await kernel.runLiveness.listExpired(61_000);
    closed.push([args[1], expired.length]);
    if (closed.length === 3) {
      terminal.resolve();
    }
    return result;
  };
  paused.cancel();
  await terminal.promise;
  expect(closed).toEqual([
    ["failed", 0],
    ["completed", 0],
    ["completed", 0],
  ]);
  expect(resultsOf(await batch.history())).toEqual([["a", true]]);
  expect(batch.dispatches).toEqual([]);
  expect(batch.inputs).toHaveLength(1);
});

test.each(["before", "after"])(
  "settles cancellation when creation fails %s committing without takeover",
  async (timing) => {
    const batch = await createBatchTakeover("a");
    const paused = batch.start();
    const events = await collectEvents(paused.events());
    const start = events.find((event) => event.type === "turn.start");
    if (!start) {
      throw new Error("expected turn.start");
    }
    const { runLiveness } = batch.kernel;
    const { createLeasedRun } = runLiveness;
    runLiveness.createLeasedRun = async (input) => {
      runLiveness.createLeasedRun = createLeasedRun;
      if (timing === "after") {
        await createLeasedRun(input);
      }
      throw new Error("creation failed");
    };
    paused.cancel();
    await expect(paused.awaitResult()).rejects.toMatchObject({
      code: "execution_cancelled",
    });
    await Promise.resolve();
    expect(await runLiveness.listExpired(61_000)).toEqual([]);
    expect(await batch.readHeads(start.turnId)).toMatchObject({
      turn: "failed",
      branch: "failed",
    });
    expect(batch.dispatches).toEqual([]);
  }
);

const continuationPaths = [
  ["sequential", "ordinary"],
  ["sequential", "recovered"],
  ["parallel", "ordinary"],
  ["parallel", "recovered"],
] as const;

const pausedBatch = async (
  batch: Awaited<ReturnType<typeof createBatchTakeover>>,
  path: "ordinary" | "recovered"
) => {
  const current = batch.start();
  const events = await collectEvents(current.events());
  expect(events.at(-1)).toMatchObject({ type: "turn.end", status: "paused" });
  if (path === "ordinary") {
    return { current, events, followUp: batch.start };
  }
  const replacement = await replaceAfterApproval(batch, current);
  expect(replacement.events.at(-1)).toMatchObject({
    type: "turn.end",
    turnId: events.find((e) => e.type === "turn.start")?.turnId,
    status: "paused",
  });
  return { ...replacement, events: [...events, ...replacement.events] };
};

const replaceAfterApproval = async (
  batch: Awaited<ReturnType<typeof createBatchTakeover>>,
  current: ReturnType<typeof batch.start>
) => {
  interruptAfter(batch, "runtime_status_running");
  const stale = current.resolveApproval({
    decisions: (current.status().approval?.toolCalls ?? []).map(
      ({ callId }) => ({
        callId,
        type: "approve",
      })
    ),
  });
  return await batch.replace(collectEvents(stale.events()));
};

const review = (id: string) => ({
  ...lookup(id),
  decisions: ["approve", "edit", "reject"],
  message: "Review",
});

const groupedBatch = async (mode: "sequential" | "parallel", gate?: string) => {
  const batch = await createBatchTakeover(gate, false, mode, ["a", "b", "c"]);
  batch.config.extensions = [
    {
      name: "review",
      async aroundTool({ approvalDecision, callId }, next) {
        if (approvalDecision || callId === "b") {
          return await next();
        }
        const pending = mode === "sequential" ? ["a", "c"] : [callId];
        return {
          verdict: "pause",
          approval: {
            completedResults: [],
            toolCalls: pending.map(review),
          },
        };
      },
    },
  ];
  return batch;
};

const completed = { type: "turn.end", status: "completed" };
const toolEvents = (
  events: TuvrenStreamEvent[],
  type: "tool.start" | "tool.result"
) => events.flatMap((e) => (e.type === type ? [e.callId] : []));

test.each(continuationPaths)(
  "%s %s: grouped decisions precede untouched siblings",
  async (mode, path) => {
    const batch = await groupedBatch(mode);
    const { current, events, followUp } = await pausedBatch(batch, path);
    const resumed = current.resolveApproval({
      decisions: [
        { callId: "c", type: "approve" },
        { callId: "a", type: "approve" },
      ],
    });
    events.push(...(await collectEvents(resumed.events())));
    const order = mode === "sequential" ? ["a", "c", "b"] : ["b", "a", "c"];
    expect(batch.dispatches).toEqual(order);
    expect(toolEvents(events, "tool.start")).toEqual(order);
    expect(toolEvents(events, "tool.result")).toEqual(order);
    expect(events.at(-1)).toMatchObject(completed);
    const history = await batch.history();
    expect(resultsOf(history)).toEqual(
      ["a", "b", "c"].map((id) => [id, false])
    );
    expect(batch.inputs[1]).toEqual(toKrakenMessages(history.slice(0, -1)));
    expect(await followUp().awaitResult()).toMatchObject({
      status: "completed",
    });
  }
);

for (const type of ["approve", "edit", "reject"] as const) {
  test.each(["resume", "cancel", "takeover"])(
    `grouped ${type} C is durable before gated B: %s`,
    async (path) => {
      const batch = await groupedBatch("sequential", "b");
      const { current, events } = await pausedBatch(batch, "ordinary");
      const editedInput = { value: "reviewed" };
      const decision: ApprovalDecision = {
        callId: "c",
        type,
        ...(type === "edit" ? { editedInput } : {}),
      };
      const paused = current.resolveApproval({
        decisions: [decision, { callId: "a", type: "approve" }],
      });
      events.push(...(await collectEvents(paused.events())));
      const atPause = await batch.history();
      decision.type = type === "reject" ? "approve" : "reject";
      editedInput.value = "mutated";
      const a = ["a", false];
      const c = ["c", type === "reject"];
      expect(events.at(-1)).toMatchObject({
        type: "turn.end",
        status: "paused",
      });
      expect(
        paused.status().approval?.toolCalls.map((call) => call.callId)
      ).toEqual(["b"]);
      expect(resultsOf(atPause)).toEqual([a, c]);
      expect(batch.toolInputs).toEqual(
        type === "reject"
          ? [{}]
          : [{}, type === "edit" ? { value: "reviewed" } : {}]
      );
      const replacement =
        path === "takeover"
          ? await replaceAfterApproval(batch, paused)
          : undefined;
      events.push(...(replacement?.events ?? []));
      const cancel = path === "cancel";
      if (cancel) {
        paused.cancel();
        await paused.awaitResult();
      } else {
        const last = (replacement?.current ?? paused).resolveApproval({
          decisions: [{ callId: "b", type: "approve" }],
        });
        events.push(...(await collectEvents(last.events())));
        expect(events.at(-1)).toMatchObject(completed);
      }
      const order = cancel ? ["a", "c"] : ["a", "c", "b"];
      const starts = order.filter((id) => id !== "c" || type !== "reject");
      expect(toolEvents(events, "tool.start")).toEqual(starts);
      expect(toolEvents(events, "tool.result")).toEqual(order);
      const history = await batch.history();
      expect(resultsOf(history)).toEqual(
        cancel ? [a, c, ["b", true]] : [a, ["b", false], c]
      );
      expect(extractToolMessages(history)[cancel ? 1 : 2]).toEqual(
        extractToolMessages(atPause)[1]
      );
      const followUp = replacement?.followUp ?? batch.start;
      const { status } = await followUp().awaitResult();
      expect(status).toBe("completed");
      expect(batch.dispatches).toEqual(starts);
      expect(resultsOf(batch.inputs[1])).toEqual(resultsOf(history));
    }
  );
}

const edit = (callId: string): ApprovalDecision => ({
  callId,
  type: "edit",
  editedInput: { reviewed: callId },
});

for (const c of ["reject", "edit"] as const) {
  test.each([
    ["approve", "resume"],
    ["reject", "resume"],
    ["repeat", "resume"],
    ["approve", "takeover"],
    ["reject", "takeover"],
    ["repeat", "takeover"],
    ...(c === "edit" ? [["both", "resume"] as const] : []),
  ] as const)(
    `renewed gate keeps grouped ${c} C: %s A, %s`,
    async (action, path) => {
      const batch = await groupedBatch("sequential");
      const both = action === "both";
      let repeat = action === "repeat";
      batch.config.extensions?.push({
        name: "supervisor",
        async aroundTool({ callId, approvalDecision }, next) {
          if (
            approvalDecision &&
            (callId === "a" || both) &&
            (approvalDecision.type === "edit" || repeat)
          ) {
            if (approvalDecision.type === "approve") {
              repeat = false;
            }
            const toolCalls = both ? [review("a"), review("c")] : [];
            return {
              verdict: "pause",
              approval: { toolCalls, completedResults: [] },
            };
          }
          return await next();
        },
      });
      const { current, events } = await pausedBatch(batch, "ordinary");
      const sibling = c === "edit" ? edit("c") : { callId: "c", type: c };
      const decisions = [edit("a"), sibling];
      let paused = current.resolveApproval({ decisions });
      events.push(...(await collectEvents(paused.events())));
      const stored = both ? [] : [["c", c === "reject"]];
      expect(resultsOf(await batch.history())).toEqual(stored);
      expect(batch.checks).toEqual(["a"]);
      const requested = both ? ["a", "c"] : ["a"];
      expect(
        paused.status().approval?.toolCalls.map(({ callId }) => callId)
      ).toEqual(requested);
      const replacement =
        path === "takeover"
          ? await replaceAfterApproval(batch, paused)
          : undefined;
      if (replacement) {
        events.push(...replacement.events);
        const { approval } = replacement.current.status();
        expect(approval?.toolCalls.map(({ callId }) => callId)).toEqual(["a"]);
        paused = replacement.current.resolveApproval({
          decisions: [edit("a")],
        });
        events.push(...(await collectEvents(paused.events())));
      }
      const type = action === "reject" ? "reject" : "approve";
      const resolve = () =>
        paused.resolveApproval({
          decisions: requested.map((callId) => ({ callId, type })),
        });
      if (repeat) {
        paused = resolve();
        events.push(...(await collectEvents(paused.events())));
        expect(resultsOf(await batch.history())).toEqual(stored);
      }
      const last = resolve();
      events.push(...(await collectEvents(last.events())));
      const results = both ? ["a", "c", "b"] : ["c", "a", "b"];
      const starts = results.filter(
        (id) =>
          !(
            (id === "c" && c === "reject") ||
            (id === "a" && action === "reject")
          )
      );
      expect(events.at(-1)).toMatchObject(completed);
      expect(toolEvents(events, "tool.result")).toEqual(results);
      expect(toolEvents(events, "tool.start")).toEqual(starts);
      expect(batch.toolInputs).toEqual(
        starts.map((id) => (id === "b" ? {} : { reviewed: id }))
      );
      const history = toKrakenMessages(await batch.history());
      expect(history[1]).toEqual(batch.assistant);
      expect(resultsOf(history.slice(2))).toEqual([
        ["a", action === "reject"],
        ["b", false],
        ["c", c === "reject"],
      ]);
      expect(last.status().manifest).toMatchObject({
        toolCalls: { total: 3 },
        toolResults: { total: 3 },
      });
      expect(batch.inputs[1]).toEqual(history.slice(0, -1));
      const followUp = replacement?.followUp ?? batch.start;
      expect(await followUp().awaitResult()).toMatchObject({
        status: "completed",
      });
      expect(batch.dispatches).toEqual(starts);
    }
  );
}

for (const mode of ["sequential", "parallel"] as const) {
  test.each([
    ["compact", 2],
    ["compact then summary", 2],
    ["identical", 2],
    ["duplicate", 2],
    ["hook marker", 2],
    ["policy marker", 2],
    ["summary", 2],
    ["append", 2],
    ["keep", 2],
    ["drop result", 2],
    ["drop assistant", 2],
    ["summary", 1],
    ["append", 1],
  ] as const)(
    `${mode}: takeover applies %s to a partial batch (maxIterations %i)`,
    async (action, maxIterations) => {
      const gated = action.endsWith("marker");
      const batch = await createBatchTakeover(
        gated ? "c" : undefined,
        false,
        mode,
        gated ? ["a", "b", "c"] : ["a", "b"]
      );
      batch.config.maxParallelToolCalls = 1;
      if (action === "identical") {
        await batch.start().awaitResult();
        batch.inputs.length = 0;
      }
      const prior = toKrakenMessages(await batch.history());
      const partial = resultsOf(prior).length + 1;
      batch.config.maxIterations = maxIterations;
      interruptAfter(batch, "tool_result_0_a");
      const rewrite = installBatchRewrite(batch.config, action, partial);
      const { compact, hook, marker, plans, evaluations } = rewrite;
      const { current, events, followUp } = await batch.replace(
        collectEvents(batch.start().events())
      );
      const last = gated
        ? current.resolveApproval({
            decisions: [{ callId: "c", type: "approve" }],
          })
        : current;
      if (gated) {
        events.push(...(await collectEvents(last.events())));
        expect(
          current
            .status()
            .approval?.completedResults.map(({ callId }) => callId)
        ).toEqual(["a", "b"]);
      }
      expect(events.at(-1)).toMatchObject(completed);
      expect(plans).toEqual([partial]);
      expect(evaluations[1]).toEqual([
        prior.length +
          (action === "append" || action === "hook marker" ? 4 : 3),
        partial,
      ]);
      const history = toKrakenMessages(await batch.history());
      const ids = gated ? ["a", "b", "c"] : ["a", "b"];
      const dispatches = prior.length ? [...ids, ...ids] : ids;
      const total = dispatches.length;
      expect(batch.dispatches).toEqual(dispatches);
      expect(batch.toolInputs).toEqual(dispatches.map(() => ({})));
      expect(toolEvents(events, "tool.start")).toEqual(ids.slice(1));
      expect(toolEvents(events, "tool.result")).toEqual(ids.slice(1));
      expect(last.status().manifest).toMatchObject({
        toolCalls: { total },
        toolResults: { total },
      });
      if (hook) {
        expect(last.status().manifest?.extensions.rewrite).toEqual({
          applied: true,
        });
      }
      if (maxIterations === 2) {
        expect(rewrite.hooks[2]).toBe(total);
        expect(evaluations[2]?.[1]).toBe(total);
      }
      expect(history.slice(0, prior.length)).toEqual(prior);
      expect(history[prior.length]).toEqual(
        action.endsWith("summary") ? marker : batch.inputs[0][prior.length]
      );
      expect(history[prior.length + 1]).toEqual(batch.assistant);
      expect(resultsOf(history.slice(prior.length + 2))).toEqual(
        ids.map((id) => [id, false])
      );
      if (action.startsWith("compact")) {
        expect(history[2]).toEqual(compact);
      }
      if (action === "append" || gated) {
        expect(history[3]).toEqual(marker);
      }
      expect(batch.inputs).toHaveLength(maxIterations);
      const { status } = await followUp().awaitResult();
      expect(status).toBe("completed");
      expect(batch.inputs[1]).toEqual(
        maxIterations === 1
          ? [...history, batch.inputs[0][0]]
          : history.slice(0, -1)
      );
      expect(batch.dispatches).toEqual(dispatches);
    }
  );
}

test.each(continuationPaths)(
  "%s %s: a later staging failure keeps the admitted result and closes failed",
  async (mode, path) => {
    const batch = await createBatchTakeover("a", false, mode);
    if (mode === "parallel") {
      for (const tool of batch.config.tools ?? []) {
        tool.approval = true;
      }
    }
    const { current, events, followUp } = await pausedBatch(batch, path);
    const { staging } = batch.kernel;
    const { stage } = staging;
    staging.stage = async (...args) => {
      if (args[2].endsWith("_b")) {
        staging.stage = stage;
        throw new Error("cannot persist b");
      }
      return await stage(...args);
    };
    const failed = current.resolveApproval({
      decisions: (current.status().approval?.toolCalls ?? []).map(
        ({ callId }) => ({ callId, type: "approve" })
      ),
    });
    events.push(...(await collectEvents(failed.events())));
    expect(await failed.awaitResult()).toMatchObject({
      status: "failed",
      error: {
        message: "failed to persist a tool result and its extension state",
      },
    });
    expect(batch.dispatches).toEqual(["a", "b"]);
    expect(toolEvents(events, "tool.start")).toEqual(["a", "b"]);
    expect(toolEvents(events, "tool.result")).toEqual(["a"]);
    expect(resultsOf(await batch.history())).toEqual([["a", false]]);
    expect(events.slice(-2)).toMatchObject([
      { type: "error", fatal: true },
      { type: "turn.end", status: "failed" },
    ]);
    expect(batch.inputs).toHaveLength(1);
    expect(await followUp().awaitResult()).toMatchObject({
      status: "completed",
    });
    expect(resultsOf(batch.inputs[1])).toEqual([["a", false]]);
    expect(batch.dispatches).toEqual(["a", "b"]);
  }
);

test.each(["sequential", "parallel"] as const)(
  "%s: an open batch with a missing assistant anchor fails before dispatch",
  async (mode) => {
    const batch = await createBatchTakeover("a", false, mode);
    const { current, followUp } = await pausedBatch(batch, "ordinary");
    const { tree } = batch.kernel;
    const { resolve } = tree;
    tree.resolve = async (...args) => {
      const value = await resolve(...args);
      return args[1] === "messages" && Array.isArray(value)
        ? value.slice(0, 1)
        : value;
    };
    const failed = current.resolveApproval({
      decisions: [{ callId: "a", type: "approve" }],
    });
    const events = await collectEvents(failed.events());
    tree.resolve = resolve;
    expect(events.at(-1)).toMatchObject({ type: "turn.end", status: "failed" });
    expect(await failed.awaitResult()).toMatchObject({
      status: "failed",
      error: { code: "runtime_recovery_interrupted_iteration_unreadable" },
    });
    expect(batch.dispatches).toEqual(mode === "parallel" ? ["b"] : []);
    expect(events.some((e) => e.type === "tool.start")).toBe(false);
    expect(resultsOf(await batch.history())).toEqual(
      mode === "parallel" ? [["b", false]] : []
    );
    expect(await followUp().awaitResult()).toMatchObject({
      status: "completed",
    });
  }
);

const rejection = (error: unknown) => error;

const cancellationPoints = [
  "create:iterate",
  "begin:iterate",
  "tool_message_000000_a",
  "manifest",
  "turn_lineage_approval_rejection",
  "checkpoint:iterate",
  "create:finalize_turn_status",
  "begin:finalize_turn_status",
  "runtime_status_final",
  "checkpoint:finalize_turn_status",
];

test.each([
  ...cancellationPoints.map((point) => [point, "observe"] as const),
  ...cancellationPoints.map((point) => [point, "endTurn"] as const),
  ["explicit rejection", "observe"] as const,
])("recover paused cancellation after %s (%s)", async (point, hook) => {
  const batch = await createBatchTakeover("a", hook === "endTurn");
  const paused = batch.start();
  await collectEvents(paused.events());
  expect(
    paused.status().approval?.toolCalls.map(({ callId }) => callId)
  ).toEqual(["a"]);
  expect(batch.preparations).toEqual(["beforeIteration", "contextPolicy"]);
  const explicit = point === "explicit rejection";
  interruptAfter(batch, explicit ? "tool_message_000000_a" : point);
  let draining: Promise<unknown>;
  if (explicit) {
    const resumed = paused.resolveApproval({
      decisions: [{ type: "reject", callId: "a" }],
    });
    draining = collectEvents(resumed.events());
  } else {
    paused.cancel();
    draining = paused.awaitResult().catch(rejection);
  }
  const events = await batch.takeover(draining);
  if (!explicit) {
    expect(await draining).toMatchObject({ code: "execution_cancelled" });
  }
  expect(batch.dispatches).toEqual(explicit ? ["b"] : []);
  expect(batch.checks).toEqual(explicit ? ["a", "b"] : ["a"]);
  expect(batch.inputs).toHaveLength(explicit ? 2 : 1);
  expect(
    events.filter(
      (event) =>
        event.type === "tool.start" || event.type === "approval.requested"
    )
  ).toHaveLength(explicit ? 1 : 0);
  const history = await batch.history();
  expect(extractToolMessages(history)[0]?.parts[0]).toMatchObject({
    callId: "a",
    isError: true,
    name: "lookup",
    type: "tool_result",
    output: {
      decisionType: "reject",
      error: 'Tool "lookup" was rejected during approval.',
    },
  });
  expect(resultsOf(history)).toEqual(
    explicit
      ? [
          ["a", true],
          ["b", false],
        ]
      : [["a", true]]
  );
  if (!explicit) {
    expect(batch.preparations).toEqual([]);
    expect(events.some((event) => event.type === "iteration.start")).toBe(
      false
    );
  }
});
