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

import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  ExecutionHandle,
  OrchestrationHandle,
  TuvrenRuntime,
} from "@tuvren/core/execution";
import type { RuntimeKernel } from "@tuvren/kernel-protocol";

import {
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
  delay,
  settleWithin,
  startEventCapture,
  textSignal,
  TIMEOUT_TOKEN,
  waitFor,
} from "./runtime-core-test-helpers.ts";

describe("orchestration-runtime approval", () => {
  test("preserves subsequent errors from the bound execution after an approval predicate fails", async () => {
    const harness = createFakeKernelHarness();
    const kernel = {
      ...harness.kernel,
      staging: {
        ...harness.kernel.staging,
        async stage(runId, blob, taskId, objectType, status, interruptPayload) {
          if (taskId === "runtime_status_final") {
            throw new Error("failure status staging failed");
          }
          return await harness.kernel.staging.stage(
            runId,
            blob,
            taskId,
            objectType,
            status,
            interruptPayload
          );
        },
      },
    } satisfies RuntimeKernel;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(() => ({
          messages: [
            assistantToolCalls([
              { callId: "call-hold", input: {}, name: "hold" },
            ]),
          ],
          resolution: { type: "continue_iteration" },
        })),
      ]),
    });
    let boundHandle: ExecutionHandle | undefined;
    const createRuntime: (prototype: TuvrenRuntime) => TuvrenRuntime =
      Object.create;
    const framework: TuvrenRuntime = Object.assign(createRuntime(runtime), {
      executeTurn(input: Parameters<TuvrenRuntime["executeTurn"]>[0]) {
        boundHandle = runtime.executeTurn(input);
        return boundHandle;
      },
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: {
          name: "primary",
          tools: [
            {
              approval() {
                throw new Error("approval predicate failed");
              },
              description: "Fail approval",
              execute() {
                return { ok: true };
              },
              inputSchema: { type: "object" },
              name: "hold",
            },
          ],
        },
      },
      framework,
    });
    const thread = await runtime.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start"),
      threadId: thread.threadId,
    });
    await collectEvents(handle.events());
    const result = await handle.awaitResult();
    if (boundHandle === undefined) {
      throw new Error("expected a bound execution handle");
    }
    const executionResult = await boundHandle.awaitResult();
    expect(result).toMatchObject({
      error: { message: "approval predicate failed" },
      status: "failed",
    });
    if (result.status !== "failed" || executionResult.status !== "failed") {
      throw new Error("expected failed results");
    }
    expect(executionResult.subsequentErrors?.length).toBeGreaterThan(0);
    expect(result.subsequentErrors).toEqual(executionResult.subsequentErrors);
  });

  test("keeps existing subtree events flowing while the parent is paused", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            await delay(40);
            return {
              messages: [assistantText("Background worker finished.")],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          const toolMessages = context.messages.filter(
            (message) => message.role === "tool"
          );

          if (toolMessages.length === 0) {
            return {
              messages: [
                assistantToolCalls([
                  {
                    callId: "call-hold",
                    input: { hold: true },
                    name: "hold",
                  },
                ]),
              ],
              resolution: {
                type: "continue_iteration",
              },
            };
          }

          return {
            messages: [assistantText("Parent resumed.")],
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
        primary: {
          name: "primary",
          tools: [
            {
              approval: true,
              description: "Pause the parent turn",
              execute() {
                return { approved: true };
              },
              inputSchema: {
                properties: {
                  hold: { type: "boolean" },
                },
                required: ["hold"],
                type: "object",
              },
              name: "hold",
            },
          ],
        },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Pause root"),
      threadId: thread.threadId,
    });
    const capture = startEventCapture(handle.allEvents());

    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("background"),
    });
    await waitFor(() => handle.status().phase === "paused");
    await childHandle.awaitResult();
    await waitFor(() =>
      capture.events.some(
        (event) =>
          event.type === "text.done" &&
          event.source?.workerId !== undefined &&
          event.text === "Background worker finished."
      )
    );

    const resumedHandle = handle.resolveApproval({
      decisions: [{ callId: "call-hold", type: "approve" }],
    });
    await resumedHandle.awaitResult();
    await capture.done;

    expect(resumedHandle).not.toBe(handle);
  });
});

const startApprovalTurn = async (target: "root" | "child") => {
  const harness = createFakeKernelHarness();
  let executeCalls = 0;
  const requested = Promise.withResolvers<boolean>();
  const framework = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel: harness.kernel,
    telemetry: {
      event(event) {
        if (event.kind === "approval.requested") {
          requested.resolve(true);
        }
      },
      span() {
        // Only the approval event gates the test.
      },
    },
    runnerRegistry: createRunnerRegistry([
      createStaticRunner((context) => {
        if (context.config.name === "parent") {
          return {
            messages: [assistantText("Parent finished.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }
        executeCalls += 1;
        if (context.messages.some((message) => message.role === "tool")) {
          return {
            messages: [assistantText("Approved.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }
        return {
          messages: [
            assistantToolCalls([
              { callId: "call-hold", input: {}, name: "hold" },
            ]),
          ],
          resolution: { type: "continue_iteration" },
        };
      }),
    ]),
  });
  const orchestration = createOrchestrationRuntime({
    agents: {
      primary: {
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for approval",
            execute() {
              return { approved: true };
            },
            inputSchema: { type: "object" },
            name: "hold",
          },
        ],
      },
      parent: { name: "parent" },
      worker: { name: "worker" },
    },
    framework,
  });
  const thread = await framework.createThread({});
  const root = orchestration.executeTurn({
    agent: target === "root" ? "primary" : "parent",
    branchId: thread.branchId,
    signal: textSignal("Start root"),
    threadId: thread.threadId,
  });
  const parentEvents =
    target === "child" ? collectEvents(root.events()) : undefined;
  const handle =
    target === "child"
      ? root.spawn({ agent: "primary", signal: textSignal("Pause child") })
      : root;
  return {
    calls: () => executeCalls,
    handle,
    parentEvents,
    requested: requested.promise,
    root,
  };
};

const approve = (handle: OrchestrationHandle) =>
  handle.resolveApproval({
    decisions: [{ callId: "call-hold", type: "approve" }],
  });

const capturePausedTurn = async (target: "root" | "child") => {
  const turn = await startApprovalTurn(target);
  const subtree = startEventCapture(turn.handle.allEvents());
  await waitFor(() => subtree.events.at(-1)?.type === "turn.end");
  return { ...turn, subtree };
};

describe("orchestration-runtime approval generations", () => {
  for (const target of ["root", "child"] as const) {
    test(`forwards the full ${target} pause before replacement events on status-first approval`, async () => {
      const { handle, parentEvents, requested } =
        await startApprovalTurn(target);
      const paused = startEventCapture(handle.events());
      const subtree = startEventCapture(handle.allEvents());
      const resumeOnRequest = async () => {
        await requested;
        const status = handle.status();
        expect(status.phase).toBe("paused");
        const resumed = approve(handle);
        const live = await collectEvents(resumed.events());
        await Promise.all([paused.done, subtree.done, parentEvents]);
        expect(handle.status()).toEqual(status);
        expect(paused.events.slice(-2)).toMatchObject([
          { type: "approval.requested" },
          { type: "turn.end", status: "paused" },
        ]);
        expect(live[0]?.type).toBe("turn.start");
        expect(live.at(-1)).toMatchObject({
          type: "turn.end",
          status: "completed",
        });
        expect(subtree.events).toEqual([...paused.events, ...live]);
        expect(
          subtree.events.filter((event) => event.type === "approval.requested")
        ).toHaveLength(1);
        expect(
          subtree.events.filter((event) => event.type === "turn.end")
        ).toHaveLength(2);
      };
      expect(await settleWithin(resumeOnRequest(), 1000)).not.toBe(
        TIMEOUT_TOKEN
      );
    });

    test(`starts a new ${target} subtree stream at the replacement while the old self stream is unread`, async () => {
      const { handle, requested, parentEvents } =
        await startApprovalTurn(target);
      const iterator = handle.events()[Symbol.asyncIterator]();
      const first = iterator.next();
      const stale = handle.allEvents()[Symbol.asyncIterator]();
      const resumeOnRequest = async () => {
        await requested;
        const resumed = approve(handle);
        const events = collectEvents(resumed.allEvents());
        expect(settleWithin(stale.next(), 100)).rejects.toMatchObject({
          code: "invalid_orchestration_handle",
        });
        const subtree = await events;
        expect(subtree[0]?.type).toBe("turn.start");
        expect(subtree.at(-1)).toMatchObject({
          type: "turn.end",
          status: "completed",
        });
        expect(await first).toMatchObject({ value: { type: "turn.start" } });
        const remaining = await collectEvents({
          [Symbol.asyncIterator]: () => iterator,
        });
        expect(remaining.slice(-2)).toMatchObject([
          { type: "approval.requested" },
          { type: "turn.end", status: "paused" },
        ]);
        await parentEvents;
      };
      expect(await settleWithin(resumeOnRequest(), 1000)).not.toBe(
        TIMEOUT_TOKEN
      );
    });

    for (const observer of ["observed", "unobserved"] as const) {
      test(`isolates paused ${target} result observers when abandoning an ${observer} replacement`, async () => {
        const { handle, parentEvents } = await startApprovalTurn(target);
        const pause = async () => {
          for await (const event of handle.allEvents()) {
            if (event.type === "turn.end" && event.status === "paused") {
              break;
            }
          }
        };
        expect(await settleWithin(pause(), 1000)).not.toBe(TIMEOUT_TOKEN);
        expect(await settleWithin(collectEvents(handle.events()), 100)).toEqual(
          []
        );
        const original = handle.awaitResult();
        const resumed = approve(handle);
        const iterator = resumed.events()[Symbol.asyncIterator]();
        expect(await settleWithin(iterator.next(), 1000)).toMatchObject({
          value: { type: "turn.start" },
        });
        const current =
          observer === "observed" ? resumed.awaitResult() : undefined;
        expect(
          await settleWithin(Promise.resolve(iterator.return?.()), 100)
        ).toMatchObject({ done: true });
        if (current === undefined) {
          expect(
            settleWithin(resumed.awaitResult(), 1000)
          ).rejects.toMatchObject({ code: "execution_cancelled" });
        } else {
          expect(await settleWithin(current, 1000)).toMatchObject({
            status: "completed",
          });
        }
        expect(await settleWithin(original, 100)).toBe(TIMEOUT_TOKEN);
        expect(
          await settleWithin(Promise.resolve(parentEvents), 1000)
        ).not.toBe(TIMEOUT_TOKEN);
      });
    }

    test(`closes late paused ${target} events() without settling or following the replacement`, async () => {
      const { calls, handle, parentEvents, subtree } =
        await capturePausedTurn(target);
      const pausedStatus = handle.status();
      expect(pausedStatus.phase).toBe("paused");
      const paused = handle.events()[Symbol.asyncIterator]();
      expect(await settleWithin(paused.next(), 100)).toEqual({
        done: true,
        value: undefined,
      });
      const duplicate = handle.events()[Symbol.asyncIterator]();
      expect(settleWithin(duplicate.next(), 100)).rejects.toMatchObject({
        code: "event_stream_already_consumed",
      });
      const original = handle.awaitResult();
      expect(await settleWithin(original, 100)).toBe(TIMEOUT_TOKEN);
      expect(calls()).toBe(1);

      const pauseLength = subtree.events.length;
      const resumed = approve(handle);
      const live = startEventCapture(resumed.events());
      expect(
        await settleWithin(
          Promise.all([live.done, subtree.done, parentEvents]),
          1000
        )
      ).not.toBe(TIMEOUT_TOKEN);
      expect(live.events[0]?.type).toBe("turn.start");
      expect(live.events).toEqual(subtree.events.slice(pauseLength));
      expect(await settleWithin(paused.next(), 100)).toEqual({
        done: true,
        value: undefined,
      });
      expect(await settleWithin(resumed.awaitResult(), 1000)).toMatchObject({
        status: "completed",
      });
      expect(handle.status()).toEqual(pausedStatus);
      expect(await settleWithin(original, 100)).toBe(TIMEOUT_TOKEN);
      expect(calls()).toBe(2);
    });

    for (const original of ["unclaimed", "live"] as const) {
      test(`keeps ${target} replacement events() complete on immediate approval with ${original} original stream`, async () => {
        const { handle, parentEvents } = await startApprovalTurn(target);
        const paused =
          original === "live" ? startEventCapture(handle.events()) : undefined;
        const before: TuvrenStreamEvent[] = [];
        const after: TuvrenStreamEvent[] = [];
        let live: TuvrenStreamEvent[] | undefined;
        const drain = async () => {
          for await (const event of handle.allEvents()) {
            if (live !== undefined) {
              after.push(event);
              continue;
            }
            before.push(event);
            if (event.type === "turn.end" && event.status === "paused") {
              const resumed = approve(handle);
              live = await collectEvents(resumed.events());
            }
          }
        };
        expect(
          await settleWithin(
            Promise.all([drain(), paused?.done, parentEvents]),
            1000
          )
        ).not.toBe(TIMEOUT_TOKEN);
        expect(after[0]?.type).toBe("turn.start");
        expect(after.at(-1)).toMatchObject({
          status: "completed",
          type: "turn.end",
        });
        expect(live).toEqual(after);
        if (paused !== undefined) {
          expect(paused.events).toEqual(before);
        }
        expect(handle.status().phase).toBe("paused");
      });
    }

    test(`rejects deferred ${target} events() pulls without claiming the replacement`, async () => {
      const { handle, parentEvents, subtree } = await capturePausedTurn(target);
      const stale = handle.events()[Symbol.asyncIterator]();
      const lateStale = handle.events()[Symbol.asyncIterator]();
      const resumed = approve(handle);
      expect(settleWithin(stale.next(), 100)).rejects.toMatchObject({
        code: "invalid_orchestration_handle",
      });
      expect(
        await settleWithin(Promise.all([subtree.done, parentEvents]), 1000)
      ).not.toBe(TIMEOUT_TOKEN);
      expect(settleWithin(lateStale.next(), 100)).rejects.toMatchObject({
        code: "invalid_orchestration_handle",
      });
      expect(await settleWithin(collectEvents(resumed.events()), 100)).toEqual(
        []
      );
      expect(await settleWithin(resumed.awaitResult(), 1000)).toMatchObject({
        status: "completed",
      });
    });
  }

  test("a parent awaiting its paused child still observes the replacement after stream abandonment", async () => {
    const { handle, parentEvents, root } = await startApprovalTurn("child");
    const paused = await settleWithin(collectEvents(handle.events()), 1000);
    if (paused === TIMEOUT_TOKEN) {
      throw new Error("child did not pause");
    }
    const workerId = paused[0]?.source?.workerId;
    if (workerId === undefined) {
      throw new Error("missing child attribution");
    }
    expect(await settleWithin(Promise.resolve(parentEvents), 1000)).not.toBe(
      TIMEOUT_TOKEN
    );
    const parentResult = root.awaitResult();
    const original = handle.awaitResult();
    expect(await settleWithin(parentResult, 100)).toBe(TIMEOUT_TOKEN);
    const resumed = approve(handle);
    const iterator = resumed.events()[Symbol.asyncIterator]();
    expect(await settleWithin(iterator.next(), 1000)).toMatchObject({
      value: { type: "turn.start" },
    });
    expect(
      await settleWithin(Promise.resolve(iterator.return?.()), 100)
    ).toMatchObject({ done: true });
    expect(await settleWithin(parentResult, 1000)).toMatchObject({
      status: "completed",
      childResults: {
        [workerId]: {
          status: "completed",
          finalAssistantMessage: { parts: [{ text: "Approved." }] },
        },
      },
    });
    expect(await settleWithin(original, 100)).toBe(TIMEOUT_TOKEN);
  });

  test("rejects spawning while paused and closes late events() on the replacement", async () => {
    const { calls, handle } = await startApprovalTurn("root");
    await collectEvents(handle.events());

    const pausedStatus = handle.status();
    expect(pausedStatus.phase).toBe("paused");
    expect(() =>
      handle.spawn({
        agent: "worker",
        signal: textSignal("background"),
      })
    ).toThrow("spawn() requires a running orchestration handle");

    const resumed = approve(handle);
    expect(() => handle.events()).toThrow(
      expect.objectContaining({ code: "invalid_orchestration_handle" })
    );
    const events = await collectEvents(resumed.allEvents());
    expect(events.at(-1)).toMatchObject({
      status: "completed",
      type: "turn.end",
    });
    const result = await resumed.awaitResult();
    expect(result.status).toBe("completed");
    expect(calls()).toBe(2);

    const iterator = resumed.events()[Symbol.asyncIterator]();
    expect(await settleWithin(iterator.next(), 100)).toEqual({
      done: true,
      value: undefined,
    });
    const duplicate = resumed.events()[Symbol.asyncIterator]();
    expect(settleWithin(duplicate.next(), 100)).rejects.toMatchObject({
      code: "event_stream_already_consumed",
    });
    expect(await resumed.awaitResult()).toEqual(result);
    expect(calls()).toBe(2);
    expect(handle.status()).toEqual(pausedStatus);
  });

  test("resolveApproval returns a fresh child handle and awaitResult resolves through the resumed child", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          const toolMessages = context.messages.filter(
            (message) => message.role === "tool"
          );

          if (context.config.name === "worker") {
            if (toolMessages.length === 0) {
              return {
                messages: [
                  assistantToolCalls([
                    {
                      callId: "call-approve-worker",
                      input: { hold: true },
                      name: "hold",
                    },
                  ]),
                ],
                resolution: {
                  type: "continue_iteration",
                },
              };
            }

            return {
              messages: [assistantText("Worker resumed with approval.")],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent finished.")],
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
              approval: true,
              description: "Pause worker review",
              execute() {
                return { approved: true };
              },
              inputSchema: {
                properties: {
                  hold: { type: "boolean" },
                },
                required: ["hold"],
                type: "object",
              },
              name: "hold",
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

    const rootEventsPromise = collectEvents(handle.allEvents());
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("approval"),
    });

    await collectEvents(childHandle.events());
    expect(childHandle.status().phase).toBe("paused");

    const resumedChildHandle = childHandle.resolveApproval({
      decisions: [{ callId: "call-approve-worker", type: "approve" }],
    });
    const resumedEvents = await settleWithin(
      collectEvents(resumedChildHandle.events()),
      1000
    );
    if (resumedEvents === TIMEOUT_TOKEN) {
      throw new Error("resumed child events() did not terminate");
    }
    expect(
      resumedEvents.find((event) => event.type === "text.done")
    ).toMatchObject({
      text: "Worker resumed with approval.",
    });
    expect(resumedEvents.at(-1)).toMatchObject({
      status: "completed",
      type: "turn.end",
    });
    expect(childHandle.awaitResult()).rejects.toThrow(
      "awaitResult() requires the current orchestration handle"
    );
    expect(childHandle.status().phase).toBe("paused");
    const childResult = await resumedChildHandle.awaitResult();

    await rootEventsPromise;

    expect(resumedChildHandle).not.toBe(childHandle);
    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [{ text: "Worker resumed with approval.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
  });
});
