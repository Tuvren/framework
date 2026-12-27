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

import { setImmediate, setTimeout as sleep } from "node:timers/promises";

import { TuvrenRuntimeError } from "@tuvren/core";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type {
  AgentConfig,
  OrchestrationHandle,
  OrchestrationResult,
} from "@tuvren/core/execution";
import type { RuntimeRunner } from "@tuvren/core/runner";
import {
  createOrchestrationRuntime,
  createRunnerRegistry,
  createTuvrenRuntime as createTuvrenRuntimeCore,
  DEFAULT_AGENT_SCHEMA,
} from "@tuvren/runtime";

import { createFrameworkAdapterOrchestrationLifecycle } from "./framework-adapter-orchestration-lifecycle.ts";
import {
  assistantText,
  assistantToolCalls,
  collectValues,
  createConformanceIdFactory,
  createConformanceKernelHarness,
  createStaticRunner,
  RUNNER_ID,
  textSignal,
} from "./framework-adapter-runtime.ts";
import type { AdapterProjection } from "./framework-adapter-runtime.ts";

export interface FrameworkAdapterOrchestrationDependencies {
  createObservedErrorEnvelope: (error: unknown) => Record<string, unknown>;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  readOperationScenario: (
    input: unknown,
    operation: string
  ) => Record<string, unknown>;
  readRecordString: (record: unknown, key: string) => string | undefined;
  readStringProperty: (
    record: Record<string, unknown>,
    property: string,
    path: string
  ) => string;
}

const readOrchestrationResultText = (
  result: OrchestrationResult
): string | undefined => {
  if (
    result.status !== "completed" ||
    result.finalAssistantMessage === undefined
  ) {
    return undefined;
  }

  const message = result.finalAssistantMessage;
  if (message.role !== "assistant") {
    return undefined;
  }

  const textPart = message.parts.find((part) => part.type === "text");
  return textPart?.type === "text" ? textPart.text : undefined;
};

const spawnWhenRunning = async (
  handle: Pick<OrchestrationHandle, "spawn" | "status">,
  input: {
    agent: string;
    signal: ReturnType<typeof textSignal>;
  },
  timeoutMs = 1000,
  start = Date.now()
): Promise<OrchestrationHandle> => {
  try {
    return handle.spawn(input);
  } catch (error: unknown) {
    const { phase } = handle.status();
    const shouldRetry =
      error instanceof TuvrenRuntimeError &&
      error.code === "orchestration_parent_inactive" &&
      phase === "running";

    if (!shouldRetry) {
      throw error;
    }

    // Only retry the brief "running but not ready yet" race; if the phase
    // has already moved away from running, retrying would turn a real
    // pause/completion into a false positive.
    if (Date.now() - start > timeoutMs) {
      throw error;
    }

    await sleep(5);
    return await spawnWhenRunning(handle, input, timeoutMs, start);
  }
};

export const createFrameworkAdapterOrchestration = (
  dependencies: FrameworkAdapterOrchestrationDependencies
): {
  runOrchestrationEventSurfaces: (input: unknown) => Promise<AdapterProjection>;
  runOrchestrationExecutionInheritance: (
    input: unknown
  ) => Promise<AdapterProjection>;
  runOrchestrationLaunchPreconditions: (
    input: unknown
  ) => Promise<AdapterProjection>;
  runOrchestrationLifecycleLocality: (
    input: unknown
  ) => Promise<AdapterProjection>;
  runOrchestrationNestedAttribution: (
    input: unknown
  ) => Promise<AdapterProjection>;
} => {
  const lifecycleScenarios = createFrameworkAdapterOrchestrationLifecycle({
    createObservedErrorEnvelope: (error) =>
      dependencies.createObservedErrorEnvelope(error),
    readOperationScenario: (input, operation) =>
      dependencies.readOperationScenario(input, operation),
    readStringProperty: (record, property, path) =>
      dependencies.readStringProperty(record, property, path),
  });

  const captureActionError = (
    action: () => unknown
  ): Record<string, unknown> | undefined => {
    try {
      action();
      return undefined;
    } catch (error: unknown) {
      return dependencies.createObservedErrorEnvelope(error);
    }
  };

  const captureAsyncActionError = async (
    action: () => Promise<unknown>
  ): Promise<Record<string, unknown> | undefined> => {
    try {
      await action();
      return undefined;
    } catch (error: unknown) {
      return dependencies.createObservedErrorEnvelope(error);
    }
  };

  const findThreadId = (events: readonly unknown[]): string | undefined => {
    for (const event of events) {
      const threadId = dependencies.readRecordString(event, "threadId");

      if (threadId !== undefined) {
        return threadId;
      }
    }

    return undefined;
  };

  const findDescendantThreadId = (
    events: readonly unknown[]
  ): string | undefined => {
    for (const event of events) {
      if (!(
        dependencies.isRecord(event) && dependencies.isRecord(event.source)
      )) {
        continue;
      }

      const threadId =
        typeof event.source.threadId === "string"
          ? event.source.threadId
          : undefined;

      if (threadId !== undefined) {
        return threadId;
      }
    }

    return undefined;
  };

  const runOrchestrationLaunchPreconditions = async (
    input: unknown
  ): Promise<AdapterProjection> => {
    const scenario = dependencies.readOperationScenario(
      input,
      "runtime.orchestration.launch-preconditions"
    );
    const parentText = dependencies.readStringProperty(
      scenario,
      "parentText",
      "runtime.orchestration.launch-preconditions.parentText"
    );
    const childText = dependencies.readStringProperty(
      scenario,
      "childText",
      "runtime.orchestration.launch-preconditions.childText"
    );
    const harness = createConformanceKernelHarness();
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            await sleep(5);
            return {
              messages: [assistantText(childText)],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await sleep(20);
          return {
            messages: [assistantText(parentText)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("launch"),
      threadId: thread.threadId,
    });
    const preStartSpawnError = captureActionError(() =>
      handle.spawn({
        agent: "worker",
        signal: textSignal("too-early"),
      })
    );
    const preStartAwaitResultError = await captureAsyncActionError(async () => {
      await handle.awaitResult();
    });
    const postAwaitSpawnError = captureActionError(() =>
      handle.spawn({
        agent: "worker",
        signal: textSignal("still-too-early"),
      })
    );
    const subtreeEventsPromise = collectValues(handle.allEvents());

    await sleep(0);

    const childHandle = await spawnWhenRunning(handle, {
      agent: "worker",
      signal: textSignal("child"),
    });
    const childEventsPromise = collectValues(childHandle.events());
    const childResult = await childHandle.awaitResult();
    const [subtreeEvents, childEvents] = await Promise.all([
      subtreeEventsPromise,
      childEventsPromise,
    ]);
    const childThreadId = findThreadId(childEvents);

    const launch = {
      childResult,
      childRunsOnOwnThread:
        childThreadId !== undefined && childThreadId !== thread.threadId,
      childThreadId,
      descendantThreadId: findDescendantThreadId(subtreeEvents),
      parentThreadId: thread.threadId,
      postAwaitSpawnError,
      preStartAwaitResultError,
      preStartSpawnError,
    };

    return {
      evidence: { orchestration: { launch } },
      result: { orchestration: { launch } },
    };
  };

  const readFirstUserText = (
    messages: readonly unknown[]
  ): string | undefined => {
    for (const message of messages) {
      if (
        !dependencies.isRecord(message) ||
        message.role !== "user" ||
        !Array.isArray(message.parts)
      ) {
        continue;
      }

      for (const part of message.parts) {
        if (
          dependencies.isRecord(part) &&
          part.type === "text" &&
          typeof part.text === "string"
        ) {
          return part.text;
        }
      }
    }

    return undefined;
  };

  const isHandoffControlPart = (part: unknown): boolean =>
    dependencies.isRecord(part) &&
    part.name === "handoff" &&
    (part.type === "tool_call" || part.type === "structured");

  const containsHandoffControlEntry = (
    messages: readonly unknown[]
  ): boolean => {
    for (const message of messages) {
      if (!(dependencies.isRecord(message) && Array.isArray(message.parts))) {
        continue;
      }

      for (const part of message.parts) {
        if (isHandoffControlPart(part)) {
          return true;
        }
      }
    }

    return false;
  };

  const messageTextIncludes = (
    messages: readonly unknown[],
    expectedText: string
  ): boolean => {
    for (const message of messages) {
      if (!(dependencies.isRecord(message) && Array.isArray(message.parts))) {
        continue;
      }

      for (const part of message.parts) {
        if (
          dependencies.isRecord(part) &&
          part.type === "text" &&
          part.text === expectedText
        ) {
          return true;
        }
      }
    }

    return false;
  };

  const runLastOutputOnlyDirectEvidence = async (): Promise<{
    firstUserText?: string;
    historyControlEntryAbsent: boolean;
    noSourceSignal: boolean;
  }> => {
    const harness = createConformanceKernelHarness();
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: harness.kernel,
      resolveAgentConfig(agentName) {
        return agentName === "reviewer" ? { name: "reviewer" } : undefined;
      },
      runnerRegistry: createRunnerRegistry([
        createStaticRunner((context) => {
          if (context.config.name === "primary") {
            return {
              messages: [assistantText("Passing this to reviewer.")],
              resolution: {
                contextPlan: context.handoff.createContextPlan({
                  mode: "last_output_only",
                  reason: "review_handoff",
                  targetAgent: "reviewer",
                }),
                targetAgent: "reviewer",
                type: "handoff",
              },
            };
          }

          return {
            messages: [assistantText("Reviewer done.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const thread = await framework.createThread({});
    const handle = framework.executeTurn({
      branchId: thread.branchId,
      config: { name: "primary" },
      signal: textSignal("handoff child"),
      threadId: thread.threadId,
    });

    await collectValues(handle.events());

    const messages = await harness.readBranchMessages(thread.branchId);
    return {
      firstUserText: readFirstUserText(messages),
      historyControlEntryAbsent: !containsHandoffControlEntry(messages),
      noSourceSignal: !messageTextIncludes(messages, "handoff child"),
    };
  };

  const findTextEvent = (
    events: readonly unknown[],
    text: string
  ): Record<string, unknown> | undefined => {
    for (const event of events) {
      if (
        dependencies.isRecord(event) &&
        event.type === "text.done" &&
        typeof event.text === "string" &&
        event.text === text
      ) {
        return event;
      }
    }

    return undefined;
  };

  const readSourceAgent = (event: unknown): string | undefined =>
    dependencies.isRecord(event) && dependencies.isRecord(event.source)
      ? dependencies.readRecordString(event.source, "agent")
      : undefined;

  const readFirstErrorEnvelope = (
    events: readonly unknown[]
  ): Record<string, unknown> | undefined => {
    for (const event of events) {
      if (dependencies.isRecord(event) && dependencies.isRecord(event.error)) {
        return event.error;
      }
    }

    return undefined;
  };

  const runInvalidHandoffCompositionError = async (): Promise<
    Record<string, unknown> | undefined
  > => {
    const harness = createConformanceKernelHarness();
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: harness.kernel,
      resolveAgentConfig(agentName) {
        return agentName === "reviewer" ? { name: "reviewer" } : undefined;
      },
      runnerRegistry: createRunnerRegistry([
        createStaticRunner((context) => ({
          messages: [
            assistantToolCalls([
              {
                callId: "call-search",
                input: { query: "invalid handoff composition" },
                name: "search",
              },
            ]),
          ],
          resolution: {
            contextPlan: context.handoff.createContextPlan({
              mode: "last_output_only",
              reason: "invalid_composition",
              targetAgent: "reviewer",
            }),
            targetAgent: "reviewer",
            type: "handoff",
          },
          toolExecutionMode: "parallel",
        })),
      ]),
    });
    const thread = await framework.createThread({});
    const handle = framework.executeTurn({
      branchId: thread.branchId,
      config: {
        name: "primary",
        tools: [
          {
            description: "Search docs",
            execute() {
              return { ok: true };
            },
            inputSchema: { type: "object" },
            name: "search",
          },
        ],
      },
      signal: textSignal("invalid handoff composition"),
      threadId: thread.threadId,
    });

    const events = await collectValues(handle.events());
    return readFirstErrorEnvelope(events);
  };

  const runOrchestrationHandoffAttribution = async (
    parentText: string,
    reviewerText: string
  ): Promise<AdapterProjection> => {
    const harness = createConformanceKernelHarness();
    const agents: Record<string, AgentConfig> = {
      primary: { name: "primary" },
      reviewer: { name: "reviewer" },
      worker: { name: "worker" },
    };
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: harness.kernel,
      resolveAgentConfig(agentName) {
        return agents[agentName];
      },
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            return {
              messages: [assistantText("Passing this to reviewer.")],
              resolution: {
                contextPlan: context.handoff.createContextPlan({
                  mode: "last_output_only",
                  reason: "review_handoff",
                  targetAgent: "reviewer",
                }),
                targetAgent: "reviewer",
                type: "handoff",
              },
            };
          }

          if (context.config.name === "reviewer") {
            return {
              messages: [assistantText(reviewerText)],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await sleep(20);
          return {
            messages: [assistantText(parentText)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents,
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });
    const rootEventsPromise = collectValues(handle.allEvents());

    await sleep(0);

    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("handoff child"),
    });
    const childEvents = await collectValues(childHandle.events());
    const childResult = await childHandle.awaitResult();
    const rootEvents = await rootEventsPromise;
    const lastOutputOnlyEvidence = await runLastOutputOnlyDirectEvidence();
    const childReviewerEvent = findTextEvent(childEvents, reviewerText);
    const rootReviewerEvent = rootEvents.find(
      (event) =>
        dependencies.isRecord(event) &&
        event.type === "text.done" &&
        event.text === reviewerText &&
        dependencies.isRecord(event.source) &&
        typeof event.source.workerId === "string"
    );

    const surfaces = {
      childResult,
      handoffDescendantAgentPreserved:
        readSourceAgent(childReviewerEvent) === "reviewer" &&
        readSourceAgent(rootReviewerEvent) === "reviewer",
      handoffHistoryControlEntryAbsent:
        lastOutputOnlyEvidence.historyControlEntryAbsent,
      handoffInvalidCompositionError: await runInvalidHandoffCompositionError(),
      handoffLastOutputOnlyNoSourceSignal:
        lastOutputOnlyEvidence.noSourceSignal,
      handoffLastOutputOnlyText: lastOutputOnlyEvidence.firstUserText,
      handoffRootSource: dependencies.isRecord(rootReviewerEvent)
        ? rootReviewerEvent.source
        : undefined,
    };

    return {
      evidence: { orchestration: { surfaces } },
      result: { orchestration: { surfaces } },
    };
  };

  const findTextEventWithWorker = (
    events: readonly unknown[],
    text: string
  ): Record<string, unknown> | undefined => {
    for (const event of events) {
      if (!(
        dependencies.isRecord(event) && dependencies.isRecord(event.source)
      )) {
        continue;
      }

      if (
        event.type === "text.done" &&
        typeof event.text === "string" &&
        event.text === text &&
        typeof event.source.workerId === "string"
      ) {
        return event;
      }
    }

    return undefined;
  };

  const containsWorkerResult = (messages: readonly unknown[]): boolean => {
    for (const message of messages) {
      if (
        !dependencies.isRecord(message) ||
        message.role !== "user" ||
        !Array.isArray(message.parts)
      ) {
        continue;
      }

      for (const part of message.parts) {
        if (
          dependencies.isRecord(part) &&
          part.type === "structured" &&
          part.name === "worker_result"
        ) {
          return true;
        }
      }
    }

    return false;
  };

  const runOrchestrationEventSurfaces = async (
    input: unknown
  ): Promise<AdapterProjection> => {
    const scenario = dependencies.readOperationScenario(
      input,
      "runtime.orchestration.event-surfaces"
    );
    const reviewerText =
      typeof scenario.reviewerText === "string"
        ? scenario.reviewerText
        : undefined;

    if (reviewerText !== undefined) {
      return await runOrchestrationHandoffAttribution(
        dependencies.readStringProperty(
          scenario,
          "parentText",
          "runtime.orchestration.event-surfaces.parentText"
        ),
        reviewerText
      );
    }

    const parentText = dependencies.readStringProperty(
      scenario,
      "parentText",
      "runtime.orchestration.event-surfaces.parentText"
    );
    const childText = dependencies.readStringProperty(
      scenario,
      "childText",
      "runtime.orchestration.event-surfaces.childText"
    );
    const harness = createConformanceKernelHarness();
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            await sleep(5);
            return {
              messages: [assistantText(childText)],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await sleep(20);
          return {
            messages: [assistantText(parentText)],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("root"),
      threadId: thread.threadId,
    });
    const parentEventsPromise = collectValues(handle.events());
    const subtreeEventsPromise = collectValues(handle.allEvents());

    await sleep(0);

    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("child"),
    });
    const childSubtreeEventsPromise = collectValues(childHandle.allEvents());
    const childResult: OrchestrationResult = await childHandle.awaitResult();
    const [parentEvents, subtreeEvents, childSubtreeEvents, parentMessages] =
      await Promise.all([
        parentEventsPromise,
        subtreeEventsPromise,
        childSubtreeEventsPromise,
        harness.readBranchMessages(thread.branchId),
      ]);
    const descendantEvent = findTextEventWithWorker(subtreeEvents, childText);

    const surfaces = {
      allEventsIncludeDescendants: descendantEvent !== undefined,
      childAllEventsRemainAvailable:
        findTextEvent(childSubtreeEvents, childText) !== undefined,
      childResultText: readOrchestrationResultText(childResult),
      descendantSource: descendantEvent?.source,
      descendantSourceAttributed:
        dependencies.readRecordString(descendantEvent?.source, "agent") !==
          undefined &&
        dependencies.readRecordString(descendantEvent?.source, "threadId") !==
          undefined &&
        dependencies.readRecordString(descendantEvent?.source, "workerId") !==
          undefined,
      eventsSelfOnly: !parentEvents.some(
        (event) =>
          dependencies.readRecordString(event, "type") === "text.done" &&
          dependencies.readRecordString(event, "text") === childText
      ),
      noCanonicalWorkerResultInjection: !containsWorkerResult(parentMessages),
    };

    return {
      evidence: { orchestration: { surfaces } },
      result: { orchestration: { surfaces } },
    };
  };

  const runOrchestrationExecutionInheritance = async (
    input: unknown
  ): Promise<AdapterProjection> => {
    const scenario = dependencies.readOperationScenario(
      input,
      "runtime.orchestration.execution-inheritance"
    );
    const childToolStatus = dependencies.readStringProperty(
      scenario,
      "childToolStatus",
      "runtime.orchestration.execution-inheritance.childToolStatus"
    );
    const defaultRunner = {
      async execute(context) {
        if (context.config.name === "worker") {
          return {
            messages: [assistantText("Default worker runner.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }

        await sleep(20);
        return {
          messages: [assistantText("Default parent runner.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "default",
    } satisfies RuntimeRunner;
    const specialRunner = {
      async execute(context) {
        if (context.config.name === "worker") {
          const toolMessages = context.messages.filter(
            (message) => message.role === "tool"
          );

          if (toolMessages.length === 0) {
            return {
              messages: [
                assistantToolCalls([
                  {
                    callId: "call-research",
                    input: { query: "inherit" },
                    name: "research",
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
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }

        await sleep(20);
        return {
          messages: [assistantText("Special parent runner.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      },
      id: "special",
    } satisfies RuntimeRunner;
    const harness = createConformanceKernelHarness();
    await harness.kernel.schema.register({
      ...structuredClone(DEFAULT_AGENT_SCHEMA),
      schemaId: "custom.agent.v1",
    });
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: "default",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([defaultRunner, specialRunner]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      runnerId: "special",
      schemaId: "custom.agent.v1",
      signal: textSignal("root"),
      threadId: thread.threadId,
      tools: [
        {
          description: "Inherited research tool",
          execute() {
            return { status: childToolStatus };
          },
          inputSchema: {
            properties: {
              query: { type: "string" },
            },
            required: ["query"],
            type: "object",
          },
          name: "research",
        },
      ],
    });

    const parentEventsPromise = collectValues(handle.events());

    const childHandle = await spawnWhenRunning(handle, {
      agent: "worker",
      signal: textSignal("child"),
    });
    const childEvents = await collectValues(childHandle.events());
    const childResult = await childHandle.awaitResult();

    await parentEventsPromise;

    const childThreadId = findThreadId(childEvents);
    const childThread =
      childThreadId === undefined
        ? null
        : await framework.getThread(childThreadId);

    const inheritance = {
      childResult,
      childThreadId,
      runnerIdInherited: childEvents.some(
        (event) =>
          dependencies.isRecord(event) &&
          dependencies.readRecordString(event, "type") === "tool.result" &&
          dependencies.isRecord(event.source) &&
          event.source.runner === "special"
      ),
      schemaInherited: childThread?.schemaId === "custom.agent.v1",
      toolsInherited: childEvents.some(
        (event) =>
          dependencies.isRecord(event) &&
          dependencies.readRecordString(event, "type") === "tool.result"
      ),
    };

    return {
      evidence: { orchestration: { inheritance } },
      result: { orchestration: { inheritance } },
    };
  };

  const runOrchestrationNestedAttribution = async (
    input: unknown
  ): Promise<AdapterProjection> => {
    const scenario = dependencies.readOperationScenario(
      input,
      "runtime.orchestration.nested-attribution"
    );
    const grandchildText = dependencies.readStringProperty(
      scenario,
      "grandchildText",
      "runtime.orchestration.nested-attribution.grandchildText"
    );
    const { observedEventTypes } = scenario;
    if (!Array.isArray(observedEventTypes)) {
      throw new TypeError("nested-attribution requires observedEventTypes");
    }
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<null>();
    const framework = createTuvrenRuntimeCore({
      createId: createConformanceIdFactory(),
      defaultRunnerId: RUNNER_ID,
      kernel: createConformanceKernelHarness().kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          const { name } = context.config;
          if (name === "worker-2") {
            entered.resolve(context.threadId);
            await release.promise;
          }
          return {
            messages: [
              assistantText(
                name === "worker-2" ? grandchildText : `${name} complete.`
              ),
            ],
            resolution: { reason: "done", type: "end_turn" },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
        "worker-2": { name: "worker-2" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("root"),
      threadId: thread.threadId,
    });
    let stage = "held";
    const observe = async (stream: AsyncIterable<TuvrenStreamEvent>) => {
      const events: TuvrenStreamEvent[] = [];
      for await (const event of stream) {
        if (stage === "released" && observedEventTypes.includes(event.type)) {
          events.push(event);
        }
      }
      return { closedAt: stage, events };
    };
    const rootStream = observe(handle.allEvents());
    const rootSelf = collectValues(handle.events());
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("child"),
    });
    const childStream = observe(childHandle.allEvents());
    const childSelf = collectValues(childHandle.events());
    const grandchildHandle = childHandle.spawn({
      agent: "worker-2",
      signal: textSignal("grandchild"),
    });
    const grandchildStream = observe(grandchildHandle.events());
    const [threadId] = await Promise.all([
      entered.promise,
      childSelf,
      rootSelf,
    ]);
    const childPhase = childHandle.status().phase;
    await setImmediate();
    stage = "released";
    release.resolve(null);
    const [root, child, grandchild, childResult, grandchildResult] =
      await Promise.all([
        rootStream,
        childStream,
        grandchildStream,
        childHandle.awaitResult(),
        grandchildHandle.awaitResult(),
      ]);
    const nested = {
      child,
      childGrandchildSource: findTextEvent(child.events, grandchildText)
        ?.source,
      childPhase,
      childResults: childResult.childResults,
      grandchildResult,
      root,
      rootGrandchildSource: findTextEvent(root.events, grandchildText)?.source,
      threadId,
      workerIds: Object.keys(childResult.childResults),
    };

    return {
      events: grandchild.events,
      evidence: {
        orchestration: {
          nested: { rootGrandchildSource: nested.rootGrandchildSource },
        },
      },
      result: { orchestration: { nested } },
    };
  };
  return {
    runOrchestrationEventSurfaces,
    runOrchestrationExecutionInheritance,
    runOrchestrationLaunchPreconditions,
    runOrchestrationLifecycleLocality:
      lifecycleScenarios.runOrchestrationLifecycleLocality,
    runOrchestrationNestedAttribution,
  };
};
