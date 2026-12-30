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
  extractTurnId,
  settleWithin,
  startEventCapture,
  textSignal,
  TIMEOUT_TOKEN,
  toOptionalRecord,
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
    const worker: PromiseWithResolvers<void> = Promise.withResolvers();
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            await worker.promise;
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
    worker.resolve();
    const child = await childHandle.awaitResult();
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
    const result = await resumedHandle.awaitResult();
    await capture.done;
    expect(Object.values(result.childResults)).toMatchObject([
      { status: child.status },
    ]);
    expect(resumedHandle).not.toBe(handle);
  });
});

const startApprovalTurn = async (
  target: "root" | "child" | "grandchild",
  beforeForward?: (
    type: TuvrenStreamEvent["type"] | "tail"
  ) => void | Promise<void>
) => {
  const harness = createFakeKernelHarness();
  const requested: PromiseWithResolvers<void> = Promise.withResolvers();
  const middleGate: PromiseWithResolvers<void> = Promise.withResolvers();
  let executeCalls = 0;
  const framework = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel: harness.kernel,
    telemetry: {
      event(event) {
        if (event.kind === "approval.requested") {
          requested.resolve();
        }
      },
      span() {
        // Only the approval event gates the test.
      },
    },
    runnerRegistry: createRunnerRegistry([
      createStaticRunner(async (context) => {
        if (context.config.name === "worker") {
          await middleGate.promise;
          return {
            messages: [assistantText("Middle finished.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }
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
  let branchId: string | undefined;
  let bound: ExecutionHandle | undefined;
  const executeTurn = framework.executeTurn.bind(framework);
  framework.executeTurn = (input) => {
    const handle = executeTurn(input);
    if (input.config.name === "primary") {
      ({ branchId } = input);
      bound = handle;
      if (beforeForward !== undefined) {
        const events = handle.events.bind(handle);
        handle.events = () => ({
          async *[Symbol.asyncIterator]() {
            for await (const event of events()) {
              await beforeForward(event.type);
              yield event;
            }
            await beforeForward("tail");
          },
        });
      }
    }
    return handle;
  };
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
    target === "root" ? undefined : collectEvents(root.events());
  const middle =
    target === "grandchild"
      ? root.spawn({ agent: "worker", signal: textSignal("Middle") })
      : undefined;
  const handle =
    target === "root"
      ? root
      : (middle ?? root).spawn({
          agent: "primary",
          signal: textSignal("Pause child"),
        });
  const primaryBranch = () => {
    if (branchId === undefined) {
      throw new Error("missing primary branch");
    }
    return branchId;
  };
  const durableStatus = (): PromiseLike<unknown> =>
    harness.readBranchRuntimeStatus(primaryBranch());
  return {
    calls: () => executeCalls,
    handle,
    middle,
    releaseMiddle: middleGate.resolve,
    kernel: harness.kernel,
    root,
    durableStatus,
    async cancellationOutcome() {
      if (bound === undefined) {
        throw new Error("missing primary binding");
      }
      const result = await bound.awaitResult();
      return { result, durable: await durableStatus() };
    },
    parentEvents,
    requested: requested.promise,
    messages: (): PromiseLike<unknown[]> =>
      harness.readBranchMessages(primaryBranch()),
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
  test.each([
    ["middle first", "completed", []],
    ["cancellation first", "completed", []],
    ["middle first", "turn update reply lost", []],
    ["cancellation first", "turn update reply lost", []],
    ["middle first", "lost reply", ["completed"]],
    ["cancellation first", "lost reply", ["completed"]],
    ["middle first", "cleanup failure", ["failed"]],
    ["cancellation first", "cleanup failure", ["failed"]],
  ] as const)(
    "closes both ancestor streams after paused grandchild cancellation: %s, finalization %s",
    async (order, scenario, expectedCloses) => {
      const turn = await startApprovalTurn("grandchild");
      const { handle, kernel, middle, root } = turn;
      const phase = scenario === "completed" ? "completed" : "failed";
      if (middle === undefined) {
        throw new Error("missing middle worker");
      }
      const phases = () => [middle.status().phase, handle.status().phase];
      const ancestors = [root, middle].map((ancestor) => {
        const { events, done } = startEventCapture(ancestor.allEvents());
        return { events, closedAt: done.then(phases) };
      });
      const middleSelf = collectEvents(middle.events());
      const paused = await collectEvents(handle.events());
      await turn.parentEvents;
      expect(paused.at(-1)).toMatchObject({
        type: "turn.end",
        status: "paused",
      });
      if (order === "middle first") {
        turn.releaseMiddle();
        await middleSelf;
        expect(middle.status().phase).toBe("completed");
      }

      const closes: string[] = [];
      let lostUpdateReply = false;
      if (scenario === "turn update reply lost") {
        const primaryId = extractTurnId(paused);
        const { updateHead } = kernel.turn;
        kernel.turn.updateHead = async (id, hash) => {
          await updateHead(id, hash);
          if (id !== primaryId) {
            return;
          }
          const status = toOptionalRecord(await turn.durableStatus());
          if (status?.state === "completed") {
            kernel.turn.updateHead = updateHead;
            lostUpdateReply = true;
            throw new Error("lost final turn head update reply");
          }
        };
      } else if (scenario !== "completed") {
        const { stage } = kernel.staging;
        const { complete } = kernel.run;
        kernel.staging.stage = async (...args) => {
          if (args[2] === "runtime_status_final") {
            kernel.staging.stage = stage;
            kernel.run.complete = async (id, status, hash) => {
              if (id !== args[0]) {
                return await complete(id, status, hash);
              }
              closes.push(status);
              if (scenario === "lost reply" && closes.length === 1) {
                await complete(id, status, hash);
              }
              throw new Error("completion unavailable");
            };
            if (scenario === "cleanup failure") {
              throw new Error("cannot stage");
            }
          }
          return await stage(...args);
        };
      }
      handle.cancel();
      if (order === "cancellation first") {
        expect(() => approve(handle)).toThrow(
          expect.objectContaining({ code: "invalid_approval_resolution" })
        );
        handle.cancel();
      }
      const outcome = settleWithin(turn.cancellationOutcome(), 1000);
      if (phase === "failed") {
        await expect(outcome).rejects.toMatchObject({
          code: "execution_cancelled",
        });
        await Promise.resolve();
      } else {
        expect(await outcome).toMatchObject({
          durable: { state: "completed" },
          result: { status: "completed" },
        });
      }
      expect(handle.status().phase).toBe(phase);
      expect(closes).toEqual([...expectedCloses]);
      expect(lostUpdateReply).toBe(scenario === "turn update reply lost");
      if (order === "cancellation first") {
        expect(middle.status().phase).toBe("running");
        turn.releaseMiddle();
        await middleSelf;
      }
      const result = await root.awaitResult();
      expect(result.status).toBe("completed");
      expect(Object.values(result.childResults)).toMatchObject([
        {
          status: "completed",
          finalAssistantMessage: assistantText("Middle finished."),
        },
      ]);
      const assertAncestor = (
        events: TuvrenStreamEvent[],
        closedAt: unknown
      ) => {
        expect(closedAt).toEqual(["completed", phase]);
        expect(
          events.filter((event) => event.source?.agent === "primary")
        ).toEqual(paused);
      };
      const [rootStream, middleStream] = ancestors;
      assertAncestor(
        rootStream.events,
        await settleWithin(rootStream.closedAt, 1000)
      );
      assertAncestor(
        middleStream.events,
        await settleWithin(middleStream.closedAt, 1000)
      );
      expect(turn.calls()).toBe(1);
      expect(
        await settleWithin(
          Promise.race([handle.awaitResult(), middle.awaitResult()]),
          100
        )
      ).toBe(TIMEOUT_TOKEN);
    }
  );

  for (const target of ["root", "child"] as const) {
    test(`preserves buffered ${target} events() and isolates the replacement on status-first approval`, async () => {
      const { handle, parentEvents, requested } =
        await startApprovalTurn(target);
      const old = handle.events()[Symbol.asyncIterator]();
      const first: Promise<IteratorResult<TuvrenStreamEvent, unknown>> =
        old.next();
      const tree = startEventCapture(handle.allEvents());
      await requested;
      expect(handle.status().phase).toBe("paused");
      const resumed = approve(handle);
      const live = startEventCapture(resumed.events());
      const remaining = startEventCapture({
        [Symbol.asyncIterator]: () => old,
      });
      expect(
        await settleWithin(
          Promise.all([remaining.done, live.done, tree.done, parentEvents]),
          1000
        )
      ).not.toBe(TIMEOUT_TOKEN);
      const { value } = await first;
      const original = [value, ...remaining.events];
      expect(original).toContainEqual(
        expect.objectContaining({ type: "iteration.end" })
      );
      expect(live.events[0]?.type).toBe("turn.start");
      expect(live.events.at(-1)).toMatchObject({
        type: "turn.end",
        status: "completed",
      });
      expect<readonly unknown[]>(tree.events).toEqual([
        ...original,
        ...live.events,
      ]);
    });

    test(`returning the paused ${target} subtree does not cancel an immediately approved replacement`, async () => {
      const { calls, handle, parentEvents, requested } =
        await startApprovalTurn(target);
      const self = handle.events()[Symbol.asyncIterator]();
      const subtree = handle.allEvents()[Symbol.asyncIterator]();
      await Promise.all([self.next(), subtree.next()]);
      await requested;
      expect(handle.status().phase).toBe("paused");

      const cleanup = subtree.return?.();
      const resumed = approve(handle);
      expect(await cleanup).toMatchObject({ done: true });
      expect(await settleWithin(resumed.awaitResult(), 1000)).toMatchObject({
        status: "completed",
      });
      expect(calls()).toBe(2);
      await self.return?.();
      await parentEvents;
    });

    test(`accepts keyed ${target} steering after returning the original subtree`, async () => {
      const { handle, messages, parentEvents, requested } =
        await startApprovalTurn(target);
      const subtree = handle.allEvents()[Symbol.asyncIterator]();
      const first = subtree.next();
      await requested;
      const resumed = approve(handle);
      const events = collectEvents(resumed.events());
      await subtree.return?.();
      expect(resumed.status().phase).toBe("running");
      const signal = {
        ...textSignal("Steer now"),
        admissionKey: "  resumed:key  ",
      };
      resumed.steer(signal);
      await Promise.all([first, events, parentEvents]);
      const result = await resumed.awaitResult();
      expect(result.status).toBe("completed");
      expect(await messages()).toContainEqual({
        role: "user",
        parts: [{ type: "text", text: "Steer now" }],
        admissionKey: signal.admissionKey,
      });
    });

    for (const failure of ["approval.requested", "tail"] as const) {
      test(`recovers ${target} after watcher failure at ${failure} before approval`, async () => {
        const { handle, parentEvents } = await startApprovalTurn(
          target,
          (type) => {
            if (type === failure) {
              throw new Error("watch failed");
            }
          }
        );
        const tree = await collectEvents(handle.allEvents());
        expect(tree.at(-1)).toMatchObject({
          type: "error",
          fatal: true,
          error: { message: "watch failed" },
        });
        expect(handle.status().phase).toBe("paused");
        const resumed = approve(handle);
        const live = await collectEvents(resumed.events());
        expect(live.at(-1)).toMatchObject({
          type: "turn.end",
          status: "completed",
        });
        expect(await settleWithin(resumed.awaitResult(), 1000)).toMatchObject({
          status: "completed",
        });
        await parentEvents;
      });
    }

    test(`does not block a ${target} replacement on a superseded watcher`, async () => {
      const gate: PromiseWithResolvers<void> = Promise.withResolvers();
      const held: PromiseWithResolvers<void> = Promise.withResolvers();
      const { handle, parentEvents } = await startApprovalTurn(
        target,
        async (type) => {
          if (type === "approval.requested") {
            held.resolve();
            await gate.promise;
          }
        }
      );
      const old = handle.events()[Symbol.asyncIterator]();
      await old.next();
      await held.promise;
      await old.return?.();
      try {
        const resumed = approve(handle);
        const live = startEventCapture(resumed.events());
        const tree = startEventCapture(resumed.allEvents());
        expect(await settleWithin(resumed.awaitResult(), 1000)).toMatchObject({
          status: "completed",
        });
        expect(
          await settleWithin(
            Promise.all([live.done, tree.done, parentEvents]),
            1000
          )
        ).not.toBe(TIMEOUT_TOKEN);
        expect(live.events[0]?.type).toBe("turn.start");
        expect(live.events.at(-1)).toMatchObject({
          type: "turn.end",
          status: "completed",
        });
        expect(live.events).toEqual(tree.events);
      } finally {
        gate.resolve();
      }
    });

    for (const action of ["cancel", "abandon"] as const) {
      test(`${action} a running ${target} replacement`, async () => {
        const { handle, parentEvents } = await startApprovalTurn(target);
        await collectEvents(handle.events());
        const resumed = approve(handle);
        if (action === "cancel") {
          resumed.cancel();
          const events = await collectEvents(resumed.events());
          expect(events.at(-1)).toMatchObject({
            type: "turn.end",
            status: "failed",
          });
        } else {
          const iterator = resumed.events()[Symbol.asyncIterator]();
          expect(await iterator.next()).toMatchObject({
            value: { type: "turn.start" },
          });
          await iterator.return?.();
        }
        await Promise.all([
          expect(
            settleWithin(resumed.awaitResult(), 1000)
          ).rejects.toMatchObject({ code: "execution_cancelled" }),
          parentEvents,
        ]);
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
      await expect(settleWithin(duplicate.next(), 100)).rejects.toMatchObject({
        code: "event_stream_already_consumed",
      });
      expect(await settleWithin(handle.awaitResult(), 100)).toBe(TIMEOUT_TOKEN);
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
      await expect(settleWithin(stale.next(), 100)).rejects.toMatchObject({
        code: "invalid_orchestration_handle",
      });
      expect(
        await settleWithin(Promise.all([subtree.done, parentEvents]), 1000)
      ).not.toBe(TIMEOUT_TOKEN);
      await expect(settleWithin(lateStale.next(), 100)).rejects.toMatchObject({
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

  test("abandoning the only allEvents() consumer cancels a running replacement", async () => {
    const { handle } = await startApprovalTurn("root");
    await collectEvents(handle.events());
    const resumed = approve(handle);
    const subtree = resumed.allEvents()[Symbol.asyncIterator]();
    expect(await subtree.next()).toMatchObject({
      value: { type: "turn.start" },
    });
    await subtree.return?.();
    await expect(
      settleWithin(resumed.awaitResult(), 1000)
    ).rejects.toMatchObject({
      code: "execution_cancelled",
    });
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
    await expect(settleWithin(duplicate.next(), 100)).rejects.toMatchObject({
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
        createStaticRunner((context) => {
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
    await expect(childHandle.awaitResult()).rejects.toThrow(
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
