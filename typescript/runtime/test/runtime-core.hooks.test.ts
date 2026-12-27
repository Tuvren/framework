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

  test.each(["runner", "approval", "aroundTool", "paused afterIteration"])(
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
          if (calls.length > 0) {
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
      const runtime = createTuvrenRuntime({
        bounds: { maxWallClockMs: 1000 },
        defaultRunnerId: runner.id,
        kernel: createFakeKernelHarness().kernel,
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
              afterIteration({ resolution }) {
                if (resolution.type === "pause") {
                  visit("paused afterIteration");
                }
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
      expect(calls.at(-1)).toBe(scenario);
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
