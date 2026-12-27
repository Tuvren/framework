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
import type { ContextManifest } from "@tuvren/core/execution";
import type { TuvrenMessage } from "@tuvren/core/messages";
import type {
  RunnerExecutionResult,
  RuntimeRunner,
  RuntimeRunnerFactory,
} from "@tuvren/core/runner";

import {
  createRunnerRegistry as createBaseRunnerRegistry,
  createContextManifest,
  createTuvrenRuntime,
} from "../src/index.ts";
import type { RuntimeWarning } from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  fromSynchronousVariadicAwaited,
  assistantText,
  collectEvents,
  extractTurnId,
  hasCountData,
  readBranchCheckpointEventTypes,
  readBranchContextManifest,
  textSignal,
  toKrakenMessages,
  toOptionalRecord,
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
  test("hook rewrite precedes policy and each consumer sees the newly committed context", async () => {
    const harness = createFakeKernelHarness();
    const order: string[] = [];
    const snapshots: (readonly TuvrenMessage[])[] = [];
    const decisions: ContextManifest[] = [];
    const runner = {
      execute: fromSynchronousVariadicAwaited((context) => {
        order.push("runner");
        snapshots.push(context.messages);
        return {
          messages: [assistantText("answer")],
          resolution: { reason: "done", type: "end_turn" },
        };
      }),
      id: "fake",
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: runner.id,
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const { branchId, threadId } = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId,
      threadId,
      signal: textSignal("input"),
      config: {
        name: "primary",
        extensions: [
          {
            name: "audit",
            beforeTurn({ messages }) {
              order.push("beforeTurn");
              snapshots.push(messages);
            },
            beforeIteration({ messages }) {
              order.push("beforeIteration");
              snapshots.push(messages);
              return {
                state: { rewritten: true },
                cePlan: {
                  action: "replace",
                  execute(context) {
                    order.push("hook rewrite");
                    snapshots.push(context.messages);
                    return [
                      context.helpers.storeMessage(assistantText("summary")),
                    ];
                  },
                },
              };
            },
            afterIteration({ messages }) {
              order.push("afterIteration");
              snapshots.push(messages);
            },
            afterTurn({ messages }) {
              order.push("afterTurn");
              snapshots.push(messages);
              return { state: { rewritten: false } };
            },
          },
        ],
        contextPolicy: {
          evaluate(manifest) {
            order.push("policy");
            decisions.push(manifest);
            return {
              action: "append",
              execute(context) {
                order.push("policy rewrite");
                snapshots.push(context.messages);
                return [
                  ...context.messageHashes,
                  context.helpers.storeMessage(assistantText("context")),
                ];
              },
            };
          },
        },
      },
    });
    expect(await handle.awaitResult()).toMatchObject({ status: "completed" });
    const durable = toKrakenMessages(
      await harness.readBranchMessages(branchId)
    );
    const input: TuvrenMessage[] = [
      { role: "user", parts: textSignal("input").parts },
    ];
    const state = { audit: { rewritten: true } };
    expect(order).toEqual([
      "beforeTurn",
      "beforeIteration",
      "hook rewrite",
      "policy",
      "policy rewrite",
      "runner",
      "afterIteration",
      "afterTurn",
    ]);
    expect(durable).toEqual([
      assistantText("summary"),
      assistantText("context"),
      assistantText("answer"),
    ]);
    expect(decisions).toEqual([
      createContextManifest(durable.slice(0, 1), state),
    ]);
    expect(snapshots).toEqual([
      input,
      input,
      input,
      durable.slice(0, 1),
      durable.slice(0, 2),
      durable,
      durable,
    ]);
    const stored = await readBranchContextManifest(harness.kernel, branchId);
    expect(stored).toEqual(createContextManifest(durable, state));
    expect(handle.status()).toMatchObject({
      manifest: stored,
      phase: "completed",
    });
    expect(await harness.readBranchRuntimeStatus(branchId)).toEqual({
      state: "completed",
      activeAgent: "primary",
    });
  });

  test("emits context-engineering observability before the runner runs with rewritten context", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      async execute(context) {
        await context.runtime.emit({
          data: {
            messageCount: context.messages.length,
          },
          name: "runner.executed",
          timestamp: context.runtime.now(),
          type: "custom",
        });

        return {
          messages: [],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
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
        contextPolicy: {
          evaluate(_manifest, iterationCount) {
            if (iterationCount !== 1) {
              return {
                action: "none",
              };
            }

            return {
              action: "append_ce_summary",
              execute(context) {
                return [
                  ...context.messageHashes,
                  context.helpers.storeMessage(
                    assistantText("Context engineering summary.")
                  ),
                ];
              },
            };
          },
        },
        name: "primary",
      },
      signal: textSignal("Rewrite the context"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());
    const rewrittenSnapshotIndex = events.findIndex(
      (
        event
      ): event is Extract<
        (typeof events)[number],
        { manifest: { messageCount: number }; type: "state.snapshot" }
      > => event.type === "state.snapshot" && event.manifest.messageCount === 2
    );
    const runnerExecutedIndex = events.findIndex(
      (event) => event.type === "custom" && event.name === "runner.executed"
    );

    expect(rewrittenSnapshotIndex).toBeGreaterThanOrEqual(0);
    expect(runnerExecutedIndex).toBeGreaterThan(rewrittenSnapshotIndex);
  });

  test("emits state snapshots only for checkpoints that change the manifest", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => ({
        messages: [assistantText("Finished.")],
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
      config: { name: "primary" },
      signal: textSignal("Snapshot boundaries"),
      threadId: thread.threadId,
    });
    const events = await collectEvents(handle.events());
    const checkpointEvents = events.filter(
      (event) => event.type === "state.checkpoint"
    );
    const snapshotEvents = events.filter(
      (event) => event.type === "state.snapshot"
    );

    expect(checkpointEvents).toHaveLength(3);
    expect(snapshotEvents).toHaveLength(2);
  });

  test("rejects invalid context-engineering helper messages with a validation error", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => ({
        messages: [assistantText("This should not run.")],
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
        contextPolicy: {
          evaluate() {
            return {
              action: "store_invalid_message",
              execute(context) {
                const invalidMessage = assistantText("invalid");
                Object.defineProperty(invalidMessage, "role", {
                  value: "banana",
                });
                Reflect.deleteProperty(invalidMessage, "parts");
                return [
                  ...context.messageHashes,
                  context.helpers.storeMessage(invalidMessage),
                ];
              },
            };
          },
        },
        name: "primary",
      },
      signal: textSignal("Reject invalid context helper message"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());
    const errorEvent = events.find(
      (event): event is Extract<(typeof events)[number], { type: "error" }> =>
        event.type === "error"
    );

    expect(handle.status().phase).toBe("failed");
    expect(errorEvent?.error.code).toBe("invalid_tuvren_message");
  });

  test("does not let context-engineering plans mutate loaded messages in place", async () => {
    const harness = createFakeKernelHarness();
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        {
          execute: fromSynchronousVariadicAwaited((_context) => ({
            messages: [assistantText("Context engineering completed.")],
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
        contextPolicy: {
          evaluate() {
            return {
              action: "mutate_loaded_message",
              execute(context) {
                const firstMessage = context.helpers.loadMessage(
                  context.messageHashes[0]
                );

                if (
                  firstMessage?.role === "user" &&
                  firstMessage.parts[0]?.type === "text"
                ) {
                  firstMessage.parts[0].text =
                    "This mutated text should never persist.";
                }

                return [...context.messageHashes];
              },
            };
          },
        },
        name: "primary",
      },
      signal: textSignal("Original short text"),
      threadId: thread.threadId,
    });

    await collectEvents(handle.events());

    const branchMessages = await harness.readBranchMessages(thread.branchId);
    const expectedManifest = createContextManifest(
      toKrakenMessages(branchMessages)
    );

    expect(branchMessages).toContainEqual({
      parts: [{ text: "Original short text", type: "text" }],
      role: "user",
    });
    expect(handle.status().manifest).toEqual(expectedManifest);
    const checkpointEventTypes = await readBranchCheckpointEventTypes(
      harness.kernel,
      thread.branchId
    );
    expect(checkpointEventTypes).toContain("context_engineering_applied");
  });

  test("fails invalid context-engineering plans before corrupting the branch head", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited((_context) => ({
        messages: [assistantText("This should not run.")],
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
        contextPolicy: {
          evaluate() {
            return {
              action: "introduce_missing_hash",
              execute(context) {
                return [...context.messageHashes, "missing-message-hash"];
              },
            };
          },
        },
        name: "primary",
      },
      signal: textSignal("Break context engineering"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());
    const errorEvent = events.find(
      (event): event is Extract<(typeof events)[number], { type: "error" }> =>
        event.type === "error"
    );

    expect(handle.status().phase).toBe("failed");
    expect(errorEvent?.error.code).toBe("missing_message");
    expect(await harness.readBranchMessages(thread.branchId)).toEqual([
      {
        parts: [{ text: "Break context engineering", type: "text" }],
        role: "user",
      },
    ]);
  });

  test("warns without blocking when extension manifest state exceeds the host budget", async () => {
    const harness = createFakeKernelHarness();
    const warnings: RuntimeWarning[] = [];
    const runner = {
      execute: fromSynchronousVariadicAwaited(() => ({
        messages: [assistantText("Oversized state persisted.")],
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
      manifestExtensionStateWarningBudgetBytes: 32,
      onWarning(warning) {
        warnings.push(warning);
        throw new Error("warning callbacks must not fail execution");
      },
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            name: "large-state",
            state: {
              payload: "x".repeat(128),
            },
          },
        ],
        name: "primary",
      },
      signal: textSignal("Persist large state"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());

    expect(handle.status().phase).toBe("completed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      activeAgent: "primary",
      budgetBytes: 32,
      code: "manifest_extension_state_budget_exceeded",
      extensionName: "large-state",
      threadId: thread.threadId,
      turnId: extractTurnId(events),
    });
    expect(warnings[0]?.observedBytes).toBeGreaterThan(32);
    expect(handle.status().manifest?.extensions["large-state"]).toEqual({
      payload: "x".repeat(128),
    });
  });

  test("rejects a second event stream consumer for one execution handle", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      async execute(context) {
        await context.runtime.emit({
          data: {
            count: 1,
          },
          name: "shared.payload",
          timestamp: context.runtime.now(),
          type: "custom",
        });

        return {
          messages: [assistantText("Payload emitted.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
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
      config: { name: "primary" },
      signal: textSignal("Clone event payloads"),
      threadId: thread.threadId,
    });

    const eventStream = handle.events();
    const firstIterator = eventStream[Symbol.asyncIterator]();
    const firstEvent = await firstIterator.next();

    expect(firstEvent.done).toBe(false);

    try {
      eventStream[Symbol.asyncIterator]();
      throw new Error("expected the shared iterable consumer to be rejected");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(toOptionalRecord(error)?.code).toBe(
        "event_stream_already_consumed"
      );
    }

    try {
      await collectEvents(handle.events());
      throw new Error("expected the second consumer to be rejected");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(toOptionalRecord(error)?.code).toBe(
        "event_stream_already_consumed"
      );
    }

    const remainingEvents: TuvrenStreamEvent[] = [];
    const remainingStream: AsyncIterable<TuvrenStreamEvent> = {
      [Symbol.asyncIterator]: () => firstIterator,
    };

    for await (const event of remainingStream) {
      remainingEvents.push(event);
    }

    const customEvent = remainingEvents.find(
      (
        event
      ): event is Extract<
        (typeof remainingEvents)[number],
        { type: "custom" }
      > => event.type === "custom" && event.name === "shared.payload"
    );

    if (customEvent === undefined || !hasCountData(customEvent.data)) {
      throw new Error(
        "expected the canonical stream to emit the payload event"
      );
    }

    customEvent.data.count = 99;
    expect(handle.status().phase).toBe("completed");
  });
});
