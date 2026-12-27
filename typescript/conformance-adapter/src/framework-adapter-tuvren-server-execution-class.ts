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
 * Conformance adapter operations for the Tuvren-server execution class
 * check set (KRT-AX006). Each operation returns structured evidence that
 * the shared certification harness asserts against the tuvren-server-execution-class
 * plan's checks.
 *
 * Adapter rules: no assertion logic, no pass/fail grading, no evidence
 * field names that imply semantic verdicts. Raw observational data only.
 */

import type {
  ClientInvocationEnvelope,
  ClientReportedResult,
} from "@tuvren/core/capabilities";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { AgentConfig, ExecutionHandle } from "@tuvren/core/execution";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";
import {
  createBindingResolver,
  createCapabilityPolicyEngine,
  createRunnerRegistry,
  createTuvrenRuntime as createTuvrenRuntimeCore,
} from "@tuvren/runtime";

import type { AdapterProjection } from "./framework-adapter-runtime.ts";
import {
  AGENT_NAME,
  assistantText,
  assistantToolCalls,
  collectValues,
  createConformanceIdFactory,
  createConformanceKernelHarness,
  createStaticRunner,
  RUNNER_ID,
  textSignal,
} from "./framework-adapter-runtime.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const makeSingleCallRunner = (toolName: string, input: unknown = {}) =>
  createStaticRunner(async (context) => {
    await Promise.resolve();
    if (!context.messages.some((m) => m.role === "tool")) {
      return {
        messages: [
          assistantToolCalls([{ callId: "ax-call-1", input, name: toolName }]),
        ],
        resolution: { type: "continue_iteration" as const },
        toolExecutionMode: "parallel" as const,
      };
    }
    return {
      messages: [assistantText("ax006 conformance done")],
      resolution: { reason: "done", type: "end_turn" as const },
    };
  });

const makeMultiCallRunner = (toolName: string, callCount: number) =>
  createStaticRunner(async (context) => {
    await Promise.resolve();
    const toolMessages = context.messages.filter((m) => m.role === "tool");
    if (toolMessages.length < callCount) {
      return {
        messages: [
          assistantToolCalls([
            {
              callId: `ax-call-${toolMessages.length}`,
              input: {},
              name: toolName,
            },
          ]),
        ],
        resolution: { type: "continue_iteration" as const },
        toolExecutionMode: "parallel" as const,
      };
    }
    return {
      messages: [assistantText("ax006 multi-call done")],
      resolution: { reason: "done", type: "end_turn" as const },
    };
  });

const runTurn = async (
  tool: TuvrenToolDefinition,
  config: Record<string, unknown> = {},
  callCount = 1
) => {
  const harness = createConformanceKernelHarness();
  const runner =
    callCount > 1
      ? makeMultiCallRunner(tool.name, callCount)
      : makeSingleCallRunner(tool.name);

  const runtime = createTuvrenRuntimeCore({
    createId: createConformanceIdFactory(),
    defaultRunnerId: RUNNER_ID,
    kernel: harness.kernel,
    runnerRegistry: createRunnerRegistry([runner]),
  });

  const thread = await runtime.createThread({});
  const handle = runtime.executeTurn({
    branchId: thread.branchId,
    config: { name: AGENT_NAME, tools: [tool], ...config },
    signal: textSignal("ax006 conformance"),
    threadId: thread.threadId,
  });

  const events = await collectValues(handle.events());
  return events;
};

const findEvent = (
  events: readonly unknown[],
  type: string
): Record<string, unknown> | undefined =>
  events.find(
    (event): event is Record<string, unknown> =>
      isRecord(event) && event.type === type
  );

const findAllEvents = (
  events: readonly unknown[],
  type: string
): Record<string, unknown>[] =>
  events.filter(
    (event): event is Record<string, unknown> =>
      isRecord(event) && event.type === type
  );

const admissionResult = ({
  type,
  callId,
  isError,
  output,
}: Extract<TuvrenStreamEvent, { type: "tool.result" }>) => ({
  type,
  callId,
  isError: isError ?? false,
  ...(isRecord(output) ? { code: output.code ?? null } : { output }),
});

const admissionEvents = (events: TuvrenStreamEvent[]) => {
  const projected: Record<string, unknown>[] = [];
  for (const event of events) {
    const { type } = event;
    if (type === "tool.audit") {
      const { attempt, callId, lifecycle } = event;
      if (lifecycle !== "input_validated" && lifecycle !== "output_validated") {
        projected.push({
          type,
          callId,
          lifecycle,
          ...(attempt === undefined ? {} : { attempt }),
        });
      }
    } else if (type === "tool.result") {
      projected.push(admissionResult(event));
    } else if (type === "approval.requested") {
      projected.push({
        type,
        calls: event.request.toolCalls.map(({ callId }) => callId),
      });
    } else if (type === "approval.resolved") {
      projected.push({
        type,
        calls: event.response.decisions.map(({ callId }) => callId),
      });
    }
  }
  return projected;
};

const admissionCalls = (step: unknown) => {
  if (Array.isArray(step)) {
    return step.map((name: unknown) => {
      if (typeof name === "string") {
        return { name, callId: name, input: {} };
      }
      throw new Error("expected a tool name");
    });
  }
  throw new Error("expected an admission batch");
};

const admissionRunner = (steps: unknown, mode: unknown) => {
  if (!Array.isArray(steps) || (mode !== "parallel" && mode !== "sequential")) {
    throw new Error("expected admission steps and execution mode");
  }
  const admissionSteps: readonly unknown[] = steps;
  const remaining = [...admissionSteps];
  return createStaticRunner((context) => {
    const step = remaining.shift();
    if (step === undefined) {
      return {
        messages: [assistantText("done")],
        resolution: { type: "end_turn", reason: "done" },
      };
    }
    if (step === "handoff") {
      return {
        messages: [assistantText("handoff")],
        resolution: {
          contextPlan: context.handoff.createContextPlan({
            targetAgent: "receiver",
            reason: "review",
          }),
          targetAgent: "receiver",
          type: "handoff",
        },
      };
    }
    const calls = admissionCalls(step);
    return {
      messages: [assistantToolCalls(calls)],
      resolution: { type: "continue_iteration" },
      toolExecutionMode: mode,
    };
  });
};

const runServerAdmission = async (
  input: Record<string, unknown>
): Promise<AdapterProjection> => {
  const attempts: string[] = [];
  let retryAttempts = 0;
  const config = (name: string, maxCalls: unknown): AgentConfig => {
    if (maxCalls !== undefined && typeof maxCalls !== "number") {
      throw new Error("expected numeric maxCalls");
    }
    return {
      name,
      ...(maxCalls === undefined
        ? {}
        : { serverExecution: { rateLimit: { maxCalls, windowMs: 60_000 } } }),
      capabilityPolicyEngine: createCapabilityPolicyEngine({
        deniedCapabilityIds: new Set(["denied"]),
        requireApprovalForRiskClass: "high",
      }),
      tools: ["a", "b", "c", "policy", "declared", "denied", "retry"].map(
        (tool): TuvrenToolDefinition => ({
          name: tool,
          description: tool,
          inputSchema: { type: "object" },
          approval: tool === "declared",
          riskClass: tool === "policy" ? "high" : "low",
          ...(tool === "retry" ? { idempotent: true, maxRetries: 1 } : {}),
          execute(_input, { callId }) {
            attempts.push(callId);
            if (tool === "retry") {
              retryAttempts += 1;
              if (retryAttempts === 1) {
                throw new Error("transient failure");
              }
            }
            return callId;
          },
        })
      ),
    };
  };
  const initiator = config("initiator", input.maxCalls);
  if (input.attachClient === true) {
    const reply = ({
      callId,
      leaseToken,
    }: ClientInvocationEnvelope): ClientReportedResult => {
      attempts.push(callId);
      return { callId, leaseToken, content: callId };
    };
    initiator.clientEndpoints = [
      {
        advertisedCapabilities: [
          {
            capabilityId: "client",
            description: "client",
            inputSchema: { type: "object" },
          },
        ],
        endpointId: "device",
        dispatch: Promise.try.bind<
          typeof Promise,
          [typeof reply],
          [ClientInvocationEnvelope],
          Promise<ClientReportedResult>
        >(Promise, reply),
      },
    ];
  }
  const runtime = createTuvrenRuntimeCore({
    createId: createConformanceIdFactory(),
    defaultRunnerId: RUNNER_ID,
    kernel: createConformanceKernelHarness().kernel,
    resolveAgentConfig: (name) => config(name, input.receiverMaxCalls),
    runnerRegistry: createRunnerRegistry([
      admissionRunner(input.steps, input.mode),
    ]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const events: Record<string, unknown>[] = [];
  const segment = async (handle: ExecutionHandle) => {
    events.push(...admissionEvents(await collectValues(handle.events())));
    const { activeAgent, phase } = handle.status();
    return { activeAgent, attempts: attempts.splice(0), phase };
  };
  const handle = runtime.executeTurn({
    branchId,
    threadId,
    config: initiator,
    signal: textSignal("server admission"),
  });
  const segments = [await segment(handle)];
  const { approval } = handle.status();
  if (approval !== undefined) {
    const resumed = handle.resolveApproval({
      decisions: approval.toolCalls.map(({ callId }) => ({
        callId,
        type: "approve",
      })),
    });
    segments.push(await segment(resumed));
  }
  return { events, result: { tuvrenServer: { segments } } };
};

// ---------------------------------------------------------------------------
// Operation: runtime.tuvren-server.lifecycle
//
// Exercises:
// - Input validation failure → tool.result isError true with error code
// - Output validation failure → tool.result isError true with result-validation code
// - Within-contract execution → tool.result isError false
// - Idempotent retry → tool executes multiple times before success
// - Non-idempotent no-retry → tool executes exactly once despite failure
// - Audit signal emission (input_validated lifecycle point)
// ---------------------------------------------------------------------------

export const runTuvrenServerLifecycle = async (
  input?: unknown
): Promise<AdapterProjection> => {
  if (
    isRecord(input) &&
    isRecord(input.checkInput) &&
    isRecord(input.checkInput.admission)
  ) {
    return await runServerAdmission(input.checkInput.admission);
  }
  return await runStandardServerLifecycleScenarios();
};

const runStandardServerLifecycleScenarios =
  async (): Promise<AdapterProjection> => {
    // --- 1. Input validation failure ---
    const INPUT_VALIDATION_TOOL = "ax006-input-validation";
    const strictTool: TuvrenToolDefinition = {
      description: "strict input schema",
      execute() {
        return { result: 1 };
      },
      inputSchema: {
        additionalProperties: false,
        properties: { value: { type: "number" } },
        required: ["value"],
        type: "object",
      },
      name: INPUT_VALIDATION_TOOL,
    };

    const invalidRunner = createStaticRunner(async (context) => {
      await Promise.resolve();
      if (!context.messages.some((m) => m.role === "tool")) {
        return {
          messages: [
            assistantToolCalls([
              {
                callId: "ax-call-1",
                input: { wrongField: "bad" },
                name: INPUT_VALIDATION_TOOL,
              },
            ]),
          ],
          resolution: { type: "continue_iteration" as const },
          toolExecutionMode: "parallel" as const,
        };
      }
      return {
        messages: [assistantText("done")],
        resolution: { reason: "done", type: "end_turn" as const },
      };
    });

    const inputValidationHarness = createConformanceKernelHarness();
    const inputValidationRuntime = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: inputValidationHarness.kernel,
      runnerRegistry: createRunnerRegistry([invalidRunner]),
    });
    const inputThread = await inputValidationRuntime.createThread({});
    const inputHandle = inputValidationRuntime.executeTurn({
      branchId: inputThread.branchId,
      config: { name: AGENT_NAME, tools: [strictTool] },
      signal: textSignal("input validation"),
      threadId: inputThread.threadId,
    });
    const inputEvents = await collectValues(inputHandle.events());
    const inputToolResult = findEvent(inputEvents, "tool.result") as
      | { isError?: boolean; output?: Record<string, unknown> }
      | undefined;
    const inputAuditEvent = findEvent(inputEvents, "tool.audit") as
      | { lifecycle?: string; validationPassed?: boolean }
      | undefined;

    // --- 2. Output validation failure ---
    const OUTPUT_VALIDATION_TOOL = "ax006-output-validation";
    const outputSchemaTool: TuvrenToolDefinition = {
      description: "output schema tool",
      execute() {
        return { wrongField: "bad" };
      },
      inputSchema: { type: "object" },
      name: OUTPUT_VALIDATION_TOOL,
      outputSchema: {
        additionalProperties: false,
        properties: { count: { type: "number" } },
        required: ["count"],
        type: "object",
      },
    };
    const outputEvents = await runTurn(outputSchemaTool);
    const outputToolResult = findEvent(outputEvents, "tool.result") as
      | { isError?: boolean; output?: Record<string, unknown> }
      | undefined;
    const outputAuditEvent = findAllEvents(outputEvents, "tool.audit").find(
      (e) => e.lifecycle === "output_validated"
    ) as { lifecycle?: string; validationPassed?: boolean } | undefined;

    // --- 3. Within-contract execution ---
    const WITHIN_CONTRACT_TOOL = "ax006-within-contract";
    let withinContractExecuted = false;
    const withinContractTool: TuvrenToolDefinition = {
      description: "within-contract tool",
      execute() {
        withinContractExecuted = true;
        return { result: "ok" };
      },
      inputSchema: { type: "object" },
      name: WITHIN_CONTRACT_TOOL,
    };
    const withinEvents = await runTurn(withinContractTool);
    const withinToolResult = findEvent(withinEvents, "tool.result") as
      | { isError?: boolean; output?: Record<string, unknown> }
      | undefined;

    // --- 4. Idempotent retry ---
    const RETRY_TOOL = "ax006-idempotent-retry";
    let retryCallCount = 0;
    const retryTool: TuvrenToolDefinition = {
      description: "idempotent tool",
      execute() {
        retryCallCount += 1;
        if (retryCallCount === 1) {
          throw new Error("transient failure");
        }
        return { result: "retried-ok" };
      },
      idempotent: true,
      inputSchema: { type: "object" },
      maxRetries: 1,
      name: RETRY_TOOL,
    };
    const retryEvents = await runTurn(retryTool);
    const retryToolResult = findEvent(retryEvents, "tool.result") as
      | { isError?: boolean; output?: Record<string, unknown> }
      | undefined;
    const retryAuditEvents = findAllEvents(retryEvents, "tool.audit").filter(
      (e) => e.lifecycle === "retry_attempt"
    );

    // --- 5. Non-idempotent no-retry ---
    const NO_RETRY_TOOL = "ax006-non-idempotent";
    let noRetryCallCount = 0;
    const noRetryTool: TuvrenToolDefinition = {
      description: "non-idempotent tool",
      execute() {
        noRetryCallCount += 1;
        throw new Error("failure");
      },
      inputSchema: { type: "object" },
      name: NO_RETRY_TOOL,
    };
    await runTurn(noRetryTool);

    // --- 6. Rate limit ---
    const RATE_LIMIT_TOOL = "ax006-rate-limit";
    const rateLimitTool: TuvrenToolDefinition = {
      description: "rate limited tool",
      execute() {
        return { ok: true };
      },
      inputSchema: { type: "object" },
      name: RATE_LIMIT_TOOL,
    };
    const rateLimitEvents = await runTurn(rateLimitTool, {
      serverExecution: { rateLimit: { maxCalls: 0, windowMs: 60_000 } },
    });
    const rateLimitToolResult = findEvent(rateLimitEvents, "tool.result") as
      | { isError?: boolean; output?: Record<string, unknown> }
      | undefined;
    const rateLimitAuditEvent = findAllEvents(
      rateLimitEvents,
      "tool.audit"
    ).find((e) => e.lifecycle === "rate_limited") as
      | { lifecycle?: string }
      | undefined;

    const evidence = {
      tuvrenServer: {
        idempotentRetry: {
          callCount: retryCallCount,
          firstRetryAttemptNumber: retryAuditEvents[0]?.attempt,
          resultIsError: retryToolResult?.isError,
          retryAuditCount: retryAuditEvents.length,
        },
        inputValidation: {
          auditLifecycle: inputAuditEvent?.lifecycle,
          auditValidationPassed: inputAuditEvent?.validationPassed,
          resultIsError: inputToolResult?.isError,
          resultOutputCode: inputToolResult?.output?.code,
        },
        nonIdempotentNoRetry: {
          callCount: noRetryCallCount,
        },
        outputValidation: {
          auditLifecycle: outputAuditEvent?.lifecycle,
          auditValidationPassed: outputAuditEvent?.validationPassed,
          resultIsError: outputToolResult?.isError,
          resultOutputCode: outputToolResult?.output?.code,
        },
        rateLimit: {
          auditLifecycle: rateLimitAuditEvent?.lifecycle,
          resultIsError: rateLimitToolResult?.isError,
          resultOutputCode: rateLimitToolResult?.output?.code,
        },
        withinContract: {
          resultIsError: withinToolResult?.isError,
          resultOutput: withinToolResult?.output,
          toolExecuted: withinContractExecuted,
        },
      },
    };

    return { evidence, result: evidence };
  };

// ---------------------------------------------------------------------------
// Operation: runtime.tuvren-server.binding-classification
//
// Exercises:
// - MCP binding → tuvren-server / mcp-server endpoint kind
// - Sandbox binding → tuvren-server / tuvren-sandbox endpoint kind
// - Full tuvren-server CapabilityObservation
// ---------------------------------------------------------------------------

export const runTuvrenServerBindingClassification =
  async (): Promise<AdapterProjection> => {
    const resolver = createBindingResolver();

    // MCP tool
    const mcpTool: TuvrenToolDefinition = {
      description: "mcp tool",
      execute() {
        return {};
      },
      inputSchema: { type: "object" },
      metadata: { mcp: { serverName: "ax006-server" } },
      name: "ax006-mcp-tool",
    };
    const mcpBinding = resolver.resolveFromToolDefinition(mcpTool);

    // Sandbox tool
    const sandboxTool: TuvrenToolDefinition = {
      description: "sandbox tool",
      execute() {
        return {};
      },
      inputSchema: { type: "object" },
      metadata: { sandbox: { endpointId: "ax006-sandbox" } },
      name: "ax006-sandbox-tool",
    };
    const sandboxBinding = resolver.resolveFromToolDefinition(sandboxTool);

    // MCP tool emits attribution in event stream — read production-emitted observation
    // from the real tool.result event so the AX005 check detects regressions in
    // capability-attribution.ts rather than asserting a hardcoded adapter constant.
    const mcpEvents = await runTurn(mcpTool);
    const mcpToolResult = findEvent(mcpEvents, "tool.result");
    const mcpAttribution = isRecord(mcpToolResult?.attribution)
      ? mcpToolResult.attribution
      : undefined;
    const productionObservation = isRecord(mcpAttribution?.observation)
      ? mcpAttribution.observation
      : undefined;

    const evidence = {
      tuvrenServer: {
        mcpBinding: {
          capabilityId: mcpBinding.capabilityId,
          endpointKind: mcpBinding.endpoint.kind,
          executionClass: mcpBinding.executionClass,
        },
        mcpToolResultAttribution: {
          executionClass: mcpAttribution?.executionClass,
        },
        observation: {
          canAudit: productionObservation?.canAudit,
          canCancel: productionObservation?.canCancel,
          canObserveIntermediate: productionObservation?.canObserveIntermediate,
          canPersistResult: productionObservation?.canPersistResult,
          canResume: productionObservation?.canResume,
          canRetry: productionObservation?.canRetry,
          executionClass: productionObservation?.executionClass,
        },
        sandboxBinding: {
          capabilityId: sandboxBinding.capabilityId,
          endpointKind: sandboxBinding.endpoint.kind,
          executionClass: sandboxBinding.executionClass,
        },
      },
    };

    return { evidence, result: evidence };
  };

// ---------------------------------------------------------------------------
// Operation: runtime.tuvren-server.cancellation
//
// Exercises:
// - A late completion after handle.cancel() does not appear in durable branch
//   messages — proving "late completion is ignored and cannot mutate invocation"
// ---------------------------------------------------------------------------

export const runTuvrenServerCancellation =
  async (): Promise<AdapterProjection> => {
    const LATE_VALUE = "ax006-late-should-not-appear";
    const TOOL_NAME = "ax006-cancellation-tool";
    const harness = createConformanceKernelHarness();

    const toolStartedBarrier = Promise.withResolvers<undefined>();
    const releaseToolLatch = (): void => {
      toolStartedBarrier.resolve();
    };
    let releaseTool: (() => void) | undefined;

    const runner = createStaticRunner(async (context) => {
      await Promise.resolve();
      if (!context.messages.some((m) => m.role === "tool")) {
        return {
          messages: [
            assistantToolCalls([
              { callId: "ax-cancel-1", input: {}, name: TOOL_NAME },
            ]),
          ],
          resolution: { type: "continue_iteration" as const },
          toolExecutionMode: "parallel" as const,
        };
      }
      return {
        messages: [assistantText("cancel done")],
        resolution: { reason: "done", type: "end_turn" as const },
      };
    });

    const runtime = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([runner]),
    });

    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: AGENT_NAME,
        tools: [
          {
            description: "cancellation tool",
            async execute() {
              releaseToolLatch();
              const toolReleaseBarrier = Promise.withResolvers<undefined>();
              releaseTool = () => {
                toolReleaseBarrier.resolve();
              };
              await toolReleaseBarrier.promise;
              return { value: LATE_VALUE };
            },
            inputSchema: { type: "object" },
            name: TOOL_NAME,
          },
        ],
      },
      signal: textSignal("ax006 cancellation"),
      threadId: thread.threadId,
    });

    const eventsPromise = (async () => {
      try {
        return {
          ok: true as const,
          value: await collectValues(handle.events()),
        };
      } catch {
        return { ok: false as const, value: [] };
      }
    })();

    await toolStartedBarrier.promise;
    handle.cancel();
    releaseTool?.();
    await eventsPromise;

    const messages = await harness.readBranchMessages(thread.branchId);
    const toolMessages = messages.filter(
      (message): message is Record<string, unknown> =>
        isRecord(message) && message.role === "tool"
    );
    const lateResultPresent = toolMessages.some((message) => {
      const { parts } = message;
      if (!Array.isArray(parts)) {
        return false;
      }
      return parts.some((part) => {
        if (!(isRecord(part) && isRecord(part.output))) {
          return false;
        }
        return part.output.value === LATE_VALUE;
      });
    });

    const evidence = {
      tuvrenServer: {
        cancellation: {
          lateValueFoundInDurableMessages: lateResultPresent,
        },
      },
    };

    return { evidence, result: evidence };
  };

// ---------------------------------------------------------------------------
// Operation: runtime.tuvren-server.tenant-isolation
//
// Exercises:
// - Two independent runtime instances with separate rate limits
// - Exhausting instance A does not affect instance B
// ---------------------------------------------------------------------------

export const runTuvrenServerTenantIsolation =
  async (): Promise<AdapterProjection> => {
    const TOOL_NAME = "ax006-isolation-tool";

    const runIsolatedTurn = async (maxCalls: number, callCount: number) => {
      const harness = createConformanceKernelHarness();
      const runner = createStaticRunner(async (context) => {
        await Promise.resolve();
        const toolMessages = context.messages.filter((m) => m.role === "tool");
        if (toolMessages.length < callCount) {
          return {
            messages: [
              assistantToolCalls([
                {
                  callId: `ax-iso-${toolMessages.length}`,
                  input: {},
                  name: TOOL_NAME,
                },
              ]),
            ],
            resolution: { type: "continue_iteration" as const },
            toolExecutionMode: "parallel" as const,
          };
        }
        return {
          messages: [assistantText("done")],
          resolution: { reason: "done", type: "end_turn" as const },
        };
      });

      const runtime = createTuvrenRuntimeCore({
        createId: createConformanceIdFactory(),
        defaultRunnerId: RUNNER_ID,
        kernel: harness.kernel,
        runnerRegistry: createRunnerRegistry([runner]),
      });
      const tool: TuvrenToolDefinition = {
        description: "isolation tool",
        execute() {
          return { ok: true };
        },
        inputSchema: { type: "object" },
        name: TOOL_NAME,
      };
      const thread = await runtime.createThread({});
      const handle = runtime.executeTurn({
        branchId: thread.branchId,
        config: {
          name: AGENT_NAME,
          serverExecution: { rateLimit: { maxCalls, windowMs: 60_000 } },
          tools: [tool],
        },
        signal: textSignal("isolation test"),
        threadId: thread.threadId,
      });
      return await collectValues(handle.events());
    };

    const eventsA = await runIsolatedTurn(1, 2);
    const toolResultsA = findAllEvents(eventsA, "tool.result");
    const limitedInA = toolResultsA.some(
      (r) =>
        r.isError === true &&
        isRecord(r.output) &&
        r.output.code === "tool_invocation_rate_limited"
    );
    const successInA = toolResultsA.some((r) => r.isError !== true);

    const eventsB = await runIsolatedTurn(5, 1);
    const toolResultsB = findAllEvents(eventsB, "tool.result");
    const limitedInB = toolResultsB.some(
      (r) =>
        r.isError === true &&
        isRecord(r.output) &&
        r.output.code === "tool_invocation_rate_limited"
    );
    const successInB = toolResultsB.some((r) => r.isError !== true);

    const evidence = {
      tuvrenServer: {
        tenantIsolation: {
          instanceAHadRateLimitedResult: limitedInA,
          instanceAHadSuccessResult: successInA,
          instanceBHadRateLimitedResult: limitedInB,
          instanceBHadSuccessResult: successInB,
        },
      },
    };

    return { evidence, result: evidence };
  };
