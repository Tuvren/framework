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

/**
 * KRT-AX003: Tenant isolation and rate-limiting for server capabilities.
 *
 * Acceptance criteria:
 * - Server-side invocations are scoped so one tenant cannot observe another
 *   tenant's invocation state.
 * - Server-side invocations beyond the configured rate are throttled or
 *   rejected with a typed result rather than executed unbounded.
 * - A within-budget invocation executes normally.
 */

import { describe, expect, test } from "bun:test";

import { TOOL_INVOCATION_RATE_LIMITED } from "@tuvren/core/errors";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { AgentConfig } from "@tuvren/core/execution";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";

import {
  createCapabilityPolicyEngine,
  createRunnerRegistry as createBaseRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  fromSynchronousVariadicAwaited,
  textSignal,
  toOptionalRecord,
} from "./runtime-core-test-helpers.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeMultiCallRunner = (
  toolName: string,
  callCount: number
): RuntimeRunner => ({
  execute: fromSynchronousVariadicAwaited((context) => {
    const toolMessages = context.messages.filter((m) => m.role === "tool");

    if (toolMessages.length < callCount) {
      return {
        messages: [
          assistantToolCalls([
            {
              callId: `call-${toolMessages.length}`,
              input: {},
              name: toolName,
            },
          ]),
        ],
        resolution: { type: "continue_iteration" },
        toolExecutionMode: "parallel",
      };
    }
    return {
      messages: [assistantText("done")],
      resolution: { reason: "done", type: "end_turn" },
    };
  }),
  id: "ax003-runner",
  resume: fromSynchronousVariadicAwaited(() => {
    throw new Error("resume not expected");
  }),
});

const findToolResults = (events: unknown[]) =>
  events
    .filter(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        "type" in e &&
        e.type === "tool.result"
    )
    .map(toOptionalRecord)
    .filter((event) => event !== undefined);

const runTurnWithRateLimit = async (
  toolName: string,
  tool: TuvrenToolDefinition,
  maxCalls: number,
  totalCallsToRequest: number
) => {
  const harness = createFakeKernelHarness();
  const runner = makeMultiCallRunner(toolName, totalCallsToRequest);
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "ax003-runner",
    kernel: harness.kernel,
    runnerRegistry: createBaseRunnerRegistry([runner]),
  });
  const thread = await runtime.createThread({});
  const handle = runtime.executeTurn({
    branchId: thread.branchId,
    config: {
      name: "primary",
      serverExecution: {
        rateLimit: { maxCalls, windowMs: 60_000 },
      },
      tools: [tool],
    },
    signal: textSignal("ax003 test"),
    threadId: thread.threadId,
  });
  return await collectEvents(handle.events());
};

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

describe("KRT-AX003 — rate limiting", () => {
  const toolName = "ax003-rate-limited-tool";

  const simpleTool: TuvrenToolDefinition = {
    description: "simple tool for rate limit testing",
    execute() {
      return { ok: true };
    },
    inputSchema: { type: "object" },
    name: toolName,
  };

  test("within-budget invocation executes normally and returns tool result", async () => {
    const events = await runTurnWithRateLimit(toolName, simpleTool, 5, 1);
    const results = findToolResults(events);

    expect(results).toHaveLength(1);
    expect(results[0]?.isError).toBeFalsy();
    expect(toOptionalRecord(results[0]?.output)?.ok).toBe(true);
  });

  test("invocation beyond budget is rejected with typed result", async () => {
    // Allow 1 call, request 2 → second should be rate-limited
    const events = await runTurnWithRateLimit(toolName, simpleTool, 1, 2);
    const results = findToolResults(events);

    expect(results).toHaveLength(2);
    // First call: success
    const successResult = results.find((r) => r.isError !== true);
    expect(successResult).toBeDefined();
    // Second call: rate-limited
    const limitedResult = results.find((r) => r.isError === true);
    expect(limitedResult).toBeDefined();
    const output = toOptionalRecord(limitedResult?.output);
    expect(output?.code).toBe(TOOL_INVOCATION_RATE_LIMITED);
  });

  test("rate-limited result is typed (not an unhandled error)", async () => {
    const events = await runTurnWithRateLimit(toolName, simpleTool, 0, 1);
    const results = findToolResults(events);

    // All calls rate-limited immediately (maxCalls: 0)
    expect(results.length).toBeGreaterThan(0);
    const output = toOptionalRecord(results[0]?.output);
    expect(output?.code).toBe(TOOL_INVOCATION_RATE_LIMITED);
  });
});

const admissionCall = (name: string) => ({ callId: name, input: {}, name });

const admissionTurn = async (
  maxCalls: number | undefined,
  steps: ("handoff" | [string, ...string[]])[],
  mode: "sequential" | "parallel" = "sequential"
) => {
  const attempts: string[] = [];
  const runner: RuntimeRunner = {
    id: "admission",
    execute: fromSynchronousVariadicAwaited((context) => {
      const step = steps.shift();
      if (step === undefined) {
        return {
          messages: [assistantText("done")],
          resolution: { reason: "done", type: "end_turn" },
        };
      }
      if (step === "handoff") {
        return {
          messages: [assistantText("handoff")],
          resolution: {
            contextPlan: context.handoff.createContextPlan({
              reason: "review",
              targetAgent: "reviewer",
            }),
            targetAgent: "reviewer",
            type: "handoff",
          },
        };
      }
      const [first, ...rest] = step;
      return {
        messages: [
          assistantToolCalls([
            admissionCall(first),
            ...rest.map(admissionCall),
          ]),
        ],
        resolution: { type: "continue_iteration" },
        toolExecutionMode: mode,
      };
    }),
  };
  const config = (name: string, limit?: number): AgentConfig => ({
    name,
    ...(limit === undefined
      ? {}
      : {
          serverExecution: { rateLimit: { maxCalls: limit, windowMs: 60_000 } },
        }),
    capabilityPolicyEngine: createCapabilityPolicyEngine({
      deniedCapabilityIds: new Set(["denied"]),
      requireApprovalForRiskClass: "high",
    }),
    ...(steps.some((step) => step !== "handoff" && step.includes("client"))
      ? {
          clientEndpoints: [
            {
              endpointId: "device",
              advertisedCapabilities: [
                {
                  capabilityId: "client",
                  description: "client",
                  inputSchema: { type: "object" },
                },
              ],
              dispatch: fromSynchronousVariadicAwaited(
                ({ callId, leaseToken }) => {
                  attempts.push(callId);
                  return { callId, content: { value: callId }, leaseToken };
                }
              ),
            },
          ],
        }
      : {}),
    tools: ["policy", "declared", "retry", "denied", "a", "b", "c"].map(
      (tool): TuvrenToolDefinition => ({
        name: tool,
        description: tool,
        inputSchema: { type: "object" },
        riskClass: tool === "policy" ? "high" : "low",
        approval: tool === "declared",
        ...(tool === "retry" ? { idempotent: true, maxRetries: 1 } : {}),
        execute(_input, { callId }) {
          attempts.push(callId);
          if (tool === "retry" && attempts.length === 1) {
            throw new Error("transient");
          }
          return { value: callId };
        },
      })
    ),
  });
  const runtime = createTuvrenRuntime({
    defaultRunnerId: runner.id,
    kernel: createFakeKernelHarness().kernel,
    resolveAgentConfig: () =>
      config("reviewer", maxCalls === undefined ? 0 : 5),
    runnerRegistry: createBaseRunnerRegistry([runner]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const handle = runtime.executeTurn({
    branchId,
    threadId,
    config: config("primary", maxCalls),
    signal: textSignal("admission"),
  });
  const events = await collectEvents(handle.events());
  return { attempts, events, handle };
};

const outcomes = (events: TuvrenStreamEvent[]) =>
  events
    .filter((event) => event.type === "tool.result")
    .map(({ callId, isError, output }) => [
      callId,
      isError ?? false,
      toOptionalRecord(output)?.code ?? toOptionalRecord(output)?.value,
    ]);
const audits = (events: TuvrenStreamEvent[]) =>
  events.flatMap((event) =>
    event.type === "tool.audit" &&
    event.lifecycle !== "input_validated" &&
    event.lifecycle !== "output_validated"
      ? [[event.callId, event.lifecycle]]
      : []
  );
const limited = (id: string) => [id, true, TOOL_INVOCATION_RATE_LIMITED];
const success = (id: string) => [id, false, id];

describe("AX003 admission", () => {
  for (const gate of ["policy", "declared"]) {
    test(`${gate}: zero budget rejects before approval`, async () => {
      const { attempts, events, handle } = await admissionTurn(0, [[gate]]);
      expect(handle.status().phase).toBe("completed");
      expect(events.some((event) => event.type === "approval.requested")).toBe(
        false
      );
      expect(attempts).toEqual([]);
      expect(outcomes(events)).toEqual([limited(gate)]);
      expect(audits(events)).toEqual([[gate, "rate_limited"]]);
    });

    test(`${gate}: parallel sibling is limited before pause`, async () => {
      const { attempts, events, handle } = await admissionTurn(
        1,
        [[gate, "a"]],
        "parallel"
      );
      expect(attempts).toEqual([]);
      expect(
        handle.status().approval?.toolCalls.map(({ callId }) => callId)
      ).toEqual([gate]);
      expect(outcomes(events)).toEqual([limited("a")]);
      expect(audits(events)).toEqual([["a", "rate_limited"]]);
      expect(
        events
          .filter(
            (event) =>
              event.type === "approval.requested" ||
              event.type === "tool.result"
          )
          .map(({ type }) => type)
      ).toEqual(["tool.result", "approval.requested"]);
      const resumed = handle.resolveApproval({
        decisions: [{ callId: gate, type: "approve" }],
      });
      expect(outcomes(await collectEvents(resumed.events()))).toEqual([
        success(gate),
      ]);
      expect(attempts).toEqual([gate]);
      expect(resumed.status().phase).toBe("completed");
    });

    test(`${gate}: unvisited siblings share the fresh slot with later batches after handoff`, async () => {
      const { attempts, events, handle } = await admissionTurn(1, [
        "handoff",
        [gate, "a", "b"],
        ["c"],
      ]);
      expect(attempts).toEqual([]);
      expect(outcomes(events)).toEqual([]);
      expect(handle.status().activeAgent).toBe("reviewer");
      const resumed = handle.resolveApproval({
        decisions: [{ callId: gate, type: "approve" }],
      });
      const results = await collectEvents(resumed.events());
      expect(attempts).toEqual([gate, "a"]);
      expect(outcomes(results)).toEqual([
        success(gate),
        success("a"),
        limited("b"),
        limited("c"),
      ]);
      expect(audits(results)).toEqual([
        ["b", "rate_limited"],
        ["c", "rate_limited"],
      ]);
      expect(resumed.status().phase).toBe("completed");
    });
  }

  test("each successive gate starts a fresh segment under the same initiator", async () => {
    const { attempts, handle } = await admissionTurn(1, [
      "handoff",
      ["policy", "declared", "a", "b"],
    ]);
    const next = handle.resolveApproval({
      decisions: [{ callId: "policy", type: "approve" }],
    });
    expect(outcomes(await collectEvents(next.events()))).toEqual([
      success("policy"),
    ]);
    expect(attempts).toEqual(["policy"]);
    const last = next.resolveApproval({
      decisions: [{ callId: "declared", type: "approve" }],
    });
    expect(outcomes(await collectEvents(last.events()))).toEqual([
      success("declared"),
      success("a"),
      limited("b"),
    ]);
    expect(attempts).toEqual(["policy", "declared", "a"]);
    expect(last.status().phase).toBe("completed");
  });

  test("two slots admit a retry and one more call", async () => {
    const { attempts, events } = await admissionTurn(2, [["retry", "a", "b"]]);
    expect(attempts).toEqual(["retry", "retry", "a"]);
    expect(outcomes(events)).toEqual([
      success("retry"),
      success("a"),
      limited("b"),
    ]);
    expect(audits(events)).toEqual([
      ["retry", "retry_attempt"],
      ["b", "rate_limited"],
    ]);
  });

  for (const first of [true, false]) {
    test(`initiator owns handoff budget (handoff first: ${first})`, async () => {
      const { attempts, events, handle } = await admissionTurn(
        1,
        first ? ["handoff", ["a", "b"]] : [["a"], "handoff", ["b"]]
      );
      expect(handle.status().activeAgent).toBe("reviewer");
      expect(attempts).toEqual(["a"]);
      expect(outcomes(events)).toEqual([success("a"), limited("b")]);
      expect(audits(events)).toEqual([["b", "rate_limited"]]);
    });
    test(`unlimited initiator stays unlimited through handoff and resume (handoff first: ${first})`, async () => {
      const { attempts, events, handle } = await admissionTurn(
        undefined,
        first
          ? ["handoff", ["b", "policy", "c"]]
          : [["a"], "handoff", ["b", "policy", "c"]]
      );
      expect(handle.status().phase).toBe("paused");
      const resumed = handle.resolveApproval({
        decisions: [{ callId: "policy", type: "approve" }],
      });
      events.push(...(await collectEvents(resumed.events())));
      const ids = first ? ["b", "policy", "c"] : ["a", "b", "policy", "c"];
      expect(attempts).toEqual(ids);
      expect(outcomes(events)).toEqual(ids.map(success));
      expect(audits(events)).toEqual([]);
    });
  }

  test("a denied call leaves the server slot available", async () => {
    const { attempts, events } = await admissionTurn(1, [["denied", "a"]]);
    expect(attempts).toEqual(["a"]);
    expect(audits(events)).toEqual([["denied", "policy_denied"]]);
    expect(outcomes(events)).toEqual([
      ["denied", true, undefined],
      success("a"),
    ]);
  });

  test("denials keep precedence and client dispatch uses no server slot", async () => {
    const { attempts, events } = await admissionTurn(1, [
      ["client", "a", "denied", "b"],
    ]);
    expect(attempts).toEqual(["client", "a"]);
    expect(outcomes(events)).toEqual([
      success("client"),
      success("a"),
      ["denied", true, undefined],
      limited("b"),
    ]);
    expect(audits(events)).toEqual([
      ["denied", "policy_denied"],
      ["b", "rate_limited"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation
// ---------------------------------------------------------------------------

describe("KRT-AX003 — tenant isolation", () => {
  const toolName = "ax003-isolated-tool";

  const simpleTool: TuvrenToolDefinition = {
    description: "simple tool for isolation testing",
    execute() {
      return { ok: true };
    },
    inputSchema: { type: "object" },
    name: toolName,
  };

  test("exhausting one runtime's rate limit does not affect another runtime", async () => {
    const harness1 = createFakeKernelHarness();
    const harness2 = createFakeKernelHarness();

    const runner1 = makeMultiCallRunner(toolName, 2);
    const runner2 = makeMultiCallRunner(toolName, 1);

    // Runtime 1: budget 1, requests 2 → second call rate-limited
    const runtime1 = createTuvrenRuntime({
      defaultRunnerId: "ax003-runner",
      kernel: harness1.kernel,
      runnerRegistry: createBaseRunnerRegistry([runner1]),
    });

    // Runtime 2: budget 5 (no depletion from runtime 1)
    const runtime2 = createTuvrenRuntime({
      defaultRunnerId: "ax003-runner",
      kernel: harness2.kernel,
      runnerRegistry: createBaseRunnerRegistry([runner2]),
    });

    const thread1 = await runtime1.createThread({});
    const handle1 = runtime1.executeTurn({
      branchId: thread1.branchId,
      config: {
        name: "primary",
        serverExecution: { rateLimit: { maxCalls: 1, windowMs: 60_000 } },
        tools: [simpleTool],
      },
      signal: textSignal("runtime1 test"),
      threadId: thread1.threadId,
    });
    const events1 = await collectEvents(handle1.events());

    const thread2 = await runtime2.createThread({});
    const handle2 = runtime2.executeTurn({
      branchId: thread2.branchId,
      config: {
        name: "primary",
        serverExecution: { rateLimit: { maxCalls: 5, windowMs: 60_000 } },
        tools: [simpleTool],
      },
      signal: textSignal("runtime2 test"),
      threadId: thread2.threadId,
    });
    const events2 = await collectEvents(handle2.events());

    const results1 = findToolResults(events1);
    const results2 = findToolResults(events2);

    // Runtime 1 has a rate-limited result (budget exhausted)
    const limited1 = results1.find(
      (r) =>
        r.isError === true &&
        toOptionalRecord(r.output)?.code === TOOL_INVOCATION_RATE_LIMITED
    );
    expect(limited1).toBeDefined();

    // Runtime 2 executes normally — not affected by runtime 1's budget
    const success2 = results2.find((r) => r.isError !== true);
    expect(success2).toBeDefined();
    const anyLimited2 = results2.find(
      (r) => toOptionalRecord(r.output)?.code === TOOL_INVOCATION_RATE_LIMITED
    );
    expect(anyLimited2).toBeUndefined();
  });
});
