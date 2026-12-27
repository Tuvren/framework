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

import type { EpochMs, HashString, KernelRecord } from "@tuvren/core";
import type {
  ContextManifest,
  RuntimeResolution,
} from "@tuvren/core/execution";
import type { ToolRegistry } from "@tuvren/core/tools";
import type { PathValue, RunCompletionStatus } from "@tuvren/kernel-protocol";

import type { HeadState, LoopState } from "./runtime-core-loop.js";
import type { RuntimeCoreRunnerHost } from "./runtime-core-runner.js";
import type { RuntimeCoreStatusHost } from "./runtime-core-status.js";
import type { RuntimeCoreToolResumeHost } from "./runtime-core-tool-resume.js";
import type { RuntimeExecutionHandle } from "./runtime-execution-handle.js";

/** Dependency bag adapted into a {@link RuntimeCoreRunnerHost}. */
interface RunnerHostDependencies {
  completeIterationRun: RuntimeCoreRunnerHost["completeIterationRun"];
  createIterationTree: RuntimeCoreRunnerHost["createIterationTree"];
  createReadonlyRunnerToolRegistry: (registry: ToolRegistry) => ToolRegistry;
  createRunnerAgentConfigSnapshot: (
    config: LoopState["activeConfig"]
  ) => LoopState["activeConfig"];
  createRunnerHandoffContextPlan: RuntimeCoreRunnerHost["createRunnerHandoffContextPlan"];
  createRunnerPublishedEvent: RuntimeCoreRunnerHost["createRunnerPublishedEvent"];
  createToolBatchEnvironment: RuntimeCoreRunnerHost["createToolBatchEnvironment"];
  failTrackedRunWithoutBranchAdvance: (
    handle: RuntimeExecutionHandle,
    runId: string,
    stableHeadTurnNodeHash: HashString
  ) => Promise<void>;
  now: () => EpochMs;
  publishCustomEvent: RuntimeCoreRunnerHost["publishCustomEvent"];
  publishProjectedError: RuntimeCoreRunnerHost["publishProjectedError"];
  stageManifest: RuntimeCoreRunnerHost["stageManifest"];
  stageMessage: RuntimeCoreRunnerHost["stageMessage"];
  stageRuntimeStatus: RuntimeCoreRunnerHost["stageRuntimeStatus"];
  stageTurnLineage: RuntimeCoreRunnerHost["stageTurnLineage"];
}

/** Dependency bag adapted into a {@link RuntimeCoreToolResumeHost}. */
interface ToolResumeHostDependencies {
  beginIterationStep: (runId: string, stepId: string) => Promise<void>;
  completeIterationRun: RuntimeCoreToolResumeHost["completeIterationRun"];
  createId: () => string;
  createIterationTree: RuntimeCoreToolResumeHost["createIterationTree"];
  createTrackedRun: RuntimeCoreToolResumeHost["createTrackedRun"];
  failTrackedRunWithoutBranchAdvance: (
    handle: RuntimeExecutionHandle,
    runId: string,
    stableHeadTurnNodeHash: HashString
  ) => Promise<void>;
  loadHeadState: (branchId: string) => Promise<HeadState>;
  now: () => EpochMs;
  publishCustomEvent: RuntimeCoreToolResumeHost["publishCustomEvent"];
  publishEvent: RuntimeCoreToolResumeHost["publishEvent"];
  publishProjectedError: RuntimeCoreToolResumeHost["publishProjectedError"];
  resolveActiveMaxParallelToolCalls: (loopState: LoopState) => number;
  resolveCheckpointedPausedRun: (
    runId: string,
    turnId: string,
    resolution: RuntimeResolution
  ) => Promise<void>;
  stageManifest: RuntimeCoreToolResumeHost["stageManifest"];
  stageMessage: RuntimeCoreToolResumeHost["stageMessage"];
  stageRuntimeStatus: RuntimeCoreToolResumeHost["stageRuntimeStatus"];
  stageTurnLineage: RuntimeCoreToolResumeHost["stageTurnLineage"];
}

/** Dependency bag adapted into a {@link RuntimeCoreStatusHost}. */
interface StatusHostDependencies {
  advanceTurnAndBranchHead: (
    handle: RuntimeExecutionHandle,
    turnNodeHash: HashString
  ) => Promise<void>;
  beginRunStep: (runId: string, stepId: string) => Promise<void>;
  completeRunStep: (
    runId: string,
    stepId: string,
    eventHash: HashString,
    treeHash?: HashString
  ) => Promise<{
    lease?: { fencingToken: string; leaseExpiresAtMs: number };
    turnNodeHash?: HashString;
  }>;
  completeTrackedRun: (
    handle: RuntimeExecutionHandle,
    runId: string,
    status: RunCompletionStatus,
    event?: KernelRecord
  ) => Promise<{ turnNodeHash?: HashString }>;
  createId: () => string;
  createTrackedRun: RuntimeCoreStatusHost["createTrackedRun"];
  emitStateObservability: (
    handle: RuntimeExecutionHandle,
    loopState: LoopState,
    turnNodeHash: HashString,
    iterationCount: number,
    manifest?: ContextManifest
  ) => void;
  loadHeadMetadata: RuntimeCoreStatusHost["loadHeadMetadata"];
  loadHeadState: (branchId: string) => Promise<HeadState>;
  stageManifest: RuntimeCoreStatusHost["stageManifest"];
  stageRuntimeStatus: RuntimeCoreStatusHost["stageRuntimeStatus"];
  storeEventRecord: (event: KernelRecord) => Promise<HashString>;
  syncRunLeaseStateFromStepResult: (
    handle: RuntimeExecutionHandle,
    runId: string,
    stepResult: { lease?: { fencingToken: string; leaseExpiresAtMs: EpochMs } }
  ) => void;
  treeCreate: (
    schemaId: string,
    changes: Record<string, PathValue>,
    baseTurnTreeHash: HashString
  ) => Promise<HashString>;
}

/**
 * Assemble a {@link RuntimeCoreRunnerHost} from late-bound dependencies.
 *
 * Every member delegates through an arrow closure rather than binding the
 * dependency function directly, so callers may swap or spy on dependency
 * members after the host is built.
 */
export const buildRuntimeCoreRunnerHost = (
  dependencies: RunnerHostDependencies
): RuntimeCoreRunnerHost => ({
  completeIterationRun: async (...args) =>
    await dependencies.completeIterationRun(...args),
  createIterationTree: async (...args) =>
    await dependencies.createIterationTree(...args),
  createReadonlyRunnerToolRegistry: (registry) =>
    dependencies.createReadonlyRunnerToolRegistry(registry),
  createRunnerAgentConfigSnapshot: (config) =>
    dependencies.createRunnerAgentConfigSnapshot(config),
  createRunnerHandoffContextPlan: (...args) =>
    dependencies.createRunnerHandoffContextPlan(...args),
  createRunnerPublishedEvent: (...args) =>
    dependencies.createRunnerPublishedEvent(...args),
  createToolBatchEnvironment: (...args) =>
    dependencies.createToolBatchEnvironment(...args),
  failTrackedRunWithoutBranchAdvance: async (...args) => {
    await dependencies.failTrackedRunWithoutBranchAdvance(...args);
  },
  now: () => dependencies.now(),
  publishCustomEvent: (...args) => {
    dependencies.publishCustomEvent(...args);
  },
  publishProjectedError: (...args) => {
    dependencies.publishProjectedError(...args);
  },
  stageManifest: async (...args) => await dependencies.stageManifest(...args),
  stageMessage: async (...args) => await dependencies.stageMessage(...args),
  stageRuntimeStatus: async (...args) =>
    await dependencies.stageRuntimeStatus(...args),
  stageTurnLineage: async (...args) =>
    await dependencies.stageTurnLineage(...args),
});

/**
 * Assemble a {@link RuntimeCoreToolResumeHost} from late-bound dependencies,
 * used by the paused-tool-execution resume path.
 */
export const buildRuntimeCoreToolResumeHost = (
  dependencies: ToolResumeHostDependencies
): RuntimeCoreToolResumeHost => ({
  beginIterationStep: async (runId, stepId) => {
    await dependencies.beginIterationStep(runId, stepId);
  },
  completeIterationRun: async (...args) =>
    await dependencies.completeIterationRun(...args),
  createId: () => dependencies.createId(),
  createIterationTree: async (...args) =>
    await dependencies.createIterationTree(...args),
  createTrackedRun: async (...args) => {
    await dependencies.createTrackedRun(...args);
  },
  failTrackedRunWithoutBranchAdvance: async (...args) => {
    await dependencies.failTrackedRunWithoutBranchAdvance(...args);
  },
  loadHeadState: async (branchId) => await dependencies.loadHeadState(branchId),
  now: () => dependencies.now(),
  publishCustomEvent: (...args) => {
    dependencies.publishCustomEvent(...args);
  },
  publishEvent: (...args) => {
    dependencies.publishEvent(...args);
  },
  publishProjectedError: (...args) => {
    dependencies.publishProjectedError(...args);
  },
  resolveActiveMaxParallelToolCalls: (loopState) =>
    dependencies.resolveActiveMaxParallelToolCalls(loopState),
  resolveCheckpointedPausedRun: async (...args) => {
    await dependencies.resolveCheckpointedPausedRun(...args);
  },
  stageManifest: async (...args) => await dependencies.stageManifest(...args),
  stageMessage: async (...args) => await dependencies.stageMessage(...args),
  stageRuntimeStatus: async (...args) =>
    await dependencies.stageRuntimeStatus(...args),
  stageTurnLineage: async (...args) =>
    await dependencies.stageTurnLineage(...args),
});

/**
 * Assemble a {@link RuntimeCoreStatusHost} from late-bound dependencies,
 * used by the durable runtime-status transition helpers.
 */
export const buildRuntimeCoreStatusHost = (
  dependencies: StatusHostDependencies
): RuntimeCoreStatusHost => ({
  advanceTurnAndBranchHead: async (...args) => {
    await dependencies.advanceTurnAndBranchHead(...args);
  },
  beginRunStep: async (runId, stepId) => {
    await dependencies.beginRunStep(runId, stepId);
  },
  completeRunStep: async (runId, stepId, eventHash, treeHash) =>
    await dependencies.completeRunStep(runId, stepId, eventHash, treeHash),
  completeTrackedRun: async (...args) =>
    await dependencies.completeTrackedRun(...args),
  createId: () => dependencies.createId(),
  createTrackedRun: async (...args) => {
    await dependencies.createTrackedRun(...args);
  },
  emitStateObservability: (...args) => {
    dependencies.emitStateObservability(...args);
  },
  loadHeadMetadata: async (branchId) =>
    await dependencies.loadHeadMetadata(branchId),
  loadHeadState: async (branchId) => await dependencies.loadHeadState(branchId),
  stageManifest: async (...args) => await dependencies.stageManifest(...args),
  stageRuntimeStatus: async (...args) =>
    await dependencies.stageRuntimeStatus(...args),
  storeEventRecord: async (event) => await dependencies.storeEventRecord(event),
  syncRunLeaseStateFromStepResult: (...args) => {
    dependencies.syncRunLeaseStateFromStepResult(...args);
  },
  treeCreate: async (schemaId, changes, baseTurnTreeHash) =>
    await dependencies.treeCreate(schemaId, changes, baseTurnTreeHash),
});
