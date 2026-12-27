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

import { EventType } from "@ag-ui/core";
import { isTuvrenStreamEvent } from "@tuvren/core/events";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";
import { startAsyncCapture } from "@tuvren/framework-testkit";
import { toAgUiEvents } from "@tuvren/stream-agui";
import { teeTuvrenStreamEvents } from "@tuvren/stream-core";
import { toSseFrames } from "@tuvren/stream-sse";
import type { TuvrenSseFrame } from "@tuvren/stream-sse";

import { createRunnerRegistry, createTuvrenRuntime } from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  assistantStructured,
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractTurnId,
  fromSynchronousVariadicAwaited,
  hasAssistantText,
  textSignal,
  waitFor,
  waitForAbort,
  waitForAsync,
} from "./runtime-core-test-helpers.ts";

const readStringProperty = (value: unknown, propertyName: string): string => {
  if (typeof value !== "object" || value === null) {
    throw new Error(`${propertyName} input must be an object`);
  }

  const propertyValue: unknown = Reflect.get(value, propertyName);
  if (typeof propertyValue !== "string") {
    throw new TypeError(`${propertyName} input must be a string`);
  }

  return propertyValue;
};

const readTurnStarts = (
  events: TuvrenStreamEvent[],
  frames: TuvrenSseFrame[]
) => {
  const live = events.find((event) => event.type === "turn.start");
  const frame = frames.find((entry) => entry.event === "turn.start");
  if (live === undefined || frame === undefined) {
    throw new Error("expected turn.start on both live and SSE streams");
  }
  const decoded: unknown = JSON.parse(frame.data);
  if (!isTuvrenStreamEvent(decoded) || decoded.type !== "turn.start") {
    throw new Error("expected a turn.start payload in the SSE frame");
  }
  return [live, decoded] as const;
};

describe("stream adapter integration", () => {
  test("fans one completed execution stream into canonical, SSE, and AG-UI consumers", async () => {
    const harness = createFakeKernelHarness();
    const runner: RuntimeRunner = {
      async execute(context) {
        await context.runtime.emit({
          data: {
            stage: "executed",
          },
          name: "runner.executed",
          timestamp: context.runtime.now(),
          type: "custom",
        });

        return {
          messages: [assistantText("Hello from stream adapters.")],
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
    };
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: "primary" },
      signal: textSignal("Start adapter integration"),
      threadId: thread.threadId,
    });
    const [canonicalBranch, sseBranch, aguiBranch] = teeTuvrenStreamEvents(
      handle.events(),
      3
    );
    const [canonicalEvents, sseFrames, aguiEvents] = await Promise.all([
      collectEvents(canonicalBranch),
      collectEvents(toSseFrames(sseBranch)),
      collectEvents(toAgUiEvents(aguiBranch)),
    ]);

    expect(
      canonicalEvents.some(
        (event) => event.type === "custom" && event.name === "runner.executed"
      )
    ).toBe(true);
    for (const start of readTurnStarts(canonicalEvents, sseFrames)) {
      expect(start.threadId).toBe(thread.threadId);
      expect(Object.hasOwn(start, "resumedFrom")).toBe(false);
    }
    expect(aguiEvents.map((event) => event.type)).toContain(
      EventType.RUN_STARTED
    );
    expect(
      aguiEvents.some(
        (event) =>
          event.type === EventType.CUSTOM && event.name === "runner.executed"
      )
    ).toBe(true);
    expect(
      aguiEvents.some(
        (event) =>
          event.type === EventType.CUSTOM &&
          event.name === "tuvren.runtime.message.done"
      )
    ).toBe(true);

    try {
      await collectEvents(handle.events());
      throw new Error("expected the handle stream to remain single-consumer");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(readStringProperty(error, "code")).toBe(
        "event_stream_already_consumed"
      );
    }
  });

  test("projects paused and resumed approval flows through adapter fanout", async () => {
    const harness = createFakeKernelHarness();
    let emailCalls = 0;
    let searchCalls = 0;
    const runner: RuntimeRunner = {
      execute: fromSynchronousVariadicAwaited((context) => {
        const toolMessageCount = context.messages.filter(
          (message) => message.role === "tool"
        ).length;

        if (toolMessageCount === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-search",
                  input: { query: "latest status" },
                  name: "search",
                },
                {
                  callId: "call-email",
                  input: { subject: "Status update", to: "ops@example.com" },
                  name: "email",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
            toolExecutionMode: "parallel",
          };
        }

        return {
          messages: [
            assistantText(`Handled ${toolMessageCount} tool results.`),
          ],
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
    };
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const tools: TuvrenToolDefinition[] = [
      {
        description: "Search the latest status",
        execute(input: unknown) {
          searchCalls += 1;
          return {
            query: readStringProperty(input, "query"),
            status: "ok",
          };
        },
        inputSchema: {
          properties: {
            query: { type: "string" },
          },
          required: ["query"],
          type: "object",
        },
        name: "search",
      },
      {
        approval: true,
        description: "Send a status email",
        execute(input: unknown) {
          emailCalls += 1;
          return {
            sent: true,
            to: readStringProperty(input, "to"),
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
    ];
    const thread = await runtime.createThread({});
    const pausedHandle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools,
      },
      signal: textSignal("Need approval"),
      threadId: thread.threadId,
    });
    const [pausedCanonicalBranch, pausedSseBranch, pausedAguiBranch] =
      teeTuvrenStreamEvents(pausedHandle.events(), 3);
    const [pausedCanonicalEvents, pausedSseFrames, pausedAguiEvents] =
      await Promise.all([
        collectEvents(pausedCanonicalBranch),
        collectEvents(toSseFrames(pausedSseBranch)),
        collectEvents(toAgUiEvents(pausedAguiBranch)),
      ]);

    expect(pausedHandle.status().phase).toBe("paused");
    expect(searchCalls).toBe(1);
    expect(emailCalls).toBe(0);
    expect(
      pausedCanonicalEvents.some((event) => event.type === "approval.requested")
    ).toBe(true);
    expect(
      pausedCanonicalEvents.some(
        (event) =>
          event.type === "tool.result" && event.callId === "call-search"
      )
    ).toBe(true);
    expect(
      pausedSseFrames.some((frame) => frame.event === "approval.requested")
    ).toBe(true);
    expect(
      pausedAguiEvents.some(
        (event) =>
          event.type === EventType.CUSTOM &&
          event.name === "tuvren.runtime.approval.requested"
      )
    ).toBe(true);
    expect(
      pausedAguiEvents.some(
        (event) =>
          event.type === EventType.CUSTOM &&
          event.name === "tuvren.runtime.turn.paused"
      )
    ).toBe(true);

    const turnId = extractTurnId(pausedCanonicalEvents);
    const { turnNodeHash: pauseHash } = await runtime.getTurnState({
      branchId: thread.branchId,
      threadId: thread.threadId,
    });
    const resumedHandle = pausedHandle.resolveApproval({
      decisions: [{ callId: "call-email", type: "approve" }],
    });
    const [resumedCanonicalBranch, resumedSseBranch, resumedAguiBranch] =
      teeTuvrenStreamEvents(resumedHandle.events(), 3);
    const [resumedCanonicalEvents, resumedSseFrames, resumedAguiEvents] =
      await Promise.all([
        collectEvents(resumedCanonicalBranch),
        collectEvents(toSseFrames(resumedSseBranch)),
        collectEvents(toAgUiEvents(resumedAguiBranch)),
      ]);

    expect(emailCalls).toBe(1);
    expect(resumedHandle.status().phase).toBe("completed");
    expect(
      resumedCanonicalEvents.slice(0, 2).map((event) => event.type)
    ).toEqual(["turn.start", "approval.resolved"]);
    expect(resumedSseFrames.slice(0, 2).map((frame) => frame.event)).toEqual([
      "turn.start",
      "approval.resolved",
    ]);
    for (const start of readTurnStarts(
      resumedCanonicalEvents,
      resumedSseFrames
    )) {
      expect(start.turnId).toBe(turnId);
      expect(Object.hasOwn(start, "resumedFrom")).toBe(true);
      expect(start.resumedFrom).toBe(pauseHash);
    }
    expect(
      resumedCanonicalEvents.some(
        (event) => event.type === "tool.result" && event.callId === "call-email"
      )
    ).toBe(true);
    expect(
      resumedAguiEvents.some(
        (event) =>
          event.type === EventType.CUSTOM &&
          event.name === "tuvren.runtime.approval.resolved"
      )
    ).toBe(true);
    expect(
      resumedAguiEvents.some((event) => event.type === EventType.RUN_FINISHED)
    ).toBe(true);
  });

  test("projects structured output turns through SSE and AG-UI fallbacks", async () => {
    const harness = createFakeKernelHarness();
    const runner: RuntimeRunner = {
      execute: fromSynchronousVariadicAwaited(() => ({
        messages: [assistantStructured("summary", { status: "ready" })],
        resolution: {
          reason: "done",
          type: "end_turn",
        },
      })),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    };
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: "primary" },
      signal: textSignal("Emit structured output"),
      threadId: thread.threadId,
    });
    const [canonicalBranch, sseBranch, aguiBranch] = teeTuvrenStreamEvents(
      handle.events(),
      3
    );
    const [canonicalEvents, sseFrames, aguiEvents] = await Promise.all([
      collectEvents(canonicalBranch),
      collectEvents(toSseFrames(sseBranch)),
      collectEvents(toAgUiEvents(aguiBranch)),
    ]);

    expect(
      canonicalEvents.some((event) => event.type === "structured.done")
    ).toBe(true);
    expect(sseFrames.some((frame) => frame.event === "structured.done")).toBe(
      true
    );
    expect(
      aguiEvents.some(
        (event) =>
          event.type === EventType.CUSTOM &&
          event.name === "tuvren.runtime.structured.done"
      )
    ).toBe(true);
  });

  test("surfaces steering incorporation through tee branches", async () => {
    const harness = createFakeKernelHarness();
    const runner: RuntimeRunner = {
      execute: fromSynchronousVariadicAwaited((context) => {
        const steeringMessage = context.messages.find(
          (message) =>
            message.role === "user" &&
            message.parts.some(
              (part) =>
                part.type === "text" && part.text === "Injected steering"
            )
        );

        if (steeringMessage !== undefined) {
          return {
            messages: [],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }

        return {
          messages: [assistantText("Waiting for steering.")],
          resolution: {
            type: "continue_iteration",
          },
        };
      }),
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    };
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: "primary" },
      signal: textSignal("Start steering adapter flow"),
      threadId: thread.threadId,
    });
    const [canonicalBranch, aguiBranch] = teeTuvrenStreamEvents(
      handle.events(),
      2
    );
    const canonicalCapture = startAsyncCapture(canonicalBranch);
    const aguiCapture = startAsyncCapture(toAgUiEvents(aguiBranch));

    await waitForAsync(async () =>
      hasAssistantText(
        await harness.readBranchMessages(thread.branchId),
        "Waiting for steering."
      )
    );

    handle.steer(textSignal("Injected steering"));
    await Promise.all([canonicalCapture.done, aguiCapture.done]);

    expect(
      canonicalCapture.events.some(
        (event) => event.type === "steering.incorporated"
      )
    ).toBe(true);
    expect(
      aguiCapture.events.some(
        (event) =>
          event.type === EventType.CUSTOM &&
          event.name === "tuvren.runtime.steering.incorporated"
      )
    ).toBe(true);
  });

  test("projects cancelled executions into SSE and AG-UI terminal errors", async () => {
    const harness = createFakeKernelHarness();
    let executeCount = 0;
    const runner: RuntimeRunner = {
      async execute(context) {
        executeCount += 1;

        if (executeCount === 1) {
          return {
            messages: [assistantText("First pass complete.")],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        await waitForAbort(context.signal);
        return {
          messages: [assistantText("Interrupted second pass.")],
          partial: true,
          resolution: {
            error: new Error("runner noticed cancellation"),
            fatality: "hard",
            type: "fail",
          },
        };
      },
      id: "fake",
      resume: fromSynchronousVariadicAwaited(() => {
        throw new Error("resume was not expected");
      }),
    };
    const runtime = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: "primary" },
      signal: textSignal("Cancel through adapters"),
      threadId: thread.threadId,
    });
    const [canonicalBranch, sseBranch, aguiBranch] = teeTuvrenStreamEvents(
      handle.events(),
      3
    );
    const canonicalCapture = startAsyncCapture(canonicalBranch);
    const sseCapture = startAsyncCapture(toSseFrames(sseBranch));
    const aguiCapture = startAsyncCapture(toAgUiEvents(aguiBranch));

    await waitFor(() => handle.status().phase === "running");
    await waitFor(() => handle.status().iterationCount === 2);

    handle.cancel();
    await Promise.all([
      canonicalCapture.done,
      sseCapture.done,
      aguiCapture.done,
    ]);

    expect(handle.status().phase).toBe("failed");
    expect(
      canonicalCapture.events.some(
        (event) =>
          event.type === "error" &&
          event.error.code === "runtime_execution_cancelled"
      )
    ).toBe(true);
    expect(sseCapture.events.some((frame) => frame.event === "error")).toBe(
      true
    );
    expect(
      aguiCapture.events.some((event) => event.type === EventType.RUN_ERROR)
    ).toBe(true);
  });
});
