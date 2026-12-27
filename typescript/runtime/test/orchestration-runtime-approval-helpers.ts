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

import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  ExecutionHandle,
  OrchestrationHandle,
  TuvrenRuntime,
} from "@tuvren/core/execution";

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
  createStubExecutionHandle,
  settleWithin,
  startEventCapture,
  textSignal,
  TIMEOUT_TOKEN,
  waitFor,
} from "./runtime-core-test-helpers.ts";

type Pull = IteratorResult<TuvrenStreamEvent>;
type Intercept = (generation: number, result: Pull) => Pull | Promise<Pull>;

const interceptEvents = (
  handle: ExecutionHandle,
  intercept: Intercept,
  generation = 0
): ExecutionHandle => ({
  awaitResult: () => handle.awaitResult(),
  cancel: () => handle.cancel(),
  events: () => ({
    [Symbol.asyncIterator]() {
      const iterator = handle.events()[Symbol.asyncIterator]();
      return {
        async next() {
          return await intercept(generation, await iterator.next());
        },
      };
    },
  }),
  resolveApproval: (response) =>
    interceptEvents(
      handle.resolveApproval(response),
      intercept,
      generation + 1
    ),
  status: () => handle.status(),
  steer: (signal) => handle.steer(signal),
});

export const bounded = async <T>(promise: Promise<T>): Promise<T> => {
  const value = await settleWithin(promise, 1000);
  if (value === TIMEOUT_TOKEN) {
    throw new Error("orchestration did not settle");
  }
  return value;
};

export const startApprovalTurn = async (
  target: "root" | "child",
  options: {
    intercept?: Intercept;
    beforeRun?: Promise<void>;
    beforeWorker?: Promise<void>;
    pauses?: number;
    parentTree?: boolean;
  } = {}
) => {
  const harness = createFakeKernelHarness();
  let executeCalls = 0;
  const requested = Promise.withResolvers<boolean>();
  const runtime = createTuvrenRuntime({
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
      createStaticRunner(async (context) => {
        if (context.config.name === "worker") {
          await options.beforeWorker;
          return {
            messages: [assistantText("Background worker finished.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }
        if (context.config.name === "parent") {
          return {
            messages: [assistantText("Parent finished.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }
        if (options.beforeRun !== undefined) {
          await options.beforeRun;
        }
        executeCalls += 1;
        const tools = context.messages.filter(
          (message) => message.role === "tool"
        );
        if (tools.length >= (options.pauses ?? 1)) {
          return {
            messages: [assistantText("Approved.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }
        return {
          messages: [
            assistantToolCalls([
              {
                callId: executeCalls === 1 ? "call-hold" : "call-again",
                input: {},
                name: "hold",
              },
            ]),
          ],
          resolution: { type: "continue_iteration" },
        };
      }),
    ]),
  });
  let branchId: string | undefined;
  const createRuntime: (prototype: TuvrenRuntime) => TuvrenRuntime =
    Object.create;
  const framework = Object.assign(createRuntime(runtime), {
    executeTurn(input: Parameters<TuvrenRuntime["executeTurn"]>[0]) {
      const handle = runtime.executeTurn(input);
      if (input.config.name !== "primary") {
        return handle;
      }
      branchId = input.branchId;
      return options.intercept === undefined
        ? handle
        : interceptEvents(handle, options.intercept);
    },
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
  const thread = await runtime.createThread({});
  const root = orchestration.executeTurn({
    agent: target === "root" ? "primary" : "parent",
    branchId: thread.branchId,
    signal: textSignal("Start root"),
    threadId: thread.threadId,
  });
  const parentEvents =
    target === "child"
      ? collectEvents(options.parentTree ? root.allEvents() : root.events())
      : undefined;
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
    messages() {
      if (branchId === undefined) {
        throw new Error("missing primary branch");
      }
      return harness.readBranchMessages(branchId);
    },
  };
};

export const approve = (handle: OrchestrationHandle, callId = "call-hold") =>
  handle.resolveApproval({ decisions: [{ callId, type: "approve" }] });

export const capturePausedTurn = async (target: "root" | "child") => {
  const turn = await startApprovalTurn(target);
  const subtree = startEventCapture(turn.handle.allEvents());
  await waitFor(() => subtree.events.at(-1)?.type === "turn.end");
  return { ...turn, subtree };
};

export const unwatchedPausedRoot = () => {
  const framework = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel: createFakeKernelHarness().kernel,
  });
  const paused = createStubExecutionHandle("paused");
  paused.resolveApproval = () => createStubExecutionHandle("completed");
  framework.executeTurn = () => paused;
  return createOrchestrationRuntime({
    agents: { primary: { name: "primary" } },
    framework,
  }).executeTurn({
    agent: "primary",
    branchId: "branch",
    threadId: "thread",
    signal: textSignal("Injected"),
  });
};

export const holdPause = () => {
  const gate = Promise.withResolvers<void>();
  const intercept: Intercept = async (generation, result) => {
    if (
      generation === 0 &&
      !result.done &&
      result.value.type === "approval.requested"
    ) {
      await gate.promise;
    }
    return result;
  };
  return { intercept, release: gate.resolve };
};

export const prepareGatedApproval = async (
  target: "root" | "child",
  options: { pauses?: number; subtree?: boolean }
) => {
  const gate = holdPause();
  const { handle, requested, parentEvents, root } = await startApprovalTurn(
    target,
    { intercept: gate.intercept, pauses: options.pauses }
  );
  const old = collectEvents(handle.events());
  const original = handle.awaitResult();
  const tree = options.subtree ? collectEvents(handle.allEvents()) : undefined;
  await bounded(requested);
  return {
    handle,
    original,
    root,
    release: gate.release,
    drained: Promise.all([old, tree, parentEvents]),
  };
};
