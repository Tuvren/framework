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
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { RuntimeKernel } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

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
  settleWithin,
  textSignal,
  waitFor,
  waitForAbort,
} from "./runtime-core-test-helpers.ts";

const createRunnerRegistry = (runners: RuntimeRunner[] = []) =>
  createBaseRunnerRegistry(runners);

const captureCancellation = async (
  result: Promise<unknown>
): Promise<unknown> => {
  try {
    await result;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("Expected the cancelled turn to reject");
};

const startPausedTurn = async (kernel: RuntimeKernel) => {
  const runner = {
    id: "fake",
    execute: fromSynchronousVariadicAwaited(() => ({
      messages: [
        assistantToolCalls([{ callId: "a", input: {}, name: "work" }]),
      ],
      resolution: { type: "continue_iteration" as const },
      toolExecutionMode: "sequential" as const,
    })),
  } satisfies RuntimeRunner;
  const runtime = createTuvrenRuntime({
    defaultRunnerId: runner.id,
    kernel,
    runnerRegistry: createRunnerRegistry([runner]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const handle = runtime.executeTurn({
    branchId,
    threadId,
    signal: textSignal("pause"),
    config: {
      name: "primary",
      tools: [
        {
          name: "work",
          description: "work",
          inputSchema: { type: "object" },
          approval: true,
          execute: () => "unexpected",
        },
      ],
    },
  });
  await collectEvents(handle.events());
  expect(handle.status().phase).toBe("paused");
  return { branchId, handle, runtime };
};

describe("framework-runtime-core awaitResult", () => {
  test("resolves with status=completed and the final assistant message on a successful turn", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      async execute(context) {
        await context.runtime.emit({
          messageId: "msg-1",
          role: "assistant",
          timestamp: context.runtime.now(),
          type: "message.start",
        });
        await context.runtime.emit({
          delta: "Hello world.",
          messageId: "msg-1",
          timestamp: context.runtime.now(),
          type: "text.delta",
        });
        await context.runtime.emit({
          messageId: "msg-1",
          text: "Hello world.",
          timestamp: context.runtime.now(),
          type: "text.done",
        });
        await context.runtime.emit({
          finishReason: "stop",
          messageId: "msg-1",
          timestamp: context.runtime.now(),
          type: "message.done",
        });

        return {
          messages: [assistantText("Hello world.")],
          resolution: { reason: "done", type: "end_turn" },
        };
      },
      id: "fake",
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
      signal: textSignal("Go"),
      threadId: thread.threadId,
    });

    const result = await handle.awaitResult();

    expect(result.status).toBe("completed");
    if (result.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(result.executionStatus.phase).toBe("completed");
    expect(result.finalAssistantMessage).toEqual({
      parts: [{ text: "Hello world.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
  });

  test("resolves (does not reject) with status=failed when the runner returns an error resolution", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited(() => {
        const malformedMessage = assistantText("invalid");
        Object.defineProperty(malformedMessage, "parts", { value: [123] });
        return {
          messages: [malformedMessage],
          resolution: { reason: "done", type: "end_turn" },
        };
      }),
      id: "fake",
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
      signal: textSignal("Trigger failure"),
      threadId: thread.threadId,
    });

    const result = await handle.awaitResult();

    expect(result.status).toBe("failed");
    if (result.status !== "failed") {
      throw new Error("unreachable");
    }
    expect(result.executionStatus.phase).toBe("failed");
    expect(result.error).toBeDefined();
  });

  test("rejects with TuvrenRuntimeError code=execution_cancelled when the execution is cancelled mid-run", async () => {
    const harness = createFakeKernelHarness();
    let runnerStarted = false;
    const runner = {
      async execute(context) {
        runnerStarted = true;
        await waitForAbort(context.signal);

        return {
          resolution: { type: "continue_iteration" },
        };
      },
      id: "fake",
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
      signal: textSignal("Cancel me"),
      threadId: thread.threadId,
    });

    const resultPromise = handle.awaitResult();
    await waitFor(() => runnerStarted);
    handle.cancel();

    expect(await captureCancellation(resultPromise)).toMatchObject({
      code: "execution_cancelled",
    });
    expect(handle.status().phase).toBe("failed");
  });

  test.each(["iterate", "finalize_turn_status"])(
    "does not close a committed %s run again after losing its reply",
    async (step) => {
      const kernel = createRuntimeKernel({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
      });
      const { handle, runtime, branchId } = await startPausedTurn(kernel);
      const { complete } = kernel.run;
      let committed: string | undefined;
      const retries: string[] = [];
      kernel.run.complete = async (id, status, hash) => {
        if (id === committed) {
          retries.push(status);
        }
        const reply = await complete(id, status, hash);
        if (status === "completed") {
          const { lastCompletedStepId } = await kernel.run.recover(id);
          if (lastCompletedStepId === step) {
            committed = id;
            throw new Error("lost completion reply");
          }
        }
        return reply;
      };
      const result = captureCancellation(handle.awaitResult());
      handle.cancel();
      expect(await settleWithin(result, 1000)).toMatchObject({
        code: "execution_cancelled",
      });
      expect(handle.status().phase).toBe("failed");
      expect(committed).toBeDefined();
      expect(retries).toEqual([]);
      const { messages } = await runtime.readBranchMessages({ branchId });
      expect(messages.at(-1)).toMatchObject({
        role: "tool",
        parts: [
          { callId: "a", isError: true, output: { decisionType: "reject" } },
        ],
      });
    }
  );

  test("settles paused cancellation when final status staging fails", async () => {
    const { kernel, readBranchRuns } = createFakeKernelHarness();
    const { handle, branchId } = await startPausedTurn(kernel);
    const { stage } = kernel.staging;
    kernel.staging.stage = async (...args) => {
      if (args[2] === "runtime_status_final") {
        kernel.staging.stage = stage;
        throw new Error("cannot stage final status");
      }
      return await stage(...args);
    };
    const result = captureCancellation(handle.awaitResult());
    handle.cancel();
    expect(await settleWithin(result, 1000)).toMatchObject({
      code: "execution_cancelled",
    });
    expect(handle.status().phase).toBe("failed");
    const runs = await readBranchRuns(branchId);
    expect(runs.map((run) => run.status)).not.toContain("running");
  });

  test("rejects with execution_cancelled when cancel() is called before awaitResult() starts execution", async () => {
    const harness = createFakeKernelHarness();
    let executeCalls = 0;
    const runner = {
      execute: fromSynchronousVariadicAwaited(() => {
        executeCalls += 1;
        return {
          messages: [assistantText("Should not run.")],
          resolution: { reason: "done", type: "end_turn" },
        };
      }),
      id: "fake",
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
      signal: textSignal("Pre-cancel"),
      threadId: thread.threadId,
    });

    handle.cancel();
    const resultPromise = handle.awaitResult();

    expect(await captureCancellation(resultPromise)).toMatchObject({
      code: "execution_cancelled",
    });
    expect(handle.status().phase).toBe("failed");
    expect(executeCalls).toBe(0);
  });

  test("returns the same ExecutionResult when awaited multiple times (idempotent)", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited(() => ({
        messages: [assistantText("Done.")],
        resolution: { reason: "done", type: "end_turn" },
      })),
      id: "fake",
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
      signal: textSignal("Repeat await"),
      threadId: thread.threadId,
    });

    const first = await handle.awaitResult();
    const second = await handle.awaitResult();
    const third = await handle.awaitResult();

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(third.status).toBe("completed");
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  });

  test("does not interfere with concurrent events() iteration", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      async execute(context) {
        await context.runtime.emit({
          messageId: "msg-2",
          role: "assistant",
          timestamp: context.runtime.now(),
          type: "message.start",
        });
        await context.runtime.emit({
          delta: "Concurrent.",
          messageId: "msg-2",
          timestamp: context.runtime.now(),
          type: "text.delta",
        });
        await context.runtime.emit({
          messageId: "msg-2",
          text: "Concurrent.",
          timestamp: context.runtime.now(),
          type: "text.done",
        });
        await context.runtime.emit({
          finishReason: "stop",
          messageId: "msg-2",
          timestamp: context.runtime.now(),
          type: "message.done",
        });

        return {
          messages: [assistantText("Concurrent.")],
          resolution: { reason: "done", type: "end_turn" },
        };
      },
      id: "fake",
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
      signal: textSignal("Concurrent test"),
      threadId: thread.threadId,
    });

    const [events, result] = await Promise.all([
      collectEvents(handle.events()),
      handle.awaitResult(),
    ]);

    expect(result.status).toBe("completed");
    expect(events.map((e) => e.type)).toContain("turn.end");
    expect(events.some((e) => e.type === "turn.start")).toBe(true);
  });
});
