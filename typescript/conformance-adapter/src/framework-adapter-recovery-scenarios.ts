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

import { TuvrenRuntimeError } from "@tuvren/core";
import type { KernelRecord } from "@tuvren/core";
import type {
  AttachedClientEndpoint,
  ClientInvocationEnvelope,
  ClientReportedResult,
} from "@tuvren/core/capabilities";
import type { RuntimeRunner } from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";
import { encodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import {
  createRunnerRegistry,
  createTuvrenRuntime as createTuvrenRuntimeCore,
  DEFAULT_AGENT_SCHEMA,
} from "@tuvren/runtime";

import { createFrameworkAdapterRecoveryResult } from "./framework-adapter-recovery-result.ts";
import {
  assistantText,
  assistantToolCalls,
  collectValues,
  createConformanceIdFactory,
  createConformanceKernelHarness,
  createConformanceRunLivenessKernelHarness,
  RUNNER_ID,
  textSignal,
} from "./framework-adapter-runtime.ts";
import type { AdapterProjection } from "./framework-adapter-runtime.ts";

export interface FrameworkAdapterRecoveryScenarioDependencies {
  isRecord: (value: unknown) => value is Record<string, unknown>;
  readOperationScenario: (
    input: unknown,
    operation: string
  ) => Record<string, unknown>;
  readProperty: (
    record: Record<string, unknown>,
    property: string,
    path: string
  ) => unknown;
  readRecordProperty: (
    record: Record<string, unknown>,
    property: string,
    path: string
  ) => Record<string, unknown>;
  readRecordString: (value: unknown, key: string) => string | undefined;
  readStringProperty: (
    record: Record<string, unknown>,
    property: string,
    path: string
  ) => string;
}

interface InterruptedToolCallScenario {
  callId: string;
  name: string;
  nonRetryable: boolean;
  state: "completed" | "missing";
}

interface ObservedToolDispatch {
  callId: string;
  idempotencyKey: string | null;
}

type RunnerExecutionResult = Awaited<ReturnType<RuntimeRunner["execute"]>>;
type RunLivenessHarness = ReturnType<
  typeof createConformanceRunLivenessKernelHarness
>;

const fromSynchronousWithoutArguments = <Value>(
  operation: () => Value
): (() => Promise<Value>) =>
  Promise.try.bind<typeof Promise, [() => Value], [], Promise<Value>>(
    Promise,
    operation
  );

const createObservedToolDefinitions = (
  calls: readonly InterruptedToolCallScenario[],
  dispatches: ObservedToolDispatch[]
): TuvrenToolDefinition[] =>
  calls.map((call) => ({
    description: `Observe dispatch for ${call.name}`,
    execute(_input, context) {
      dispatches.push({
        callId: context.callId,
        idempotencyKey: context.idempotencyKey ?? null,
      });
      return { callId: context.callId };
    },
    inputSchema: { type: "object" },
    name: call.name,
    ...(call.nonRetryable ? { nonRetryable: true } : {}),
  }));

const stageRecoveredRecord = async (
  livenessHarness: RunLivenessHarness,
  runId: string,
  taskId: string,
  record: KernelRecord
): Promise<void> => {
  await livenessHarness.kernel.staging.stage(
    runId,
    encodeDeterministicKernelRecord(record),
    taskId,
    "message",
    "completed"
  );
};

const stageRecoveredMessage = async (
  livenessHarness: RunLivenessHarness,
  runId: string,
  taskId: string,
  text: string,
  role: "assistant" | "user" = "user"
): Promise<void> => {
  await stageRecoveredRecord(livenessHarness, runId, taskId, {
    parts: [{ text, type: "text" }],
    role,
  });
};

const stageRecoveredToolResults = async (
  livenessHarness: RunLivenessHarness,
  runId: string,
  calls: readonly InterruptedToolCallScenario[],
  index = 0
): Promise<void> => {
  const call = calls[index];
  if (call === undefined) {
    return;
  }
  if (call.state === "completed") {
    await stageRecoveredRecord(
      livenessHarness,
      runId,
      `interrupted_batch_result_${call.callId}`,
      {
        parts: [
          {
            callId: call.callId,
            name: call.name,
            output: { recovered: true },
            type: "tool_result",
          },
        ],
        role: "tool",
      }
    );
  }
  await stageRecoveredToolResults(livenessHarness, runId, calls, index + 1);
};

const stageRecoveredTurnLineage = async (
  livenessHarness: RunLivenessHarness,
  runId: string,
  taskId: string,
  turnId: string
): Promise<void> => {
  await livenessHarness.kernel.staging.stage(
    runId,
    encodeDeterministicKernelRecord({ activeTurnId: turnId }),
    taskId,
    "turn_lineage",
    "completed"
  );
};

const stageRecoveredRuntimeStatus = async (
  livenessHarness: RunLivenessHarness,
  runId: string,
  taskId: string,
  status: { activeAgent: string; state: "completed" | "running" }
): Promise<void> => {
  await livenessHarness.kernel.staging.stage(
    runId,
    encodeDeterministicKernelRecord(status),
    taskId,
    "runtime_status",
    "completed"
  );
};

// Keep elapsed-time expiry out of the memory-only fencing-token exercise.
const clientProposalClock = () => 1000;

const sortDispatches = (
  dispatches: readonly ObservedToolDispatch[]
): ObservedToolDispatch[] =>
  dispatches.toSorted((left, right) => left.callId.localeCompare(right.callId));

export const createFrameworkAdapterRecoveryScenarios = (
  dependencies: FrameworkAdapterRecoveryScenarioDependencies
): {
  runClientResultAsProposal: (input: unknown) => Promise<AdapterProjection>;
  runRecoverResult: (input: unknown) => Promise<AdapterProjection>;
  runRecoverStaleRun: (input: unknown) => Promise<AdapterProjection>;
} => {
  const runRecoverResult = createFrameworkAdapterRecoveryResult(dependencies);

  const readInterruptedToolCalls = (
    scenario: Record<string, unknown>
  ): InterruptedToolCallScenario[] => {
    const value = scenario.toolCalls;
    if (!Array.isArray(value)) {
      throw new TypeError(
        "runtime.recover-stale-run.toolCalls must be an array"
      );
    }

    return value.map((entry, index) => {
      if (!dependencies.isRecord(entry)) {
        throw new Error(
          `runtime.recover-stale-run.toolCalls.${index.toString()} must be an object`
        );
      }
      const path = `runtime.recover-stale-run.toolCalls.${index.toString()}`;
      const state = dependencies.readStringProperty(entry, "state", path);
      if (state !== "completed" && state !== "missing") {
        throw new Error(`${path}.state must be completed or missing`);
      }
      if (typeof entry.nonRetryable !== "boolean") {
        throw new TypeError(`${path}.nonRetryable must be a boolean`);
      }
      return {
        callId: dependencies.readStringProperty(entry, "callId", path),
        name: dependencies.readStringProperty(entry, "name", path),
        nonRetryable: entry.nonRetryable,
        state,
      };
    });
  };

  const readTurnId = (events: readonly unknown[]): string | undefined => {
    for (const event of events) {
      const turnId = dependencies.readRecordString(event, "turnId");
      if (turnId !== undefined) {
        return turnId;
      }
    }
    return undefined;
  };

  const observeOriginalToolDispatches = async (
    calls: readonly InterruptedToolCallScenario[],
    prompt: string,
    finalText: string
  ): Promise<{
    dispatches: ObservedToolDispatch[];
    turnId: string;
  }> => {
    const harness = createConformanceKernelHarness();
    const dispatches: ObservedToolDispatch[] = [];
    let runnerExecuteCalls = 0;
    const runner = {
      execute: fromSynchronousWithoutArguments((): RunnerExecutionResult => {
        runnerExecuteCalls += 1;
        if (runnerExecuteCalls === 1) {
          return {
            messages: [
              assistantToolCalls(
                calls.map((call) => ({
                  callId: call.callId,
                  input: {},
                  name: call.name,
                }))
              ),
            ],
            resolution: { type: "continue_iteration" },
            toolExecutionMode: "parallel",
          };
        }
        return {
          messages: [assistantText(finalText)],
          resolution: { reason: "done", type: "end_turn" },
        };
      }),
      id: RUNNER_ID,
    } satisfies RuntimeRunner;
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
        name: "primary",
        tools: createObservedToolDefinitions(calls, dispatches),
      },
      signal: textSignal(prompt),
      threadId: thread.threadId,
    });
    const events = await collectValues(handle.events());
    const turnId = readTurnId(events);

    if (turnId === undefined) {
      throw new Error("original tool dispatch emitted no turn identity");
    }

    return { dispatches, turnId };
  };

  const readMessagePartCallIds = (
    messages: readonly unknown[],
    partType: "tool_call" | "tool_result"
  ): string[] => {
    const callIds: string[] = [];
    for (const message of messages) {
      if (!(dependencies.isRecord(message) && Array.isArray(message.parts))) {
        continue;
      }
      for (const part of message.parts) {
        if (
          dependencies.isRecord(part) &&
          part.type === partType &&
          typeof part.callId === "string"
        ) {
          callIds.push(part.callId);
        }
      }
    }
    return callIds;
  };

  const runInterruptedToolBatchRecovery = async (
    scenario: Record<string, unknown>
  ): Promise<AdapterProjection> => {
    const prompt = dependencies.readStringProperty(
      scenario,
      "prompt",
      "runtime.recover-stale-run.prompt"
    );
    const finalText = dependencies.readStringProperty(
      scenario,
      "finalText",
      "runtime.recover-stale-run.finalText"
    );
    const calls = readInterruptedToolCalls(scenario);
    const originalAttempt = await observeOriginalToolDispatches(
      calls,
      prompt,
      finalText
    );
    const harness = createConformanceKernelHarness();
    const livenessHarness = createConformanceRunLivenessKernelHarness(harness);
    const resumedDispatches: ObservedToolDispatch[] = [];
    const runnerDispatchCountsAtExecute: number[] = [];
    const runner = {
      execute: fromSynchronousWithoutArguments((): RunnerExecutionResult => {
        runnerDispatchCountsAtExecute.push(resumedDispatches.length);
        return {
          messages: [assistantText(finalText)],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }),
      id: RUNNER_ID,
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: livenessHarness.kernel,
      resolveAgentConfig(agentName) {
        return agentName === "primary" ? { name: agentName } : undefined;
      },
      runLiveness: {
        executionOwnerId: "worker-1",
        leaseDurationMs: 50,
      },
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const staleTurn = await livenessHarness.kernel.turn.create(
      originalAttempt.turnId,
      thread.threadId,
      thread.branchId,
      null,
      thread.rootTurnNodeHash
    );
    const staleRunId = "run_interrupted_tool_batch";

    await livenessHarness.kernel.runLiveness.createLeasedRun({
      branchId: thread.branchId,
      executionOwnerId: "worker-stale",
      leaseExpiresAtMs: 1,
      runId: staleRunId,
      schemaId: DEFAULT_AGENT_SCHEMA.schemaId,
      startTurnNodeHash: thread.rootTurnNodeHash,
      steps: [
        {
          deterministic: false,
          id: "iterate",
          sideEffects: true,
        },
      ],
      turnId: staleTurn.turnId,
    });
    await livenessHarness.kernel.run.beginStep(staleRunId, "iterate");
    await stageRecoveredMessage(
      livenessHarness,
      staleRunId,
      "interrupted_batch_user_message",
      prompt
    );
    await stageRecoveredTurnLineage(
      livenessHarness,
      staleRunId,
      "interrupted_batch_turn_lineage",
      staleTurn.turnId
    );
    await stageRecoveredRecord(
      livenessHarness,
      staleRunId,
      "interrupted_batch_assistant_message",
      {
        parts: calls.map((call) => ({
          callId: call.callId,
          input: {},
          name: call.name,
          type: "tool_call",
        })),
        role: "assistant",
      }
    );

    await stageRecoveredToolResults(livenessHarness, staleRunId, calls);

    const durableBeforeRecovery = await harness.readRunningStagedMessages(
      thread.branchId
    );
    const durableToolCallIds = readMessagePartCallIds(
      durableBeforeRecovery,
      "tool_call"
    );
    const durableToolResultIds = new Set(
      readMessagePartCallIds(durableBeforeRecovery, "tool_result")
    );
    const durableMissingCallIds = durableToolCallIds
      .filter((callId) => !durableToolResultIds.has(callId))
      .toSorted();

    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools: createObservedToolDefinitions(calls, resumedDispatches),
      },
      signal: textSignal(prompt),
      threadId: thread.threadId,
    });
    const events = await collectValues(handle.events());
    const durableAfterRecovery = await harness.readBranchMessages(
      thread.branchId
    );
    const missingCallIdSet = new Set(durableMissingCallIds);
    const recoveryProjection = {
      dispatchedCallIds: resumedDispatches
        .map((dispatch) => dispatch.callId)
        .toSorted(),
      durableMissingCallIds,
      originalAttemptDispatches: sortDispatches(
        originalAttempt.dispatches.filter((dispatch) =>
          missingCallIdSet.has(dispatch.callId)
        )
      ),
      resumedDispatches: sortDispatches(resumedDispatches),
      runnerDispatchCountsAtExecute,
    };

    return {
      events,
      result: { recovery: recoveryProjection },
      state: {
        durableAfterRecovery,
        durableBeforeRecovery,
      },
    };
  };

  const hasTextMessage = (
    messages: readonly unknown[],
    role: "assistant" | "user",
    expectedText: string
  ): boolean => {
    if (expectedText.length === 0) {
      return false;
    }
    return messages.some((message) => {
      if (
        !dependencies.isRecord(message) ||
        message.role !== role ||
        !Array.isArray(message.parts)
      ) {
        return false;
      }
      return message.parts.some(
        (part) =>
          dependencies.isRecord(part) &&
          part.type === "text" &&
          typeof part.text === "string" &&
          part.text === expectedText
      );
    });
  };

  const countUserTextMessages = (
    messages: readonly unknown[],
    expectedText: string
  ): number => {
    let count = 0;
    for (const message of messages) {
      if (hasTextMessage([message], "user", expectedText)) {
        count += 1;
      }
    }
    return count;
  };

  const runRecoverStaleRun = async (
    input: unknown
  ): Promise<AdapterProjection> => {
    const scenario = dependencies.readOperationScenario(
      input,
      "runtime.recover-stale-run"
    );
    const recoveryCase = dependencies.readStringProperty(
      scenario,
      "recoveryCase",
      "runtime.recover-stale-run.recoveryCase"
    );
    if (recoveryCase === "interrupted_tool_batch") {
      return await runInterruptedToolBatchRecovery(scenario);
    }

    const prompt = dependencies.readStringProperty(
      scenario,
      "prompt",
      "runtime.recover-stale-run.prompt"
    );
    const recoveredAssistantText =
      typeof scenario.recoveredAssistantText === "string"
        ? scenario.recoveredAssistantText
        : undefined;
    const harness = createConformanceKernelHarness();
    const livenessHarness = createConformanceRunLivenessKernelHarness(harness);
    let executeCalls = 0;

    const runner = {
      execute: fromSynchronousWithoutArguments((): RunnerExecutionResult => {
        executeCalls += 1;
        return {
          messages: [
            assistantText(
              dependencies.readStringProperty(
                scenario,
                "finalText",
                "runtime.recover-stale-run.finalText"
              )
            ),
          ],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }),
      id: RUNNER_ID,
    } satisfies RuntimeRunner;
    const runtime = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: livenessHarness.kernel,
      resolveAgentConfig(agentName) {
        return agentName === "primary" || agentName === "reviewer"
          ? { name: agentName }
          : undefined;
      },
      runLiveness: {
        executionOwnerId: "worker-1",
        leaseDurationMs: 50,
      },
      runnerRegistry: createRunnerRegistry([runner]),
    });
    const thread = await runtime.createThread({});
    const staleTurn = await livenessHarness.kernel.turn.create(
      `turn_${recoveryCase}`,
      thread.threadId,
      thread.branchId,
      null,
      thread.rootTurnNodeHash
    );
    const staleRunId = `run_${recoveryCase}`;
    const staleStepId = dependencies.readStringProperty(
      scenario,
      "staleStepId",
      "runtime.recover-stale-run.staleStepId"
    );
    const staleStepSideEffects = !(
      staleStepId === "handoff_context" ||
      staleStepId === "finalize_turn_status"
    );

    await livenessHarness.kernel.runLiveness.createLeasedRun({
      branchId: thread.branchId,
      executionOwnerId: "worker-stale",
      leaseExpiresAtMs: 1,
      runId: staleRunId,
      schemaId: DEFAULT_AGENT_SCHEMA.schemaId,
      startTurnNodeHash: thread.rootTurnNodeHash,
      steps: [
        {
          deterministic: false,
          id: staleStepId,
          sideEffects: staleStepSideEffects,
        },
      ],
      turnId: staleTurn.turnId,
    });
    await stageRecoveredMessage(
      livenessHarness,
      staleRunId,
      `${recoveryCase}_user_message`,
      prompt
    );
    await stageRecoveredTurnLineage(
      livenessHarness,
      staleRunId,
      `${recoveryCase}_turn_lineage`,
      staleTurn.turnId
    );

    switch (recoveryCase) {
      case "same_signal_iterate": {
        await stageRecoveredMessage(
          livenessHarness,
          staleRunId,
          `${recoveryCase}_assistant_message`,
          recoveredAssistantText ??
            dependencies.readStringProperty(
              scenario,
              "recoveredAssistantText",
              "runtime.recover-stale-run.recoveredAssistantText"
            ),
          "assistant"
        );
        break;
      }
      case "signal_mismatch": {
        break;
      }
      case "handoff_context": {
        await stageRecoveredRuntimeStatus(
          livenessHarness,
          staleRunId,
          `${recoveryCase}_runtime_status`,
          { activeAgent: "reviewer", state: "running" }
        );
        break;
      }
      case "finalize_turn_status": {
        await stageRecoveredRuntimeStatus(
          livenessHarness,
          staleRunId,
          `${recoveryCase}_runtime_status`,
          { activeAgent: "primary", state: "completed" }
        );
        break;
      }
      default: {
        throw new Error(
          `runtime.recover-stale-run declared unsupported recoveryCase ${recoveryCase}`
        );
      }
    }

    const signalText =
      recoveryCase === "signal_mismatch"
        ? dependencies.readStringProperty(
            scenario,
            "freshPrompt",
            "runtime.recover-stale-run.freshPrompt"
          )
        : prompt;
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { name: "primary" },
      signal: textSignal(signalText),
      threadId: thread.threadId,
    });
    const events = await collectValues(handle.events());
    const branchMessages = await harness.readBranchMessages(thread.branchId);
    const branchRuns = await harness.readBranchRuns(thread.branchId);
    const branchRuntimeStatus = await harness.readBranchRuntimeStatus(
      thread.branchId
    );
    const observedTurnId = readTurnId(events);

    const recoveryProjection = {
      activeAgent: handle.status().activeAgent,
      branchRuntimePhase: dependencies.readRecordString(
        branchRuntimeStatus,
        "state"
      ),
      branchStatusActiveAgent: dependencies.readRecordString(
        branchRuntimeStatus,
        "activeAgent"
      ),
      freshUserMessageCount: countUserTextMessages(branchMessages, signalText),
      originalUserMessageCount: countUserTextMessages(branchMessages, prompt),
      phase: handle.status().phase,
      preemptCalls: livenessHarness.getPreemptCalls(),
      recoveredAssistantVisible: hasTextMessage(
        branchMessages,
        "assistant",
        recoveredAssistantText ?? ""
      ),
      runnerExecuteCalls: executeCalls,
      sameTurn: observedTurnId === staleTurn.turnId,
      staleRunStatus:
        branchRuns.find((run) => run.runId === staleRunId)?.status ?? null,
    };

    return {
      evidence: {
        recovery: recoveryProjection,
      },
      result: {
        recovery: recoveryProjection,
      },
    };
  };

  const readDurableToolResults = (message: unknown): unknown[] => {
    if (
      !dependencies.isRecord(message) ||
      message.role !== "tool" ||
      !Array.isArray(message.parts)
    ) {
      return [];
    }
    return message.parts.flatMap((part: unknown) => {
      if (!dependencies.isRecord(part) || part.type !== "tool_result") {
        return [];
      }
      return [
        {
          callId: part.callId,
          isError: Object.hasOwn(part, "isError") ? part.isError : false,
          output: part.output,
        },
      ];
    });
  };

  const runClientResultAsProposal = async (
    input: unknown
  ): Promise<AdapterProjection> => {
    const scenario = dependencies.readOperationScenario(
      input,
      "runtime.client-result-as-proposal"
    );
    const capabilityId = dependencies.readStringProperty(
      scenario,
      "capabilityId",
      "runtime.client-result-as-proposal.capabilityId"
    );
    const callId = dependencies.readStringProperty(
      scenario,
      "callId",
      "runtime.client-result-as-proposal.callId"
    );
    const prompt = dependencies.readStringProperty(
      scenario,
      "prompt",
      "runtime.client-result-as-proposal.prompt"
    );
    const renewal = dependencies.readStringProperty(
      scenario,
      "renewal",
      "runtime.client-result-as-proposal.renewal"
    );
    if (renewal !== "allow" && renewal !== "reject") {
      throw new TypeError(
        "expected a client proposal renewal of allow or reject"
      );
    }

    const harness = createConformanceKernelHarness({
      now: clientProposalClock,
    });
    const order: string[] = [];
    const renewalStarted: PromiseWithResolvers<void> = Promise.withResolvers();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const cancelled: PromiseWithResolvers<void> = Promise.withResolvers();
    const returned = Promise.withResolvers<ClientReportedResult>();
    const deadline = Promise.withResolvers<never>();
    const dispatches: Pick<
      ClientInvocationEnvelope,
      "callId" | "leaseToken"
    >[] = [];
    let abortCode: string | null = null;

    let runnerStarted = false;
    const livenessHarness = createConformanceRunLivenessKernelHarness(
      harness,
      renewal === "allow"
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
        if (renewal === "reject") {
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
      endpointId: "conformance-client-endpoint",
    };

    const runner: RuntimeRunner = {
      async execute(context) {
        if (!context.messages.some((message) => message.role === "tool")) {
          const { signal } = context;
          if (signal === undefined) {
            throw new Error("missing run signal");
          }
          const onAbort = () => {
            abortCode =
              dependencies.readRecordString(signal.reason, "code") ?? null;
            order.push("run-cancelled");
            cancelled.resolve();
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
          if (renewal === "reject") {
            runnerStarted = true;
            await Promise.race([renewalStarted.promise, deadline.promise]);
          }
          return {
            messages: [
              assistantToolCalls([{ callId, input: {}, name: capabilityId }]),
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
      id: RUNNER_ID,
    };

    const runtime = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: livenessHarness.kernel,
      now: clientProposalClock,
      resolveAgentConfig(agentName) {
        return agentName === "primary" ? { name: agentName } : undefined;
      },
      runLiveness: {
        executionOwnerId: "worker-1",
        leaseDurationMs: 40,
        renewBeforeMs: 20,
      },
      runnerRegistry: createRunnerRegistry([runner]),
    });

    const thread = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId: thread.branchId,
      config: { clientEndpoints: [endpoint], name: "primary" },
      signal: textSignal(prompt),
      threadId: thread.threadId,
    });
    const timer = setTimeout(() => {
      deadline.reject(
        new Error(`client proposal timed out after: ${order.join(", ")}`)
      );
      handle.cancel();
    }, 3000);
    try {
      const [result, reply] = await Promise.race([
        Promise.all([handle.awaitResult(), returned.promise]),
        deadline.promise,
      ]);
      const messages = await harness.readBranchMessages(thread.branchId);
      order.push("history-read");
      const proposal = {
        abortCode,
        clientDispatchCount: dispatches.length,
        dispatches,
        durableResults: messages.flatMap(readDurableToolResults),
        order,
        reply,
        status: result.status,
      };
      return { result: { proposal } };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    runClientResultAsProposal,
    runRecoverResult,
    runRecoverStaleRun,
  };
};
