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

import { describe, expect, spyOn, test } from "bun:test";

import type { TuvrenExtension } from "@tuvren/core/extensions";
import type {
  RunnerExecutionResult,
  RuntimeRunner,
  RuntimeRunnerFactory,
} from "@tuvren/core/runner";

import {
  createRunnerRegistry as createBaseRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  fromSynchronousVariadicAwaited,
  assistantText,
  assistantToolCalls,
  collectEvents,
  delay,
  hasAssistantText,
  startEventCapture,
  textSignal,
} from "./runtime-core-test-helpers.ts";

const isKrakenRunnerFactory = (
  entry: RuntimeRunner | RuntimeRunnerFactory
): entry is RuntimeRunnerFactory =>
  "create" in entry && typeof entry.create === "function";

const requestsToolExecution = (result: RunnerExecutionResult): boolean =>
  (result.messages ?? []).some(
    (message) =>
      message.role === "assistant" &&
      message.parts.some((part) => part.type === "tool_call")
  );

const normalizeRunnerResult = (
  result: RunnerExecutionResult
): RunnerExecutionResult => {
  if (
    result.toolExecutionMode !== undefined ||
    !requestsToolExecution(result)
  ) {
    return result;
  }

  return {
    ...result,
    toolExecutionMode: "parallel",
  };
};

const wrapRunner = (runner: RuntimeRunner): RuntimeRunner => {
  const resume = runner.resume?.bind(runner);

  return {
    async execute(context) {
      return normalizeRunnerResult(await runner.execute(context));
    },
    id: runner.id,
    ...(resume === undefined
      ? {}
      : {
          async resume(context) {
            return normalizeRunnerResult(await resume(context));
          },
        }),
  };
};

const wrapRunnerEntry = (
  entry: RuntimeRunner | RuntimeRunnerFactory
): RuntimeRunner | RuntimeRunnerFactory => {
  if (isKrakenRunnerFactory(entry)) {
    return {
      create() {
        return wrapRunner(entry.create());
      },
      id: entry.id,
    };
  }

  return wrapRunner(entry);
};

const createRunnerRegistry = (
  runners: (RuntimeRunner | RuntimeRunnerFactory)[] = []
) => createBaseRunnerRegistry(runners.map(wrapRunnerEntry));
describe("framework-runtime-core", () => {
  test("keeps runtime hook receiver state mutable across live extension execution", async () => {
    interface ReceiverExtension extends TuvrenExtension {
      beforeIteration: () => undefined;
      beforeTurn: () => undefined;
      beforeTurnCalls: number;
    }

    const harness = createFakeKernelHarness();
    const extension: ReceiverExtension = {
      beforeIteration() {
        if (this.beforeTurnCalls !== 1) {
          throw new Error(
            `expected beforeTurnCalls to be 1, received ${this.beforeTurnCalls}`
          );
        }
      },
      beforeTurn() {
        this.beforeTurnCalls += 1;
      },
      beforeTurnCalls: 0,
      name: "mutable-receiver",
    };
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        {
          execute: fromSynchronousVariadicAwaited(() => ({
            messages: [assistantText("Hook receiver stayed mutable.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          })),
          id: "fake",
          resume: fromSynchronousVariadicAwaited(() => {
            throw new Error("resume was not expected");
          }),
        } satisfies RuntimeRunner,
      ]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [extension],
        name: "primary",
      },
      signal: textSignal("Exercise mutable hook receiver"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());

    expect(handle.status().phase).toBe("completed");
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "Hook receiver stayed mutable."
      )
    ).toBe(true);
  });

  test.each([
    "beforeIteration",
    "runner entry",
    "runner",
    "approval",
    "aroundTool",
    "paused afterIteration",
  ])(
    "fresh dispatch stops on expiry in %s and leaves the branch reusable",
    async (scenario) => {
      let clock = 0;
      const calls: string[] = [];
      const visit = (step: string) => {
        calls.push(step);
        if (step === scenario) {
          clock = 1001;
        }
      };
      const runner = {
        execute: fromSynchronousVariadicAwaited(() => {
          if (calls.includes("cleanup")) {
            return {
              resolution: { reason: "done", type: "end_turn" as const },
            };
          }
          visit("runner");
          return {
            messages: [
              assistantToolCalls([{ callId: "a", input: {}, name: "probe" }]),
            ],
            resolution: { type: "continue_iteration" as const },
            toolExecutionMode: "sequential" as const,
          };
        }),
        id: "probe",
      } satisfies RuntimeRunner;
      const { kernel } = createFakeKernelHarness();
      const { beginStep, complete } = kernel.run;
      let failedCloses = 0;
      kernel.run.beginStep = async (...args) => {
        const result = await beginStep(...args);
        if (args[1] === "iterate" && !calls.includes("cleanup")) {
          visit("runner entry");
        }
        return result;
      };
      kernel.run.complete = async (...args) => {
        if (scenario === "runner entry" && args[1] === "failed") {
          failedCloses += 1;
          if (failedCloses === 1) {
            throw new Error("transient pre-runner close failure");
          }
        }
        return await complete(...args);
      };
      const runtime = createTuvrenRuntime({
        bounds: { maxWallClockMs: 1000 },
        defaultRunnerId: runner.id,
        kernel,
        now: () => clock,
        runnerRegistry: createRunnerRegistry([runner]),
      });
      const { branchId, threadId } = await runtime.createThread({});
      const request = { branchId, signal: textSignal("probe"), threadId };
      const handle = runtime.executeTurn({
        ...request,
        config: {
          extensions: [
            {
              beforeIteration() {
                visit("beforeIteration");
              },
              afterIteration({ resolution }) {
                if (resolution.type === "pause") {
                  visit("paused afterIteration");
                }
              },
              afterTurn() {
                visit("cleanup");
              },
              async aroundTool(_context, next) {
                visit("aroundTool");
                return await next();
              },
              name: "probe",
            },
          ],
          name: "primary",
          tools: [
            {
              approval() {
                visit("approval");
                return scenario === "paused afterIteration";
              },
              description: "probe",
              execute() {
                visit("tool");
                return {};
              },
              inputSchema: { type: "object" },
              name: "probe",
            },
          ],
        },
      });
      const events = await collectEvents(handle.events());
      expect(calls.slice(-2)).toEqual([scenario, "cleanup"]);
      expect(
        events.filter((event) => event.type === "iteration.end")
      ).toHaveLength(1);
      if (scenario === "runner entry") {
        expect(failedCloses).toBe(2);
      }
      expect(events.some((event) => event.type === "tool.start")).toBe(false);
      expect(handle.status().phase).toBe("failed");
      expect(await handle.awaitResult()).toMatchObject({
        error: {
          code: "execution_bound_exceeded",
          details: { bound: "maxWallClockMs" },
        },
        status: "failed",
      });
      const next = runtime.executeTurn({
        ...request,
        config: { name: "primary" },
      });
      expect(await next.awaitResult()).toMatchObject({ status: "completed" });
    }
  );

  test.each([
    "cancel before next",
    "cancel after next",
    "cancel and throw after next",
    "expire after next",
    "expire after second next",
    "cancel during tool with transient close failure",
    "expire during tool with transient close failure",
    "cancel before retry",
  ])("sequential tool cancellation and expiry: %s", async (scenario) => {
    const harness = createFakeKernelHarness();
    const cancelled = scenario.startsWith("cancel");
    const transient = scenario.endsWith("close failure");
    const observerThrows = scenario === "cancel and throw after next";
    const expireSecond = scenario === "expire after second next";
    let runnerSignal: AbortSignal | undefined;
    let checkpoints = 0;
    const failedCloses: string[] = [];
    const { complete } = harness.kernel.run;
    harness.kernel.run.complete = async (runId, status, eventHash) => {
      if (status === "failed") {
        failedCloses.push(runId);
        if (transient && failedCloses.length === 1) {
          throw new Error("transient close failure");
        }
      }
      return await complete(runId, status, eventHash);
    };
    let clock = 0;
    let invocations = 0;
    let cleanups = 0;
    const runner = {
      execute: fromSynchronousVariadicAwaited((context) => {
        runnerSignal = context.signal;
        return invocations === 0
          ? {
              messages: [
                assistantToolCalls([
                  { callId: "first", input: {}, name: "probe" },
                  { callId: "second", input: {}, name: "probe" },
                ]),
              ],
              resolution: { type: "continue_iteration" as const },
              toolExecutionMode: "sequential" as const,
            }
          : { resolution: { reason: "done", type: "end_turn" as const } };
      }),
      id: "probe",
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      bounds: { maxWallClockMs: 1000 },
      defaultRunnerId: runner.id,
      kernel: harness.kernel,
      now: () => clock,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const { branchId, threadId } = await runtime.createThread({});
    const request = { branchId, signal: textSignal("probe"), threadId };
    const stop = () => {
      if (cancelled) {
        handle.cancel();
      } else {
        clock = 1001;
      }
    };
    const handle = runtime.executeTurn({
      ...request,
      config: {
        extensions: [
          {
            afterIteration() {
              checkpoints += 1;
            },
            afterTurn() {
              cleanups += 1;
            },
            aroundTool: scenario.endsWith("next")
              ? async (_context, execute) => {
                  if (scenario === "cancel before next") {
                    stop();
                  }
                  const result = await execute();
                  if (!expireSecond || invocations === 2) {
                    stop();
                  }
                  if (observerThrows && invocations === 1) {
                    runnerSignal?.throwIfAborted();
                  }
                  return result;
                }
              : undefined,
            name: "observer",
          },
        ],
        name: "primary",
        tools: [
          {
            description: "probe",
            execute() {
              invocations += 1;
              if (transient || scenario === "cancel before retry") {
                stop();
                throw new Error("interrupted");
              }
              return "done";
            },
            idempotent: true,
            inputSchema: { type: "object" },
            name: "probe",
          },
        ],
      },
    });
    const events = await collectEvents(handle.events());
    expect(invocations).toBe(cancelled || expireSecond ? 2 : 1);
    expect(events.filter((event) => event.type === "tool.start")).toHaveLength(
      invocations
    );
    expect(checkpoints).toBe(cancelled && transient ? 0 : 1);
    if (!cancelled) {
      expect(
        events.filter((event) => event.type === "iteration.end")
      ).toHaveLength(1);
    }
    expect(
      events.filter(
        (event) => event.type === "error" || event.type === "turn.end"
      )
    ).toMatchObject([
      ...(observerThrows
        ? [
            {
              error: { code: "runtime_execution_cancelled" },
              fatal: false,
              type: "error",
            },
          ]
        : []),
      {
        error:
          cancelled && transient
            ? { message: "transient close failure" }
            : {
                code: cancelled
                  ? "runtime_execution_cancelled"
                  : "execution_bound_exceeded",
              },
        fatal: true,
        type: "error",
      },
      { status: "failed", type: "turn.end" },
    ]);
    expect(handle.status().phase).toBe("failed");
    if (transient) {
      expect(failedCloses).toHaveLength(2);
      expect(failedCloses[1]).toBe(failedCloses[0]);
    }
    if (cancelled) {
      await expect(handle.awaitResult()).rejects.toMatchObject({
        code: "execution_cancelled",
      });
      await Promise.resolve();
    } else {
      expect(await handle.awaitResult()).toMatchObject({
        status: "failed",
        error: { code: "execution_bound_exceeded" },
      });
    }
    if (scenario.endsWith("next")) {
      const { messages } = await runtime.readBranchMessages({ branchId });
      expect(handle.status().manifest?.messageCount).toBe(messages.length);
      const results = messages.filter(
        (message) => "role" in message && message.role === "tool"
      );
      const committed = cancelled ? invocations : invocations - 1;
      expect(
        events.filter((event) => event.type === "tool.result")
      ).toHaveLength(committed);
      expect(results).toMatchObject(
        ["first", "second"].slice(0, committed).map((callId) => ({
          parts: [{ callId, output: "done", type: "tool_result" }],
        }))
      );
    }
    expect(cleanups).toBe(cancelled && transient ? 0 : 1);
    expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
      state: "failed",
    });
    const next = runtime.executeTurn({
      ...request,
      config: { name: "primary" },
    });
    expect(await next.awaitResult()).toMatchObject({ status: "completed" });
  });

  test.each([
    "success before cleanup",
    "success before cleanup (clock only)",
    "runner failure before cleanup",
    "maxIterations during afterTurn",
    "runner failure during status persistence",
    "terminal startup during status persistence",
  ])("late expiry preserves the selected outcome: %s", async (scenario) => {
    const { kernel } = createFakeKernelHarness();
    let clock = 0;
    const timer = spyOn(globalThis, "setTimeout");
    const { beginStep } = kernel.run;
    const { get } = kernel.branch;
    const maxIterations = scenario.startsWith("maxIterations");
    const startup = scenario.startsWith("terminal startup");
    const failure = scenario.startsWith("runner failure");
    let cleanups = 0;
    let checkpointed = false;
    const expire = () => {
      clock = 12_345;
      if (!scenario.endsWith("(clock only)")) {
        const scheduled = timer.mock.calls.find((call) => call[1] === 12_345);
        if (scheduled && typeof scheduled[0] === "function") {
          scheduled[0]();
        } else {
          throw new Error("expected a scheduled deadline");
        }
      }
    };
    kernel.branch.get = async (...args) => {
      if (checkpointed && scenario.includes("before cleanup") && clock === 0) {
        expire();
      }
      return await get(...args);
    };
    kernel.run.beginStep = async (...args) => {
      if (
        args[1] === "finalize_turn_status" &&
        scenario.endsWith("status persistence")
      ) {
        expire();
      }
      return await beginStep(...args);
    };
    try {
      const runtime = createTuvrenRuntime({
        bounds: { maxIterations: 1, maxWallClockMs: 12_345 },
        defaultRunnerId: "probe",
        kernel,
        now: () => clock,
        runnerRegistry: createRunnerRegistry([
          {
            id: "probe",
            execute: fromSynchronousVariadicAwaited(() => {
              if (failure) {
                return {
                  resolution: {
                    type: "fail" as const,
                    fatality: "hard" as const,
                    error: new Error("runner boom"),
                  },
                };
              }
              return {
                resolution: maxIterations
                  ? { type: "continue_iteration" as const }
                  : { type: "end_turn" as const, reason: "done" },
              };
            }),
          },
        ]),
      });
      const { branchId, threadId } = await runtime.createThread({});
      const handle = runtime.executeTurn({
        branchId,
        config: {
          name: "primary",
          extensions: [
            {
              name: "observer",
              beforeTurn() {
                return startup
                  ? { verdict: "endTurn", reason: "done" }
                  : undefined;
              },
              afterIteration() {
                checkpointed = true;
              },
              afterTurn() {
                cleanups += 1;
                if (maxIterations) {
                  expire();
                }
              },
            },
          ],
        },
        signal: textSignal("probe"),
        threadId,
      });
      const events = await collectEvents(handle.events());
      expect(clock).toBe(12_345);
      expect(cleanups).toBe(startup ? 0 : 1);
      const terminal = events.filter(
        (event) => event.type === "error" || event.type === "turn.end"
      );
      if (failure || maxIterations) {
        const error = failure
          ? { message: "runner boom" }
          : {
              code: "execution_bound_exceeded",
              details: { bound: "maxIterations" },
            };
        expect(terminal).toMatchObject([
          { type: "error", fatal: true, error },
          { type: "turn.end", status: "failed" },
        ]);
        expect(await handle.awaitResult()).toMatchObject({
          status: "failed",
          error,
        });
      } else {
        expect(terminal).toMatchObject([
          { type: "turn.end", status: "completed" },
        ]);
        expect(await handle.awaitResult()).toMatchObject({
          status: "completed",
        });
      }
    } finally {
      timer.mockRestore();
    }
  });

  test("persists beforeTurn state updates on terminal short-circuits", async () => {
    const harness = createFakeKernelHarness();
    let runnerCalls = 0;
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => {
        runnerCalls += 1;
        return {
          messages: [assistantText("This should not run.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            beforeTurn() {
              return {
                reason: "stop before turn",
                state: {
                  seeded: true,
                },
                verdict: "endTurn",
              };
            },
            name: "seeded",
          },
        ],
        name: "primary",
      },
      signal: textSignal("Short-circuit beforeTurn"),
      threadId: thread.threadId,
    });

    await collectEvents(handle.events());

    expect(runnerCalls).toBe(0);
    expect(handle.status().manifest?.extensions.seeded).toEqual({
      seeded: true,
    });
  });

  test("persists beforeIteration state updates on terminal verdicts", async () => {
    const harness = createFakeKernelHarness();
    let runnerCalls = 0;
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => {
        runnerCalls += 1;
        return {
          messages: [assistantText("This should not run.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            beforeIteration() {
              return {
                reason: "stop before iteration",
                state: {
                  seeded: true,
                },
                verdict: "endTurn",
              };
            },
            name: "seeded",
          },
        ],
        name: "primary",
      },
      signal: textSignal("Short-circuit beforeIteration"),
      threadId: thread.threadId,
    });

    await collectEvents(handle.events());

    expect(runnerCalls).toBe(0);
    expect(handle.status().manifest?.extensions.seeded).toEqual({
      seeded: true,
    });
  });

  test("times out beforeIteration hooks as soft failures instead of stalling the turn", async () => {
    const harness = createFakeKernelHarness();
    let runnerCalls = 0;
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => {
        runnerCalls += 1;
        return {
          messages: [assistantText("Runner still completed.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            async beforeIteration() {
              await delay(30);
            },
            name: "slow-hook",
            timeout: 5,
          },
        ],
        name: "primary",
      },
      signal: textSignal("Timeout hook"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());
    const errorEvent = events.find(
      (event): event is Extract<(typeof events)[number], { type: "error" }> =>
        event.type === "error"
    );

    expect(runnerCalls).toBe(1);
    expect(handle.status().phase).toBe("completed");
    expect(errorEvent?.fatal).toBe(false);
    expect(errorEvent?.error.message).toContain(
      'extension "slow-hook" beforeIteration timed out after 5ms'
    );
  });

  test("suppresses late hook events after timeout soft-fail conversion", async () => {
    const harness = createFakeKernelHarness();
    let lateEmitAttempts = 0;
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => ({
        messages: [assistantText("Runner still completed.")],
        resolution: {
          reason: "done",
          type: "end_turn",
        },
      })),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            async beforeIteration(context) {
              await delay(25);
              lateEmitAttempts += 1;
              context.emit({
                data: {
                  late: true,
                },
                name: "late-event",
              });
            },
            name: "slow-hook",
            timeout: 5,
          },
        ],
        name: "primary",
      },
      signal: textSignal("Timeout hook"),
      threadId: thread.threadId,
    });

    const capture = startEventCapture(handle.events());
    await capture.done;
    await delay(40);

    expect(lateEmitAttempts).toBe(1);
    expect(
      capture.events.some(
        (event) => event.type === "custom" && event.name === "late-event"
      )
    ).toBe(false);
  });

  test("cancellation during afterTurn preserves terminal resolution and remaining cleanup", async () => {
    const harness = createFakeKernelHarness();
    const calls: string[] = [];
    const runner = {
      execute: fromSynchronousVariadicAwaited(() => ({
        messages: [assistantText("done")],
        resolution: { reason: "done", type: "end_turn" as const },
      })),
      id: "terminal",
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: runner.id,
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const { branchId, threadId } = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId,
      config: {
        extensions: [
          {
            name: "outer",
            afterTurn() {
              calls.push("outer");
            },
          },
          {
            name: "inner",
            afterTurn() {
              calls.push("inner");
              handle.cancel();
            },
          },
        ],
        name: "primary",
      },
      signal: textSignal("cleanup"),
      threadId,
    });
    const events = await collectEvents(handle.events());
    expect(calls).toEqual(["inner", "outer"]);
    expect(
      events.filter(
        (event) => event.type === "error" || event.type === "turn.end"
      )
    ).toMatchObject([{ status: "completed", type: "turn.end" }]);
    expect(await handle.awaitResult()).toMatchObject({ status: "completed" });
    expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
      state: "completed",
    });
  });

  test("surfaces afterTurn cleanup failures as non-fatal error events", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => ({
        messages: [assistantText("Finished main execution.")],
        resolution: {
          reason: "done",
          type: "end_turn",
        },
      })),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            afterTurn() {
              throw new Error("cleanup failed");
            },
            name: "cleanup-observer",
          },
        ],
        name: "primary",
      },
      signal: textSignal("Run afterTurn cleanup"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());
    const errorEvent = events.find(
      (event): event is Extract<(typeof events)[number], { type: "error" }> =>
        event.type === "error"
    );

    expect(handle.status().phase).toBe("completed");
    expect(errorEvent?.fatal).toBe(false);
    expect(errorEvent?.error.message).toBe("cleanup failed");
    expect(
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "Finished main execution."
      )
    ).toBe(true);
  });
});
