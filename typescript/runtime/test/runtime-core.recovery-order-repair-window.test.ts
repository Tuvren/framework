/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

import { expect, test } from "bun:test";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { assertKernelRecord, DEFAULT_SCOPE } from "@tuvren/core";
import type { AgentConfig } from "@tuvren/core/execution";
import { IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { TuvrenMessage } from "@tuvren/core/messages";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";
import { encodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import type { RuntimeKernel } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import {
  createRunnerRegistry as createBaseRunnerRegistry,
  createTuvrenRuntime,
  DEFAULT_AGENT_SCHEMA,
} from "../src/index.ts";
import { encryptMessageRecord } from "../src/lib/payload-codec-seam.ts";
import { readRecoveredRuntimeStatus } from "../src/lib/runtime-core-head-state.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { createFakeRunLivenessKernelHarness } from "./fake-run-liveness-kernel.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractToolMessages,
  fromSynchronousVariadicAwaited,
  textSignal,
} from "./runtime-core-test-helpers.ts";

const createRunnerRegistry = (runners: RuntimeRunner[] = []) =>
  createBaseRunnerRegistry(runners);

const forEachSequentially = async <T>(
  values: readonly T[],
  operation: (value: T, index: number) => Promise<void>,
  index = 0
): Promise<void> => {
  if (index < values.length) {
    const value = values[index];
    if (value === undefined) {
      throw new Error(`missing sequential value at index ${index.toString()}`);
    }
    await operation(value, index);
    await forEachSequentially(values, operation, index + 1);
  }
};

const stageMessage = async (
  kernel: RuntimeKernel,
  runId: string,
  taskId: string,
  message: TuvrenMessage
): Promise<void> => {
  assertKernelRecord(message, "recovery repair staged message");
  await kernel.staging.stage(
    runId,
    await encryptMessageRecord(
      { codec: IDENTITY_PAYLOAD_CODEC, scope: DEFAULT_SCOPE },
      encodeDeterministicKernelRecord(message)
    ),
    taskId,
    "message",
    "completed"
  );
};
test("recovery dispatches missing calls before any context-engineering run", async () => {
  const harness = createFakeKernelHarness();
  const liveness = createFakeRunLivenessKernelHarness(harness);
  const thread = await liveness.kernel.thread.create(
    "thread_order_repair_window",
    DEFAULT_AGENT_SCHEMA.schemaId,
    "branch_order_repair_window"
  );
  const turn = await liveness.kernel.turn.create(
    "turn_order_repair_window",
    thread.threadId,
    thread.branchId,
    null,
    thread.rootTurnNodeHash
  );
  const inputRun = "run_order_repair_window_input";
  await liveness.kernel.run.create(
    inputRun,
    turn.turnId,
    thread.branchId,
    DEFAULT_AGENT_SCHEMA.schemaId,
    thread.rootTurnNodeHash,
    [{ deterministic: false, id: "incorporate_input", sideEffects: true }]
  );
  await liveness.kernel.run.beginStep(inputRun, "incorporate_input");
  await stageMessage(liveness.kernel, inputRun, "user", {
    parts: [{ text: "recover batch", type: "text" }],
    role: "user",
  });
  const inputCheckpoint = await liveness.kernel.run.completeStep(
    inputRun,
    "incorporate_input"
  );
  if (inputCheckpoint.turnNodeHash === undefined) {
    throw new Error("expected input checkpoint");
  }
  await liveness.kernel.run.complete(inputRun, "completed");
  await liveness.kernel.turn.updateHead(
    turn.turnId,
    inputCheckpoint.turnNodeHash
  );

  const staleRun = "run_order_repair_window_stale";
  await liveness.kernel.runLiveness.createLeasedRun({
    branchId: thread.branchId,
    executionOwnerId: "crashed-owner",
    leaseExpiresAtMs: 20,
    runId: staleRun,
    schemaId: DEFAULT_AGENT_SCHEMA.schemaId,
    startTurnNodeHash: inputCheckpoint.turnNodeHash,
    steps: [{ deterministic: false, id: "iterate", sideEffects: true }],
    turnId: turn.turnId,
  });
  await liveness.kernel.run.beginStep(staleRun, "iterate");
  const assistant = assistantToolCalls([
    { callId: "first", input: {}, name: "lookup" },
    { callId: "second", input: {}, name: "lookup" },
    { callId: "missing-third", input: {}, name: "lookup" },
  ]);
  await stageMessage(liveness.kernel, staleRun, "assistant", assistant);
  await forEachSequentially(["second", "first"], async (callId, index) => {
    await stageMessage(liveness.kernel, staleRun, `result_${index}`, {
      parts: [{ callId, name: "lookup", output: {}, type: "tool_result" }],
      role: "tool",
    });
  });

  let contextEngineeringRuns = 0;
  const dispatched: string[] = [];
  const beginStep = liveness.kernel.run.beginStep.bind(liveness.kernel.run);
  liveness.kernel.run.beginStep = async (...args) => {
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
    kernel: liveness.kernel,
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

const createBatchTakeover = async (gate?: string, shortCircuit = false) => {
  let clock = 1000;
  const now = () => clock;
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({ now }),
    now,
  });
  const dispatches: string[] = [];
  const checks: string[] = [];
  const inputs: (readonly TuvrenMessage[])[] = [];
  const assistant = assistantToolCalls([
    { callId: "a", input: {}, name: "lookup" },
    { callId: "b", input: {}, name: "lookup" },
  ]);
  const runner: RuntimeRunner = {
    id: "batch",
    execute: fromSynchronousVariadicAwaited(({ messages }) => {
      inputs.push(messages);
      return inputs.length === 1
        ? {
            messages: [assistant],
            resolution: { type: "continue_iteration" },
            toolExecutionMode: "sequential",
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
    execute(_input, { callId }) {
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
  const request = {
    branchId,
    threadId,
    config: {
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
    } satisfies AgentConfig,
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
      if (hash === undefined || hash === "") {
        return hash;
      }
      const head = await kernel.node.get(hash);
      if (head === null) {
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
    checks,
    dispatches,
    history,
    inputs,
    interrupt,
    kernel,
    preparations,
    readHeads,
    takeover,
    start: () => runtime.executeTurn(request),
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
    expect(paused.awaitResult()).rejects.toMatchObject({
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

const interruptAfter = (
  batch: Awaited<ReturnType<typeof createBatchTakeover>>,
  point: string
) => {
  const { kernel, interrupt } = batch;
  const { createLeasedRun } = kernel.runLiveness;
  const { beginStep, completeStep } = kernel.run;
  const { stage } = kernel.staging;
  kernel.runLiveness.createLeasedRun = async (input) => {
    const run = await createLeasedRun(input);
    if (point !== `create:${input.steps[0]?.id}`) {
      return run;
    }
    kernel.runLiveness.createLeasedRun = createLeasedRun;
    return await interrupt();
  };
  kernel.run.beginStep = async (...args) => {
    const step = await beginStep(...args);
    if (point !== `begin:${args[1]}`) {
      return step;
    }
    kernel.run.beginStep = beginStep;
    return await interrupt();
  };
  kernel.staging.stage = async (...args) => {
    const result = await stage(...args);
    if (point !== args[2]) {
      return result;
    }
    kernel.staging.stage = stage;
    return await interrupt();
  };
  kernel.run.completeStep = async (...args) => {
    const step = await completeStep(...args);
    if (point !== `checkpoint:${args[1]}`) {
      return step;
    }
    kernel.run.completeStep = completeStep;
    return await interrupt();
  };
};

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
