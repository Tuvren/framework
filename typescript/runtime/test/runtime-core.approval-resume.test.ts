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
  assistantText,
  assistantToolCalls,
  collectEvents,
  delay,
  extractToolMessages,
  hasAssistantText,
  readBranchContextManifest,
  textSignal,
  waitFor,
  waitForAsync,
} from "./runtime-core-test-helpers.ts";

interface TestRuntimeRunner {
  execute: (
    context: Parameters<RuntimeRunner["execute"]>[0]
  ) => RunnerExecutionResult | Promise<RunnerExecutionResult>;
  id: string;
  resume?: (
    context: Parameters<NonNullable<RuntimeRunner["resume"]>>[0]
  ) => RunnerExecutionResult | Promise<RunnerExecutionResult>;
}

const isMessagePartsSnapshot = (
  value: unknown
): value is MessagePartsSnapshot =>
  value !== null &&
  typeof value === "object" &&
  "role" in value &&
  typeof value.role === "string" &&
  "parts" in value &&
  Array.isArray(value.parts);

const isKrakenRunnerFactory = (
  entry: TestRuntimeRunner | RuntimeRunnerFactory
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

const wrapRunner = (runner: TestRuntimeRunner): RuntimeRunner => {
  const { resume } = runner;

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
  entry: TestRuntimeRunner | RuntimeRunnerFactory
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
  runners: (TestRuntimeRunner | RuntimeRunnerFactory)[] = []
) => createBaseRunnerRegistry(runners.map(wrapRunnerEntry));
describe("framework-runtime-core", () => {
  test("fails the resumed turn instead of rewriting approval into rejection when the fresh resumed handle is canceled before start", async () => {
    const harness = createFakeKernelHarness();
    let emailCalls = 0;
    const runner = {
      execute(context) {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-email",
                  input: { subject: "Cancel", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          messages: [assistantText("This should not resume.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const pausedHandle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for cancellation",
            execute() {
              emailCalls += 1;
              return {
                sent: true,
              };
            },
            inputSchema: {
              properties: {
                subject: { type: "string" },
                to: { type: "string" },
              },
              required: ["to", "subject"],
              type: "object",
            },
            name: "email",
          },
        ],
      },
      signal: textSignal("Pause then cancel"),
      threadId: thread.threadId,
    });

    await collectEvents(pausedHandle.events());
    pausedHandle.cancel();

    expect(pausedHandle.status().phase).toBe("paused");
    expect(pausedHandle.status().pauseReason).toBe("approval_required");
    expect(pausedHandle.status().approval?.toolCalls[0]?.callId).toBe(
      "call-email"
    );

    await waitForAsync(async () => {
      const runtimeStatus = await harness.readBranchRuntimeStatus(
        thread.branchId
      );

      return (
        runtimeStatus !== null &&
        typeof runtimeStatus === "object" &&
        "state" in runtimeStatus &&
        runtimeStatus.state === "completed"
      );
    });

    const messages = extractToolMessages(
      await harness.readBranchMessages(thread.branchId)
    );

    expect(emailCalls).toBe(0);
    expect(pausedHandle.status().phase).toBe("completed");
    expect(await harness.readBranchRuntimeStatus(thread.branchId)).toEqual({
      activeAgent: "primary",
      state: "completed",
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts[0]?.type).toBe("tool_result");
    if (messages[0]?.parts[0]?.type === "tool_result") {
      expect(messages[0].parts[0].isError).toBe(true);
      expect(JSON.stringify(messages[0].parts[0].output)).toContain("rejected");
    }
    expect(
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "This should not resume."
      )
    ).toBe(false);
  });

  test("preserves carried afterIteration state updates when a paused approval is canceled", async () => {
    const harness = createFakeKernelHarness();
    let cleanups = 0;
    const runner = {
      execute(context) {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-email",
                  input: { subject: "Cancel", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          messages: [assistantText("This should not resume.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const pausedHandle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            afterIteration(context) {
              if (context.resolution.type !== "pause") {
                return {};
              }

              return {
                state: {
                  preservedAcrossCancel: true,
                },
              };
            },
            afterTurn() {
              cleanups += 1;
            },
            name: "approval-state",
          },
        ],
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for cancellation",
            execute() {
              return {
                sent: true,
              };
            },
            inputSchema: {
              properties: {
                subject: { type: "string" },
                to: { type: "string" },
              },
              required: ["to", "subject"],
              type: "object",
            },
            name: "email",
          },
        ],
      },
      signal: textSignal("Pause then cancel with carried state"),
      threadId: thread.threadId,
    });

    await collectEvents(pausedHandle.events());
    expect(cleanups).toBe(0);
    pausedHandle.cancel();
    expect(await pausedHandle.awaitResult()).toMatchObject({
      status: "completed",
    });
    expect(cleanups).toBe(1);
    expect(
      await harness.readBranchRuntimeStatus(thread.branchId)
    ).toMatchObject({ state: "completed" });

    const manifest = await readBranchContextManifest(
      harness.kernel,
      thread.branchId
    );

    expect(manifest.extensions["approval-state"]).toEqual({
      preservedAcrossCancel: true,
    });
    expect(
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "This should not resume."
      )
    ).toBe(false);
  });

  test("keeps the old paused handle inert after resolveApproval returns a fresh handle", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute(context) {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-email",
                  input: { subject: "Approval needed", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          messages: [assistantText("This should not be reached.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const pausedHandle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        extensions: [
          {
            async aroundTool(_context, next) {
              return await next().then((result) => ({
                result,
                state: { resumed: true },
              }));
            },
            name: "approval-around-state",
          },
        ],
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for cancellation",
            execute() {
              return {
                sent: true,
              };
            },
            inputSchema: {
              properties: {
                subject: { type: "string" },
                to: { type: "string" },
              },
              required: ["to", "subject"],
              type: "object",
            },
            name: "email",
          },
        ],
      },
      signal: textSignal("Pause then cancel after approval"),
      threadId: thread.threadId,
    });
    await collectEvents(pausedHandle.events());

    const resumedHandle = pausedHandle.resolveApproval({
      decisions: [{ callId: "call-email", type: "approve" }],
    });
    expect(() => {
      pausedHandle.cancel();
    }).toThrow("cancel() is not valid once approval has been resolved");
    const resumedEvents = await collectEvents(resumedHandle.events());

    expect(pausedHandle.status().phase).toBe("paused");
    expect(resumedHandle.status().phase).toBe("completed");
    expect(resumedEvents.some((event) => event.type === "turn.end")).toBe(true);
    const resumedManifest = await readBranchContextManifest(
      harness.kernel,
      thread.branchId
    );
    expect(resumedManifest.extensions["approval-around-state"]).toEqual({
      resumed: true,
    });
    expect(await harness.readBranchRuntimeStatus(thread.branchId)).toEqual({
      activeAgent: "primary",
      state: "completed",
    });
    expect(
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "This should not be reached."
      )
    ).toBe(true);
  });

  test("does not revive a cancelled resumed handle when events start later", async () => {
    const harness = createFakeKernelHarness();
    let emailCalls = 0;
    const runner = {
      execute(context) {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-email",
                  input: { subject: "Approval needed", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          messages: [assistantText("This should not resume.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const pausedHandle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for approval",
            execute() {
              emailCalls += 1;
              return {
                sent: true,
              };
            },
            inputSchema: {
              properties: {
                subject: { type: "string" },
                to: { type: "string" },
              },
              required: ["to", "subject"],
              type: "object",
            },
            name: "email",
          },
        ],
      },
      signal: textSignal("Pause, approve, then cancel before start"),
      threadId: thread.threadId,
    });
    await collectEvents(pausedHandle.events());

    const resumedHandle = pausedHandle.resolveApproval({
      decisions: [{ callId: "call-email", type: "approve" }],
    });
    resumedHandle.cancel();

    const resumedEvents = await collectEvents(resumedHandle.events());
    const errorEvent = resumedEvents.find(
      (
        event
      ): event is Extract<(typeof resumedEvents)[number], { type: "error" }> =>
        event.type === "error"
    );
    const turnEndEvent = resumedEvents.findLast(
      (
        event
      ): event is Extract<
        (typeof resumedEvents)[number],
        { type: "turn.end" }
      > => event.type === "turn.end"
    );
    const messages = await harness.readBranchMessages(thread.branchId);

    expect(emailCalls).toBe(0);
    expect(resumedHandle.status().phase).toBe("failed");
    expect(
      resumedEvents.some((event) => event.type === "approval.resolved")
    ).toBe(true);
    expect(errorEvent?.fatal).toBe(true);
    expect(turnEndEvent?.status).toBe("failed");
    expect(extractToolMessages(messages)).toEqual([]);
    expect(messages).toEqual([
      {
        parts: [
          { text: "Pause, approve, then cancel before start", type: "text" },
        ],
        role: "user",
      },
      {
        parts: [
          {
            callId: "call-email",
            input: { subject: "Approval needed", to: "ops@example.com" },
            name: "email",
            type: "tool_call",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(hasAssistantText(messages, "This should not resume.")).toBe(false);
    expect(await harness.readBranchRuntimeStatus(thread.branchId)).toEqual({
      activeAgent: "primary",
      state: "failed",
    });
  });

  test("canceling a resumed handle before stream consumption still closes the paused run", async () => {
    const harness = createFakeKernelHarness();
    let emailCalls = 0;
    const runner = {
      execute(context) {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-email",
                  input: { subject: "Approval needed", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          messages: [assistantText("This should not resume.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const pausedHandle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for approval",
            execute() {
              emailCalls += 1;
              return {
                sent: true,
              };
            },
            inputSchema: {
              properties: {
                subject: { type: "string" },
                to: { type: "string" },
              },
              required: ["to", "subject"],
              type: "object",
            },
            name: "email",
          },
        ],
      },
      signal: textSignal("Pause, approve, then cancel lazily"),
      threadId: thread.threadId,
    });
    await collectEvents(pausedHandle.events());

    const resumedHandle = pausedHandle.resolveApproval({
      decisions: [{ callId: "call-email", type: "approve" }],
    });
    resumedHandle.cancel();

    await waitForAsync(async () => {
      const runtimeStatus = await harness.readBranchRuntimeStatus(
        thread.branchId
      );

      return (
        runtimeStatus !== null &&
        typeof runtimeStatus === "object" &&
        "state" in runtimeStatus &&
        runtimeStatus.state === "failed"
      );
    });

    expect(emailCalls).toBe(0);
    expect(resumedHandle.status().phase).toBe("failed");
    expect(await harness.readBranchRuntimeStatus(thread.branchId)).toEqual({
      activeAgent: "primary",
      state: "failed",
    });
    expect(await harness.readBranchMessages(thread.branchId)).toEqual([
      {
        parts: [{ text: "Pause, approve, then cancel lazily", type: "text" }],
        role: "user",
      },
      {
        parts: [
          {
            callId: "call-email",
            input: { subject: "Approval needed", to: "ops@example.com" },
            name: "email",
            type: "tool_call",
          },
        ],
        role: "assistant",
      },
    ]);
  });

  test("preserves queued steering across approval resume", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      async execute(context) {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );
        const steeringSeen = context.messages.some(
          (message) =>
            message.role === "user" &&
            message.parts.some(
              (part) => part.type === "text" && part.text === "Late steering"
            )
        );

        if (toolMessages.length === 0) {
          await delay(20);
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-email",
                  input: { subject: "Approval needed", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          messages: [
            assistantText(
              steeringSeen ? "Saw transferred steering." : "Missed steering."
            ),
          ],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools: [
          {
            approval: true,
            description: "Pause for steering transfer",
            execute() {
              return {
                sent: true,
              };
            },
            inputSchema: {
              properties: {
                subject: { type: "string" },
                to: { type: "string" },
              },
              required: ["to", "subject"],
              type: "object",
            },
            name: "email",
          },
        ],
      },
      signal: textSignal("Pause after queued steering"),
      threadId: thread.threadId,
    });
    const pausedEventsPromise = collectEvents(handle.events());

    await delay(0);
    handle.steer({
      admissionKey: "approval-resume-key",
      ...textSignal("Late steering"),
    });
    await waitFor(() => handle.status().phase === "paused");

    const resumedHandle = handle.resolveApproval({
      decisions: [{ callId: "call-email", type: "approve" }],
    });
    await collectEvents(resumedHandle.events());

    await pausedEventsPromise;

    const messages = await harness.readBranchMessages(thread.branchId);
    expect(messages).toContainEqual({
      admissionKey: "approval-resume-key",
      parts: [{ text: "Late steering", type: "text" }],
      role: "user",
    });
    expect(
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "Saw transferred steering."
      )
    ).toBe(true);
    const resumedManifest = await readBranchContextManifest(
      harness.kernel,
      thread.branchId
    );
    expect(resumedManifest.turnBoundaries).toEqual([0]);
  });

  test("keeps approval results with the correct Turn when a runner reuses call ids", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute(context) {
        const currentTurn = context.messages
          .filter((message) => message.role === "user")
          .findLast((message) => message.role === "user");
        const turnLabel =
          currentTurn?.role === "user"
            ? currentTurn.parts.find((part) => part.type === "text")?.text
            : undefined;
        const completedForCurrentTurn = context.messages.some(
          (message) =>
            message.role === "tool" &&
            message.parts.some(
              (part) =>
                part.type === "tool_result" &&
                typeof part.output === "object" &&
                part.output !== null &&
                "forTurn" in part.output &&
                part.output.forTurn === turnLabel
            )
        );

        if (!completedForCurrentTurn && turnLabel !== undefined) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "reused-call-id",
                  input: { forTurn: turnLabel },
                  name: "work",
                },
              ]),
            ],
            resolution: { type: "continue_iteration" },
          };
        }

        return {
          messages: [assistantText(`Finished ${turnLabel ?? "unknown"}.`)],
          resolution: { reason: "done", type: "end_turn" },
        };
      },
      id: "fake",
      resume() {
        throw new Error("resume was not expected");
      },
    } satisfies TestRuntimeRunner;
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const config = {
      name: "primary",
      tools: [
        {
          approval: true,
          description: "Work requiring approval",
          execute(input: unknown) {
            if (
              input === null ||
              typeof input !== "object" ||
              !("forTurn" in input) ||
              typeof input.forTurn !== "string"
            ) {
              throw new Error("expected a turn label in the tool input");
            }
            return { forTurn: input.forTurn };
          },
          inputSchema: {
            properties: { forTurn: { type: "string" } },
            required: ["forTurn"],
            type: "object",
          },
          name: "work",
        },
      ],
    };

    const executeApprovedTurn = async (turnLabel: string): Promise<void> => {
      const pausedHandle = runtime.executeTurn({
        branchId: thread.branchId,
        config,
        signal: textSignal(turnLabel),
        threadId: thread.threadId,
      });
      await collectEvents(pausedHandle.events());
      expect(pausedHandle.status().phase).toBe("paused");

      const resumedHandle = pausedHandle.resolveApproval({
        decisions: [{ callId: "reused-call-id", type: "approve" }],
      });
      await collectEvents(resumedHandle.events());
      expect(resumedHandle.status().phase).toBe("completed");
    };
    await executeApprovedTurn("first turn");
    await executeApprovedTurn("second turn");

    const branchMessages = await harness.readBranchMessages(thread.branchId);
    const messages = branchMessages.filter(isMessagePartsSnapshot);
    for (const turnLabel of ["first turn", "second turn"]) {
      const assistantIndex = messages.findIndex(
        (message) =>
          message.role === "assistant" &&
          message.parts.some(
            (part) =>
              part !== null &&
              typeof part === "object" &&
              "type" in part &&
              part.type === "tool_call" &&
              "callId" in part &&
              part.callId === "reused-call-id" &&
              "input" in part &&
              typeof part.input === "object" &&
              part.input !== null &&
              "forTurn" in part.input &&
              part.input.forTurn === turnLabel
          )
      );
      const resultMessage = messages[assistantIndex + 1];
      expect(resultMessage?.role).toBe("tool");
      if (resultMessage?.role === "tool") {
        const [result] = resultMessage.parts;
        if (
          result !== null &&
          typeof result === "object" &&
          "type" in result &&
          result.type === "tool_result" &&
          "output" in result
        ) {
          expect(result.output).toEqual({ forTurn: turnLabel });
        } else {
          throw new Error("expected the adjacent tool result");
        }
      }
    }
  });
});

interface MessagePartsSnapshot {
  parts: unknown[];
  role: string;
}
