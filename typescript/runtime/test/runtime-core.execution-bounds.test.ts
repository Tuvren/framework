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

import type { EpochMs } from "@tuvren/core";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  ExecutionBoundExceededDetails,
  ExecutionResult,
} from "@tuvren/core/execution";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type {
  TelemetryEvent,
  TuvrenTelemetrySink,
} from "@tuvren/core/telemetry";
import { gc, sleep } from "bun";

import {
  createCapabilityPolicyEngine,
  createRunnerRegistry,
  createToolRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import type { RuntimeCoreOptions } from "../src/index.ts";
import { createContextManifest } from "../src/lib/context-manifest.ts";
import {
  DEFAULT_EXECUTION_BOUNDS,
  normalizeExecutionBounds,
} from "../src/lib/runtime-core-bounds.ts";
import type { IterationPhaseResult } from "../src/lib/runtime-core-iteration.ts";
import { runExecutionLoop } from "../src/lib/runtime-core-loop.ts";
import type { RuntimeCoreLoopHost } from "../src/lib/runtime-core-loop.ts";
import { RuntimeExecutionHandle } from "../src/lib/runtime-execution-handle.ts";
import type { RuntimeExecutionHandleRuntime } from "../src/lib/runtime-execution-handle.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  fromSynchronousVariadicAwaited,
  assistantText,
  assistantToolCalls,
  collectEvents,
  delay,
  textSignal,
  toOptionalRecord,
  waitForAbort,
} from "./runtime-core-test-helpers.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────

const AGENT = "bounds-agent";

const ignoreProbeEvent = () => {
  // The memory probe does not retain events or pause.
};

interface TelemetryCapture {
  events: TelemetryEvent[];
  sink: TuvrenTelemetrySink;
}

const createTelemetryCapture = (): TelemetryCapture => {
  const events: TelemetryEvent[] = [];
  return {
    events,
    sink: {
      event(event) {
        events.push(event);
      },
      span() {
        // This capture records events only; spans are outside this test's scope.
      },
    },
  };
};

const createBoundsRuntime = (options: {
  bounds?: RuntimeCoreOptions["bounds"];
  runner: RuntimeRunner;
  now?: () => EpochMs;
  telemetry?: TuvrenTelemetrySink;
}) => {
  const harness = createFakeKernelHarness();
  const runtime = createTuvrenRuntime({
    defaultRunnerId: options.runner.id,
    kernel: harness.kernel,
    runnerRegistry: createRunnerRegistry([options.runner]),
    ...(options.bounds === undefined ? {} : { bounds: options.bounds }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.telemetry === undefined
      ? {}
      : { telemetry: options.telemetry }),
  });
  return { harness, runtime };
};

const expectBoundsFailure = (
  result: ExecutionResult,
  bound: ExecutionBoundExceededDetails["bound"]
): ExecutionBoundExceededDetails => {
  expect(result.status).toBe("failed");
  if (result.status !== "failed") {
    throw new Error("expected a failed result");
  }
  expect(result.error.code).toBe("execution_bound_exceeded");
  const details = toOptionalRecord(result.error.details);
  if (
    details?.bound !== bound ||
    typeof details.limit !== "number" ||
    typeof details.observed !== "number"
  ) {
    throw new Error("expected typed execution-bound failure details");
  }
  return {
    bound,
    limit: details.limit,
    observed: details.observed,
  };
};

const expectDeadlineFailure = (
  result: ExecutionResult,
  events: TuvrenStreamEvent[]
): void => {
  const details = expectBoundsFailure(result, "maxWallClockMs");
  expect(details).toEqual({
    bound: "maxWallClockMs",
    limit: 1000,
    observed: 1000,
  });
  expect(
    events.filter(
      (event) => event.type === "error" || event.type === "turn.end"
    )
  ).toMatchObject([
    {
      error: { code: "execution_bound_exceeded", details },
      fatal: true,
      type: "error",
    },
    { status: "failed", type: "turn.end" },
  ]);
};

const eventIndex = (
  events: TuvrenStreamEvent[],
  predicate: (event: TuvrenStreamEvent) => boolean
): number => events.findIndex(predicate);
/** A runner that never stops — it always requests another iteration. */
const runawayTextRunner = {
  execute: fromSynchronousVariadicAwaited(() => ({
    messages: [assistantText("keep going")],
    resolution: { type: "continue_iteration" as const },
  })),
  id: "runaway",
  resume: fromSynchronousVariadicAwaited(() => {
    throw new Error("resume was not expected");
  }),
} satisfies RuntimeRunner;

// ── Tests ───────────────────────────────────────────────────────────────────

describe("framework execution bounds (KRT-BD006)", () => {
  test("breaching maxIterations fails the turn with execution_bound_exceeded", async () => {
    const { runtime } = createBoundsRuntime({
      bounds: { maxIterations: 3 },
      runner: runawayTextRunner,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: AGENT },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    const events = await collectEvents(handle.events());
    const result = await handle.awaitResult();

    const details = expectBoundsFailure(result, "maxIterations");
    expect(details.limit).toBe(3);
    expect(details.observed).toBe(3);

    // The fatal error event precedes the failed terminal turn.end event.
    const errorIdx = eventIndex(
      events,
      (event) =>
        event.type === "error" &&
        (event as { error?: { code?: string } }).error?.code ===
          "execution_bound_exceeded"
    );
    const turnEndIdx = eventIndex(
      events,
      (event) =>
        event.type === "turn.end" &&
        (event as { status?: string }).status === "failed"
    );
    expect(errorIdx).toBeGreaterThanOrEqual(0);
    expect(turnEndIdx).toBeGreaterThanOrEqual(0);
    expect(errorIdx).toBeLessThan(turnEndIdx);
  });

  test("AgentConfig.maxIterations is clamped by bounds.maxIterations", async () => {
    const { runtime } = createBoundsRuntime({
      bounds: { maxIterations: 2 },
      runner: runawayTextRunner,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      // A runner/agent asking for far more iterations cannot bypass the bound.
      config: { maxIterations: 1000, name: AGENT },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    const result = await handle.awaitResult();
    const details = expectBoundsFailure(result, "maxIterations");
    expect(details.limit).toBe(2);
    expect(details.observed).toBe(2);
  });

  test("keeps high-iteration loop memory bounded", async () => {
    const iterationLimit = 100_000;
    gc(true);
    const baselineHeapBytes = process.memoryUsage().heapUsed;
    const hash = "a".repeat(64);
    const request = {
      branchId: "branch-bounds-probe",
      config: { name: AGENT },
      signal: textSignal("run many iterations"),
      threadId: "thread-bounds-probe",
    };
    const handleRuntime: RuntimeExecutionHandleRuntime = {
      cancelPausedExecution: ignoreProbeEvent,
      createResumedExecutionHandle() {
        throw new Error("resume was not expected");
      },
      async startExecution() {
        await Promise.resolve();
      },
    };
    const handle = new RuntimeExecutionHandle(
      handleRuntime,
      request,
      "turn-bounds-probe",
      "schema-bounds-probe"
    );
    const loopState = {
      activeConfig: { name: AGENT },
      activeRunnerId: "bounds-probe",
      activeToolRegistry: createToolRegistry([]),
      carriedStateUpdates: [],
      enteredIterationLoop: false,
    };
    let executions = 0;
    const host: RuntimeCoreLoopHost = {
      async applyContextEngineeringPlan() {
        await Promise.resolve();
      },
      async applyTerminalAgentTransitionIfNeeded() {
        await Promise.resolve();
        return false;
      },
      boundsDeadlineMs() {
        return 100;
      },
      async commitPendingExtensionStateUpdates() {
        await Promise.resolve();
      },
      createId() {
        return "bounds-probe-id";
      },
      async executeIterationPhase() {
        await Promise.resolve();
        executions += 1;
        const result: IterationPhaseResult = {
          kind: "executed",
          result: {
            iterationRunId: `run-${executions}`,
            partial: false,
            requestedToolCalls: [],
            resolution:
              executions === iterationLimit
                ? { reason: "probe-complete", type: "end_turn" }
                : { type: "continue_iteration" },
            runnerResponse: { finishReason: "stop", parts: [] },
            stableHeadTurnNodeHash: hash,
            toolExecutionMode: "parallel",
            toolResults: [],
            turnNodeHash: undefined,
          },
        };
        return result;
      },
      executionBounds() {
        return normalizeExecutionBounds({ maxIterations: iterationLimit });
      },
      async incorporateQueuedSteeringIfNeeded() {
        if (executions === iterationLimit - 1) {
          await sleep(1);
          gc(true);
          const retainedHeapGrowth =
            process.memoryUsage().heapUsed - baselineHeapBytes;
          expect(retainedHeapGrowth).toBeLessThan(16 * 1024 * 1024);
        }
        await Promise.resolve();
      },
      async loadHeadState() {
        await Promise.resolve();
        return {
          branchHeadHash: hash,
          manifest: createContextManifest([]),
          messageHashes: [],
          messages: [],
          turnNode: {
            consumedStagedResults: [],
            eventHash: null,
            hash,
            previousTurnNodeHash: null,
            schemaId: "schema-bounds-probe",
            turnTreeHash: hash,
          },
        };
      },
      publishCustomEvent: ignoreProbeEvent,
      publishEvent: ignoreProbeEvent,
      publishProjectedError: ignoreProbeEvent,
      recordBoundsToolCalls(_handle, count) {
        return count;
      },
    };
    const outcome = await runExecutionLoop(
      host,
      handle,
      "schema-bounds-probe",
      loopState,
      () => 0
    );

    expect(outcome.resolution).toEqual({
      reason: "probe-complete",
      type: "end_turn",
    });
    expect(executions).toBe(iterationLimit);
  });

  test("breaching maxToolCalls fails the turn with execution_bound_exceeded", async () => {
    // A single batch of three tool calls exceeds the cumulative cap of two,
    // tripping the bound at the tool-batch boundary.
    const batchRunner = {
      execute: fromSynchronousVariadicAwaited(() => ({
        messages: [
          assistantToolCalls([
            { callId: "t1", input: {}, name: "noop" },
            { callId: "t2", input: {}, name: "noop" },
            { callId: "t3", input: {}, name: "noop" },
          ]),
        ],
        resolution: { type: "continue_iteration" as const },
        toolExecutionMode: "parallel" as const,
      })),
      id: "batch",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const { runtime } = createBoundsRuntime({
      bounds: { maxIterations: 100, maxToolCalls: 2 },
      runner: batchRunner,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: AGENT,
        tools: [
          {
            description: "noop tool",
            execute: fromSynchronousVariadicAwaited(() => ({ ok: true })),
            inputSchema: { type: "object" },
            name: "noop",
          },
        ],
      },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    const result = await handle.awaitResult();
    const details = expectBoundsFailure(result, "maxToolCalls");
    expect(details.limit).toBe(2);
    expect(details.observed).toBe(3);
  });

  test("breaching maxWallClockMs fails the turn with execution_bound_exceeded", async () => {
    // Deterministic clock that advances past the deadline within a few ticks.
    let clock = 0;
    const now = (): EpochMs => {
      clock += 40;
      return clock;
    };
    const { runtime } = createBoundsRuntime({
      bounds: { maxIterations: 100_000, maxWallClockMs: 100 },
      now,
      runner: runawayTextRunner,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: AGENT },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    const result = await handle.awaitResult();
    const details = expectBoundsFailure(result, "maxWallClockMs");
    expect(details.limit).toBe(100);
  });

  test("the real wall-clock timer aborts in-flight work and ignores its late completion", async () => {
    // Count real elapsed time from runner entry, excluding kernel setup.
    let enteredAt: number | undefined;
    let lateCompletion = false;
    let cleanups = 0;
    const hangingRunner = {
      async execute(context) {
        enteredAt = Date.now();
        await waitForAbort(context.signal);
        lateCompletion = true;
        return {
          messages: [assistantText("late completion")],
          resolution: { reason: "done", type: "end_turn" as const },
        };
      },
      id: "hanging",
    } satisfies RuntimeRunner;
    const { runtime } = createBoundsRuntime({
      bounds: { maxWallClockMs: 25 },
      now: () => (enteredAt === undefined ? 0 : Date.now() - enteredAt),
      runner: hangingRunner,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            name: "observer",
            afterTurn() {
              cleanups += 1;
            },
          },
        ],
        name: AGENT,
      },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    const events = await collectEvents(handle.events());
    const result = await handle.awaitResult();
    expect(
      events.filter((event) => event.type === "iteration.end")
    ).toHaveLength(1);
    expect(cleanups).toBe(1);
    const details = expectBoundsFailure(result, "maxWallClockMs");
    expect(details.limit).toBe(25);
    expect(lateCompletion).toBe(true);
    expect(result.status).toBe("failed");
    const { messages } = await runtime.readBranchMessages({
      branchId: thread.branchId,
    });
    expect(messages).not.toContainEqual(assistantText("late completion"));
  });

  test.each([
    ["expired beforeTurn", 1001, false],
    ["expired terminal", 1001, true],
    ["in-budget terminal", 999, true],
    ["expired beforeIteration", 999, false],
  ] as const)(
    "startup hooks respect the lazy turn deadline: %s",
    async (_scenario, hookMs, terminal) => {
      let clock = 0;
      let runnerCalls = 0;
      const { runtime, harness } = createBoundsRuntime({
        bounds: { maxWallClockMs: 1000 },
        now: () => clock,
        runner: {
          ...runawayTextRunner,
          execute: fromSynchronousVariadicAwaited(() => {
            runnerCalls += 1;
            return {
              messages: [],
              resolution: { reason: "done", type: "end_turn" as const },
            };
          }),
        },
      });
      const { branchId, threadId } = await runtime.createThread({});
      const handle = runtime.executeTurn({
        branchId,
        config: {
          extensions: [
            {
              beforeIteration() {
                clock += 1;
              },
              beforeTurn() {
                clock += hookMs;
                return terminal
                  ? { reason: "done", verdict: "endTurn" }
                  : undefined;
              },
              name: "startup",
              timeout: 10_000,
            },
          ],
          name: AGENT,
        },
        signal: textSignal("start"),
        threadId,
      });
      const stream = handle.events();
      clock = 5000;
      const events = await collectEvents(stream);
      const result = await handle.awaitResult();
      expect(runnerCalls).toBe(0);
      if (terminal && hookMs < 1000) {
        expect(result.status).toBe("completed");
      } else {
        expectDeadlineFailure(result, events);
      }
      expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
        state: result.status,
      });
    }
  );

  test.each([
    "beforeTurn",
    "beforeIteration",
    "afterIteration",
    "afterTurn",
  ] as const)(
    "expiry in terminal %s respects the cleanup boundary",
    async (hook) => {
      let clock = 0;
      const calls: string[] = [];
      const first = {
        [hook]() {
          calls.push("first");
          clock = 1001;
          return { reason: "done", verdict: "endTurn" as const };
        },
        name: "first",
      };
      const second = {
        [hook]() {
          calls.push("second");
        },
        name: "second",
      };
      const { runtime, harness } = createBoundsRuntime({
        bounds: { maxWallClockMs: 1000 },
        now: () => clock,
        runner: {
          ...runawayTextRunner,
          execute: fromSynchronousVariadicAwaited(() => {
            calls.push("runner");
            return {
              messages: [assistantText("done")],
              resolution: { reason: "done", type: "end_turn" as const },
            };
          }),
        },
      });
      const { branchId, threadId } = await runtime.createThread({});
      const before = hook.startsWith("before");
      const handle = runtime.executeTurn({
        branchId,
        config: {
          extensions: before ? [first, second] : [second, first],
          name: AGENT,
        },
        signal: textSignal("terminal hook"),
        threadId,
      });
      const events = await collectEvents(handle.events());
      const result = await handle.awaitResult();
      const ends = events.filter((event) => event.type === "iteration.end");
      expect(ends).toHaveLength(hook === "beforeTurn" ? 0 : 1);
      if (hook === "afterTurn") {
        expect(calls).toEqual(["runner", "first", "second"]);
        expect(result.status).toBe("completed");
      } else {
        expectDeadlineFailure(result, events);
        expect(calls).toEqual(before ? ["first"] : ["runner", "first"]);
      }
      expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
        state: result.status,
      });
    }
  );

  test.each([
    "expired while paused",
    "expired in aroundTool",
    "cancelled in aroundTool",
    "cancelled and expired in aroundTool",
    "cancel after bound abort",
    "expired throwing tool",
    "expired throwing tool with transient close failure",
    "expired retryable tool",
    "expired while sanitizing",
    "expired afterIteration",
    "in-budget terminal afterIteration",
    "just inside budget",
  ])("approval resume uses the original deadline: %s", async (scenario) => {
    const throwing =
      scenario.startsWith("expired throwing tool") ||
      scenario === "expired retryable tool";
    const cancelled = scenario.startsWith("cancelled");
    const terminalHook = scenario.endsWith("afterIteration");
    let clockValue = 0;
    const now = (): EpochMs => clockValue;

    const highRiskTool = "dangerous.delete";
    let invocations = 0;
    let runnerCalls = 0;

    const engine = createCapabilityPolicyEngine({
      requireApprovalForRiskClass: "high",
    });
    const approvalRunner = {
      execute: fromSynchronousVariadicAwaited(() => {
        runnerCalls += 1;
        if (runnerCalls === 1) {
          return {
            messages: [
              assistantToolCalls([
                { callId: "risk-1", input: {}, name: highRiskTool },
              ]),
            ],
            resolution: { type: "continue_iteration" as const },
            toolExecutionMode:
              throwing || cancelled
                ? ("sequential" as const)
                : ("parallel" as const),
          };
        }
        return {
          messages: [assistantText("done")],
          resolution: { reason: "done", type: "end_turn" as const },
        };
      }),
      id: "bounds-approval",
    } satisfies RuntimeRunner;

    const capture = createTelemetryCapture();
    const { harness, runtime } = createBoundsRuntime({
      bounds: { maxIterations: 100, maxWallClockMs: 1000 },
      now,
      runner: approvalRunner,
      telemetry: capture.sink,
    });
    let pausedRunId: string | undefined;
    const { complete } = harness.kernel.run;
    const startsAtClose: number[] = [];
    const transient = scenario.endsWith("transient close failure");
    const resumedCloses: string[] = [];
    harness.kernel.run.complete = async (runId, status, eventHash) => {
      if (transient && status === "failed" && runId !== pausedRunId) {
        resumedCloses.push(runId);
        if (resumedCloses.length === 1) {
          throw new Error("transient resumed close failure");
        }
      }
      const completion = await complete(runId, status, eventHash);
      if (status === "paused") {
        pausedRunId = runId;
      } else if (runId === pausedRunId && status === "failed") {
        startsAtClose.push(
          capture.events.filter((event) => event.kind === "turn.start").length
        );
      }
      return completion;
    };

    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        capabilityPolicyEngine: engine,
        extensions: [
          {
            afterIteration({ resolution }) {
              const endTurn = terminalHook && resolution.type !== "pause";
              if (endTurn && scenario === "expired afterIteration") {
                clockValue = 1001;
              }
              return endTurn
                ? { reason: "done", verdict: "endTurn" }
                : undefined;
            },
            aroundTool: throwing
              ? undefined
              : async (_context, next) => {
                  if (scenario === "cancel after bound abort") {
                    clockValue = 1000;
                    try {
                      return await next();
                    } finally {
                      resumedHandle.cancel();
                    }
                  }
                  if (scenario.endsWith("expired in aroundTool")) {
                    clockValue = 1000;
                  }
                  if (cancelled) {
                    resumedHandle.cancel();
                  }
                  return await next();
                },
            beforeTurn() {
              clockValue += 250;
            },
            name: "dispatch",
          },
        ],
        name: AGENT,
        sanitizeToolResult(result) {
          if (scenario === "expired while sanitizing") {
            clockValue = 1001;
          }
          return result;
        },
        tools: [
          {
            description: "High-risk dangerous tool",
            execute() {
              invocations += 1;
              if (throwing) {
                clockValue = 1001;
                throw new Error("late failure");
              }
              return { deleted: true };
            },
            idempotent: scenario === "expired retryable tool",
            inputSchema: { type: "object" },
            name: highRiskTool,
            riskClass: "high",
          },
        ],
      },
      signal: textSignal("approval bounds carry"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());

    expect(handle.status().phase).toBe("paused");
    expect(invocations).toBe(0);
    const { branchId, threadId } = thread;
    clockValue = scenario === "expired while paused" ? 1001 : 999;
    const resumedHandle = handle.resolveApproval({
      decisions: [{ callId: "risk-1", type: "approve" }],
    });
    expect(startsAtClose).toEqual([]);
    const events = await collectEvents(resumedHandle.events());
    expect(startsAtClose).toEqual([1]);
    if (transient) {
      expect(resumedCloses).toHaveLength(2);
      expect(resumedCloses[0]).toBe(resumedCloses[1]);
    }
    expect(
      capture.events.filter((event) => event.kind === "turn.start")
    ).toHaveLength(2);
    expect(events.slice(0, 2).map((event) => event.type)).toEqual([
      "turn.start",
      "approval.resolved",
    ]);
    const { messages } = await runtime.readBranchMessages({ branchId });
    const toolMessages = messages.filter(
      (message) => "role" in message && message.role === "tool"
    );
    if (cancelled) {
      const inBudget = scenario === "cancelled in aroundTool";
      expect(invocations).toBe(inBudget ? 1 : 0);
      expect(toolMessages).toHaveLength(invocations);
      for (const type of ["tool.start", "tool.result"]) {
        expect(events.filter((event) => event.type === type)).toHaveLength(
          invocations
        );
      }
      expect(events.filter((event) => event.type === "error")).toMatchObject([
        { error: { code: "runtime_execution_cancelled" }, fatal: true },
      ]);
      await expect(resumedHandle.awaitResult()).rejects.toMatchObject({
        code: "execution_cancelled",
      });
      await Promise.resolve();
      return;
    }
    const result = await resumedHandle.awaitResult();
    if (scenario === "just inside budget" || terminalHook) {
      expect(invocations).toBe(1);
      expect(runnerCalls).toBe(terminalHook ? 1 : 2);
      if (scenario === "expired afterIteration") {
        expectDeadlineFailure(result, events);
      } else {
        expect(result).toMatchObject({ status: "completed" });
      }
      expect(toolMessages).toHaveLength(1);
      const output = { deleted: true };
      expect(toolMessages).toMatchObject([
        { parts: [{ callId: "risk-1", output, type: "tool_result" }] },
      ]);
      return;
    }

    const started = throwing || scenario === "expired while sanitizing";
    expect(invocations).toBe(started ? 1 : 0);
    expect(runnerCalls).toBe(1);
    expect(toolMessages).toEqual([]);
    expect(events.some((event) => event.type === "tool.start")).toBe(started);
    expect(events.some((event) => event.type === "tool.result")).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "tool.audit" && event.lifecycle === "retry_attempt"
      )
    ).toBe(false);
    expectDeadlineFailure(result, events);
    expect(
      capture.events.filter((event) => event.kind === "execution.bounded")
    ).toHaveLength(1);
    expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
      state: "failed",
    });
    const next = runtime.executeTurn({
      branchId,
      config: { name: AGENT },
      signal: textSignal("again"),
      threadId,
    });
    expect(await next.awaitResult()).toMatchObject({ status: "completed" });
  });

  test("emits an execution.bounded telemetry event on a hard-stop breach", async () => {
    const capture = createTelemetryCapture();
    const { runtime } = createBoundsRuntime({
      bounds: { maxIterations: 2 },
      runner: runawayTextRunner,
      telemetry: capture.sink,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: AGENT },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    await handle.awaitResult();

    const bounded = capture.events.filter(
      (event) => event.kind === "execution.bounded"
    );
    expect(bounded.length).toBe(1);
    const attributes = bounded[0]?.attributes ?? {};
    expect(attributes["tuvren.runtime.bound"]).toBe("maxIterations");
    expect(attributes["tuvren.runtime.bound.limit"]).toBe("2");
    expect(attributes["tuvren.runtime.bound.observed"]).toBe("2");
  });

  test("throttles parallel tool execution to maxConcurrentToolCalls", async () => {
    let active = 0;
    let maxActive = 0;
    const concurrencyTool = {
      description: "concurrency probe",
      async execute() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(15);
        active -= 1;
        return { ok: true };
      },
      inputSchema: { type: "object" },
      name: "probe",
    };
    const parallelRunner = {
      execute: fromSynchronousVariadicAwaited((context) => {
        const done = context.messages.some((m) => m.role === "tool");
        if (done) {
          return {
            messages: [assistantText("done")],
            resolution: { reason: "done", type: "end_turn" as const },
          };
        }
        return {
          messages: [
            assistantToolCalls([
              { callId: "c1", input: {}, name: "probe" },
              { callId: "c2", input: {}, name: "probe" },
              { callId: "c3", input: {}, name: "probe" },
            ]),
          ],
          resolution: { type: "continue_iteration" as const },
          toolExecutionMode: "parallel" as const,
        };
      }),
      id: "parallel",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;

    const { runtime } = createBoundsRuntime({
      bounds: { maxConcurrentToolCalls: 1 },
      runner: parallelRunner,
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      // A high agent parallelism is clamped by the bound to 1.
      config: {
        maxParallelToolCalls: 10,
        name: AGENT,
        tools: [concurrencyTool],
      },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    const result = await handle.awaitResult();
    expect(result.status).toBe("completed");
    expect(maxActive).toBe(1);
  });

  test("rejects invalid bound configuration at construction time", () => {
    const runner = runawayTextRunner;
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createBoundsRuntime({ bounds: { maxIterations: bad }, runner })
      ).toThrow();
    }
  });

  test("a within-bounds turn completes normally under default bounds", async () => {
    const normalRunner = {
      execute: fromSynchronousVariadicAwaited(() => ({
        messages: [assistantText("all done")],
        resolution: { reason: "done", type: "end_turn" as const },
      })),
      id: "normal",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const { runtime } = createBoundsRuntime({ runner: normalRunner });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: AGENT },
      signal: textSignal("run"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    const result = await handle.awaitResult();
    expect(result.status).toBe("completed");
  });

  test("normalizeExecutionBounds applies safe defaults and validates fields", () => {
    const options: { bounds?: Parameters<typeof normalizeExecutionBounds>[0] } =
      {};
    expect(normalizeExecutionBounds(options.bounds)).toEqual(
      DEFAULT_EXECUTION_BOUNDS
    );
    expect(normalizeExecutionBounds({ maxIterations: 10 })).toEqual({
      ...DEFAULT_EXECUTION_BOUNDS,
      maxIterations: 10,
    });
    expect(() => normalizeExecutionBounds({ maxToolCalls: 0 })).toThrow();
    expect(() => normalizeExecutionBounds({ maxWallClockMs: -5 })).toThrow();
    expect(() =>
      normalizeExecutionBounds({ maxConcurrentToolCalls: 2.5 })
    ).toThrow();
  });
});
