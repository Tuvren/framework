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
 * Portable step-execution engine: trace-step observation, lifecycle and fault
 * semantics, single- and multi-trace orchestration, and check execution.
 *
 * Every host mechanism reaches this module through the injected dependency
 * seam of {@link createStepExecution}: observation-schema validation, control
 * and operation input validation, and the server-clock probe. The adapter
 * session itself is the structural {@link StepExecutionClient} port, so the
 * engine never names a process, stdio, or transport implementation.
 */

import type { AdapterManifest } from "./adapter-manifest.js";
import type {
  AdapterCapabilities,
  AdapterControls,
  OperationOutcome,
} from "./adapter-protocol.js";
import type {
  AssertionContext,
  AssertionDiagnosis,
  AssertionEvaluationDependencies,
} from "./assertion-evaluation.js";
import {
  diagnoseAssertionsAsync,
  diagnoseRequiredEvidence,
} from "./assertion-evaluation.js";
import {
  assertionId,
  diagnosticAssertionIds,
  requiredEvidenceAssertionId,
} from "./assertion-id.js";
import { readPath } from "./assertion-path.js";
import type { SchemaValidatorCompiler } from "./assertion-schema.js";
import { createBarrierSteps } from "./barrier-steps.js";
import type { CatalogOperation } from "./certification-rules.js";
import { nativeErrorAsserted } from "./certification-rules.js";
import {
  appendCleanupFailure,
  CleanupError,
  primaryError,
  ProcessStartError,
  readErrorMessage,
  StorageResourceError,
  withCheckCleanup,
} from "./check-cleanup.js";
import { collectOutcomes } from "./collect-steps.js";
import type { CollectedAwait } from "./collect-steps.js";
import {
  controlConsumesInstance,
  syscallProjectionProblem,
  usesOperationInput,
} from "./control-input.js";
import { createCheckResult, planAttribution } from "./evidence.js";
import type {
  ConformanceCheckResult,
  ConformanceFailure,
  ConformanceFailureClassification,
} from "./evidence.js";
import {
  createFaultActivationTracker,
  MissingFaultActivationError,
  SeamDidNotHoldError,
} from "./fault-activation.js";
import { JsonRpcAdapterError } from "./json-rpc-error.js";
import type { AdapterFrame } from "./json-rpc-session.js";
import { AdapterRequestTimeoutError } from "./json-rpc-session.js";
import { ObservationEncodingError } from "./lossless-frame.js";
import {
  isOperationHandleStep,
  recordHandleCapture,
  runOperationHandleStep,
} from "./operation-steps.js";
import type {
  CompiledConformancePlan,
  CompiledConformancePlanCheck,
  ConformancePlanCheck,
  ConformancePlanStep,
} from "./plan.js";
import {
  ArgumentResolutionError,
  createCaptureStore,
  recordStepCaptures,
  resolveStepArguments,
} from "./step-arguments.js";
import type { ArgumentRoots } from "./step-arguments.js";

/** Adapter process exit information visible to the portable engine. */
export interface StepExecutionExit {
  code: number | null;
  signal: string | null;
}

/** Exit observed by a host supervisor for a runtime without POSIX process IDs. */
export interface StepExecutionHostExit {
  readonly runtimeId: string;
  readonly epoch: number;
  readonly disposition: "hard-terminated" | "clean";
  readonly nativeExit: unknown;
}

/** Transcript cursor for adapter frame and stderr capture. */
export interface AdapterTranscriptMark {
  frameSequence: number;
  startedAt: number;
  stderrOffset: number;
}

/**
 * Structural adapter-session port consumed by the portable engine. The Node
 * driver satisfies it with its JSON-RPC stdio client; the in-process transport
 * satisfies it with the loopback session. The engine never names a concrete
 * transport, process, or host mechanism.
 */
export interface StepExecutionClient {
  setLosslessObservations(enabled: boolean): void;
  initialize(
    packetId: string,
    planVersion: string
  ): Promise<AdapterCapabilities>;
  createInstance(
    input: unknown,
    options?: {
      storageRef?: string;
      scope?: string;
      clock?: Record<string, unknown>;
    }
  ): Promise<unknown>;
  openInstance(storageRef: string, scope?: string): Promise<unknown>;
  dispatch(
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<OperationOutcome>;
  startOperation(
    operation: string,
    argumentsValue: unknown,
    instance: unknown,
    timeoutMs?: number
  ): Promise<{ operationHandle: string }>;
  armFault(
    instance: unknown,
    point: string,
    selector: unknown,
    occurrence: number,
    mode: "throw" | "block"
  ): Promise<{ token: string }>;
  waitForFaultReached(
    token: string,
    timeoutMs: number,
    afterSequence: number
  ): Promise<{ token: string; processEpoch: number; phase: string }>;
  awaitOperation(
    operationHandle: string,
    timeoutMs?: number
  ): Promise<OperationOutcome>;
  cancelOperation(
    operationHandle: string,
    reason: string,
    timeoutMs?: number
  ): Promise<void>;
  events(
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<unknown[]>;
  inspectState(
    query: unknown,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<unknown>;
  destroyInstance(instance: unknown): Promise<void>;
  markTranscript(): AdapterTranscriptMark;
  latestArrivalSequence(): number;
  nextFrameSequence(): number;
  framesSince(mark: AdapterTranscriptMark): AdapterFrame[];
  stderrSince(mark: AdapterTranscriptMark): string;
  exitStatus(graceMs?: number): Promise<StepExecutionExit | undefined>;
}

/** One supervised process epoch visible to the portable engine. */
export interface StepExecutionEpoch {
  executableDigest?: string;
  pid?: number;
  runtimeId?: string;
  epoch: number;
  signal?: string | null;
  exit?: StepExecutionExit;
  hostExit?: StepExecutionHostExit;
}

/**
 * Structural supervisor port for multi-process checks. Process lifecycle
 * mechanics belong to the host driver; the portable engine consumes only this
 * supervision surface.
 */
export interface StepExecutionSupervisor {
  readonly client: StepExecutionClient;
  readonly current: StepExecutionEpoch;
  readonly history: readonly StepExecutionEpoch[];
  fork(): Promise<StepExecutionSupervisor>;
  kill(): Promise<void>;
  respawn(): Promise<void>;
  restart(): Promise<void>;
  frames(): AdapterFrame[];
  stderr(): string;
  latestClient(): StepExecutionClient;
  close(): Promise<void>;
}

export interface StepObservationRecord {
  events?: readonly unknown[];
  inspectedState?: unknown;
  operation: string;
  outcome?: unknown;
  process?: string;
  stepId?: string;
}

/** What one check sent and observed, kept for its failure artifact. */
export interface CheckRecorder {
  faults: ReturnType<typeof createFaultActivationTracker>;
  arguments: {
    input: unknown;
    inspectQuery?: unknown;
    operation: string;
    stepId?: string;
  }[];
  diagnoses: AssertionDiagnosis[];
  observation: StepObservationRecord[];
  operationErrors: unknown[];
  serverClockMeasurements: {
    database: string;
    threadId: string;
    beforeMs: number;
    afterMs: number;
    observedMs: number;
  }[];
  recordCertification: boolean;
  schedule: {
    action: string;
    arrivalSequence: number;
    input?: unknown;
    operation: string;
    participants?: readonly string[];
    process: string;
    receipt?: unknown;
    stepId: string;
  }[];
  processes?: Map<string, StepExecutionSupervisor>;
  storageIdentity?: unknown;
  thrown?: unknown;
}

const STDERR_TAIL_CHARS = 4096;
const ENVIRONMENT_FAILURE =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|ENOSPC|connection refused|could not connect|too many clients|failed to provision|provisioning failed/iu;

/** Host mechanisms injected into the portable step-execution engine. */
export interface StepExecutionDependencies {
  controlInputProblem: (
    operation: CatalogOperation | undefined,
    input: unknown,
    projected?: boolean
  ) => string | undefined;
  operationInputProblem: (
    operation: CatalogOperation | undefined,
    input: unknown,
    projected?: boolean
  ) => string | undefined;
  readServerClockMs: (database: string) => Promise<number>;
  schemaCompiler?: SchemaValidatorCompiler;
  validateObservation: (
    operation: CatalogOperation | undefined,
    observation: {
      events?: readonly unknown[];
      result?: unknown;
      state?: unknown;
    },
    requireResult?: boolean
  ) => void;
}

/**
 * Compose the portable step-execution engine from injected host mechanisms.
 * The returned engine closes over the seam exactly once; every check executed
 * through it shares the composition.
 */
export const createStepExecution = (
  dependencies: StepExecutionDependencies
) => {
  const {
    controlInputProblem,
    operationInputProblem,
    readServerClockMs,
    schemaCompiler,
    validateObservation,
  } = dependencies;

  // schemaValid evaluation requires an injected compiler; callers outside the
  // schema-authority flow historically never named one, so the composition
  // fills the injected compiler into dependency bags that do not carry one —
  // exactly the facade semantics the engine replaces.
  const withSchemaCompiler = (
    evaluationDependencies: AssertionEvaluationDependencies
  ): AssertionEvaluationDependencies =>
    evaluationDependencies.schemaCompiler === undefined &&
    schemaCompiler !== undefined
      ? { ...evaluationDependencies, schemaCompiler }
      : evaluationDependencies;

  interface MultiTraceDependencies {
    appendCleanupFailure: typeof appendCleanupFailure;
    assertionDependencies: AssertionEvaluationDependencies;
    barrierReceipt: typeof barrierReceipt;
    bindControlInstance: typeof bindControlInstance;
    clearEpochHandles: typeof clearEpochHandles;
    createAdapterControls: typeof createAdapterControls;
    createAdapterInput: typeof createAdapterInput;
    createTraceStepRequest: typeof createTraceStepRequest;
    diagnoseTraceStep: typeof diagnoseTraceStep;
    isLifecycleAction: typeof isLifecycleAction;
    observeTraceStep: typeof observeTraceStep;
    readEvaluations: typeof readEvaluations;
    recordFaultAttemptHandles: typeof recordFaultAttemptHandles;
    recordFaultAttempts: typeof recordFaultAttempts;
    recordSchedule: typeof recordSchedule;
    rejectLegacySelectors: typeof rejectLegacySelectors;
    rememberClock: typeof rememberClock;
    runLifecycleStep: typeof runLifecycleStep;
    validateOperationInput: typeof validateOperationInput;
    withCheckCleanup: typeof withCheckCleanup;
  }

  const readInputStringOptional = (
    input: unknown,
    key: string
  ): string | undefined => {
    if (!isRecord(input)) {
      return undefined;
    }

    const value = input[key];

    if (value === undefined) {
      return undefined;
    }

    if (typeof value !== "string") {
      throw new TypeError(`check input ${key} must be a string when present`);
    }

    return value;
  };

  const readOptionalRecord = (
    value: unknown
  ): Record<string, unknown> | undefined => {
    if (value === undefined) {
      return undefined;
    }

    if (!isRecord(value)) {
      throw new Error("operation context field must be an object when present");
    }

    return value;
  };

  const readOptionalArray = (
    value: unknown
  ): readonly unknown[] | undefined => {
    if (value === undefined) {
      return undefined;
    }

    if (!Array.isArray(value)) {
      throw new TypeError(
        "operation context events must be an array when present"
      );
    }

    const events: unknown[] = value;
    return events;
  };

  const resolveStepRefs = (
    value: unknown,
    context: Record<string, unknown>
  ): unknown => {
    if (typeof value === "string" && value.startsWith("$.")) {
      return readPath(context, value);
    }

    if (Array.isArray(value)) {
      return value.map((entry) => resolveStepRefs(entry, context));
    }

    if (isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          key,
          resolveStepRefs(entry, context),
        ])
      );
    }

    return value;
  };

  const createAdapterInput = (
    plan: CompiledConformancePlan,
    compiledCheck: CompiledConformancePlanCheck
  ): Record<string, unknown> => {
    const { check } = compiledCheck;
    const input: Record<string, unknown> = {
      checkInput: check.input,
    };

    if (check.scenario !== undefined) {
      const scenarioSource = plan.scenarios.get(check.scenario);
      const scenarioPath = readInputStringOptional(check.input, "scenarioPath");
      input.scenario =
        scenarioPath === undefined
          ? scenarioSource
          : readPath(scenarioSource, scenarioPath);
    }

    if (check.fixture !== undefined) {
      const fixtureSource = plan.fixtures.get(check.fixture);
      const fixturePath = readInputStringOptional(check.input, "fixturePath");
      input.fixture =
        fixturePath === undefined
          ? fixtureSource
          : readPath(fixtureSource, fixturePath);
    }

    return input;
  };

  const createAdapterControls = (
    compiledCheck: CompiledConformancePlanCheck
  ): AdapterControls => {
    const { controls } = compiledCheck.check;

    if (controls === undefined) {
      return {};
    }

    return {
      cancelAfterEvent: controls.cancelAfterEvent,
      deadlineMs: controls.deadlineMs,
    };
  };

  const createAssertionContext = (
    outcome: Awaited<ReturnType<StepExecutionClient["dispatch"]>>,
    input: Record<string, unknown>,
    catalogued = false
  ): AssertionContext => {
    if (outcome.kind === "error") {
      return {
        fixture: input.fixture,
        input: input.checkInput,
        scenario: input.scenario,
        state: {
          adapterError: outcome.error,
        },
      };
    }

    if (!isRecord(outcome.value)) {
      return {
        fixture: input.fixture,
        input: input.checkInput,
        result: outcome.value,
        scenario: input.scenario,
      };
    }

    if (
      catalogued &&
      Object.keys(outcome.value).some(
        (key) => !["result", "events", "state"].includes(key)
      )
    ) {
      throw new ObservationEncodingError(
        "catalogued operation returned undeclared observation domains"
      );
    }
    const evidence = readOptionalRecord(outcome.value.evidence);
    return {
      events: readOptionalArray(outcome.value.events),
      evidence,
      fixture: input.fixture,
      input: input.checkInput,
      result: outcome.value.result,
      scenario: input.scenario,
      state: readOptionalRecord(outcome.value.state),
    };
  };

  const mergeInspectedState = (
    context: AssertionContext,
    inspectedState: unknown,
    outcome: Awaited<ReturnType<StepExecutionClient["dispatch"]>>
  ): void => {
    if (inspectedState === null || inspectedState === undefined) {
      return;
    }

    if (outcome.kind === "error") {
      context.state = isRecord(inspectedState)
        ? { ...inspectedState, adapterError: outcome.error }
        : { adapterError: outcome.error, inspectedState };
      return;
    }

    // Adapter-supplied state from a successful dispatch already populates
    // context.state; only fall back to the inspectState query when dispatch did
    // not pack value.state. Mirrors the events handling above.
    if (context.state === undefined) {
      context.state = inspectedState;
    }
  };

  const readAdapterFailure = (error: unknown): unknown => {
    if (error instanceof JsonRpcAdapterError) {
      return error.envelope;
    }

    return readErrorMessage(error);
  };

  const readEvaluations = (recorder: CheckRecorder) =>
    recorder.diagnoses.map(({ evaluation }) => evaluation);

  const validateAdapterHandshake = (
    capabilities: AdapterCapabilities,
    manifest: AdapterManifest,
    packetId: string,
    planVersion: string
  ): void => {
    if (capabilities.adapterId !== manifest.adapterId) {
      throw new Error(
        `adapter initialize returned adapterId ${capabilities.adapterId}, expected ${manifest.adapterId}`
      );
    }

    if (
      capabilities.packetId !== packetId ||
      capabilities.planVersion !== planVersion
    ) {
      throw new Error(
        `adapter initialize echoed ${capabilities.packetId}@${capabilities.planVersion}, expected ${packetId}@${planVersion}`
      );
    }

    const reportedCapabilities = capabilities.capabilities;

    if (!Array.isArray(capabilities.capabilities)) {
      throw new TypeError("adapter initialize must report capabilities");
    }

    const expected = [...manifest.capabilities].toSorted();
    const actual = [...reportedCapabilities].toSorted();

    if (
      expected.length !== actual.length ||
      expected.some((capability, index) => capability !== actual[index])
    ) {
      throw new Error(
        `adapter initialize capabilities ${actual.join(", ")} do not match manifest ${expected.join(", ")}`
      );
    }

    const missingProfiles = (manifest.profiles ?? []).filter(
      (profile) => !capabilities.profiles?.includes(profile)
    );
    if (missingProfiles.length > 0) {
      throw new Error(
        `adapter initialize profiles do not include manifest claims: ${missingProfiles.join(", ")}`
      );
    }
    if (
      manifest.storage !== undefined &&
      !capabilities.storageKinds?.includes(manifest.storage)
    ) {
      throw new Error(
        `adapter initialize storageKinds do not include manifest storage ${manifest.storage}`
      );
    }
  };

  interface TraceStepRequest {
    contextInput: Record<string, unknown>;
    input: unknown;
    inspectQuery: unknown;
  }

  const createTraceStepRequest = (
    step: ConformancePlanStep,
    check: ConformancePlanCheck,
    baseInput: Record<string, unknown>,
    trace: Record<string, AssertionContext>,
    argumentRoots: ArgumentRoots
  ): TraceStepRequest => {
    if (step.arguments === undefined) {
      const legacyContext = { ...baseInput, trace };
      const input = {
        ...baseInput,
        checkInput: resolveStepRefs(step.input ?? check.input, legacyContext),
      };
      return {
        contextInput: input,
        input,
        inspectQuery:
          step.inspectState === undefined
            ? undefined
            : resolveStepRefs(step.inspectState, legacyContext),
      };
    }

    return {
      contextInput: baseInput,
      input: resolveStepArguments(step.arguments, argumentRoots),
      inspectQuery:
        step.inspectState === undefined
          ? undefined
          : resolveStepArguments(step.inspectState, argumentRoots),
    };
  };

  const LEGACY_INPUT_SELECTORS = ["fixturePath", "scenarioPath"] as const;

  const rejectLegacySelectors = (input: unknown): void => {
    if (!isRecord(input)) {
      return;
    }

    const selector = LEGACY_INPUT_SELECTORS.find((key) =>
      Object.hasOwn(input, key)
    );

    if (selector !== undefined) {
      throw new ArgumentResolutionError(
        `check input ${selector} cannot be combined with step arguments`
      );
    }
  };

  class NativeOperationError extends Error {}
  class ServerClockMismatchError extends Error {}
  class ServerClockUnverifiedError extends ArgumentResolutionError {}
  class UnsupportedFaultPointError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }

  const validateNativeError = (
    error: { code: string },
    operation: CatalogOperation | undefined,
    asserted: boolean
  ): void => {
    if (operation === undefined) {
      return;
    }
    if (!(operation.errors ?? []).includes(error.code)) {
      throw new NativeOperationError(
        `${operation.operationId} emitted undeclared native error ${error.code}`
      );
    }
    if (!asserted) {
      throw new NativeOperationError(
        `unexpected native error ${error.code} has no adapterError assertion`
      );
    }
  };

  const bindControlInstance = (
    operation: CatalogOperation | undefined,
    input: unknown,
    instance: unknown
  ): unknown => {
    if (!controlConsumesInstance(operation)) {
      return input;
    }
    if (!isRecord(input)) {
      throw new ArgumentResolutionError(
        "instance control arguments must be an object"
      );
    }
    return { ...input, instance };
  };

  const validateTraceFaultOutcome = (
    recorder: CheckRecorder,
    step: ConformancePlanStep,
    input: unknown,
    outcome: Awaited<ReturnType<StepExecutionClient["dispatch"]>>,
    operation: CatalogOperation | undefined,
    check: ConformancePlanCheck,
    processName = "primary",
    processEpoch = 1
  ): void => {
    const faultOutcome = operation?.faultOutcome;
    if (step.action === "armFault" && faultOutcome === undefined) {
      throw new ArgumentResolutionError(
        "armFault requires catalogued fault outcome metadata"
      );
    }
    if (faultOutcome !== undefined) {
      if (operation?.kind !== "control") {
        throw new ArgumentResolutionError(
          "fault outcome metadata is only valid on control operations"
        );
      }
      if (
        outcome.kind === "error" &&
        outcome.error.code === faultOutcome.unsupportedCode &&
        operation.errors?.includes(outcome.error.code)
      ) {
        throw new UnsupportedFaultPointError(
          outcome.error.code,
          outcome.error.message
        );
      }
      recorder.faults.arm(
        input,
        outcome,
        faultOutcome.code,
        processName,
        processEpoch
      );
    }
    const activated = recorder.faults.observe(
      outcome,
      processName,
      processEpoch
    );
    if (outcome.kind === "error" && !activated) {
      if (
        recorder.faults.isFaultOutcome(
          outcome.error.code,
          processName,
          processEpoch
        ) &&
        recorder.faults.armed.some((entry) => entry.process === processName)
      ) {
        throw new MissingFaultActivationError(
          "typed fault has no matching armed token and storage boundary"
        );
      }
      validateNativeError(
        outcome.error,
        operation,
        nativeErrorAsserted(check, step)
      );
    }
  };

  interface TraceStepExecution {
    catalogOperation: CatalogOperation | undefined;
    check: ConformancePlanCheck;
    client: StepExecutionClient;
    contextInput: Record<string, unknown>;
    controls: AdapterControls;
    input: unknown;
    inspectQuery: unknown;
    instance: unknown;
    instanceName?: string;
    observed: StepObservationRecord;
    processName?: string;
    processEpoch?: number;
    recorder: CheckRecorder;
    serverClock?: ServerClockVerifier;
    startedOperations: Map<string, string>;
    step: ConformancePlanStep;
  }

  interface ServerClockState {
    epoch: number;
    active: boolean;
    verified: boolean;
    threads: Map<string, { beforeMs: number; afterMs: number; epoch: number }>;
  }

  interface ClockedThreadRequest {
    beforeMs: number;
    state: ServerClockState;
    threadId: string;
  }

  class ServerClockVerifier {
    private readonly states = new Map<
      StepExecutionClient,
      Map<unknown, ServerClockState>
    >();
    private readonly selections: ServerClockState[] = [];
    private readonly processes = new Map<string, ServerClockState>();
    private readonly clockProbe: (database: string) => Promise<number>;

    private readonly database: string;
    private readonly recorder: CheckRecorder;

    constructor(
      database: string,
      recorder: CheckRecorder,
      clockProbe: (database: string) => Promise<number>
    ) {
      this.database = database;
      this.recorder = recorder;
      this.clockProbe = clockProbe;
    }

    async before(
      request: TraceStepExecution
    ): Promise<ClockedThreadRequest | undefined> {
      const state = this.states.get(request.client)?.get(request.instance);
      if (
        !state?.active ||
        request.step.operation !== "kernel.thread.create" ||
        isOperationHandleStep(request.step) ||
        !isRecord(request.input) ||
        typeof request.input.threadId !== "string"
      ) {
        return undefined;
      }
      return {
        beforeMs: await this.clockProbe(this.database),
        state,
        threadId: request.input.threadId,
      };
    }

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
    async after(
      request: TraceStepExecution,
      outcome: OperationOutcome,
      clocked: ClockedThreadRequest | undefined
    ): Promise<void> {
      if (clocked !== undefined && outcome.kind === "result") {
        const afterMs = await this.clockProbe(this.database);
        if (afterMs < clocked.beforeMs) {
          throw new StorageResourceError(
            "measure PostgreSQL server clock for",
            new Error("server clock moved backwards during the adapter request")
          );
        }
        clocked.state.threads.set(clocked.threadId, {
          epoch: request.processEpoch ?? 1,
          beforeMs: clocked.beforeMs,
          afterMs,
        });
      }
      if (
        request.step.action !== "setClock" ||
        !isRecord(request.input) ||
        request.input.domain !== "backend"
      ) {
        return;
      }
      if (request.input.source === "server") {
        if (outcome.kind !== "result") {
          throw new ServerClockMismatchError(
            "adapter rejected the server clock"
          );
        }
        const state: ServerClockState = {
          epoch: request.processEpoch ?? 1,
          active: true,
          verified: false,
          threads: new Map(),
        };
        const instances = this.states.get(request.client) ?? new Map();
        instances.set(request.instance, state);
        this.states.set(request.client, instances);
        this.processes.set(
          JSON.stringify([
            request.processName ?? "primary",
            request.instanceName ?? "primary",
          ]),
          state
        );
        this.selections.push(state);
      } else {
        const state = this.states.get(request.client)?.get(request.instance);
        if (state !== undefined) {
          state.active = false;
        }
      }
    }

    restore(
      processName: string,
      epoch: number,
      instanceName: string,
      client: StepExecutionClient,
      instance: unknown
    ): void {
      const key = JSON.stringify([processName, instanceName]);
      const previous = this.processes.get(key);
      const state =
        previous === undefined
          ? undefined
          : {
              ...previous,
              epoch,
              verified: false,
              threads: new Map(previous.threads),
            };
      if (state === undefined || !state.active) {
        return;
      }
      this.processes.set(key, state);
      this.selections.push(state);
      const instances = this.states.get(client) ?? new Map();
      instances.set(instance, state);
      this.states.set(client, instances);
    }

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
    observe(request: TraceStepExecution, result: unknown): void {
      const state = this.states.get(request.client)?.get(request.instance);
      if (
        !state?.active ||
        request.step.operation !== "kernel.thread.list" ||
        !isRecord(result) ||
        !Array.isArray(result.threads)
      ) {
        return;
      }
      for (const thread of result.threads) {
        if (!isRecord(thread) || typeof thread.threadId !== "string") {
          continue;
        }
        const interval = state.threads.get(thread.threadId);
        if (interval === undefined) {
          continue;
        }
        const observedMs = thread.createdAtMs;
        if (
          typeof observedMs !== "number" ||
          !Number.isSafeInteger(observedMs)
        ) {
          throw new ServerClockMismatchError(
            "adapter returned an invalid server clock observation"
          );
        }
        this.recorder.serverClockMeasurements.push({
          database: this.database,
          threadId: thread.threadId,
          ...interval,
          observedMs,
        });
        if (observedMs < interval.beforeMs || observedMs > interval.afterMs) {
          throw new ServerClockMismatchError(
            `adapter server clock ${observedMs} is outside PostgreSQL interval [${interval.beforeMs}, ${interval.afterMs}]`
          );
        }
        if (interval.epoch === state.epoch) {
          state.verified = true;
        }
      }
    }

    finish(): void {
      if (this.selections.some((state) => !state.verified)) {
        throw new ServerClockUnverifiedError(
          "server clock selection has no timed thread creation and matching thread.list observation"
        );
      }
    }
  }

  const validateOperationInput = (
    step: ConformancePlanStep,
    operation: CatalogOperation | undefined,
    input: unknown
  ): void => {
    if (!usesOperationInput(step, operation)) {
      return;
    }
    const problem = operationInputProblem(operation, input);
    if (problem !== undefined) {
      throw new ArgumentResolutionError(`step ${step.stepId} ${problem}`);
    }
  };

  const isBlockingFault = (
    step: ConformancePlanStep,
    input: unknown
  ): input is Record<string, unknown> =>
    step.action === "armFault" && isRecord(input) && input.mode === "block";

  const armBlockingFault = async (
    client: StepExecutionClient,
    instance: unknown,
    input: Record<string, unknown>
  ): Promise<OperationOutcome> => {
    if (
      typeof input.point !== "string" ||
      typeof input.occurrence !== "number"
    ) {
      throw new ArgumentResolutionError("invalid blocking fault arguments");
    }
    try {
      const value = await client.armFault(
        instance,
        input.point,
        input.selector,
        input.occurrence,
        "block"
      );
      return { kind: "result", value: { result: value } };
    } catch (error: unknown) {
      if (!(error instanceof JsonRpcAdapterError)) {
        throw error;
      }
      return { kind: "error", error: error.envelope };
    }
  };

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  const observeTraceStep = async (request: TraceStepExecution) => {
    const {
      catalogOperation,
      check,
      client,
      contextInput,
      controls,
      input,
      inspectQuery,
      instance,
      observed,
      processName,
      processEpoch,
      recorder,
      serverClock,
      startedOperations,
      step,
    } = request;
    const timeoutMs = controls.deadlineMs;
    const handleStep = isOperationHandleStep(step);
    const nativeOutcome = !handleStep || step.action === "await";
    const inputProblem = handleStep
      ? undefined
      : controlInputProblem(catalogOperation, input);
    if (inputProblem !== undefined) {
      throw new ArgumentResolutionError(inputProblem);
    }
    client.setLosslessObservations(catalogOperation !== undefined);
    const clocked = await serverClock?.before(request);
    let outcome:
      | OperationOutcome
      | { kind: "started"; operationHandle: string }
      | { kind: "cancelled" };
    if (isBlockingFault(step, input)) {
      outcome = await armBlockingFault(client, instance, input);
    } else {
      outcome = handleStep
        ? await runOperationHandleStep(
            client,
            step,
            input,
            instance,
            startedOperations,
            timeoutMs
          )
        : await client.dispatch(
            step.operation,
            input,
            controls,
            instance,
            timeoutMs
          );
    }
    if (outcome.kind === "started" || outcome.kind === "cancelled") {
      throw new Error("orchestration receipt cannot become an observation");
    }
    observed.outcome = outcome;
    await serverClock?.after(request, outcome, clocked);
    if (nativeOutcome) {
      validateTraceFaultOutcome(
        recorder,
        step,
        input,
        outcome,
        catalogOperation,
        check,
        processName,
        processEpoch
      );
    }
    const context = createAssertionContext(
      outcome,
      contextInput,
      catalogOperation !== undefined
    );
    if (nativeOutcome) {
      validateObservation(
        catalogOperation,
        outcome.kind === "result" ? context : {},
        outcome.kind === "result"
      );
    }
    if (outcome.kind === "error") {
      recorder.operationErrors.push(outcome.error);
    }
    serverClock?.observe(request, context.result);

    const extraEvents = handleStep
      ? []
      : await client.events(
          step.operation,
          input,
          controls,
          instance,
          timeoutMs
        );
    observed.events = extraEvents;
    if (!handleStep) {
      validateObservation(catalogOperation, { events: extraEvents });
    }

    if (context.events === undefined && extraEvents.length > 0) {
      context.events = extraEvents;
    }

    const inspectedState =
      step.inspectState === undefined
        ? undefined
        : await client.inspectState(inspectQuery, instance, timeoutMs);
    if (step.inspectState !== undefined) {
      observed.inspectedState = inspectedState;
      validateObservation(catalogOperation, { state: inspectedState });
    }

    mergeInspectedState(context, inspectedState, outcome);

    return { context, extraEvents, outcome };
  };

  const recordSchedule = (
    recorder: CheckRecorder,
    step: ConformancePlanStep,
    arrivalSequence: number,
    input: unknown,
    traceProcess = "primary",
    receipt?: unknown
  ): void => {
    if (!recorder.recordCertification) {
      return;
    }
    recorder.schedule.push({
      action: step.action ?? "dispatch",
      arrivalSequence,
      ...(step.action === "release" ? { input } : {}),
      ...(step.action === "release" && step.participants !== undefined
        ? { participants: step.participants }
        : {}),
      operation: step.operation,
      process: traceProcess,
      ...(receipt === undefined ? {} : { receipt }),
      stepId: step.stepId,
    });
  };

  const barrierReceipt = (
    step: ConformancePlanStep,
    outcome: OperationOutcome,
    context: AssertionContext
  ): unknown =>
    step.operation === "kernel.barrier.wait" && outcome.kind === "result"
      ? context.result
      : undefined;

  const diagnoseTraceStep = async (
    check: ConformancePlanCheck,
    step: ConformancePlanStep,
    context: AssertionContext,
    arrivals: Record<string, number>,
    captures: Record<string, unknown>,
    recorder: CheckRecorder,
    assertionDependencies: AssertionEvaluationDependencies
  ): Promise<void> => {
    if (step.assertions === undefined) {
      return;
    }
    const stepContext: RunnerContext = {
      ...context,
      arrivals: { ...arrivals },
      capture: { ...captures },
      faultActivations: recorder.faults.activations,
    };
    recorder.diagnoses.push(
      ...(await diagnoseAssertionsAsync(
        {
          ...check,
          assertions: step.assertions,
          checkId: `${check.checkId}.${step.stepId}`,
          operation: step.operation,
        },
        stepContext,
        assertionDependencies
      ))
    );
  };

  type LifecycleAction = "restart" | "kill" | "respawn" | "openInstance";

  const LIFECYCLE_OPERATIONS: Readonly<Record<LifecycleAction, string>> = {
    restart: "kernel.process.restart",
    kill: "kernel.process.kill",
    respawn: "kernel.process.respawn",
    openInstance: "kernel.instance.open",
  };

  const isLifecycleAction = (
    action: ConformancePlanStep["action"]
  ): action is LifecycleAction =>
    action !== undefined && Object.hasOwn(LIFECYCLE_OPERATIONS, action);

  const arrivalIncrement = (
    previous: StepExecutionClient,
    current: StepExecutionClient
  ): number => (previous === current ? 0 : previous.latestArrivalSequence());

  interface FaultAttempt {
    afterSequence: number;
    operationHandle?: string;
  }

  interface LifecycleState {
    client: StepExecutionClient;
    instance: unknown;
    processRunning: boolean;
  }

  interface LifecycleStepRequest {
    action: LifecycleAction;
    catalogOperation: CatalogOperation | undefined;
    clocks: ReadonlyMap<
      string,
      { domain: string; source?: string; nowMs?: number }
    >;
    faultAttempts: ReadonlyMap<string, FaultAttempt>;
    processName?: string;
    instanceName?: string;
    input: unknown;
    recorder: CheckRecorder;
    serverClock?: ServerClockVerifier;
    timeoutMs: number;
    state: LifecycleState;
    step: ConformancePlanStep;
    storageRef: string | undefined;
    supervisor: StepExecutionSupervisor | undefined;
  }

  const killAfterFaultReceipts = async (
    client: StepExecutionClient,
    supervisor: StepExecutionSupervisor,
    recorder: CheckRecorder,
    timeoutMs: number,
    faultAttempts: ReadonlyMap<string, FaultAttempt>,
    processName = "primary"
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  ): Promise<void> => {
    const epoch = supervisor.current.epoch;
    for (const arming of recorder.faults.armed.filter(
      (entry) =>
        entry.process === processName &&
        entry.epoch === epoch &&
        entry.mode === "block" &&
        !recorder.faults.isActivated(entry.token, processName, epoch)
    )) {
      const attempt = faultAttempts.get(arming.token);
      if (attempt?.operationHandle === undefined) {
        throw new MissingFaultActivationError(
          `no attempted operation for ${arming.token}`
        );
      }
      let receipt: unknown;
      try {
        receipt = await client.waitForFaultReached(
          arming.token,
          timeoutMs,
          attempt.afterSequence
        );
      } catch (error: unknown) {
        throw new MissingFaultActivationError(
          `missing faultReached for ${arming.token}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (!recorder.faults.receipt(receipt, epoch, processName)) {
        throw new MissingFaultActivationError(
          `faultReached does not match arming and process epoch for ${arming.token}`
        );
      }
      try {
        await client.awaitOperation(attempt.operationHandle, 150);
      } catch (error: unknown) {
        if (error instanceof AdapterRequestTimeoutError) {
          continue;
        }
        throw error;
      }
      throw new SeamDidNotHoldError(`seam did not hold for ${arming.token}`);
    }
    await supervisor.kill();
    const exit = supervisor.current.hostExit ?? supervisor.current.exit;
    if (exit === undefined) {
      throw new Error("supervisor did not record the process exit");
    }
    recorder.faults.death(epoch, exit, processName);
  };

  const recordFaultAttempts = (
    step: ConformancePlanStep,
    client: StepExecutionClient,
    recorder: CheckRecorder,
    faultAttempts: Map<string, FaultAttempt>,
    processName = "primary",
    processEpoch = 1
  ): void => {
    if (step.action !== "start") {
      return;
    }
    for (const arming of recorder.faults.armed) {
      if (
        arming.process === processName &&
        arming.epoch === processEpoch &&
        arming.mode === "block" &&
        !faultAttempts.has(arming.token)
      ) {
        faultAttempts.set(arming.token, {
          afterSequence: client.nextFrameSequence(),
        });
      }
    }
  };

  const recordFaultAttemptHandles = (
    faultAttempts: Map<string, FaultAttempt>,
    operationHandle: string
  ): void => {
    for (const attempt of faultAttempts.values()) {
      if (attempt.operationHandle === undefined) {
        attempt.operationHandle = operationHandle;
      }
    }
  };

  const runLifecycleStep = async ({
    action,
    catalogOperation,
    clocks,
    faultAttempts,
    processName,
    instanceName,
    input,
    recorder,
    serverClock,
    state,
    step,
    storageRef,
    supervisor,
    timeoutMs,
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  }: LifecycleStepRequest): Promise<LifecycleState> => {
    if (
      storageRef === undefined ||
      (supervisor === undefined && (action === "kill" || action === "respawn"))
    ) {
      throw new ArgumentResolutionError(
        "lifecycle step requires retained storage and a supervisor for process termination"
      );
    }
    const expected = LIFECYCLE_OPERATIONS[action];
    if (step.operation !== expected) {
      throw new ArgumentResolutionError(
        `lifecycle action ${action} requires ${expected}`
      );
    }
    const problem = controlInputProblem(catalogOperation, input);
    if (problem !== undefined) {
      throw new ArgumentResolutionError(problem);
    }
    let { client, instance, processRunning } = state;
    switch (action) {
      case "restart":
        if (supervisor === undefined) {
          if (instance !== undefined) {
            await client.destroyInstance(instance);
          }
        } else {
          await supervisor.restart();
          client = supervisor.client;
        }
        instance = undefined;
        processRunning = true;
        break;
      case "kill": {
        if (supervisor === undefined) {
          throw new ArgumentResolutionError("kill requires a supervisor");
        }
        await killAfterFaultReceipts(
          client,
          supervisor,
          recorder,
          timeoutMs,
          faultAttempts,
          processName
        );
        instance = undefined;
        processRunning = false;
        break;
      }
      case "respawn":
        if (supervisor === undefined) {
          throw new ArgumentResolutionError("respawn requires a supervisor");
        }
        await supervisor.respawn();
        client = supervisor.client;
        processRunning = true;
        break;
      case "openInstance":
        if (instance !== undefined) {
          throw new ArgumentResolutionError("process already owns an instance");
        }
        instance = await client.openInstance(storageRef);
        for (const [domain, clock] of clocks) {
          const outcome = await client.dispatch(
            "kernel.clock.set",
            clock,
            {},
            instance
          );
          if (outcome.kind !== "result") {
            throw new Error(`failed to restore ${domain} clock`);
          }
          if (domain === "backend" && clock.source === "server") {
            serverClock?.restore(
              processName ?? "primary",
              supervisor?.current.epoch ?? 1,
              instanceName ?? "primary",
              client,
              instance
            );
          }
        }
        break;
      default:
        throw new ArgumentResolutionError(
          `unknown lifecycle action ${String(action)}`
        );
    }
    return { client, instance, processRunning };
  };

  const clearEpochHandles = (
    action: ConformancePlanStep["action"],
    started: Map<string, string>,
    faultAttempts: Map<string, FaultAttempt>
  ): void => {
    if (action === "kill" || action === "restart" || action === "respawn") {
      started.clear();
      faultAttempts.clear();
    }
  };

  const rememberClock = (
    step: ConformancePlanStep,
    outcome: OperationOutcome,
    input: unknown,
    clocks: Map<string, { domain: string; source?: string; nowMs?: number }>
  ): void => {
    if (
      step.action !== "setClock" ||
      outcome.kind !== "result" ||
      !isRecord(input) ||
      typeof input.domain !== "string" ||
      (typeof input.nowMs !== "number" && input.source !== "server")
    ) {
      return;
    }
    clocks.set(input.domain, {
      domain: input.domain,
      ...(typeof input.nowMs === "number" ? { nowMs: input.nowMs } : {}),
      ...(typeof input.source === "string" ? { source: input.source } : {}),
    });
  };

  const runTraceCheck = async (
    initialClient: StepExecutionClient,
    manifest: AdapterManifest,
    plan: CompiledConformancePlan,
    compiledCheck: CompiledConformancePlanCheck,
    recorder: CheckRecorder,
    rawAssertionDependencies: AssertionEvaluationDependencies,
    storageRef?: string,
    supervisor?: StepExecutionSupervisor
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  ): Promise<ConformanceCheckResult> => {
    const assertionDependencies = withSchemaCompiler(rawAssertionDependencies);
    const { check } = compiledCheck;
    const steps = check.steps ?? [];
    const serverClock =
      manifest.storage === "postgres-database" && storageRef !== undefined
        ? new ServerClockVerifier(storageRef, recorder, readServerClockMs)
        : undefined;
    if (
      steps.some(
        (step) =>
          step.action === "spawn" ||
          step.action === "collect" ||
          step.instance !== undefined
      )
    ) {
      const result = await runMultiTraceCheck(
        {
          appendCleanupFailure,
          assertionDependencies,
          barrierReceipt,
          bindControlInstance,
          clearEpochHandles,
          createAdapterControls,
          createAdapterInput,
          createTraceStepRequest,
          diagnoseTraceStep,
          isLifecycleAction,
          observeTraceStep: async (request) =>
            await observeTraceStep({ ...request, serverClock }),
          readEvaluations,
          recordFaultAttemptHandles,
          recordFaultAttempts,
          recordSchedule,
          rejectLegacySelectors,
          rememberClock,
          runLifecycleStep: async (request) =>
            await runLifecycleStep({ ...request, serverClock }),
          validateOperationInput,
          withCheckCleanup,
        },
        initialClient,
        manifest,
        plan,
        compiledCheck,
        recorder,
        storageRef,
        supervisor
      );
      if (result.status !== "fail") {
        serverClock?.finish();
      }
      return result;
    }
    const projected = steps.some((step) => step.arguments !== undefined);
    if (projected) {
      rejectLegacySelectors(check.input);
    }
    const baseInput = createAdapterInput(plan, compiledCheck);
    let client = initialClient;
    let instance = await client.createInstance(
      projected ? {} : baseInput,
      storageRef === undefined ? {} : { storageRef }
    );
    if (recorder.recordCertification) {
      recorder.storageIdentity = {
        kind: manifest.storage ?? "none",
        instance,
        ...(storageRef === undefined ? {} : { storageRef }),
      };
    }
    const trace: Record<
      string,
      AssertionContext & { outcome: OperationOutcome }
    > = {};
    const traceAdapterErrors: Record<string, unknown> = {};
    const startedOperations = new Map<string, string>();
    const faultAttempts = new Map<string, FaultAttempt>();
    const arrivals: Record<string, number> = {};
    const captureStore = createCaptureStore();
    const captures = captureStore.values;
    const handleCaptures: Record<string, string> = Object.create(null);
    const barriers = createBarrierSteps(handleCaptures);
    const clocks = new Map<
      string,
      { domain: string; source?: string; nowMs?: number }
    >();
    let processRunning = true;
    let arrivalOffset = 0;
    const latestArrival = (): number =>
      arrivalOffset + client.latestArrivalSequence();
    const argumentRoots: ArgumentRoots = {
      capture: captures,
      fixture:
        check.fixture === undefined
          ? undefined
          : plan.fixtures.get(check.fixture),
      input: check.input,
    };

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
    const visit = async (index: number): Promise<void> => {
      const step = steps[index];
      if (step === undefined) {
        return;
      }
      argumentRoots.capture = { ...captures, ...handleCaptures };
      const {
        contextInput,
        input: projectedInput,
        inspectQuery,
      } = createTraceStepRequest(step, check, baseInput, trace, argumentRoots);
      const catalogOperation = plan.catalog?.operations.get(step.operation);
      const controls = {
        ...createAdapterControls(compiledCheck),
        ...step.controls,
      };
      const input = bindControlInstance(
        catalogOperation,
        barriers.input(step, projectedInput),
        instance
      );
      recorder.arguments.push({
        input,
        ...(inspectQuery === undefined ? {} : { inspectQuery }),
        operation: step.operation,
        stepId: step.stepId,
      });
      if (isLifecycleAction(step.action)) {
        const previousClient = client;
        ({ client, instance, processRunning } = await runLifecycleStep({
          action: step.action,
          catalogOperation,
          clocks,
          faultAttempts,
          input,
          recorder,
          serverClock,
          timeoutMs: Math.min(controls.deadlineMs ?? 10_000, 10_000),
          state: { client, instance, processRunning },
          step,
          storageRef,
          supervisor,
        }));
        arrivalOffset += arrivalIncrement(previousClient, client);
        clearEpochHandles(step.action, startedOperations, faultAttempts);
        const outcome: OperationOutcome = {
          kind: "result",
          value: { result: {} },
        };
        validateObservation(catalogOperation, { result: {} });
        const context = {
          input: contextInput,
          result: {},
          processExits: Object.fromEntries(
            (supervisor?.history ?? []).flatMap((entry) =>
              ((exit) => (exit === undefined ? [] : [[entry.epoch, exit]]))(
                entry.hostExit ?? entry.exit
              )
            )
          ),
        };
        trace[step.stepId] = { ...context, outcome };
        recorder.observation.push({
          operation: step.operation,
          stepId: step.stepId,
          outcome,
        });
        const arrivalSequence = latestArrival();
        arrivals[step.stepId] = arrivalSequence;
        recordSchedule(recorder, step, arrivalSequence, input);
        recordStepCaptures(step.capture, context, captureStore);
        await diagnoseTraceStep(
          check,
          step,
          context,
          arrivals,
          captures,
          recorder,
          assertionDependencies
        );
        await visit(index + 1);
        return;
      }
      validateOperationInput(step, catalogOperation, input);
      if (step.action === "start" || step.action === "cancel") {
        client.setLosslessObservations(catalogOperation !== undefined);
        recordFaultAttempts(
          step,
          client,
          recorder,
          faultAttempts,
          "primary",
          supervisor?.current.epoch ?? 1
        );
        const receipt = await runOperationHandleStep(
          client,
          step,
          input,
          instance,
          startedOperations,
          controls.deadlineMs
        );
        const arrivalSequence = latestArrival();
        arrivals[step.stepId] = arrivalSequence;
        recordSchedule(recorder, step, arrivalSequence, input);
        if (receipt.kind === "started") {
          recordFaultAttemptHandles(faultAttempts, receipt.operationHandle);
          recordHandleCapture(
            step.handleCapture,
            receipt.operationHandle,
            captureStore,
            handleCaptures
          );
          barriers.started(step.stepId, step.handleCapture);
        }
        await visit(index + 1);
        return;
      }
      const observed: StepObservationRecord = {
        operation: step.operation,
        stepId: step.stepId,
      };
      recorder.observation.push(observed);
      const { context, extraEvents, outcome } = await observeTraceStep({
        catalogOperation,
        check,
        client,
        contextInput,
        controls,
        input,
        inspectQuery,
        instance,
        observed,
        processEpoch: supervisor?.current.epoch ?? 1,
        recorder,
        serverClock,
        startedOperations,
        step,
      });
      rememberClock(step, outcome, input, clocks);
      barriers.observe(step, input, outcome);
      const arrivalSequence = latestArrival();
      arrivals[step.stepId] = arrivalSequence;
      recordSchedule(
        recorder,
        step,
        arrivalSequence,
        input,
        "primary",
        barrierReceipt(step, outcome, context)
      );
      if (outcome.kind === "error") {
        traceAdapterErrors[step.stepId] = outcome.error;
      }

      trace[step.stepId] = { ...context, outcome };
      recordStepCaptures(
        step.capture,
        { ...context, events: context.events ?? extraEvents },
        captureStore
      );

      await diagnoseTraceStep(
        check,
        step,
        context,
        arrivals,
        captures,
        recorder,
        assertionDependencies
      );
      await visit(index + 1);
    };
    const result = await withCheckCleanup(
      async () => {
        await visit(0);
        const finalContext: RunnerContext = {
          arrivals,
          capture: captures,
          evidence: { trace },
          faultActivations: recorder.faults.activations,
          processExits: Object.fromEntries(
            (supervisor?.history ?? []).flatMap((entry) =>
              ((exit) => (exit === undefined ? [] : [[entry.epoch, exit]]))(
                entry.hostExit ?? entry.exit
              )
            )
          ),
          fixture: baseInput.fixture,
          input: baseInput.checkInput,
          result: { trace },
          scenario: baseInput.scenario,
          state: { trace },
        };
        recorder.diagnoses.push(
          ...(await diagnoseAssertionsAsync(
            check,
            finalContext,
            assertionDependencies
          )),
          ...diagnoseRequiredEvidence(
            compiledCheck,
            finalContext,
            plan.catalog?.operations.has(check.operation) === true
          )
        );

        return createCheckResult(check.checkId, readEvaluations(recorder), {
          ...planAttribution(manifest.adapterId, plan),
          ...(Object.keys(traceAdapterErrors).length > 0
            ? { adapterErrors: traceAdapterErrors }
            : {}),
          traceStepIds: Object.keys(trace),
        });
      },
      async () => {
        if (processRunning && instance !== undefined) {
          await client.destroyInstance(instance);
        }
      },
      (result, error) => {
        if (result.status !== "fail") {
          recorder.thrown = error;
        }
        return appendCleanupFailure(result, error);
      }
    );
    if (result.status !== "fail") {
      serverClock?.finish();
    }
    return result;
  };

  const executeCheck = async (
    client: StepExecutionClient,
    manifest: AdapterManifest,
    plan: CompiledConformancePlan,
    compiledCheck: CompiledConformancePlanCheck,
    recorder: CheckRecorder,
    rawAssertionDependencies: AssertionEvaluationDependencies,
    storageRef?: string,
    supervisor?: StepExecutionSupervisor
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  ): Promise<ConformanceCheckResult> => {
    const assertionDependencies = withSchemaCompiler(rawAssertionDependencies);
    const { check } = compiledCheck;

    try {
      for (const step of check.steps?.length ? check.steps : [undefined]) {
        const problem = syscallProjectionProblem(
          plan.catalog?.operations.get(step?.operation ?? check.operation),
          step
        );
        if (problem !== undefined) {
          throw new ArgumentResolutionError(
            `${step === undefined ? `check ${check.checkId}` : `step ${step.stepId}`} ${problem}`
          );
        }
      }
      client.setLosslessObservations(false);
      if (supervisor === undefined) {
        const capabilities = await client.initialize(
          plan.plan.packetId,
          plan.plan.planVersion
        );
        validateAdapterHandshake(
          capabilities,
          manifest,
          plan.plan.packetId,
          plan.plan.planVersion
        );
      }

      if (Array.isArray(check.steps) && check.steps.length > 0) {
        return await runTraceCheck(
          client,
          manifest,
          plan,
          compiledCheck,
          recorder,
          assertionDependencies,
          storageRef,
          supervisor
        );
      }

      const input = createAdapterInput(plan, compiledCheck);
      const instance =
        storageRef === undefined
          ? undefined
          : await client.createInstance(input, { storageRef });
      return await withCheckCleanup(
        async () => {
          const controls = createAdapterControls(compiledCheck);
          const timeoutMs = controls.deadlineMs;
          recorder.arguments.push({ input, operation: check.operation });
          const observed: StepObservationRecord = {
            operation: check.operation,
          };
          recorder.observation.push(observed);
          const catalogOperation = plan.catalog?.operations.get(
            check.operation
          );
          if (catalogOperation?.faultOutcome !== undefined) {
            throw new ArgumentResolutionError(
              "fault arming requires an armFault trace step"
            );
          }
          client.setLosslessObservations(catalogOperation !== undefined);
          const outcome = await client.dispatch(
            check.operation,
            input,
            controls,
            instance,
            timeoutMs
          );
          observed.outcome = outcome;
          if (outcome.kind === "error") {
            recorder.operationErrors.push(outcome.error);
            validateNativeError(
              outcome.error,
              catalogOperation,
              nativeErrorAsserted(check)
            );
          }
          const context = createAssertionContext(
            outcome,
            input,
            catalogOperation !== undefined
          );
          validateObservation(
            catalogOperation,
            outcome.kind === "result" ? context : {},
            outcome.kind === "result"
          );
          const extraEvents = await client.events(
            check.operation,
            input,
            controls,
            instance,
            timeoutMs
          );
          observed.events = extraEvents;
          validateObservation(catalogOperation, { events: extraEvents });

          if (context.events === undefined && extraEvents.length > 0) {
            context.events = extraEvents;
          }

          const inspectedState = await client.inspectState(
            {
              operation: check.operation,
            },
            instance,
            timeoutMs
          );
          observed.inspectedState = inspectedState;
          validateObservation(catalogOperation, { state: inspectedState });

          mergeInspectedState(context, inspectedState, outcome);

          recorder.diagnoses.push(
            ...(await diagnoseAssertionsAsync(
              check,
              context,
              assertionDependencies
            )),
            ...diagnoseRequiredEvidence(
              compiledCheck,
              context,
              catalogOperation !== undefined
            )
          );

          return createCheckResult(check.checkId, readEvaluations(recorder), {
            // Adapter-declared operation errors stay isolated from $.result.error,
            // but persisted evidence still records the native error for diagnosis.
            ...(outcome.kind === "error"
              ? { adapterError: outcome.error }
              : {}),
            ...planAttribution(manifest.adapterId, plan),
          });
        },
        async () => {
          if (instance !== undefined) {
            await client.destroyInstance(instance);
          }
        },
        (result, error) => {
          if (result.status !== "fail") {
            recorder.thrown = error;
          }
          return appendCleanupFailure(result, error);
        }
      );
    } catch (error: unknown) {
      recorder.thrown = error;
      const message = readErrorMessage(error);
      const diagnostics = diagnosticAssertionIds(check.checkId);
      if (error instanceof UnsupportedFaultPointError) {
        return createCheckResult(
          check.checkId,
          [
            ...readEvaluations(recorder),
            {
              assertionId: diagnostics.faultSupport,
              message,
              status: "unsupported",
            },
          ],
          {
            ...planAttribution(manifest.adapterId, plan),
            unsupported: { code: error.code, message },
          }
        );
      }
      const assertionResults = [
        ...(error instanceof ServerClockMismatchError ||
        error instanceof ServerClockUnverifiedError
          ? [
              {
                assertionId: diagnostics.serverClock,
                message,
                status: "fail" as const,
              },
            ]
          : []),
        ...(error instanceof NativeOperationError
          ? [
              {
                assertionId: diagnostics.nativeError,
                message,
                status: "fail" as const,
              },
            ]
          : []),
        ...check.assertions.map((assertion, index) => ({
          assertionId: assertionId(check.checkId, index, assertion.kind),
          message,
          status: "fail" as const,
        })),
        ...compiledCheck.requiredEvidence.map((path) => ({
          assertionId: requiredEvidenceAssertionId(check.checkId, path),
          message,
          status: "fail" as const,
        })),
      ];

      const primary = primaryError(error);
      return createCheckResult(check.checkId, assertionResults, {
        ...(primary instanceof ArgumentResolutionError
          ? {
              verificationError: primary.message,
              ...(error instanceof CleanupError
                ? { cleanupError: readErrorMessage(error.cleanupError) }
                : {}),
            }
          : { adapterError: readAdapterFailure(error) }),
        ...planAttribution(manifest.adapterId, plan),
      });
    }
  };

  const classifyFailure = (
    recorder: CheckRecorder,
    checkStderr: string
  ): ConformanceFailureClassification => {
    const thrown = primaryError(recorder.thrown);

    if (
      thrown instanceof ProcessStartError ||
      thrown instanceof StorageResourceError
    ) {
      return "environment";
    }

    if (
      thrown instanceof ArgumentResolutionError ||
      thrown instanceof MissingFaultActivationError ||
      thrown instanceof SeamDidNotHoldError
    ) {
      return "verification";
    }

    if (thrown instanceof ObservationEncodingError) {
      return "adapter_protocol";
    }
    if (
      thrown instanceof NativeOperationError ||
      thrown instanceof ServerClockMismatchError
    ) {
      return "implementation";
    }

    const signals = [
      checkStderr,
      ...recorder.operationErrors.map((error) => JSON.stringify(error)),
      ...(thrown === undefined
        ? []
        : [
            readErrorMessage(thrown),
            JSON.stringify(readAdapterFailure(thrown)),
          ]),
    ];

    if (signals.some((signal) => ENVIRONMENT_FAILURE.test(signal))) {
      return "environment";
    }

    if (thrown !== undefined) {
      return "adapter_protocol";
    }

    return recorder.diagnoses.some(
      ({ evaluation, unresolved }) => evaluation.status === "fail" && unresolved
    )
      ? "verification"
      : "implementation";
  };

  const createFailure = async (
    client: StepExecutionClient,
    mark: AdapterTranscriptMark,
    recorder: CheckRecorder,
    replay: string,
    storageRef?: string,
    supervisor?: StepExecutionSupervisor
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  ): Promise<ConformanceFailure> => {
    const exit = await (supervisor?.latestClient() ?? client).exitStatus();
    const operands = recorder.diagnoses
      .filter(({ evaluation }) => evaluation.status === "fail")
      .flatMap(({ operands: entries }) => entries);
    const stderr =
      recorder.processes === undefined
        ? (supervisor?.stderr() ?? client.stderrSince(mark))
        : [...recorder.processes]
            .map(([name, traceProcess]) => `${name}: ${traceProcess.stderr()}`)
            .join("\n");
    const stderrTail = stderr.slice(-STDERR_TAIL_CHARS);

    return {
      ...(recorder.arguments.length > 0
        ? { arguments: recorder.arguments }
        : {}),
      classification: classifyFailure(recorder, stderr),
      ...(recorder.faults.armed.length === 0
        ? {}
        : {
            fault: {
              activations: recorder.faults.activations,
              armed: recorder.faults.armed,
              receipts: recorder.faults.receipts,
            },
          }),
      ...(exit === undefined ? {} : { exit }),
      frameLog:
        recorder.processes === undefined
          ? (supervisor?.frames() ?? client.framesSince(mark))
          : [...recorder.processes].flatMap(([name, traceProcess]) =>
              traceProcess
                .frames()
                .map((frame) => ({ ...frame, process: name }))
            ),
      ...(recorder.observation.length > 0
        ? { observation: recorder.observation }
        : {}),
      ...(operands.length > 0 ? { operands } : {}),
      replay,
      ...(storageRef === undefined ? {} : { storageRef }),
      ...(stderrTail.length > 0 ? { stderrTail } : {}),
    };
  };

  const recordMissingFaultActivation = (
    recorder: CheckRecorder,
    checkResult: ConformanceCheckResult
  ): ConformanceCheckResult => {
    const missing = recorder.faults.missing();
    const missingBlockedFault = recorder.faults.armed.some(
      (arming) =>
        arming.mode === "block" &&
        !recorder.faults.isActivated(arming.token, arming.process, arming.epoch)
    );
    if (
      missing.length > 0 &&
      !(primaryError(recorder.thrown) instanceof SeamDidNotHoldError) &&
      (missingBlockedFault ||
        recorder.thrown === undefined ||
        primaryError(recorder.thrown) instanceof MissingFaultActivationError)
    ) {
      const rejection = new MissingFaultActivationError(
        `armed faults never activated: ${missing.join(", ")}`
      );
      if (
        recorder.thrown === undefined ||
        primaryError(recorder.thrown) instanceof MissingFaultActivationError
      ) {
        recorder.thrown = rejection;
      }
      return createCheckResult(
        checkResult.checkId,
        [
          ...checkResult.assertionResults,
          {
            assertionId: diagnosticAssertionIds(checkResult.checkId)
              .faultActivation,
            message: rejection.message,
            status: "fail",
          },
        ],
        {
          ...checkResult.details,
          experimentStatus: "invalid",
          rejection: { code: rejection.code, tokens: missing },
        }
      );
    }
    return checkResult;
  };

  const runCheck = async (
    client: StepExecutionClient,
    manifest: AdapterManifest,
    plan: CompiledConformancePlan,
    compiledCheck: CompiledConformancePlanCheck,
    replay: string,
    recordCertification: boolean,
    assertionDependencies: AssertionEvaluationDependencies,
    storageRef?: string,
    supervisor?: StepExecutionSupervisor
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
  ): Promise<ConformanceCheckResult> => {
    const mark = client.markTranscript();
    const recorder: CheckRecorder = {
      arguments: [],
      diagnoses: [],
      faults: createFaultActivationTracker(),
      observation: [],
      operationErrors: [],
      serverClockMeasurements: [],
      recordCertification,
      ...(!recordCertification || storageRef === undefined
        ? {}
        : { storageIdentity: { kind: manifest.storage, storageRef } }),
      schedule: [],
    };
    let checkResult = await executeCheck(
      client,
      manifest,
      plan,
      compiledCheck,
      recorder,
      assertionDependencies,
      storageRef,
      supervisor
    );

    checkResult = recordMissingFaultActivation(recorder, checkResult);
    const failure = primaryError(recorder.thrown);
    if (failure instanceof SeamDidNotHoldError) {
      checkResult = createCheckResult(
        checkResult.checkId,
        checkResult.assertionResults,
        {
          ...checkResult.details,
          experimentStatus: "invalid",
          rejection: { code: failure.code, message: failure.message },
        }
      );
    }
    if (recorder.faults.armed.length > 0) {
      checkResult = {
        ...checkResult,
        details: {
          ...checkResult.details,
          fault: {
            activations: recorder.faults.activations,
            armed: recorder.faults.armed,
            receipts: recorder.faults.receipts,
          },
        },
      };
    }
    if (recordCertification) {
      if (
        recorder.schedule.length === 0 &&
        (compiledCheck.check.steps?.length ?? 0) === 0 &&
        checkResult.status === "pass"
      ) {
        recorder.schedule.push({
          action: "dispatch",
          arrivalSequence: client.latestArrivalSequence(),
          operation: compiledCheck.check.operation,
          process: "primary",
          stepId: "dispatch",
        });
      }
      checkResult = {
        ...checkResult,
        details: {
          ...checkResult.details,
          schedule: recorder.schedule,
          traceObservations: recorder.observation,
          ...(recorder.serverClockMeasurements.length === 0
            ? {}
            : { serverClockMeasurements: recorder.serverClockMeasurements }),
          ...(recorder.processes === undefined
            ? {}
            : {
                processes: [...recorder.processes].map(
                  ([name, traceProcess]) => ({
                    name,
                    pid: traceProcess.current.pid,
                    epochs: traceProcess.history,
                    ...(traceProcess.current.exit === undefined
                      ? {}
                      : { exit: traceProcess.current.exit }),
                    stderrTail: traceProcess.stderr().slice(-STDERR_TAIL_CHARS),
                  })
                ),
              }),
          storageIdentity: recorder.storageIdentity ?? {
            kind: manifest.storage ?? "none",
          },
        },
      };
    }
    if (checkResult.status !== "fail") {
      return checkResult;
    }

    return {
      ...checkResult,
      failure: await createFailure(
        client,
        mark,
        recorder,
        replay,
        storageRef,
        supervisor
      ),
    };
  };

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  type RunnerContext = AssertionContext & {
    capture?: Readonly<Record<string, unknown>>;
  };

  interface TraceProcess {
    client: StepExecutionClient;
    instances: Map<string, unknown>;
    running: boolean;
    supervisor?: StepExecutionSupervisor;
    clocks: Map<string, { domain: string; source?: string; nowMs?: number }>;
    started: Map<string, string>;
    faultAttempts: Map<string, FaultAttempt>;
  }

  interface StartedTraceOperation {
    arguments: unknown;
    process: string;
    stepId: string;
    instance: string;
  }

  const handleCaptureReference = (
    step: ConformancePlanStep
  ): string | undefined => {
    const handle = step.arguments?.operationHandle;
    if (
      !isRecord(handle) ||
      typeof handle.$ref !== "string" ||
      !handle.$ref.startsWith("capture.")
    ) {
      return undefined;
    }
    return handle.$ref.slice("capture.".length);
  };

  const routeHandleOwner = (
    step: ConformancePlanStep,
    starts: ReadonlyMap<string, StartedTraceOperation>
  ): { owner: StartedTraceOperation | undefined; processName: string } => {
    const captureName = handleCaptureReference(step);
    const owner =
      captureName === undefined ? undefined : starts.get(captureName);
    const routed =
      step.action === "await" ||
      step.action === "cancel" ||
      step.operation === "kernel.barrier.wait";
    if (!routed) {
      return { owner, processName: step.process ?? "primary" };
    }
    if (owner === undefined) {
      throw new ArgumentResolutionError("handle has no owning process");
    }
    if (step.instance !== undefined && step.instance !== owner.instance) {
      throw new ArgumentResolutionError("handle belongs to another instance");
    }
    if (step.process !== undefined && step.process !== owner.process) {
      throw new ArgumentResolutionError("handle belongs to another process");
    }
    return { owner, processName: owner.process };
  };

  const barrierProcessName = (
    step: ConformancePlanStep,
    steps: readonly ConformancePlanStep[],
    starts: ReadonlyMap<string, StartedTraceOperation>
  ): string | undefined => {
    if (step.action === "barrier") {
      const first = step.participants?.[0];
      const start = steps.find(
        (candidate) =>
          candidate.action === "start" && candidate.stepId === first
      );
      if (start === undefined) {
        throw new ArgumentResolutionError("barrier names an unknown start");
      }
      return start.process ?? "primary";
    }
    if (step.action === "release") {
      const arm = steps.find(
        (candidate) =>
          candidate.action === "barrier" &&
          candidate.barrierId === step.barrierId
      );
      const first = (step.participants ?? arm?.participants)?.[0];
      const start = first === undefined ? undefined : starts.get(first);
      if (start === undefined) {
        throw new ArgumentResolutionError("release has no owning process");
      }
      return start.process;
    }
    return undefined;
  };

  const instanceScope = (
    step: ConformancePlanStep,
    input: unknown
  ): string | undefined => {
    const scope = isRecord(input) ? input.scope : undefined;
    if (
      step.instance !== undefined &&
      (typeof scope !== "string" || scope.length === 0)
    ) {
      throw new ArgumentResolutionError(
        "named instance requires an explicit scope"
      );
    }
    return typeof scope === "string" ? scope : undefined;
  };

  const groupBarrierParticipants = (
    step: ConformancePlanStep,
    steps: readonly ConformancePlanStep[]
  ): { process: string; instance: string; participants: string[] }[] => {
    const participants = step.participants ?? [];
    const grouped = new Map<
      string,
      { process: string; instance: string; participants: string[] }
    >();
    for (const id of participants) {
      const target = steps.find(
        (candidate) => candidate.stepId === id && candidate.action === "start"
      );
      if (target === undefined) {
        throw new ArgumentResolutionError("barrier names an unknown start");
      }
      const name = target.process ?? "primary";
      const instance = target.instance ?? "primary";
      const key = JSON.stringify([name, instance]);
      const group = grouped.get(key) ?? {
        process: name,
        instance,
        participants: [],
      };
      group.participants.push(id);
      grouped.set(key, group);
    }
    return [...grouped.values()];
  };

  const destroyProcessInstances = async (
    traceProcess: TraceProcess,
    failures: unknown[]
  ): Promise<void> => {
    if (!traceProcess.running) {
      return;
    }
    for (const handle of [...traceProcess.instances.values()].reverse()) {
      try {
        await traceProcess.client.destroyInstance(handle);
      } catch (error: unknown) {
        failures.push(error);
      }
    }
  };

  const runMultiTraceCheck = async (
    dependencies: MultiTraceDependencies,
    initialClient: StepExecutionClient,
    manifest: AdapterManifest,
    plan: CompiledConformancePlan,
    compiledCheck: CompiledConformancePlanCheck,
    recorder: CheckRecorder,
    storageRef?: string,
    supervisor?: StepExecutionSupervisor
  ): Promise<ConformanceCheckResult> => {
    const {
      appendCleanupFailure,
      assertionDependencies,
      barrierReceipt,
      bindControlInstance,
      clearEpochHandles,
      createAdapterControls,
      createAdapterInput,
      createTraceStepRequest,
      diagnoseTraceStep,
      isLifecycleAction,
      observeTraceStep,
      readEvaluations,
      recordFaultAttemptHandles,
      recordFaultAttempts,
      recordSchedule,
      rejectLegacySelectors,
      rememberClock,
      runLifecycleStep,
      validateOperationInput,
      withCheckCleanup,
    } = dependencies;
    const { check } = compiledCheck;
    const steps = check.steps ?? [];
    if (steps.some((step) => step.arguments !== undefined)) {
      rejectLegacySelectors(check.input);
    }
    const baseInput = createAdapterInput(plan, compiledCheck);
    const substrateRef = storageRef ?? `memory-${crypto.randomUUID()}`;
    const initialInstance = await initialClient.createInstance(
      {},
      { storageRef: substrateRef }
    );
    const processes = new Map<string, TraceProcess>([
      [
        "primary",
        {
          client: initialClient,
          instances: new Map([["primary", initialInstance]]),
          running: true,
          supervisor,
          clocks: new Map(),
          started: new Map(),
          faultAttempts: new Map(),
        },
      ],
    ]);
    if (supervisor !== undefined) {
      recorder.processes = new Map([["primary", supervisor]]);
    }
    if (recorder.recordCertification) {
      recorder.storageIdentity = {
        kind: manifest.storage ?? "none",
        instance: initialInstance,
        ...(storageRef === undefined ? {} : { storageRef }),
      };
    }
    const trace: Record<
      string,
      AssertionContext & { outcome: OperationOutcome }
    > = {};
    const traceAdapterErrors: Record<string, unknown> = {};
    const arrivals: Record<string, number> = {};
    const captureStore = createCaptureStore();
    const captures = captureStore.values;
    const handleCaptures: Record<string, string> = Object.create(null);
    const starts = new Map<string, StartedTraceOperation>();
    const startsByStep = new Map<string, StartedTraceOperation>();
    const awaited = new Map<string, CollectedAwait>();
    const awaitStarts = new Map<string, string>();
    const barriers = createBarrierSteps(handleCaptures);
    const argumentRoots: ArgumentRoots = {
      capture: captures,
      fixture:
        check.fixture === undefined
          ? undefined
          : plan.fixtures.get(check.fixture),
      input: check.input,
    };
    let arrival = 0;
    const getProcess = (name: string): TraceProcess => {
      const value = processes.get(name);
      if (value === undefined || !value.running) {
        throw new ArgumentResolutionError(`process ${name} is not running`);
      }
      return value;
    };
    const exits = () =>
      Object.fromEntries(
        [...processes].map(([name, traceProcess]) => [
          name,
          Object.fromEntries(
            (traceProcess.supervisor?.history ?? []).flatMap((entry) =>
              ((exit) => (exit === undefined ? [] : [[entry.epoch, exit]]))(
                entry.hostExit ?? entry.exit
              )
            )
          ),
        ])
      );
    const record = async (
      step: ConformancePlanStep,
      context: AssertionContext,
      outcome: OperationOutcome,
      traceProcess: string,
      input: unknown
    ): Promise<void> => {
      arrival += 1;
      arrivals[step.stepId] = arrival;
      recordSchedule(
        recorder,
        step,
        arrival,
        input,
        traceProcess,
        barrierReceipt(step, outcome, context)
      );
      trace[step.stepId] = { ...context, outcome };
      if (outcome.kind === "error") {
        traceAdapterErrors[step.stepId] = outcome.error;
      }
      recordStepCaptures(step.capture, context, captureStore);
      // Step diagnosis is awaited here, inside the serial step loop, so step
      // assertions resolve before the next step executes and before the final
      // check verdict reads the recorder — the same ordering the single-trace
      // runner has. Integrity assertions digest asynchronously and evaluate
      // against the identity recipes injected at the runner boundary; dropping
      // either the await or the dependencies loses or falsifies step verdicts.
      await diagnoseTraceStep(
        check,
        step,
        context,
        arrivals,
        captures,
        recorder,
        assertionDependencies
      );
    };
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
    const visitStep = async (step: ConformancePlanStep): Promise<void> => {
      argumentRoots.capture = { ...captures, ...handleCaptures };
      const {
        contextInput,
        input: projectedInput,
        inspectQuery,
      } = createTraceStepRequest(step, check, baseInput, trace, argumentRoots);
      const catalogOperation = plan.catalog?.operations.get(step.operation);
      const controls = {
        ...createAdapterControls(compiledCheck),
        ...step.controls,
      };
      const spawnProcess = async (): Promise<boolean> => {
        if (step.action === "spawn") {
          if (
            step.process === undefined ||
            processes.has(step.process) ||
            supervisor === undefined ||
            storageRef === undefined ||
            step.operation !== "kernel.process.spawn"
          ) {
            throw new ArgumentResolutionError(
              "spawn requires a new named process and supervised durable storage"
            );
          }
          const spawned = await supervisor.fork();
          recorder.processes?.set(step.process, spawned);
          processes.set(step.process, {
            client: spawned.client,
            instances: new Map(),
            running: true,
            supervisor: spawned,
            clocks: new Map(),
            started: new Map(),
            faultAttempts: new Map(),
          });
          const outcome: OperationOutcome = {
            kind: "result",
            value: { result: {} },
          };
          validateObservation(catalogOperation, { result: {} }, true);
          recorder.observation.push({
            operation: step.operation,
            stepId: step.stepId,
            outcome,
          });
          await record(
            step,
            { result: {}, processExitsByProcess: exits() },
            outcome,
            step.process,
            {}
          );
          return true;
        }
        return false;
      };
      if (await spawnProcess()) {
        return;
      }
      const route = () => {
        const { owner, processName: defaultProcess } = routeHandleOwner(
          step,
          starts
        );
        const processName =
          barrierProcessName(step, steps, startsByStep) ?? defaultProcess;
        const traceProcess =
          step.action === "respawn" || step.action === "collect"
            ? processes.get(processName)
            : getProcess(processName);
        if (traceProcess === undefined) {
          throw new ArgumentResolutionError(`unknown process ${processName}`);
        }
        return { owner, processName, traceProcess };
      };
      const { owner, processName, traceProcess } = route();
      const instanceName = step.instance ?? owner?.instance ?? "primary";
      if (
        step.action !== "createInstance" &&
        step.instance !== undefined &&
        !traceProcess.instances.has(instanceName)
      ) {
        throw new ArgumentResolutionError(`unknown instance ${instanceName}`);
      }
      const instance = traceProcess.instances.get(instanceName);
      const rawInput = barriers.input(step, projectedInput);
      const input = bindControlInstance(catalogOperation, rawInput, instance);
      recorder.arguments.push({
        input,
        ...(inspectQuery === undefined ? {} : { inspectQuery }),
        operation: step.operation,
        stepId: step.stepId,
      });
      const runCreateInstance = async (): Promise<boolean> => {
        if (step.action !== "createInstance") {
          return false;
        }
        if (
          step.operation !== "kernel.instance.create" ||
          traceProcess.instances.has(instanceName)
        ) {
          throw new ArgumentResolutionError("duplicate instance name");
        }
        const problem = controlInputProblem(catalogOperation, input);
        if (problem !== undefined) {
          throw new ArgumentResolutionError(problem);
        }
        const scope = instanceScope(step, input);
        const created = await traceProcess.client.createInstance(
          {},
          {
            storageRef: substrateRef,
            ...(typeof scope === "string" ? { scope } : {}),
          }
        );
        traceProcess.instances.set(instanceName, created);
        const outcome: OperationOutcome = {
          kind: "result",
          value: { result: {} },
        };
        validateObservation(catalogOperation, { result: {} }, true);
        recorder.observation.push({
          operation: step.operation,
          stepId: step.stepId,
          outcome,
        });
        await record(
          step,
          { result: {}, processExitsByProcess: exits() },
          outcome,
          processName,
          input
        );
        return true;
      };
      const runLifecycleControl = async (): Promise<boolean> => {
        if (isLifecycleAction(step.action)) {
          const state = await runLifecycleStep({
            action: step.action,
            catalogOperation,
            clocks: traceProcess.clocks,
            faultAttempts: traceProcess.faultAttempts,
            processName,
            instanceName,
            input,
            recorder,
            timeoutMs: Math.min(controls.deadlineMs ?? 10_000, 10_000),
            state: {
              client: traceProcess.client,
              instance,
              processRunning: traceProcess.running,
            },
            step,
            storageRef,
            supervisor: traceProcess.supervisor,
          });
          traceProcess.client = state.client;
          if (
            step.action === "restart" ||
            step.action === "kill" ||
            step.action === "respawn"
          ) {
            traceProcess.instances.clear();
          }
          if (state.instance !== undefined) {
            traceProcess.instances.set(instanceName, state.instance);
          }
          traceProcess.running = state.processRunning;
          clearEpochHandles(
            step.action,
            traceProcess.started,
            traceProcess.faultAttempts
          );
          const outcome: OperationOutcome = {
            kind: "result",
            value: { result: {} },
          };
          validateObservation(catalogOperation, { result: {} }, true);
          recorder.observation.push({
            operation: step.operation,
            stepId: step.stepId,
            outcome,
          });
          await record(
            step,
            { result: {}, processExitsByProcess: exits() },
            outcome,
            processName,
            input
          );
          return true;
        }
        return false;
      };
      if ((await runCreateInstance()) || (await runLifecycleControl())) {
        return;
      }
      const runCollect = async (): Promise<boolean> => {
        if (step.action === "collect") {
          const result = collectOutcomes(
            step.participants ?? [],
            awaited,
            (id) => {
              const start = awaitStarts.get(id);
              return start !== undefined && barriers.eligible(start);
            }
          );
          validateObservation(catalogOperation, { result }, true);
          const outcome: OperationOutcome = {
            kind: "result",
            value: { result },
          };
          recorder.observation.push({
            operation: step.operation,
            stepId: step.stepId,
            outcome,
          });
          await record(
            step,
            { input: baseInput.checkInput, fixture: baseInput.fixture, result },
            outcome,
            "primary",
            input
          );
          return true;
        }
        return false;
      };
      if (await runCollect()) {
        return;
      }
      validateOperationInput(step, catalogOperation, input);
      const runHandle = async (): Promise<boolean> => {
        if (step.action === "start" || step.action === "cancel") {
          traceProcess.client.setLosslessObservations(
            catalogOperation !== undefined
          );
          recordFaultAttempts(
            step,
            traceProcess.client,
            recorder,
            traceProcess.faultAttempts,
            processName,
            traceProcess.supervisor?.current.epoch ?? 1
          );
          const receipt = await runOperationHandleStep(
            traceProcess.client,
            step,
            input,
            instance,
            traceProcess.started,
            controls.deadlineMs
          );
          arrival += 1;
          arrivals[step.stepId] = arrival;
          recordSchedule(recorder, step, arrival, input, processName);
          if (receipt.kind === "started") {
            recordFaultAttemptHandles(
              traceProcess.faultAttempts,
              receipt.operationHandle
            );
            recordHandleCapture(
              step.handleCapture,
              receipt.operationHandle,
              captureStore,
              handleCaptures
            );
            barriers.started(step.stepId, step.handleCapture, processName);
            if (step.handleCapture !== undefined) {
              const started = {
                arguments: projectedInput,
                process: processName,
                stepId: step.stepId,
                instance: instanceName,
              };
              starts.set(step.handleCapture, started);
              startsByStep.set(step.stepId, started);
            }
          }
          return true;
        }
        return false;
      };
      if (await runHandle()) {
        return;
      }
      const observed: StepObservationRecord = {
        operation: step.operation,
        stepId: step.stepId,
      };
      recorder.observation.push(observed);
      const observe = async (
        name: string,
        value: unknown,
        selectedName = instanceName
      ) => {
        const target = getProcess(name);
        const selectedInstance = target.instances.get(selectedName);
        return await observeTraceStep({
          catalogOperation,
          check,
          client: target.client,
          contextInput,
          controls,
          input: bindControlInstance(catalogOperation, value, selectedInstance),
          inspectQuery,
          instance: selectedInstance,
          instanceName: selectedName,
          observed,
          processName: name,
          processEpoch: target.supervisor?.current.epoch ?? 1,
          recorder,
          startedOperations: target.started,
          step,
        });
      };
      const armBarrier = async (): Promise<
        Awaited<ReturnType<typeof observe>>
      > => {
        let first: Awaited<ReturnType<typeof observe>> | undefined;
        for (const group of groupBarrierParticipants(step, steps)) {
          const name = group.process;
          const value = {
            barrierId: step.barrierId,
            seam: step.seam,
            participants: group.participants,
          };
          const current = await observe(name, value, group.instance);
          if (current.outcome.kind !== "result") {
            throw new ArgumentResolutionError("barrier arming failed");
          }
          barriers.observe(step, value, current.outcome, name);
          first ??= current;
        }
        if (first === undefined) {
          throw new ArgumentResolutionError("barrier has no participants");
        }
        return first;
      };
      const retainRelease = (
        first: Awaited<ReturnType<typeof observe>> | undefined,
        current: Awaited<ReturnType<typeof observe>>,
        processName: string
      ): Awaited<ReturnType<typeof observe>> => {
        if (first === undefined) {
          observed.process = processName;
          return current;
        }
        recorder.observation.push({
          operation: step.operation,
          stepId: step.stepId,
          process: processName,
          outcome: current.outcome,
          events: current.extraEvents,
        });
        return first;
      };
      const releaseBarrier = async (): Promise<
        Awaited<ReturnType<typeof observe>>
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: step-execution semantics moved verbatim from the runner; the factory closure adds one nesting level to inherited complexity the epic does not redesign
      > => {
        if (!(isRecord(rawInput) && Array.isArray(rawInput.operationHandles))) {
          throw new ArgumentResolutionError("invalid release input");
        }
        const operationHandles = rawInput.operationHandles;
        const participants =
          step.participants ??
          steps.find(
            (candidate) =>
              candidate.action === "barrier" &&
              candidate.barrierId === step.barrierId
          )?.participants ??
          [];
        const releases = participants.map((id, index) => {
          const start = startsByStep.get(id);
          const handle = operationHandles[index];
          if (start === undefined || typeof handle !== "string") {
            throw new ArgumentResolutionError("release has no owning process");
          }
          return { process: start.process, instance: start.instance, handle };
        });
        if (releases.length === 0) {
          throw new ArgumentResolutionError(
            "barrier release has no participants"
          );
        }
        const responses = await Promise.all(
          releases.map(async (release) => ({
            process: release.process,
            current: await observe(
              release.process,
              {
                barrierId: step.barrierId,
                operationHandles: [release.handle],
              },
              release.instance
            ),
          }))
        );
        let first: Awaited<ReturnType<typeof observe>> | undefined;
        for (const responseEntry of responses) {
          const traceProcess = responseEntry.process;
          const current = responseEntry.current;
          if (current.outcome.kind !== "result") {
            throw new ArgumentResolutionError("barrier release failed");
          }
          first = retainRelease(first, current, traceProcess);
        }
        if (first === undefined) {
          throw new ArgumentResolutionError(
            "barrier release has no participants"
          );
        }
        barriers.released(step);
        observed.outcome = first.outcome;
        observed.events = first.extraEvents;
        return first;
      };
      let response: Awaited<ReturnType<typeof observe>>;
      switch (step.action) {
        case "barrier":
          response = await armBarrier();
          break;
        case "release":
          response = await releaseBarrier();
          break;
        default:
          response = await observe(processName, rawInput);
          barriers.observe(step, input, response.outcome, processName);
      }
      const recordOutcomeState = (): void => {
        rememberClock(
          step,
          response.outcome,
          projectedInput,
          traceProcess.clocks
        );
        if (step.action === "await" && owner !== undefined) {
          awaited.set(step.stepId, {
            arguments: owner.arguments,
            process: owner.process,
            outcome: response.outcome,
          });
          awaitStarts.set(step.stepId, owner.stepId);
        }
      };
      recordOutcomeState();
      await record(
        step,
        {
          ...response.context,
          events: response.context.events ?? response.extraEvents,
        },
        response.outcome,
        processName,
        rawInput
      );
    };
    return await withCheckCleanup(
      async () => {
        for (const step of steps) {
          await visitStep(step);
        }
        const processExitsByProcess = exits();
        const context: RunnerContext = {
          arrivals,
          capture: captures,
          evidence: { trace },
          faultActivations: recorder.faults.activations,
          processExits: processExitsByProcess.primary,
          processExitsByProcess,
          fixture: baseInput.fixture,
          input: baseInput.checkInput,
          result: { trace },
          scenario: baseInput.scenario,
          state: { trace },
        };
        recorder.diagnoses.push(
          ...(await diagnoseAssertionsAsync(
            check,
            context,
            assertionDependencies
          )),
          ...diagnoseRequiredEvidence(
            compiledCheck,
            context,
            plan.catalog?.operations.has(check.operation) === true
          )
        );
        return createCheckResult(check.checkId, readEvaluations(recorder), {
          ...planAttribution(manifest.adapterId, plan),
          ...(recorder.recordCertification &&
          Object.keys(traceAdapterErrors).length > 0
            ? { adapterErrors: traceAdapterErrors }
            : {}),
          traceStepIds: Object.keys(trace),
        });
      },
      async () => {
        const failures: unknown[] = [];
        for (const [name, traceProcess] of [...processes].reverse()) {
          await destroyProcessInstances(traceProcess, failures);
          try {
            if (name !== "primary") {
              await traceProcess.supervisor?.close();
            }
          } catch (error: unknown) {
            failures.push(error);
          }
        }
        if (failures.length === 1) {
          throw failures[0];
        }
        if (failures.length > 1) {
          throw new AggregateError(
            failures,
            `process cleanup failed: ${failures.map(readErrorMessage).join("; ")}`
          );
        }
      },
      (result, error) => {
        if (result.status !== "fail") {
          recorder.thrown = error;
        }
        return appendCleanupFailure(result, error);
      }
    );
  };

  return {
    classifyFailure,
    isLifecycleAction,
    createFailure,
    executeCheck,
    recordMissingFaultActivation,
    runCheck,
    runTraceCheck,
    validateAdapterHandshake,
  };
};

/** Composed portable step-execution engine surface. */
export type StepExecution = ReturnType<typeof createStepExecution>;
