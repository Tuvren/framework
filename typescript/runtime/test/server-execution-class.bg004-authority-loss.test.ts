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
 * KRT-BG004 — No-retry-on-authority-loss + client-result-as-proposal (ADR-0052).
 *
 * Acceptance criteria (Gherkin):
 *   Given a worker loses its run lease while a nonRetryable invocation is in flight
 *   When recovery proceeds
 *   Then the in-flight nonRetryable invocation is not retried under the dead owner
 *   And a client-reported result arriving under a stale fencing token is rejected
 *   and does not mutate committed history
 *
 * These tests drive a real leased runtime whose lease renewal fails (simulating
 * preemption by a peer worker), proving that the dead owner neither re-runs the
 * in-flight invocation nor commits its late completion. The client side is
 * covered by the run-authority gate on the synthetic Tuvren-client tool: a
 * client-reported result returning after the run lost write authority is
 * rejected as a stale proposal rather than surfaced as a committed success.
 * A companion integration test drives a real client dispatch through a leased
 * runtime whose lease is lost mid-dispatch and asserts the rejected proposal
 * never mutates committed history (the commit-under-valid-authority staging
 * gate refuses to stage a result produced after authority loss).
 *
 * The end-to-end two-worker clock-skew proof (a peer recovers and the side
 * effect still occurs at most once via the idempotency identity) is owned by
 * KRT-BG005 conformance; these tests prove the local dead-owner invariants the
 * framework is responsible for.
 */

import { describe, expect, test } from "bun:test";

import { TuvrenRuntimeError } from "@tuvren/core";
import type {
  AttachedClientEndpoint,
  ClientInvocationEnvelope,
  ClientReportedResult,
} from "@tuvren/core/capabilities";
import { CAPABILITY_RESULT_STALE } from "@tuvren/core/errors";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type {
  ToolExecutionContext,
  TuvrenToolDefinition,
} from "@tuvren/core/tools";

import {
  createRunnerRegistry as createBaseRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createClientEndpointBoundary } from "../src/lib/client-endpoint-boundary.ts";
import { buildClientEndpointTools } from "../src/lib/tool-registry.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { createFakeRunLivenessKernelHarness } from "./fake-run-liveness-kernel.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractToolMessages,
  fromSynchronousVariadicAwaited,
  textSignal,
  toOptionalRecord,
  waitForAbort,
} from "./runtime-core-test-helpers.ts";

// ---------------------------------------------------------------------------
// Shared helpers — a runner that issues exactly one tool call, then ends.
// ---------------------------------------------------------------------------

const makeRunner = (
  toolName: string,
  beforeDispatch?: (signal: AbortSignal | undefined) => Promise<void>
): RuntimeRunner => ({
  async execute(context) {
    if (!context.messages.some((m) => m.role === "tool")) {
      await beforeDispatch?.(context.signal);
      return {
        messages: [
          assistantToolCalls([
            { callId: "call-bg004", input: {}, name: toolName },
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
  },
  id: "bg004-runner",
  resume: fromSynchronousVariadicAwaited(() => {
    throw new Error("resume not expected");
  }),
});

/**
 * Run a single in-flight tool under a leased runtime whose lease renewal always
 * throws, so the lease loop loses authority and aborts the handle while the tool
 * is still executing (it waits on the abort signal before returning).
 */
const runWithLeaseLoss = async (
  tool: TuvrenToolDefinition,
  toolStarted: Promise<unknown>
) => {
  const harness = createFakeKernelHarness();
  const livenessHarness = createFakeRunLivenessKernelHarness(harness, {
    onRenewLease: fromSynchronousVariadicAwaited(() => {
      throw new Error("lease preempted by a peer worker");
    }),
  });
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "bg004-runner",
    kernel: livenessHarness.kernel,
    runLiveness: {
      executionOwnerId: "worker-1",
      leaseDurationMs: 40,
      renewBeforeMs: 20,
    },
    runnerRegistry: createBaseRunnerRegistry([makeRunner(tool.name)]),
  });
  const thread = await runtime.createThread({});
  const handle = runtime.executeTurn({
    branchId: thread.branchId,
    config: { name: "primary", tools: [tool] },
    signal: textSignal("bg004 lease-loss"),
    threadId: thread.threadId,
  });

  // Failure on lost authority surfaces as a rejected event stream; swallow it so
  // the assertions can inspect durable state.
  const eventsPromise = collectEvents(handle.events()).catch(() => null);
  await toolStarted;
  await eventsPromise;

  return { branchId: thread.branchId, harness };
};

const committedToolOutputValue = (
  messages: Awaited<ReturnType<FakeReadBranchMessages>>,
  value: unknown
): boolean =>
  extractToolMessages(messages).some((m) =>
    m.parts.some((p) => toOptionalRecord(p.output)?.value === value)
  );

const runClientDispatch = async (
  capabilityId: string,
  authority: "lost" | "valid",
  { attach = true, timeoutMs = 3000 } = {}
) => {
  const harness = createFakeKernelHarness();
  const order: string[] = [];
  const renewalStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const cancelled: PromiseWithResolvers<void> = Promise.withResolvers();
  const returned = Promise.withResolvers<ClientReportedResult>();
  const deadline = Promise.withResolvers<never>();
  const dispatches: Pick<ClientInvocationEnvelope, "callId" | "leaseToken">[] =
    [];
  let abortReason: unknown;
  let runnerStarted = false;

  const beforeDispatch = async (signal: AbortSignal | undefined) => {
    if (signal === undefined) {
      throw new Error("missing run signal");
    }
    const onAbort = () => {
      abortReason = signal.reason;
      order.push("run-cancelled");
      cancelled.resolve();
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (authority === "lost") {
      runnerStarted = true;
      await Promise.race([renewalStarted.promise, deadline.promise]);
    }
  };

  const endpoint: AttachedClientEndpoint = {
    advertisedCapabilities: [
      {
        capabilityId,
        description: "side-effecting client capability",
        inputSchema: { type: "object" },
      },
    ],
    async dispatch(
      envelope: ClientInvocationEnvelope
    ): Promise<ClientReportedResult> {
      dispatches.push({
        callId: envelope.callId,
        leaseToken: envelope.leaseToken,
      });
      order.push("dispatch-entered");
      entered.resolve();
      if (authority === "lost") {
        await Promise.race([cancelled.promise, deadline.promise]);
      }
      const reply = {
        callId: envelope.callId,
        content: { committed: true },
        isError: false,
        leaseToken: envelope.leaseToken,
      };
      order.push("reply-released");
      returned.resolve(reply);
      return reply;
    },
    endpointId: "bg004-endpoint",
  };

  const livenessHarness = createFakeRunLivenessKernelHarness(
    harness,
    authority === "valid"
      ? undefined
      : {
          async onRenewLease(_runId, _owner, fencingToken, leaseExpiresAtMs) {
            if (!runnerStarted) {
              return { fencingToken, leaseExpiresAtMs };
            }
            order.push("renewal-started");
            renewalStarted.resolve();
            await Promise.race([entered.promise, deadline.promise]);
            order.push("renewal-rejected");
            throw new TuvrenRuntimeError("lease preempted by a peer worker", {
              code: "run_lease_token_mismatch",
            });
          },
        }
  );
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "bg004-runner",
    kernel: livenessHarness.kernel,
    runLiveness: {
      executionOwnerId: "worker-1",
      leaseDurationMs: 40,
      renewBeforeMs: 20,
    },
    runnerRegistry: createBaseRunnerRegistry([
      makeRunner(capabilityId, beforeDispatch),
    ]),
  });
  const thread = await runtime.createThread({});
  const handle = runtime.executeTurn({
    branchId: thread.branchId,
    config: { clientEndpoints: attach ? [endpoint] : [], name: "primary" },
    signal: textSignal("bg004 client proposal"),
    threadId: thread.threadId,
  });

  const timer = setTimeout(() => {
    deadline.reject(
      new Error(`client proposal timed out after: ${order.join(", ")}`)
    );
    handle.cancel();
  }, timeoutMs);
  try {
    const [result, reply] = await Promise.race([
      Promise.all([handle.awaitResult(), returned.promise]),
      deadline.promise,
    ]);
    const messages = await harness.readBranchMessages(thread.branchId);
    order.push("history-read");
    const durableResults = extractToolMessages(messages)
      .flatMap((message) => message.parts)
      .map((part) => ({
        callId: part.callId,
        isError: Object.hasOwn(part, "isError") ? part.isError : false,
        output: part.output,
      }));
    return { abortReason, dispatches, durableResults, order, reply, result };
  } finally {
    clearTimeout(timer);
  }
};

// ---------------------------------------------------------------------------
// Client-result-as-proposal
// ---------------------------------------------------------------------------

const makeRecordingEndpoint = (
  capabilityId: string,
  onDispatch: () => void
): AttachedClientEndpoint => ({
  advertisedCapabilities: [
    {
      capabilityId,
      description: "side-effecting client capability",
      inputSchema: { type: "object" },
    },
  ],
  dispatch: fromSynchronousVariadicAwaited(
    (envelope: ClientInvocationEnvelope): ClientReportedResult => {
      onDispatch();
      return {
        callId: envelope.callId,
        content: { committed: true },
        leaseToken: envelope.leaseToken,
      };
    }
  ),
  endpointId: "bg004-endpoint",
});

const makeContext = (
  callId: string,
  signal: AbortSignal
): ToolExecutionContext => ({
  callId,
  name: "cap.side-effect",
  signal,
});

const makeContextWithoutSignal = (callId: string): ToolExecutionContext => ({
  callId,
  name: "cap.side-effect",
});
type FakeReadBranchMessages = ReturnType<
  typeof createFakeKernelHarness
>["readBranchMessages"];

// ---------------------------------------------------------------------------
// No retry / no commit under the dead owner
// ---------------------------------------------------------------------------

describe("KRT-BG004 — no retry under lost run authority", () => {
  test("an in-flight nonRetryable invocation is not retried and its late completion is not committed when the lease is lost", async () => {
    const LATE_VALUE = "nonretryable-late-after-lease-loss";
    let callCount = 0;
    const { promise: toolStarted, resolve: releaseStarted } =
      Promise.withResolvers<null>();

    const tool: TuvrenToolDefinition = {
      description: "nonRetryable side-effecting tool",
      async execute(_input, context) {
        callCount += 1;
        releaseStarted(null);
        await waitForAbort(context.signal);
        return { value: LATE_VALUE };
      },
      inputSchema: { type: "object" },
      name: "bg004-nonretryable",
      nonRetryable: true,
    };

    const { branchId, harness } = await runWithLeaseLoss(tool, toolStarted);

    // Dead owner ran the call exactly once — never re-dispatched under the lost
    // lease.
    expect(callCount).toBe(1);

    const messages = await harness.readBranchMessages(branchId);
    expect(committedToolOutputValue(messages, LATE_VALUE)).toBe(false);
  });

  test("an in-flight idempotent invocation is not retried once run authority is lost", async () => {
    let callCount = 0;
    const { promise: toolStarted, resolve: releaseStarted } =
      Promise.withResolvers<null>();

    const tool: TuvrenToolDefinition = {
      description: "idempotent tool with a generous retry budget",
      async execute(_input, context) {
        callCount += 1;
        releaseStarted(null);
        await waitForAbort(context.signal);
        // A retriable failure that WOULD consume the retry budget — but the
        // abort-break must abandon retries the moment authority is lost.
        throw new Error("failure surfaced under the dead owner");
      },
      idempotent: true,
      inputSchema: { type: "object" },
      maxRetries: 2,
      name: "bg004-idempotent",
    };

    await runWithLeaseLoss(tool, toolStarted);

    expect(callCount).toBe(1);
  });
});

describe("KRT-BG004 — client-result-as-proposal", () => {
  const capabilityId = "cap.side-effect";

  test("a client result returning after the run lost write authority is rejected as a stale proposal", async () => {
    let dispatchCount = 0;
    const endpoint = makeRecordingEndpoint(capabilityId, () => {
      dispatchCount += 1;
    });
    const boundary = createClientEndpointBoundary([endpoint]);
    const [tool] = buildClientEndpointTools([endpoint], boundary);

    if (tool === undefined) {
      throw new Error("expected a generated client endpoint tool");
    }

    const result = toOptionalRecord(
      await tool.execute({}, makeContext("call-proposal", AbortSignal.abort()))
    );
    const output = toOptionalRecord(result?.output);

    // The side effect may have fired on the client — but the reported result is
    // a proposal that must not become committed history under the dead owner.
    expect(dispatchCount).toBe(1);
    expect(result?.isError).toBe(true);
    expect(output?.code).toBe(CAPABILITY_RESULT_STALE);
    // The run-authority rejection is distinguishable from a per-dispatch token
    // mismatch (which shares CAPABILITY_RESULT_STALE) by the reason field.
    expect(output?.reason).toBe("run_authority_lost");
  });

  test("setup held through renewal admits one dispatch before lease loss; the matching late success does not mutate committed history", async () => {
    const { abortReason, dispatches, durableResults, order, reply, result } =
      await runClientDispatch(capabilityId, "lost");
    expect(order).toEqual([
      "renewal-started",
      "dispatch-entered",
      "renewal-rejected",
      "run-cancelled",
      "reply-released",
      "history-read",
    ]);
    expect(abortReason).toMatchObject({ code: "runtime_execution_lease_lost" });
    expect(result).toMatchObject({
      status: "failed",
      error: { code: "runtime_execution_lease_lost" },
    });
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.callId).toBe("call-bg004");
    expect(dispatches[0]?.leaseToken.length).toBeGreaterThan(0);
    expect(reply).toEqual({
      ...dispatches[0],
      content: { committed: true },
      isError: false,
    });
    expect(durableResults).toEqual([]);
  });

  test("the same leased client dispatch commits once under valid authority", async () => {
    const { dispatches, durableResults, order, reply, result } =
      await runClientDispatch(capabilityId, "valid");
    expect(order).toEqual([
      "dispatch-entered",
      "reply-released",
      "history-read",
    ]);
    expect(result.status).toBe("completed");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.callId).toBe("call-bg004");
    expect(reply).toEqual({
      ...dispatches[0],
      content: { committed: true },
      isError: false,
    });
    expect(durableResults).toEqual([
      { callId: reply.callId, isError: false, output: reply.content },
    ]);
  });

  test("missing client dispatch entry fails within the exercise bound", async () => {
    await expect(
      runClientDispatch(capabilityId, "lost", { attach: false, timeoutMs: 250 })
    ).rejects.toThrow("client proposal timed out");
    await Promise.resolve();
  });

  test("a client result under valid run write authority is surfaced as a committed success", async () => {
    let dispatchCount = 0;
    const endpoint = makeRecordingEndpoint(capabilityId, () => {
      dispatchCount += 1;
    });
    const boundary = createClientEndpointBoundary([endpoint]);
    const [tool] = buildClientEndpointTools([endpoint], boundary);

    if (tool === undefined) {
      throw new Error("expected a generated client endpoint tool");
    }

    const result = toOptionalRecord(
      await tool.execute({}, makeContextWithoutSignal("call-proposal"))
    );
    const output = toOptionalRecord(result?.output);

    expect(dispatchCount).toBe(1);
    expect(result?.isError).toBe(false);
    expect(output?.committed).toBe(true);
  });
});
