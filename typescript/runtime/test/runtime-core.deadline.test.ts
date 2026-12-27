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
import { setImmediate } from "node:timers/promises";

import { TuvrenRuntimeError } from "@tuvren/core";
import type { EpochMs } from "@tuvren/core";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  AfterIterationContext,
  AroundToolHandler,
  InterceptResult,
  TuvrenExtension,
} from "@tuvren/core/extensions";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";
import { decodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";

import { createRunnerRegistry, createTuvrenRuntime } from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { createFakeRunLivenessKernelHarness } from "./fake-run-liveness-kernel.ts";
import { prepareExpiredToolBatch } from "./runtime-core-cold-recovery-test-helpers.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractToolMessages,
  fromSynchronousVariadicAwaited,
  readBranchContextManifest,
  textSignal,
  toOptionalRecord,
  waitForAbort,
} from "./runtime-core-test-helpers.ts";

const timeoutMessage = (): unknown => expect.stringContaining("timed out");
const rejectionReason = (error_: unknown) => ({ reason: error_ });
const limit = 25;
const error = {
  code: "execution_bound_exceeded",
  details: { bound: "maxWallClockMs", limit, observed: limit },
};

const beforeRelease = async <T>(work: Promise<T>): Promise<T> => {
  const watchdog = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    watchdog.reject(new Error("turn still pending behind the gate"));
  }, 1000);
  try {
    return await Promise.race([work, watchdog.promise]);
  } finally {
    clearTimeout(timer);
  }
};

const batch = assistantToolCalls([
  { callId: "a", input: {}, name: "work" },
  { callId: "b", input: {}, name: "work" },
  { callId: "c", input: {}, name: "work" },
]);
const createBatchRunner = (calls: typeof batch): RuntimeRunner => ({
  id: "batch",
  execute: fromSynchronousVariadicAwaited(({ messages }) =>
    messages.length === 1
      ? {
          messages: [calls],
          resolution: { type: "continue_iteration" as const },
          toolExecutionMode: "parallel" as const,
        }
      : { resolution: { type: "end_turn" as const, reason: "done" } }
  ),
});
const batchRunner = createBatchRunner(batch);

const startToolTurn = async (
  scenario: string,
  execute: TuvrenToolDefinition["execute"],
  extensions: TuvrenExtension[] = []
) => {
  const { kernel } = createFakeKernelHarness();
  const runner =
    scenario === "parallel"
      ? batchRunner
      : createBatchRunner(
          assistantToolCalls([{ callId: "a", input: {}, name: "work" }])
        );
  const clock = { now: 0 };
  const runtime = createTuvrenRuntime({
    bounds: { maxWallClockMs: limit },
    defaultRunnerId: runner.id,
    kernel,
    now: () => clock.now,
    runnerRegistry: createRunnerRegistry([runner]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const resumed = scenario === "resumed";
  const initial = runtime.executeTurn({
    branchId,
    threadId,
    signal: textSignal("start"),
    config: {
      name: "agent",
      extensions,
      tools: [
        {
          name: "work",
          description: "work",
          inputSchema: { type: "object" },
          approval: resumed,
          execute,
        },
      ],
    },
  });
  if (resumed) {
    await collectEvents(initial.events());
    expect(initial.status().phase).toBe("paused");
  }
  const handle = resumed
    ? initial.resolveApproval({ decisions: [{ callId: "a", type: "approve" }] })
    : initial;
  const snapshot = async () => ({
    branch: await kernel.branch.get(branchId),
    history: await runtime.readBranchMessages({ branchId }),
  });
  return { clock, handle, snapshot };
};

test.each(["fresh", "resumed", "outer timeout", "returned", "threw"])(
  "aroundTool cannot dispatch through an expired continuation: %s",
  async (scenario) => {
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    let attempt: Promise<unknown> | undefined;
    const calls: string[] = [];
    const hold: AroundToolHandler = (
      { callId },
      execute
    ): ReturnType<AroundToolHandler> => {
      const late = gate.promise.then(
        (): PromiseLike<Awaited<ReturnType<typeof execute>>> => execute()
      );
      attempt = late.catch((error_: unknown) => error_);
      if (scenario === "threw") {
        throw new Error("preflight failed");
      }
      if (scenario === "returned") {
        return { callId, name: "work", type: "tool_result", output: "cached" };
      }
      return late;
    };
    const { handle, clock, snapshot } = await startToolTurn(
      scenario,
      (_input, { callId }) => {
        calls.push(callId);
        return "late";
      },
      [
        {
          name: "outer",
          timeout: scenario === "outer timeout" ? 10 : undefined,
          aroundTool: (_context, next): ReturnType<AroundToolHandler> => next(),
        },
        {
          name: "inner",
          timeout: scenario === "outer timeout" ? undefined : 10,
          aroundTool: hold,
        },
      ]
    );
    try {
      const [events, result] = await beforeRelease(
        Promise.all([collectEvents(handle.events()), handle.awaitResult()])
      );
      expect(result.status).toBe("completed");
      expect(events.at(-1)).toMatchObject({
        type: "turn.end",
        status: "completed",
      });
      const before = await snapshot();
      const toolParts = extractToolMessages(before.history.messages).flatMap(
        ({ parts }) => parts
      );
      expect(toolParts).toMatchObject([
        scenario === "returned"
          ? { output: "cached" }
          : {
              isError: true,
              output: {
                error:
                  scenario === "threw" ? "preflight failed" : timeoutMessage(),
              },
            },
      ]);
      clock.now = limit;
      gate.resolve();
      if (attempt === undefined) {
        throw new Error("inner middleware did not enter");
      }
      expect(await beforeRelease(attempt)).toBeInstanceOf(Error);
      expect(calls).toEqual([]);
      expect(await snapshot()).toEqual(before);
    } finally {
      gate.resolve();
    }
  }
);

test.each([
  ["fresh", "cache hit"],
  ["fresh", "fallback"],
  ["resumed", "cache hit"],
  ["resumed", "fallback"],
] as const)(
  "outer timeout fences late nested publication: %s %s",
  async (scenario, response) => {
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    let nested: Promise<unknown> | undefined;
    let released = false;
    let calls = 0;
    const { handle, snapshot } = await startToolTurn(scenario, () => {
      calls += 1;
      return calls;
    }, [
      {
        name: "outer",
        timeout: 10,
        aroundTool(_context, execute): ReturnType<AroundToolHandler> {
          const pending = execute();
          nested = pending;
          return pending;
        },
      },
      {
        name: "inner",
        async aroundTool(context, next) {
          const { callId } = context;
          const emit = context.emit.bind(context);
          const forward = context.forward.bind(context);
          await gate.promise;
          if (response === "fallback") {
            try {
              return await next();
            } catch {
              // Fall back to the cached value.
            }
          }
          released = true;
          const late = { name: "late", data: callId };
          emit(late);
          forward(
            { ...late, type: "custom", timestamp: 0 },
            { agent: "worker" }
          );
          const result = {
            callId,
            name: "work",
            output: response,
            type: "tool_result" as const,
          };
          return response === "fallback" ? { result } : result;
        },
        async beforeIteration() {
          if (nested !== undefined) {
            gate.resolve();
            await Promise.allSettled([nested]);
          }
        },
      },
    ]);
    try {
      const events = await beforeRelease(collectEvents(handle.events()));
      const result = await handle.awaitResult();
      expect(result.status).toBe("completed");
      expect(released).toBe(true);
      expect(calls).toBe(0);
      const timeout = {
        callId: "a",
        isError: true,
        output: { error: timeoutMessage() },
      };
      expect(
        events.filter(
          ({ type }) =>
            type === "tool.start" || type === "tool.result" || type === "custom"
        )
      ).toMatchObject([{ ...timeout, type: "tool.result" }]);
      const {
        history: { messages },
      } = await snapshot();
      expect(
        extractToolMessages(messages).flatMap(({ parts }) => parts)
      ).toMatchObject([timeout]);
    } finally {
      gate.resolve();
    }
  }
);

test.each(["fresh", "resumed", "parallel"])(
  "synchronous expiry in emit preserves admitted starts: %s",
  async (scenario) => {
    const calls: string[] = [];
    const expected = scenario === "parallel" ? ["a", "b"] : ["a"];
    const { clock, handle, snapshot } = await startToolTurn(
      scenario,
      (_input, { callId, emit }) => {
        calls.push(callId);
        if (callId === expected.at(-1)) {
          clock.now = limit;
          emit?.({ name: "late", data: callId });
        }
        return "abandoned";
      }
    );
    const events = await collectEvents(handle.events());
    expect(await handle.awaitResult()).toMatchObject({
      status: "failed",
      error,
    });
    expect(calls).toEqual(expected);
    expect(
      events
        .filter((event) => event.type === "tool.start")
        .map((event) => event.callId)
    ).toEqual(expected);
    expect(
      events.filter(
        (event) => event.type === "custom" || event.type === "tool.result"
      )
    ).toEqual([]);
    const { history } = await snapshot();
    expect(extractToolMessages(history.messages)).toEqual([]);
  }
);

test.each(["tool", "observer"])(
  "afterIteration observer order with expiry during %s",
  async (scenario) => {
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const observers: string[] = [];
    const { clock, handle } = await startToolTurn(
      "fresh",
      () => {
        if (scenario === "tool") {
          clock.now = limit;
        }
        return "done";
      },
      ["first", "second"].map((name) => ({
        name,
        async afterIteration() {
          observers.push(name);
          clock.now = limit;
          await gate.promise;
        },
      }))
    );
    try {
      expect(await beforeRelease(handle.awaitResult())).toMatchObject({
        status: "failed",
        error,
      });
      expect(observers).toEqual(
        scenario === "tool" ? ["second", "first"] : ["second"]
      );
    } finally {
      gate.resolve();
    }
  }
);

test.each(["held", "sanitizing"])(
  "expiry preserves recovered results in call order: %s sibling",
  async (scenario) => {
    const results = ["a", "b"].map((callId) => ({
      callId,
      name: "work",
      output: `sanitized ${callId}`,
      type: "tool_result" as const,
    }));
    const { kernel, thread } = await prepareExpiredToolBatch(
      `deadline_${scenario}`,
      "start",
      [batch, { role: "tool", parts: [results[1]] }]
    );
    const { branchId, threadId } = thread;
    let clock = 21;
    const runtime = createTuvrenRuntime({
      bounds: { maxWallClockMs: limit },
      defaultRunnerId: batchRunner.id,
      kernel,
      now: () => clock,
      runLiveness: { executionOwnerId: "recovery", leaseDurationMs: 50_000 },
      runnerRegistry: createRunnerRegistry([batchRunner]),
    });
    const hooks: AfterIterationContext[] = [];
    const calls: string[] = [];
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const handle = runtime.executeTurn({
      branchId,
      threadId,
      signal: textSignal("start"),
      config: {
        name: "agent",
        extensions: [
          {
            name: "observe",
            afterIteration(context) {
              hooks.push(context);
            },
          },
        ],
        sanitizeToolResult(result) {
          if (result.callId === "c") {
            clock += limit;
          }
          return { ...result, output: `sanitized ${result.callId}` };
        },
        tools: [
          {
            name: "work",
            description: "work",
            inputSchema: { type: "object" },
            async execute(_input, { callId }) {
              calls.push(callId);
              if (callId === "c") {
                await gate.promise;
              }
              return callId;
            },
          },
        ],
      },
    });
    const collect = async () => {
      const events: TuvrenStreamEvent[] = [];
      for await (const event of handle.events()) {
        if (event.type === "tool.result") {
          events.push(event);
          if (scenario === "held") {
            clock += limit;
          } else {
            gate.resolve();
          }
        }
      }
      return events;
    };
    try {
      const [events, result] = await beforeRelease(
        Promise.all([collect(), handle.awaitResult()])
      );
      expect(result).toMatchObject({ status: "failed", error });
      expect(calls).toEqual(["a", "c"]);
      expect(events).toMatchObject([{ callId: "a", output: "sanitized a" }]);
      const { messages } = await runtime.readBranchMessages({ branchId });
      expect(messages).toEqual([
        { role: "user", parts: textSignal("start").parts },
        batch,
        { role: "tool", parts: [results[0]] },
        { role: "tool", parts: [results[1]] },
      ]);
      const manifest = await readBranchContextManifest(kernel, branchId);
      expect(manifest).toMatchObject({
        messageCount: 4,
        byRole: { tool: 2 },
        toolResults: { total: 2 },
      });
      expect(hooks).toMatchObject([
        { messages, manifest, toolResults: results },
      ]);
    } finally {
      gate.resolve();
    }
  }
);

test.each(["expired", "in budget"])(
  "parallel preflight failure releases the start barrier: %s",
  async (scenario) => {
    let clock = 0;
    const { kernel } = createFakeKernelHarness();
    const runtime = createTuvrenRuntime({
      bounds: { maxWallClockMs: limit },
      defaultRunnerId: batchRunner.id,
      kernel,
      now: () => clock,
      runnerRegistry: createRunnerRegistry([batchRunner]),
    });
    const { branchId, threadId } = await runtime.createThread({});
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const lastEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    let heldSignal: AbortSignal | undefined;
    const handle = runtime.executeTurn({
      branchId,
      threadId,
      signal: textSignal("start"),
      config: {
        name: "agent",
        extensions: [
          {
            name: "preflight",
            aroundTool({ callId }, next): ReturnType<AroundToolHandler> {
              if (callId === "b") {
                throw new Error("blocked");
              }
              return next();
            },
          },
        ],
        tools: [
          {
            name: "work",
            description: "work",
            inputSchema: { type: "object" },
            async execute(_input, { callId, signal }) {
              if (callId === "a") {
                heldSignal = signal;
                await gate.promise;
              } else if (callId === "c") {
                lastEntered.resolve();
              }
              return callId;
            },
          },
        ],
      },
    });
    const completion = Promise.all([
      collectEvents(handle.events()),
      handle.awaitResult(),
    ]);
    const expired = scenario === "expired";
    try {
      await lastEntered.promise;
      await setImmediate();
      if (expired) {
        clock = limit;
        await beforeRelease(waitForAbort(heldSignal));
      } else {
        gate.resolve();
      }
      const [events, result] = await beforeRelease(completion);
      expect(result).toMatchObject(
        expired ? { status: "failed", error } : { status: "completed" }
      );
      const a = { callId: "a", output: "a" };
      const b = { callId: "b", isError: true, output: { error: "blocked" } };
      const c = { callId: "c", output: "c" };
      expect(
        events.filter(
          (event) => event.type === "tool.start" || event.type === "tool.result"
        )
      ).toMatchObject([
        { type: "tool.start", callId: "a" },
        { type: "tool.start", callId: "c" },
        ...(expired ? [b, c] : [b, c, a]).map((outcome) => ({
          ...outcome,
          type: "tool.result",
        })),
      ]);
      const { messages } = await runtime.readBranchMessages({ branchId });
      expect(
        extractToolMessages(messages).flatMap(({ parts }) => parts)
      ).toMatchObject(expired ? [b, c] : [a, b, c]);
    } finally {
      gate.resolve();
    }
  }
);

test.each(["beforeTurn", "beforeIteration"])(
  "expiry during the head read prevents first %s entry",
  async (hook) => {
    let clock = 0;
    let expireOnRead = false;
    const { kernel } = createFakeKernelHarness();
    const { complete } = kernel.run;
    kernel.run.complete = async (...args) => {
      const result = await complete(...args);
      expireOnRead = hook === "beforeTurn";
      return result;
    };
    const { get } = kernel.branch;
    kernel.branch.get = async (...args) => {
      const branch = await get(...args);
      if (expireOnRead) {
        clock = limit;
      }
      return branch;
    };
    const calls: string[] = [];
    const runtime = createTuvrenRuntime({
      bounds: { maxWallClockMs: limit },
      defaultRunnerId: batchRunner.id,
      kernel,
      now: () => clock,
      runnerRegistry: createRunnerRegistry([
        {
          id: batchRunner.id,
          execute() {
            calls.push("runner");
            throw new Error("unexpected runner entry");
          },
        },
      ]),
    });
    const { branchId, threadId } = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId,
      threadId,
      signal: textSignal("start"),
      config: {
        name: "agent",
        extensions: [
          {
            name: "observe",
            beforeTurn() {
              calls.push("beforeTurn");
              expireOnRead = hook === "beforeIteration";
            },
            beforeIteration() {
              calls.push("beforeIteration");
            },
            afterTurn() {
              calls.push("afterTurn");
            },
          },
        ],
      },
    });
    expect(await handle.awaitResult()).toMatchObject({
      status: "failed",
      error,
    });
    expect(calls).toEqual(
      hook === "beforeTurn" ? [] : ["beforeTurn", "afterTurn"]
    );
  }
);

const expectedCallbacks = (scenario: string, leaseLoss: boolean) => [
  ...(scenario.startsWith("tool") ? ["tool"] : []),
  ...(scenario.startsWith("before") || leaseLoss ? [] : ["afterIteration"]),
  ...(scenario === "beforeTurn" ? [] : ["afterTurn"]),
];

test.each([
  "runner return",
  "runner rejection",
  "tool return",
  "tool rejection",
  "beforeTurn",
  "beforeIteration",
  "afterIteration",
  "aroundTool",
  "approval",
  "iteration_failed storage fault",
  "cancel first",
  "lease loss first",
])("deadline settles before release: %s", async (scenario) => {
  const gate: PromiseWithResolvers<void> = Promise.withResolvers();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const returned: PromiseWithResolvers<void> = Promise.withResolvers();
  let released = false;
  let clock = 0;
  let runnerSignal: AbortSignal | undefined;
  let toolSignal: AbortSignal | undefined;
  const callbacks: string[] = [];
  const hold = async (emit: () => void) => {
    entered.resolve();
    await gate.promise;
    try {
      emit();
      callbacks.push("late");
      if (scenario.endsWith("rejection")) {
        throw new Error("late rejection");
      }
    } finally {
      returned.resolve();
    }
  };
  const late = {
    name: "late",
    data: {
      get value() {
        callbacks.push("projected late event");
        return "discard";
      },
    },
  };
  const harness = createFakeKernelHarness();
  const { kernel } = harness;
  const stages: string[] = [];
  const { stage } = kernel.staging;
  kernel.staging.stage = async (...args) => {
    stages.push(args[2]);
    return await stage(...args);
  };
  const { put } = kernel.store;
  let storageFaults = 0;
  if (scenario === "iteration_failed storage fault") {
    kernel.store.put = async (blob) => {
      if (
        toOptionalRecord(decodeDeterministicKernelRecord(blob))?.type ===
        "iteration_failed"
      ) {
        storageFaults += 1;
        throw new Error("cannot write iteration_failed");
      }
      return await put(blob);
    };
  }
  const leaseLoss = scenario === "lease loss first";
  const cancelled = scenario === "cancel first";
  const liveness = createFakeRunLivenessKernelHarness(harness, {
    onRenewLease(
      _runId,
      _owner,
      fencingToken,
      leaseExpiresAtMs
    ): PromiseLike<{ fencingToken: string; leaseExpiresAtMs: EpochMs }> {
      if (runnerSignal === undefined || runnerSignal.aborted || released) {
        return Promise.resolve({ fencingToken, leaseExpiresAtMs });
      }
      throw new TuvrenRuntimeError("lease revoked", {
        code: "run_lease_token_mismatch",
      });
    },
  });
  const runner = {
    id: "held",
    async execute({ runtime, signal }) {
      runnerSignal = signal;
      if (released || scenario === "afterIteration") {
        return { resolution: { type: "end_turn", reason: "done" } };
      }
      if (
        scenario.startsWith("tool") ||
        scenario === "aroundTool" ||
        scenario === "approval"
      ) {
        return {
          messages: [
            assistantToolCalls([
              { callId: "a", input: {}, name: "work" },
              ...(scenario === "approval"
                ? [
                    { callId: "missing", input: {}, name: "unknown" },
                    { callId: "held", input: {}, name: "work" },
                  ]
                : []),
            ]),
          ],
          resolution: { type: "continue_iteration" },
          toolExecutionMode: "parallel",
        };
      }
      if (scenario === "iteration_failed storage fault") {
        entered.resolve();
        await waitForAbort(signal);
        return { resolution: { type: "end_turn", reason: "late" } };
      }
      if (scenario.startsWith("runner")) {
        await runtime.emit({
          type: "message.start",
          messageId: "partial",
          role: "assistant",
          timestamp: runtime.now(),
        });
        await runtime.emit({
          type: "text.delta",
          messageId: "partial",
          delta: "abandoned",
          timestamp: runtime.now(),
        });
      }
      const publish = runtime.emit.bind(runtime);
      const emit = () => {
        const _publication = publish({
          ...late,
          timestamp: runtime.now(),
          type: "custom",
        });
      };
      if (!(cancelled || leaseLoss)) {
        signal?.addEventListener("abort", emit, { once: true });
      }
      await hold(emit);
      return {
        messages: [assistantText("abandoned")],
        resolution: { type: "end_turn", reason: "late" },
      };
    },
  } satisfies RuntimeRunner;
  const runtime = createTuvrenRuntime({
    bounds: { maxWallClockMs: limit },
    defaultRunnerId: runner.id,
    kernel: leaseLoss ? liveness.kernel : kernel,
    now: () => clock,
    runLiveness: leaseLoss
      ? { executionOwnerId: "owner", leaseDurationMs: 40 }
      : undefined,
    runnerRegistry: createRunnerRegistry([runner]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const request = { branchId, threadId, signal: textSignal("start") };
  const handle = runtime.executeTurn({
    ...request,
    config: {
      name: "agent",
      extensions: [
        {
          name: "observer",
          async beforeTurn(context) {
            const emit = context.emit.bind(context, late);
            let outcome: InterceptResult | undefined;
            if (scenario === "beforeTurn") {
              await hold(emit);
              outcome = { state: { abandoned: true } };
            }
            return outcome;
          },
          async beforeIteration(context) {
            const emit = context.emit.bind(context, late);
            if (scenario === "beforeIteration") {
              await hold(emit);
            }
          },
          aroundTool:
            scenario === "aroundTool"
              ? async (context, next) => {
                  await hold(context.emit.bind(context, late));
                  return await next();
                }
              : undefined,
          async afterIteration(context) {
            const emit = context.emit.bind(context, late);
            callbacks.push("afterIteration");
            if (scenario === "afterIteration") {
              await hold(emit);
            }
          },
          async afterTurn(context) {
            const emit = context.emit.bind(context, late);
            callbacks.push("afterTurn");
            if (scenario === "afterIteration") {
              await gate.promise;
              emit();
            }
          },
        },
      ],
      tools: [
        {
          name: "work",
          description: "held tool",
          inputSchema: { type: "object" },
          approval:
            scenario === "approval"
              ? async (_input, { callId, emit }) => {
                  if (callId === "held") {
                    await hold(() => emit?.(late));
                  }
                  return false;
                }
              : undefined,
          async execute(_input, { emit, forward, signal }) {
            callbacks.push("tool");
            toolSignal = signal;
            const publish = () => {
              emit?.(late);
              forward?.(
                {
                  type: "tool.result",
                  name: "work",
                  callId: "late",
                  output: late.data,
                  timestamp: clock,
                },
                { agent: "agent", threadId }
              );
            };
            signal?.addEventListener("abort", publish, { once: true });
            await hold(publish);
            return "abandoned";
          },
        },
      ],
    },
  });
  const eventsPromise = collectEvents(handle.events());
  const resultPromise = handle.awaitResult().catch(rejectionReason);
  try {
    await entered.promise;
    if (cancelled) {
      handle.cancel();
    }
    if (leaseLoss) {
      await waitForAbort(runnerSignal);
    }
    clock = limit;
    const [events, result] = await beforeRelease(
      Promise.all([eventsPromise, resultPromise])
    );
    expect(released).toBe(false);
    if (!scenario.startsWith("before")) {
      expect(runnerSignal?.aborted).toBe(true);
    }
    if (scenario.startsWith("tool")) {
      expect(toolSignal?.aborted).toBe(true);
    }
    const expected = leaseLoss
      ? { code: "runtime_execution_lease_lost" }
      : error;
    if (cancelled) {
      expect(result).toMatchObject({ reason: { code: "execution_cancelled" } });
    } else {
      expect(result).toMatchObject({ status: "failed", error: expected });
      expect(result).toBe(await handle.awaitResult());
    }
    expect(
      events.filter(
        (event) => event.type === "error" || event.type === "turn.end"
      )
    ).toMatchObject([
      {
        type: "error",
        fatal: true,
        error: cancelled ? { code: "runtime_execution_cancelled" } : expected,
      },
      { type: "turn.end", status: "failed" },
    ]);
    expect(events.at(-1)?.type).toBe("turn.end");
    expect(
      events.filter((event) => event.type === "iteration.end")
    ).toHaveLength(scenario === "beforeTurn" ? 0 : 1);
    expect(
      events.some(
        (event) => event.type === "custom" || event.type === "tool.result"
      )
    ).toBe(false);
    const runs = await harness.readBranchRuns(branchId);
    expect(runs.map((run) => run.status)).not.toContain("running");
    expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
      state: "failed",
    });
    expect(storageFaults).toBe(
      scenario === "iteration_failed storage fault" ? 1 : 0
    );
    const snapshot = async () => {
      const settled = await handle.awaitResult().catch(rejectionReason);
      return structuredClone({
        branch: await kernel.branch.get(branchId),
        history: await runtime.readBranchMessages({ branchId }),
        events,
        stages,
        result:
          "reason" in settled ? toOptionalRecord(settled.reason) : settled,
        failure:
          "error" in settled ? toOptionalRecord(settled.error) : undefined,
        status: handle.status(),
      });
    };
    const before = await snapshot();
    expect(before.history.messages).not.toContainEqual(
      assistantText("abandoned")
    );
    expect(
      before.history.messages.some(
        (message) => "role" in message && message.role === "tool"
      )
    ).toBe(false);
    if (scenario.startsWith("runner")) {
      expect(
        events.filter((event) => event.type === "text.delta")
      ).toMatchObject([{ delta: "abandoned" }]);
    }
    const priorCallbacks = [...callbacks];
    expect(priorCallbacks).toEqual(expectedCallbacks(scenario, leaseLoss));
    released = true;
    gate.resolve();
    if (storageFaults === 0) {
      await returned.promise;
      await setImmediate();
      expect(callbacks).toEqual([...priorCallbacks, "late"]);
    }
    expect(await snapshot()).toEqual(before);
    expect(
      await runtime
        .executeTurn({ ...request, config: { name: "agent" } })
        .awaitResult()
    ).toMatchObject({ status: "completed" });
  } finally {
    gate.resolve();
  }
});
