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

import { IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { TuvrenMessage } from "@tuvren/core/messages";
import type {
  RunnerExecutionResult,
  RuntimeRunner,
  RuntimeRunnerFactory,
} from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";

import {
  createCapabilityPolicyEngine,
  createRunnerRegistry as createBaseRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { createFakeRunLivenessKernelHarness } from "./fake-run-liveness-kernel.ts";
import {
  fromSynchronousVariadicAwaited,
  assistantText,
  assistantToolCalls,
  collectEvents,
  delay,
  extractToolMessages,
  readQueryInput,
  textSignal,
  toOptionalRecord,
  waitFor,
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

const recordingBatchRunner = (
  assistant: TuvrenMessage,
  toolExecutionMode: "parallel" | "sequential"
) => {
  const inputs: (readonly TuvrenMessage[])[] = [];
  const runner = {
    id: "fake",
    execute: fromSynchronousVariadicAwaited((context) => {
      inputs.push(context.messages);
      if (inputs.length === 1) {
        return {
          messages: [assistant],
          resolution: { type: "continue_iteration" },
          toolExecutionMode,
        };
      }
      return {
        messages: [assistantText("Batch resolved.")],
        resolution: { type: "end_turn", reason: "done" },
      };
    }),
  } satisfies RuntimeRunner;
  return { inputs, runner };
};

const resultErrors = (messages: readonly unknown[]) =>
  extractToolMessages(messages).flatMap((message) =>
    message.parts.map((part) => [part.callId, part.isError === true])
  );
const resultIds = (messages: readonly unknown[]) =>
  extractToolMessages(messages).flatMap(({ parts }) =>
    parts.map(({ callId }) => callId)
  );
const resultOutputs = (messages: readonly unknown[]) =>
  extractToolMessages(messages).flatMap(({ parts }) =>
    parts.map(({ callId, output }) => [callId, output])
  );
const lookupCall = (callId: string) => ({ callId, input: {}, name: "lookup" });
const approve = (callId: string) => ({
  decisions: [{ callId, type: "approve" as const }],
});

describe("framework-runtime-core", () => {
  test("runs tool batches sequentially when the runner selects sequential mode", async () => {
    const harness = createFakeKernelHarness();
    const runner = {
      execute: fromSynchronousVariadicAwaited((context) => {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: "call-slow",
                  input: { query: "slow" },
                  name: "slow",
                },
                {
                  callId: "call-fast",
                  input: { query: "fast" },
                  name: "fast",
                },
              ]),
            ],
            resolution: {
              type: "continue_iteration",
            },
            toolExecutionMode: "sequential",
          };
        }

        return {
          messages: [assistantText("Sequential tools finished.")],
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
        name: "primary",
        tools: [
          {
            description: "Complete after a delay",
            async execute(input: unknown) {
              await delay(20);
              return {
                query: readQueryInput(input),
                status: "slow",
              };
            },
            inputSchema: {
              properties: {
                query: { type: "string" },
              },
              required: ["query"],
              type: "object",
            },
            name: "slow",
          },
          {
            description: "Complete immediately",
            execute(input: unknown) {
              return {
                query: readQueryInput(input),
                status: "fast",
              };
            },
            inputSchema: {
              properties: {
                query: { type: "string" },
              },
              required: ["query"],
              type: "object",
            },
            name: "fast",
          },
        ],
      },
      signal: textSignal("Run sequential tools"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());
    const toolEvents = events.filter(
      (
        event
      ): event is Extract<
        (typeof events)[number],
        { callId: string; type: "tool.start" | "tool.result" }
      > => event.type === "tool.start" || event.type === "tool.result"
    );

    expect(toolEvents.map((event) => `${event.type}:${event.callId}`)).toEqual([
      "tool.start:call-slow",
      "tool.result:call-slow",
      "tool.start:call-fast",
      "tool.result:call-fast",
    ]);
  });

  test.each([
    "approve",
    "reject",
    "cancel",
    "parallel",
    "suffix stage fault",
    "second gate stage fault",
    "cancel during second pause",
  ] as const)(
    "first approval gate then an automatic or gated sibling: %s",
    async (scenario) => {
      const parallel = scenario === "parallel";
      const secondGate =
        scenario === "second gate stage fault" ||
        scenario === "cancel during second pause";
      const harness = createFakeKernelHarness();
      const approvalChecks: string[] = [];
      const dispatches: string[] = [];
      const { inputs, runner } = recordingBatchRunner(
        assistantToolCalls([
          { callId: "call-first", input: {}, name: "first" },
          { callId: "call-second", input: {}, name: "second" },
        ]),
        parallel ? "parallel" : "sequential"
      );
      const tool = (name: string): TuvrenToolDefinition => ({
        name,
        description: name,
        idempotent: true,
        inputSchema: { type: "object" },
        approval() {
          approvalChecks.push(name);
          return name === "first" || secondGate;
        },
        execute(_input, { callId }) {
          dispatches.push(callId);
          return { ok: true };
        },
      });
      const runtime = createTuvrenRuntime({
        bounds: { maxToolCalls: 2 },
        defaultRunnerId: "fake",
        kernel: harness.kernel,
        runnerRegistry: createRunnerRegistry([runner]),
      });
      const thread = await runtime.createThread({});
      const handle = runtime.executeTurn({
        branchId: thread.branchId,
        config: {
          name: "primary",
          tools: [tool("first"), tool("second")],
        },
        signal: textSignal("Pause sequentially at the first approval gate"),
        threadId: thread.threadId,
      });

      const events = await collectEvents(handle.events());
      const approvalEvent = events.find(
        (event) => event.type === "approval.requested"
      );

      expect(handle.status().phase).toBe("paused");
      expect(approvalChecks).toEqual(
        parallel ? ["first", "second"] : ["first"]
      );
      expect(dispatches).toEqual(parallel ? ["call-second"] : []);
      expect(inputs).toHaveLength(1);
      expect(
        approvalEvent?.request.toolCalls.map((toolCall) => toolCall.callId)
      ).toEqual(["call-first"]);
      const history = async () => {
        const { messages } = await runtime.readBranchMessages({
          branchId: thread.branchId,
        });
        return resultErrors(messages);
      };
      expect(await history()).toEqual(parallel ? [["call-second", false]] : []);
      if (scenario === "cancel") {
        handle.cancel();
        await waitFor(() => handle.status().phase === "completed");
        expect(await history()).toEqual([["call-first", true]]);
        expect(approvalChecks).toEqual(["first"]);
        expect(dispatches).toEqual([]);
        expect(inputs).toHaveLength(1);
        return;
      }

      const stageFault =
        scenario === "suffix stage fault" ||
        scenario === "second gate stage fault";
      if (stageFault || scenario === "cancel during second pause") {
        const { stage } = harness.kernel.staging;
        harness.kernel.staging.stage = async (...args) => {
          if (
            scenario === "cancel during second pause" &&
            args[2] === "runtime_status_paused"
          ) {
            resumed.cancel();
          }
          if (stageFault && args[2].endsWith("_call-second")) {
            throw new Error("cannot persist the second result");
          }
          return await stage(...args);
        };
      }
      const rejected = scenario === "reject";
      const resumed = handle.resolveApproval({
        decisions: [
          { callId: "call-first", type: rejected ? "reject" : "approve" },
        ],
      });
      const resumedEvents = await collectEvents(resumed.events());
      if (scenario === "cancel during second pause") {
        expect(resumed.status().phase).toBe("failed");
        await expect(resumed.awaitResult()).rejects.toMatchObject({
          code: "execution_cancelled",
        });
        await Promise.resolve();
        expect(
          resumedEvents.some((event) => event.type === "approval.requested")
        ).toBe(false);
        expect(
          resumedEvents.find((event) => event.type === "error")
        ).toMatchObject({
          error: { code: "runtime_execution_cancelled" },
          fatal: true,
        });
        expect(resumedEvents.at(-1)).toMatchObject({
          type: "turn.end",
          status: "failed",
        });
        expect(dispatches).toEqual(["call-first"]);
        expect(await history()).toEqual([["call-first", false]]);
        expect(inputs).toHaveLength(1);
        const next = runtime.executeTurn({
          branchId: thread.branchId,
          threadId: thread.threadId,
          config: { name: "primary" },
          signal: textSignal("Next turn"),
        });
        await collectEvents(next.events());
        expect(next.status().phase).toBe("completed");
        return;
      }
      if (stageFault) {
        const failed = secondGate
          ? resumed.resolveApproval({
              decisions: [{ callId: "call-second", type: "approve" }],
            })
          : resumed;
        const failureEvents = secondGate
          ? await collectEvents(failed.events())
          : resumedEvents;
        expect(failed.status().phase).toBe("failed");
        expect(dispatches).toEqual(["call-first", "call-second"]);
        expect(
          failureEvents.find((event) => event.type === "error")
        ).toMatchObject({
          error: {
            message: "failed to persist a tool result and its extension state",
          },
          fatal: true,
        });
        expect(inputs).toHaveLength(1);
        return;
      }
      expect(resumed.status().phase).toBe("completed");
      expect(approvalChecks).toEqual(["first", "second"]);
      const first = rejected
        ? ["tool.result:call-first"]
        : ["tool.start:call-first", "tool.result:call-first"];
      const second = ["tool.start:call-second", "tool.result:call-second"];
      expect(
        [...events, ...resumedEvents].flatMap((event) =>
          event.type === "tool.start" || event.type === "tool.result"
            ? [`${event.type}:${event.callId}`]
            : []
        )
      ).toEqual(parallel ? [...second, ...first] : [...first, ...second]);
      const sequential = rejected
        ? ["call-second"]
        : ["call-first", "call-second"];
      expect(dispatches).toEqual(
        parallel ? ["call-second", "call-first"] : sequential
      );
      const ordered = [
        ["call-first", rejected],
        ["call-second", false],
      ];
      expect(await history()).toEqual(ordered);
      expect(inputs.map(resultErrors)).toEqual([[], ordered]);
    }
  );

  test.each([
    ["a", "runtime_status_running", "before", 1],
    ["b", "runtime_status_running", "before", 2],
    ["b", "runtime_status_running", "after", 2],
    ["b", "resume_running_status", "checkpoint", 2],
    ["b", "interrupted_tool_batch_resume", "before", 2],
    ["b", "interrupted_tool_batch_resume", "after", 2],
    ["a", "turn_lineage_resume_checkpoint", "after", 2],
    ["a", "iterate", "checkpoint", 2],
    ["b", "_b", "after", 3],
    ["b", "_tail", "after", 4],
    ["b", "turn_lineage_resume_checkpoint", "after", 4],
    ["b", "iterate", "checkpoint", 4],
  ] as const)(
    "recover resume of %s at %s (%s)",
    async (gate, task, timing, durableCount) => {
      const liveness = createFakeRunLivenessKernelHarness(
        createFakeKernelHarness()
      );
      const ids: [string, ...string[]] = ["prefix", "a", "b", "tail"];
      const { inputs, runner } = recordingBatchRunner(
        assistantToolCalls([
          lookupCall(ids[0]),
          ...ids.slice(1).map(lookupCall),
        ]),
        "sequential"
      );
      const runtimeFor = (owner: string, now: number) =>
        createTuvrenRuntime({
          bounds: { maxToolCalls: ids.length },
          defaultRunnerId: runner.id,
          kernel: liveness.kernel,
          now: () => now,
          payloadCodec: IDENTITY_PAYLOAD_CODEC,
          runLiveness: { executionOwnerId: owner, leaseDurationMs: 50_000 },
          runnerRegistry: createRunnerRegistry([runner]),
        });
      const runtime = runtimeFor("original", 21);
      const { branchId, threadId } = await runtime.createThread({});
      const dispatches: string[] = [];
      const tool: TuvrenToolDefinition = {
        name: "lookup",
        description: "Lookup",
        inputSchema: { type: "object" },
        approval: (_input, { callId }) => callId === "a" || callId === "b",
        execute(_input, { callId }) {
          dispatches.push(callId);
          return callId;
        },
      };
      const request = {
        branchId,
        threadId,
        config: { name: "primary", tools: [tool] },
        signal: textSignal("Resume"),
      };
      let paused = runtime.executeTurn(request);
      await collectEvents(paused.events());
      if (gate === "b") {
        paused = paused.resolveApproval(approve("a"));
        await collectEvents(paused.events());
      }
      const blocked: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const interrupt = async (): Promise<never> => {
        blocked.resolve();
        await release.promise;
        throw new Error("preempted owner");
      };
      if (timing === "checkpoint") {
        const { completeStep } = liveness.kernel.run;
        liveness.kernel.run.completeStep = async (...args) => {
          const step = await completeStep(...args);
          if (args[1] !== task) {
            return step;
          }
          liveness.kernel.run.completeStep = completeStep;
          return await interrupt();
        };
      } else {
        const { stage } = liveness.kernel.staging;
        liveness.kernel.staging.stage = async (...args) => {
          if (!args[2].endsWith(task)) {
            return await stage(...args);
          }
          liveness.kernel.staging.stage = stage;
          if (timing === "after") {
            await stage(...args);
          }
          return await interrupt();
        };
      }
      const stale = paused.resolveApproval(approve(gate));
      const draining = collectEvents(stale.events());
      try {
        expect(await Promise.race([blocked.promise, draining])).toBeUndefined();
        expect(dispatches).toEqual(ids.slice(0, durableCount));
        const replacement = runtimeFor("replacement", 60_000);
        let current = replacement.executeTurn(request);
        const events = await collectEvents(current.events());
        expect(liveness.getPreemptCalls()).toBe(1);
        const resolveGate = async (callId: string, completed: string[]) => {
          expect(inputs).toHaveLength(1);
          expect(
            current.status().approval?.toolCalls.map((call) => call.callId)
          ).toEqual([callId]);
          expect(
            current
              .status()
              .approval?.completedResults.map((result) => result.callId)
          ).toEqual(completed);
          expect(dispatches).toEqual(completed);
          current = current.resolveApproval(approve(callId));
          events.push(...(await collectEvents(current.events())));
        };
        if (durableCount === 1) {
          await resolveGate("a", ["prefix"]);
        }
        if (durableCount <= 2) {
          await resolveGate("b", ["prefix", "a"]);
        }
        expect(current.status().phase).toBe("completed");
        expect(dispatches).toEqual(ids);
        expect(
          events.flatMap((event) =>
            event.type === "tool.result" ? [event.callId] : []
          )
        ).toEqual(ids.slice(durableCount));
        const { messages } = await replacement.readBranchMessages({ branchId });
        expect(resultIds(messages)).toEqual(ids);
        expect(inputs.map(resultIds)).toEqual([[], ids]);
      } finally {
        release.resolve();
        await draining;
      }
    }
  );

  test.each([
    "ordinary",
    "edit sandbox",
    "expired run",
    "identical prior turn",
  ])(
    "sequential prefix, edit, sandboxed policy gate and tail: %s",
    async (scenario) => {
      const liveness = createFakeRunLivenessKernelHarness(
        createFakeKernelHarness()
      );
      const assistant = assistantToolCalls([
        { callId: "prefix", input: { query: "before" }, name: "lookup" },
        { callId: "a", input: { query: "original" }, name: "lookup" },
        { callId: "b", input: { query: "review" }, name: "sensitive" },
        { callId: "tail", input: { query: "after" }, name: "isolated" },
      ]);
      const { inputs, runner } = recordingBatchRunner(assistant, "sequential");
      const createRuntime = (owner: string, now: number) =>
        createTuvrenRuntime({
          bounds: { maxToolCalls: 4 },
          defaultRunnerId: runner.id,
          kernel: liveness.kernel,
          now: () => now,
          payloadCodec: IDENTITY_PAYLOAD_CODEC,
          runLiveness: { executionOwnerId: owner, leaseDurationMs: 50_000 },
          runnerRegistry: createRunnerRegistry([runner]),
        });
      const runtime = createRuntime("original", 21);
      const { branchId, threadId } = await runtime.createThread({});
      const checks: string[] = [];
      const dispatches: string[][] = [];
      const lookup: TuvrenToolDefinition = {
        name: "lookup",
        description: "Lookup",
        inputSchema: { type: "object" },
        approval(_input, { callId }) {
          checks.push(callId);
          return callId === "a";
        },
        execute(input, { callId }) {
          const query = readQueryInput(input);
          dispatches.push([callId, query]);
          return query;
        },
      };
      const isolated: TuvrenToolDefinition = {
        ...lookup,
        name: "isolated",
        metadata: { sandbox: { endpointId: "remote" } },
        execute() {
          throw new Error("sandbox bypassed");
        },
      };
      const tools: TuvrenToolDefinition[] = [
        lookup,
        { ...isolated, name: "sensitive", riskClass: "high" },
        isolated,
      ];
      const remote = {
        execute(input: unknown, context: unknown) {
          const query = readQueryInput(input);
          dispatches.push([String(toOptionalRecord(context)?.callId), query]);
          return query;
        },
      };
      const request = {
        branchId,
        threadId,
        signal: textSignal("Approve sequentially"),
        config: {
          name: "primary",
          tools,
          sandboxExecutors: new Map([["remote", remote]]),
          capabilityPolicyEngine: createCapabilityPolicyEngine({
            requireApprovalForRiskClass: "high",
          }),
        },
      };
      const history = async () => {
        const { messages } = await runtime.readBranchMessages({ branchId });
        return resultOutputs(messages);
      };
      if (scenario === "identical prior turn") {
        const first = runtime.executeTurn(request);
        await collectEvents(first.events());
        const second = first.resolveApproval({
          decisions: [{ callId: "a", type: "approve" }],
        });
        await collectEvents(second.events());
        const prior = second.resolveApproval({
          decisions: [{ callId: "b", type: "approve" }],
        });
        await collectEvents(prior.events());
        expect(prior.status().phase).toBe("completed");
        const priorHistory = await history();
        expect(priorHistory.map(([id]) => id)).toEqual([
          "prefix",
          "a",
          "b",
          "tail",
        ]);
        inputs.length = 0;
        checks.length = 0;
        dispatches.length = 0;
      }
      const priorResults = await history();
      const editSandbox = scenario === "edit sandbox";
      const calls = [
        ["prefix", "before"],
        ["a", "edited"],
        ["b", editSandbox ? "changed" : "review"],
        ["tail", "after"],
      ];
      const expected = [
        calls[0],
        [
          "a",
          {
            approval: {
              type: "edit",
              originalInput: { query: "original" },
              editedInput: { query: "edited" },
            },
            result: "edited",
          },
        ],
        editSandbox
          ? [
              "b",
              {
                approval: {
                  type: "edit",
                  originalInput: { query: "review" },
                  editedInput: { query: "changed" },
                },
                result: "changed",
              },
            ]
          : calls[2],
        calls[3],
      ];
      const paused = runtime.executeTurn(request);
      const events = await collectEvents(paused.events());
      expect(
        paused.status().approval?.toolCalls.map((call) => call.callId)
      ).toEqual(["a"]);
      expect(checks).toEqual(["prefix", "a"]);
      expect(dispatches).toEqual(calls.slice(0, 1));
      expect(await history()).toEqual([
        ...priorResults,
        ...expected.slice(0, 1),
      ]);

      const checkpoint: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const { stage } = liveness.kernel.staging;
      const recover =
        scenario === "expired run" || scenario === "identical prior turn";
      if (recover) {
        liveness.kernel.staging.stage = async (...args) => {
          if (args[2] === "runtime_status_paused") {
            liveness.kernel.staging.stage = stage;
            checkpoint.resolve();
            await release.promise;
            throw new Error("stale owner cannot checkpoint the second pause");
          }
          return await stage(...args);
        };
      }
      const edited = paused.resolveApproval({
        decisions: [
          { callId: "a", type: "edit", editedInput: { query: "edited" } },
        ],
      });
      const editing = collectEvents(edited.events());
      let second = edited;
      try {
        if (recover) {
          const finishedBeforeCheckpoint = await Promise.race([
            checkpoint.promise,
            editing,
          ]);
          expect(finishedBeforeCheckpoint === undefined).toBe(true);
          second = createRuntime("replacement", 60_000).executeTurn(request);
          const recovered = await collectEvents(second.events());
          expect(liveness.getPreemptCalls()).toBe(1);
          release.resolve();
          events.push(...(await editing), ...recovered);
        } else {
          events.push(...(await editing));
        }
      } finally {
        release.resolve();
      }
      expect(
        second.status().approval?.toolCalls.map((call) => call.callId)
      ).toEqual(["b"]);
      expect(
        second
          .status()
          .approval?.completedResults.map(({ callId, output }) => [
            callId,
            output,
          ])
      ).toEqual(expected.slice(0, 2));
      expect(checks).toEqual(["prefix", "a"]);
      expect(dispatches).toEqual(calls.slice(0, 2));
      expect(await history()).toEqual([
        ...priorResults,
        ...expected.slice(0, 2),
      ]);
      expect(inputs).toHaveLength(1);
      const last = second.resolveApproval({
        decisions: [
          editSandbox
            ? { callId: "b", type: "edit", editedInput: { query: "changed" } }
            : { callId: "b", type: "approve" },
        ],
      });
      events.push(...(await collectEvents(last.events())));
      expect(last.status().phase).toBe("completed");
      expect(checks).toEqual(["prefix", "a", "tail"]);
      expect(dispatches).toEqual(calls);
      const starts = events.filter((event) => event.type === "turn.start");
      expect(starts).toHaveLength(recover ? 4 : 3);
      expect(new Set(starts.map((event) => event.turnId)).size).toBe(1);
      expect(await history()).toEqual([...priorResults, ...expected]);
      expect(inputs.map(resultOutputs)).toEqual([
        priorResults,
        [...priorResults, ...expected],
      ]);
      expect(
        events.flatMap((event) => {
          if (event.type === "approval.requested") {
            return event.request.toolCalls.map((call) => `gate:${call.callId}`);
          }
          return event.type === "tool.start" || event.type === "tool.result"
            ? [`${event.type}:${event.callId}`]
            : [];
        })
      ).toEqual([
        "tool.start:prefix",
        "tool.result:prefix",
        "gate:a",
        "tool.start:a",
        "tool.result:a",
        "gate:b",
        "tool.start:b",
        "tool.result:b",
        "tool.start:tail",
        "tool.result:tail",
      ]);
    }
  );
});
