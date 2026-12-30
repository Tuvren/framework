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

import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { isHashString } from "@tuvren/core";
import type { HashString as CoreHashString } from "@tuvren/core";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { ContextManifest, InputSignal } from "@tuvren/core/execution";
import type { ToolCallPart, TuvrenMessage } from "@tuvren/core/messages";
import type { TuvrenModelResponse } from "@tuvren/core/provider";
import type {
  RunnerExecutionContext,
  RunnerExecutionResult,
  RuntimeRunner,
} from "@tuvren/core/runner";
import type { ToolRegistry, TuvrenToolDefinition } from "@tuvren/core/tools";
import { decodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import type {
  RunRecord,
  RuntimeKernel,
  RuntimeKernelRunLiveness,
  TurnTreeManifest,
} from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";
import type { TuvrenProvider } from "@tuvren/provider-api";
import {
  createRunnerRegistry,
  createTuvrenRuntime as createTuvrenRuntimeCore,
} from "@tuvren/runtime";

import { decodeStoredRun } from "../../kernel/runtime/src/lib/runtime-kernel-storage.ts";
import { createReActRunner } from "../../runners/react/src/index.ts";

export interface AdapterProjection {
  events?: readonly unknown[];
  evidence?: Record<string, unknown>;
  result?: unknown;
  state?: Record<string, unknown>;
}

export interface ConformanceKernelHarness {
  kernel: RuntimeKernel & RuntimeKernelRunLiveness;
  readBranchManifest: (branchId: string) => Promise<TurnTreeManifest>;
  readBranchMessages: (branchId: string) => Promise<unknown[]>;
  readBranchRuns: (branchId: string) => Promise<RunRecord[]>;
  readBranchRuntimeStatus: (branchId: string) => Promise<unknown>;
  readRunningStagedMessages: (branchId: string) => Promise<unknown[]>;
  readTurnNodeManifest: (
    turnNodeHash: CoreHashString
  ) => Promise<TurnTreeManifest>;
  readTurnNodeMessages: (turnNodeHash: CoreHashString) => Promise<unknown[]>;
}

export interface ConformanceRunLivenessKernelHarness {
  getPreemptCalls: () => number;
  getRenewLeaseCalls: () => number;
  kernel: RuntimeKernel & RuntimeKernelRunLiveness;
  leasedRuns: Map<string, RunRecord>;
}

export interface ScenarioToolCall {
  readonly callId: string;
  readonly input: unknown;
  readonly name: string;
  readonly output?: unknown;
  readonly requiresApproval?: boolean;
  readonly throwMessage?: string;
}

export const RUNNER_ID = "typescript-conformance-runner";
export const AGENT_NAME = "typescript-conformance-agent";

const readStoredRecords = async (
  kernel: RuntimeKernel,
  hashes: readonly unknown[]
): Promise<unknown[]> => {
  const records: unknown[] = [];
  const readAt = async (index: number): Promise<void> => {
    if (index >= hashes.length) {
      return;
    }

    const hash = hashes[index];

    if (isHashString(hash)) {
      const payload = await kernel.store.get(hash);

      if (payload !== null) {
        records.push(decodeDeterministicKernelRecord(payload));
      }
    }

    await readAt(index + 1);
  };

  await readAt(0);
  return records;
};

const readMessagesFromManifest = async (
  kernel: RuntimeKernel,
  manifest: TurnTreeManifest
): Promise<unknown[]> => {
  const hashes = manifest.messages;
  return Array.isArray(hashes) ? await readStoredRecords(kernel, hashes) : [];
};

export const createConformanceKernelHarness = (options?: {
  now?: () => number;
}): ConformanceKernelHarness => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
    now: options?.now,
  });
  const kernel = createRuntimeKernel({
    backend,
    now: options?.now,
  });

  return {
    kernel,
    async readBranchManifest(branchId) {
      const branch = await kernel.branch.get(branchId);

      if (branch === null) {
        throw new Error(`branch "${branchId}" not found`);
      }

      const turnNode = await kernel.node.get(branch.headTurnNodeHash);

      if (turnNode === null) {
        throw new Error(
          `branch "${branchId}" head turn node ${branch.headTurnNodeHash} not found`
        );
      }

      return await kernel.tree.manifest(turnNode.turnTreeHash);
    },
    async readBranchMessages(branchId) {
      const manifest = await this.readBranchManifest(branchId);
      return await readMessagesFromManifest(kernel, manifest);
    },
    async readBranchRuns(branchId) {
      return await backend.transact(async (tx) => {
        const storedRuns = await tx.runs.listByBranch(branchId);
        return storedRuns.map((storedRun) => decodeStoredRun(storedRun));
      });
    },
    async readBranchRuntimeStatus(branchId) {
      const manifest = await this.readBranchManifest(branchId);
      const runtimeStatusHash = manifest["runtime.status"];

      if (!isHashString(runtimeStatusHash)) {
        return null;
      }

      const payload = await kernel.store.get(runtimeStatusHash);
      return payload === null ? null : decodeDeterministicKernelRecord(payload);
    },
    async readRunningStagedMessages(branchId) {
      const runs = await this.readBranchRuns(branchId);
      const runningRun = runs.find((run) => run.status === "running");

      if (runningRun === undefined) {
        return [];
      }

      const stagedResults = await kernel.staging.current(runningRun.runId);
      const messageHashes = stagedResults
        .filter((stagedResult) => stagedResult.objectType === "message")
        .map((stagedResult) => stagedResult.objectHash);
      return await readStoredRecords(kernel, messageHashes);
    },
    async readTurnNodeManifest(turnNodeHash) {
      const turnNode = await kernel.node.get(turnNodeHash);

      if (turnNode === null) {
        throw new Error(`turn node ${turnNodeHash} not found`);
      }

      return await kernel.tree.manifest(turnNode.turnTreeHash);
    },
    async readTurnNodeMessages(turnNodeHash) {
      const manifest = await this.readTurnNodeManifest(turnNodeHash);
      return await readMessagesFromManifest(kernel, manifest);
    },
  };
};

export const createConformanceRunLivenessKernelHarness = (
  harness: ConformanceKernelHarness,
  options?: {
    onRenewLease?: (
      runId: string,
      executionOwnerId: string,
      fencingToken: string,
      nextLeaseExpiresAtMs: number
    ) => Promise<{ fencingToken: string; leaseExpiresAtMs: number }>;
  }
): ConformanceRunLivenessKernelHarness => {
  const leasedRuns = new Map<string, RunRecord>();
  let preemptCalls = 0;
  let renewLeaseCalls = 0;
  const baseKernel = harness.kernel;

  return {
    getPreemptCalls() {
      return preemptCalls;
    },
    getRenewLeaseCalls() {
      return renewLeaseCalls;
    },
    kernel: {
      ...baseKernel,
      run: {
        ...baseKernel.run,
        async complete(runId, status, eventHash) {
          const completion = await baseKernel.run.complete(
            runId,
            status,
            eventHash
          );
          leasedRuns.delete(runId);
          return completion;
        },
      },
      runLiveness: {
        ...baseKernel.runLiveness,
        async createLeasedRun(input) {
          const run = await baseKernel.runLiveness.createLeasedRun(input);
          leasedRuns.set(run.runId, run);
          return run;
        },
        async preemptExpired(runId, preemptingOwnerId, nowMs, reason) {
          preemptCalls += 1;
          const recovery = await baseKernel.runLiveness.preemptExpired(
            runId,
            preemptingOwnerId,
            nowMs,
            reason
          );
          leasedRuns.delete(runId);
          return recovery;
        },
        async renewLease(
          runId,
          executionOwnerId,
          fencingToken,
          nextLeaseExpiresAtMs
        ) {
          renewLeaseCalls += 1;
          if (options?.onRenewLease !== undefined) {
            // A scenario can drive loss of execution authority (peer preemption
            // by another worker) by throwing here; the lease loop then aborts the
            // run handle, exercising the side-effect-once authority gates.
            return await options.onRenewLease(
              runId,
              executionOwnerId,
              fencingToken,
              nextLeaseExpiresAtMs
            );
          }
          const renewal = await baseKernel.runLiveness.renewLease(
            runId,
            executionOwnerId,
            fencingToken,
            nextLeaseExpiresAtMs
          );
          const leasedRun = leasedRuns.get(runId);

          if (leasedRun !== undefined) {
            leasedRuns.set(runId, {
              ...leasedRun,
              executionOwnerId,
              fencingToken: renewal.fencingToken,
              leaseExpiresAtMs: renewal.leaseExpiresAtMs,
            });
          }

          return renewal;
        },
      },
    },
    leasedRuns,
  };
};

export const createConformanceIdFactory = (): (() => string) => {
  let nextId = 1;

  // Compatibility evidence is checked in, so conformance-only runtime IDs stay
  // deterministic while the production runtime keeps its random default IDs.
  return () => {
    const id = `conformance-id-${nextId}`;
    nextId += 1;
    return id;
  };
};

export const createScenarioProvider = (
  responses: readonly TuvrenModelResponse[],
  onGenerate: () => void
): TuvrenProvider => {
  let responseIndex = 0;
  const generate = Promise.try.bind<
    typeof Promise,
    [() => TuvrenModelResponse],
    [],
    Promise<TuvrenModelResponse>
  >(Promise, () => {
    onGenerate();

    const response = responses[responseIndex] ?? responses.at(-1);

    if (response === undefined) {
      throw new Error("runner scenario must provide at least one response");
    }

    responseIndex += 1;
    return structuredClone(response);
  });

  return {
    generate,
    id: "provider",
    async *stream() {
      await Promise.resolve();
      yield* [];
    },
  };
};

export const createRuntimeWithReactRunner = (): ReturnType<
  typeof createTuvrenRuntimeCore
> => {
  const reactRunner = createReActRunner({
    providerCallMode: "generate",
  }).create();

  return createTuvrenRuntimeCore({
    createId: createConformanceIdFactory(),
    defaultRunnerId: reactRunner.id,
    kernel: createConformanceKernelHarness().kernel,
    runnerRegistry: createRunnerRegistry([reactRunner]),
  });
};

export const createStaticRunner = (
  execute: (
    context: RunnerExecutionContext
  ) => RunnerExecutionResult | Promise<RunnerExecutionResult>
): RuntimeRunner => ({
  async execute(context) {
    return await execute(context);
  },
  id: RUNNER_ID,
});

const createContextManifest = (): ContextManifest => ({
  byRole: {
    assistant: 0,
    system: 0,
    tool: 0,
    user: 1,
  },
  extensions: {},
  lastAssistantMessageIndex: -1,
  lastUserMessageIndex: 0,
  messageCount: 1,
  tokenEstimate: 0,
  toolCalls: {
    byName: {},
    total: 0,
  },
  toolResults: {
    byName: {},
    total: 0,
  },
  turnBoundaries: [0],
});

export const createClock = (): (() => number) => {
  let now = 1;
  return () => {
    const currentTime = now;
    now += 1;
    return currentTime;
  };
};

const createToolRegistry = (
  tools: readonly TuvrenToolDefinition[]
): ToolRegistry => {
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

  return {
    get(name: string) {
      return toolsByName.get(name);
    },
    has(name: string) {
      return toolsByName.has(name);
    },
    list() {
      return [...toolsByName.values()];
    },
    register(tool: TuvrenToolDefinition) {
      toolsByName.set(tool.name, tool);
    },
    toDefinitions() {
      return [...toolsByName.values()].map((tool) => ({
        description: tool.description,
        inputSchema: { type: "object" },
        name: tool.name,
      }));
    },
  };
};

export const createRunnerExecutionContext = (input?: {
  config?: RunnerExecutionContext["config"];
  emittedEvents?: TuvrenStreamEvent[];
  manifest?: ContextManifest;
  messages?: readonly TuvrenMessage[];
  signal?: AbortSignal;
  toolDefinitions?: TuvrenToolDefinition[];
}): RunnerExecutionContext => {
  const emittedEvents = input?.emittedEvents ?? [];
  const toolDefinitions = input?.toolDefinitions ?? [];

  return {
    branchId: "branch-1",
    config: input?.config ?? { name: AGENT_NAME },
    handoff: {
      createContextPlan({ reason, targetAgent }) {
        return {
          builder() {
            return [];
          },
          mode: "preserve_trace",
          reason,
          sourceContext: {
            handoffIntent: { targetAgent },
            helpers: {
              loadMessage() {
                return null;
              },
              storeMessage() {
                return "0".repeat(64);
              },
              storeMessages() {
                return [];
              },
            },
            manifest: createContextManifest(),
            messages: [],
            sourceAgent: { name: AGENT_NAME },
            targetAgent: { name: targetAgent },
          },
          targetAgent,
        };
      },
    },
    iterationCount: 1,
    manifest: input?.manifest ?? createContextManifest(),
    messages: input?.messages ?? [
      {
        parts: [{ text: "hello", type: "text" }],
        role: "user",
      },
    ],
    runtime: {
      emit(event) {
        emittedEvents.push(event);
      },
      now: createClock(),
    },
    schemaId: "tuvren.agent.v1",
    signal: input?.signal,
    threadId: "thread-1",
    toolRegistry: createToolRegistry(toolDefinitions),
    turnId: "turn-1",
  };
};

export const assistantText = (text: string): TuvrenMessage => ({
  parts: [{ text, type: "text" }],
  role: "assistant",
});

const toToolCallPart = (call: {
  callId: string;
  input: unknown;
  name: string;
}): ToolCallPart => ({
  callId: call.callId,
  input: call.input,
  name: call.name,
  type: "tool_call",
});

export const assistantToolCalls = (
  calls: readonly ScenarioToolCall[]
): TuvrenMessage => {
  const [firstCall, ...remainingCalls] = calls;

  if (firstCall === undefined) {
    throw new Error("tool call scenario must contain at least one call");
  }

  const parts: [ToolCallPart, ...ToolCallPart[]] = [
    toToolCallPart(firstCall),
    ...remainingCalls.map(toToolCallPart),
  ];

  return {
    parts,
    role: "assistant",
  };
};

export const textSignal = (text: string): InputSignal => ({
  parts: [{ text, type: "text" }],
});

export const collectValues = async <T>(
  values: AsyncIterable<T>
): Promise<T[]> => {
  const collected: T[] = [];

  for await (const value of values) {
    collected.push(value);
  }

  return collected;
};
