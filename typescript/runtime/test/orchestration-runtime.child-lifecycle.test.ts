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

import type { TuvrenRuntime } from "@tuvren/core/execution";
import type { RuntimeRunner } from "@tuvren/core/runner";

import {
  createRunnerRegistry as createBaseRunnerRegistry,
  createOrchestrationRuntime,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  createRunnerRegistry,
  createStaticRunner,
} from "./orchestration-runtime-runner-helpers.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  createStubExecutionHandle,
  delay,
  detachTestPromise,
  fromSynchronousVariadicAwaited,
  settleWithin,
  startEventCapture,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

describe("orchestration-runtime child lifecycle", () => {
  test("resolves child initialization failures with invalid error codes", async () => {
    const harness = createFakeKernelHarness();
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async () => {
          await delay(50);
          return {
            messages: [assistantText("Done")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }),
      ]),
    });
    const createRuntime: (prototype: TuvrenRuntime) => TuvrenRuntime =
      Object.create;
    const framework: TuvrenRuntime = Object.assign(createRuntime(runtime), {
      async getThread() {
        return await Promise.reject(
          Object.assign(new Error("thread lookup failed"), {
            code: "ERR_LOOKUP",
            details: { source: "backend" },
          })
        );
      },
    });
    const orchestration = createOrchestrationRuntime({
      agents: { primary: { name: "primary" }, worker: { name: "worker" } },
      framework,
    });
    const thread = await runtime.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("root"),
      threadId: thread.threadId,
    });
    const capture = startEventCapture(handle.allEvents());
    const child = handle.spawn({
      agent: "worker",
      signal: textSignal("child"),
    });
    const result = await child.awaitResult();
    expect(result).toMatchObject({
      error: {
        code: "execution_failed",
        details: { source: "backend" },
        message: "thread lookup failed",
      },
      status: "failed",
    });
    expect("subsequentErrors" in result).toBe(false);
    await capture.done;
    const errors = capture.events.filter((event) => event.type === "error");
    expect(errors).toMatchObject([
      { fatal: true, source: { agent: "worker" } },
    ]);
    const workerId: unknown = errors[0]?.source?.workerId;
    if (typeof workerId !== "string" || workerId === "") {
      throw new Error("missing failed child's worker id");
    }
    expect(child.status().phase).toBe("failed");
    expect(await settleWithin(handle.awaitResult(), 1000)).toMatchObject({
      status: "completed",
      childResults: {
        [workerId]: {
          status: "failed",
          error: { message: "thread lookup failed" },
        },
      },
    });
  });

  test("requires the parent handle to start execution before spawning children", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner((context) => ({
          messages: [assistantText(`Finished ${context.config.name}.`)],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        })),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Stay lazy"),
      threadId: thread.threadId,
    });

    expect(() =>
      handle.spawn({
        agent: "worker",
        signal: textSignal("too-early"),
      })
    ).toThrow(
      "spawn() requires the orchestration handle to start execution first"
    );
  });

  test("does not start orchestration execution when events() is obtained but never consumed", async () => {
    const harness = createFakeKernelHarness();
    let executeCalls = 0;
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner((context) => {
          executeCalls += 1;
          return {
            messages: [assistantText(`Finished ${context.config.name}.`)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Stay idle"),
      threadId: thread.threadId,
    });

    handle.events();
    await delay(40);

    expect(executeCalls).toBe(0);
    expect(await harness.readBranchMessages(thread.branchId)).toEqual([]);
  });

  test("does not start orchestration execution when allEvents() is obtained but never consumed", async () => {
    const harness = createFakeKernelHarness();
    let executeCalls = 0;
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner((context) => {
          executeCalls += 1;
          return {
            messages: [assistantText(`Finished ${context.config.name}.`)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Stay idle"),
      threadId: thread.threadId,
    });

    handle.allEvents();
    await delay(40);

    expect(executeCalls).toBe(0);
    expect(await harness.readBranchMessages(thread.branchId)).toEqual([]);
  });

  test("closing orchestration streams before the first pull does not start execution", async () => {
    const harness = createFakeKernelHarness();
    let executeCalls = 0;
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner((context) => {
          executeCalls += 1;
          return {
            messages: [assistantText(`Finished ${context.config.name}.`)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const eventsHandle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Do not start events"),
      threadId: thread.threadId,
    });
    const allEventsHandle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Do not start allEvents"),
      threadId: thread.threadId,
    });
    const eventsIterator = eventsHandle.events()[Symbol.asyncIterator]();
    const allEvents = allEventsHandle.allEvents();
    const allEventsIterator = allEvents[Symbol.asyncIterator]();

    await eventsIterator.return?.();
    await allEventsIterator.return?.();
    await delay(40);

    expect(executeCalls).toBe(0);
    expect(await harness.readBranchMessages(thread.branchId)).toEqual([]);
  });

  test.each(["completed", "failed"])(
    "closes late events() without replay after allEvents() drains a %s turn",
    async (status) => {
      let executeCalls = 0;
      const framework = createTuvrenRuntime({
        defaultRunnerId: "fake",
        kernel: createFakeKernelHarness().kernel,
        runnerRegistry: createRunnerRegistry([
          createStaticRunner(() => {
            executeCalls += 1;
            if (status === "failed") {
              throw new Error("runner failed");
            }
            return {
              messages: [assistantText("Finished.")],
              resolution: { reason: "done", type: "end_turn" },
            };
          }),
        ]),
      });
      const orchestration = createOrchestrationRuntime({
        agents: { primary: { name: "primary" } },
        framework,
      });
      const { branchId, threadId } = await framework.createThread({});
      const handle = orchestration.executeTurn({
        agent: "primary",
        branchId,
        signal: textSignal("Start"),
        threadId,
      });

      const events = await collectEvents(handle.allEvents());
      expect(events.at(-1)).toMatchObject({ status, type: "turn.end" });
      const result = await handle.awaitResult();
      expect(result.status).toBe(status);
      expect(executeCalls).toBe(1);

      const iterator = handle.events()[Symbol.asyncIterator]();
      expect(await settleWithin(iterator.next(), 100)).toEqual({
        done: true,
        value: undefined,
      });
      const duplicate = handle.events()[Symbol.asyncIterator]();
      await expect(settleWithin(duplicate.next(), 100)).rejects.toMatchObject({
        code: "event_stream_already_consumed",
      });
      expect(await handle.awaitResult()).toEqual(result);
      expect(executeCalls).toBe(1);
    }
  );

  test("awaitResult does not satisfy the parent stream-start precondition for spawn", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          await delay(20);
          return {
            messages: [assistantText(`Finished ${context.config.name}.`)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Stay lazy"),
      threadId: thread.threadId,
    });

    await expect(handle.awaitResult()).rejects.toThrow(
      "awaitResult() requires the orchestration handle to start execution first"
    );

    expect(() =>
      handle.spawn({
        agent: "worker",
        signal: textSignal("still-too-early"),
      })
    ).toThrow(
      "spawn() requires the orchestration handle to start execution first"
    );
  });

  test("reports child binding initialization failures only once on subtree streams", async () => {
    const rootHandle = createStubExecutionHandle("running");
    let executeCalls = 0;
    let nextThreadNumber = 0;
    const framework: TuvrenRuntime = {
      createBranch: fromSynchronousVariadicAwaited(() => {
        throw new Error("createBranch was not expected");
      }),
      createThread: fromSynchronousVariadicAwaited(() => {
        nextThreadNumber += 1;
        return {
          branchId: `branch-${nextThreadNumber}`,
          rootTurnNodeHash: "0".repeat(64),
          rootTurnTreeHash: "1".repeat(64),
          threadId: `thread-${nextThreadNumber}`,
        };
      }),
      executeTurn() {
        executeCalls += 1;

        if (executeCalls === 1) {
          return rootHandle;
        }

        throw new Error("child start failed");
      },
      getThread: fromSynchronousVariadicAwaited((threadId: string) => {
        if (threadId === "thread-root") {
          return {
            rootTurnNodeHash: "2".repeat(64),
            schemaId: "tuvren.agent.v1",
            threadId,
          };
        }

        return null;
      }),
      getTurnHistory() {
        throw new Error("getTurnHistory was not expected");
      },
      getTurnState: fromSynchronousVariadicAwaited(() => {
        throw new Error("getTurnState was not expected");
      }),
      listBranches: fromSynchronousVariadicAwaited(() => []),
      listThreads: fromSynchronousVariadicAwaited(() => ({ threads: [] })),
      maintenance: {
        purgeScope: fromSynchronousVariadicAwaited(() => {
          throw new Error("purgeScope was not expected");
        }),
        reclaim: fromSynchronousVariadicAwaited(() => {
          throw new Error("reclaim was not expected");
        }),
      },
      readBranchMessages: fromSynchronousVariadicAwaited(() => ({
        messages: [],
      })),
      setBranchHead: fromSynchronousVariadicAwaited(() => {
        throw new Error("setBranchHead was not expected");
      }),
    };
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: "branch-root",
      signal: textSignal("root"),
      threadId: "thread-root",
    });
    const subtreeCapture = startEventCapture(handle.allEvents());
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("child"),
    });
    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("failed");
    if (childResult.status !== "failed") {
      throw new Error("unreachable");
    }
    expect(childResult.error.message).toBe("child start failed");
    await delay(40);
    const { events } = subtreeCapture;

    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  test("bridges descendant events through allEvents and does not inject worker_result into parent history", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            await delay(5);
            return {
              messages: [assistantText("Worker complete.")],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    const eventsPromise = collectEvents(handle.allEvents());
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("research"),
    });
    const childResult = await childHandle.awaitResult();
    const events = await eventsPromise;
    const parentMessages = toKrakenMessages(
      await harness.readBranchMessages(thread.branchId)
    );

    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [{ text: "Worker complete.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
    expect(
      events.some(
        (event) =>
          event.type === "text.done" &&
          event.source?.workerId !== undefined &&
          event.text === "Worker complete."
      )
    ).toBe(true);
    expect(
      parentMessages.some((message) => {
        if (message.role !== "user") {
          return false;
        }

        return message.parts.some(
          (part) => part.type === "structured" && part.name === "worker_result"
        );
      })
    ).toBe(false);
  });

  test("keeps child allEvents available when the parent subtree stream is already active", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            await delay(5);
            return {
              messages: [assistantText("Worker complete.")],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    const parentEventsPromise = collectEvents(handle.allEvents());
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("research"),
    });
    const childEventsPromise = collectEvents(childHandle.allEvents());
    const [parentEvents, childEvents] = await Promise.all([
      parentEventsPromise,
      childEventsPromise,
    ]);

    expect(
      parentEvents.some(
        (event) =>
          event.type === "text.done" &&
          event.source?.workerId !== undefined &&
          event.text === "Worker complete."
      )
    ).toBe(true);
    expect(
      childEvents.some(
        (event) =>
          event.type === "text.done" && event.text === "Worker complete."
      )
    ).toBe(true);
  });

  test("awaitResult preserves structured part metadata in the final visible result surface", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            return {
              messages: [
                {
                  parts: [
                    {
                      data: { ok: true },
                      name: "report",
                      type: "structured",
                    },
                  ],
                  role: "assistant",
                },
              ],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("report"),
    });

    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [{ data: { ok: true }, name: "report", type: "structured" }],
      providerMetadata: undefined,
      role: "assistant",
    });
  });

  test("awaitResult resolves persisted assistant output even when the child runner does not stream it explicitly", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "raw",
      kernel: harness.kernel,
      runnerRegistry: createBaseRunnerRegistry([
        {
          async execute(context) {
            if (context.config.name === "worker") {
              return {
                messages: [assistantText("Worker without explicit streaming.")],
                resolution: {
                  reason: "done",
                  type: "end_turn",
                },
              };
            }

            await delay(20);
            return {
              messages: [assistantText("Parent complete.")],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          },
          id: "raw",
        } satisfies RuntimeRunner,
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("worker"),
    });

    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [{ text: "Worker without explicit streaming.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
  });

  test("awaitResult preserves file parts in the final visible result surface", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            return {
              messages: [
                {
                  parts: [
                    {
                      data: new Uint8Array([1, 2, 3]),
                      filename: "report.csv",
                      mediaType: "text/csv",
                      type: "file",
                    },
                  ],
                  role: "assistant",
                },
              ],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("file"),
    });

    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [
        {
          data: new Uint8Array([1, 2, 3]),
          filename: "report.csv",
          mediaType: "text/csv",
          type: "file",
        },
      ],
      providerMetadata: undefined,
      role: "assistant",
    });
  });

  test("awaitResult captures tool call parts in finalAssistantMessage for tool-only completions", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            const toolMessages = context.messages.filter(
              (message) => message.role === "tool"
            );

            if (toolMessages.length === 0) {
              return {
                messages: [
                  assistantToolCalls([
                    {
                      callId: "call-first",
                      input: { query: "first" },
                      name: "first",
                    },
                    {
                      callId: "call-second",
                      input: { query: "second" },
                      name: "second",
                    },
                  ]),
                ],
                resolution: {
                  type: "continue_iteration",
                },
              };
            }

            return {
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: {
          name: "worker",
          tools: [
            {
              description: "First worker tool",
              execute() {
                return { status: "first" };
              },
              inputSchema: {
                properties: {
                  query: { type: "string" },
                },
                required: ["query"],
                type: "object",
              },
              name: "first",
            },
            {
              description: "Second worker tool",
              execute() {
                return { status: "second" };
              },
              inputSchema: {
                properties: {
                  query: { type: "string" },
                },
                required: ["query"],
                type: "object",
              },
              name: "second",
            },
          ],
        },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("tool-only"),
    });

    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [
        {
          callId: "call-first",
          input: { query: "first" },
          name: "first",
          providerMetadata: undefined,
          type: "tool_call",
        },
        {
          callId: "call-second",
          input: { query: "second" },
          name: "second",
          providerMetadata: undefined,
          type: "tool_call",
        },
      ],
      providerMetadata: undefined,
      role: "assistant",
    });
  });
});
