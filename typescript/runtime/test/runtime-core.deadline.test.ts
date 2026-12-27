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
import type { RuntimeRunner } from "@tuvren/core/runner";
import { decodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";

import { createRunnerRegistry, createTuvrenRuntime } from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { createFakeRunLivenessKernelHarness } from "./fake-run-liveness-kernel.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  textSignal,
  toOptionalRecord,
  waitForAbort,
} from "./runtime-core-test-helpers.ts";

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
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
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
    onRenewLease(_runId, _owner, fencingToken, leaseExpiresAtMs) {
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
      const emit = () =>
        runtime.emit({ ...late, timestamp: runtime.now(), type: "custom" });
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
          async beforeTurn({ emit }) {
            if (scenario === "beforeTurn") {
              await hold(() => emit(late));
              return { state: { abandoned: true } };
            }
          },
          async beforeIteration({ emit }) {
            if (scenario === "beforeIteration") {
              await hold(() => emit(late));
            }
          },
          aroundTool:
            scenario === "aroundTool"
              ? async ({ emit }, next) => {
                  await hold(() => emit(late));
                  return await next();
                }
              : undefined,
          async afterIteration({ emit }) {
            callbacks.push("afterIteration");
            if (scenario === "afterIteration") {
              await hold(() => emit(late));
            }
          },
          async afterTurn({ emit }) {
            callbacks.push("afterTurn");
            if (scenario === "afterIteration") {
              await gate.promise;
              emit(late);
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
  const resultPromise = handle
    .awaitResult()
    .catch((reason: unknown) => ({ reason }));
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
    expect(
      (await harness.readBranchRuns(branchId)).map((run) => run.status)
    ).not.toContain("running");
    expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
      state: "failed",
    });
    expect(storageFaults).toBe(
      scenario === "iteration_failed storage fault" ? 1 : 0
    );
    const snapshot = async () => {
      const settled = await handle
        .awaitResult()
        .catch((reason: unknown) => ({ reason }));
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
    expect(priorCallbacks).toEqual([
      ...(scenario.startsWith("tool") ? ["tool"] : []),
      ...(scenario.startsWith("before") || leaseLoss ? [] : ["afterIteration"]),
      ...(scenario === "beforeTurn" ? [] : ["afterTurn"]),
    ]);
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
