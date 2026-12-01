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

import { randomUUID } from "node:crypto";
import nodePath from "node:path";
import process from "node:process";

import {
  createCheckResult,
  createConformanceEvidenceSummary,
  deriveConformanceRunStatus,
} from "../../scripts/lib/conformance-contract.js";
import type {
  ConformanceCheckResult,
  ConformanceEvidence,
} from "../../scripts/lib/conformance-contract.js";
import { createVerificationLogs } from "../../scripts/lib/verification-logs.js";
import { beginCertificate } from "../certification/bundle.js";
import {
  CERTIFICATION_MANIFEST_PATH,
  findCertifiedEntriesForAdapter,
  readCertificationManifest,
} from "../certification/certification-manifest.js";
import { finalizeProfileBundles } from "../certification/profile-bundles.js";
import {
  assertProfileClaimInventory,
  findProfileSelectionFailures,
  readClaimedProfiles,
  readProfileAuthority,
} from "../certification/profile.js";
import type { CertificationProfile } from "../certification/profile.js";
import {
  certifiedSelectionPassed,
  requiredCertificatesPassed,
  writeRunOutput,
} from "../certification/run-output.js";
import type { CertificationAuthorityInput } from "../certification/schema-validation.js";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.js";
import {
  controlInputProblem,
  operationInputProblem,
} from "../plan-compiler/control-input.js";
import type {
  CompiledConformancePlan,
  CompiledConformancePlanCheck,
} from "../plan-compiler/index.js";
import {
  adapterCommand,
  JsonRpcAdapterClient,
  previewFrames,
} from "./adapter-client.js";
import type { AdapterManifest } from "./adapter-client.js";
import { loadPacketAssertionDependencies } from "./assertion-dependencies.js";
import type {
  AssertionDiagnosis,
  AssertionEvaluationDependencies,
} from "./assertion-engine/index.js";
import { needsServerClock, selectCheck } from "./check-selection.js";
import type { createFaultActivationTracker } from "./fault-activation.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";
import { validateObservation } from "./observation-encoding.js";
import { ProcessStartError, ProcessSupervisor } from "./process-supervisor.js";
import { readAdapterManifest, readPlans } from "./run-plans.js";
import {
  CleanupError,
  StorageResourceError,
  withCheckStorage,
  postgresServerClockMs,
  postgresServerVersion,
  withCleanup,
} from "./storage-resource.js";

interface CliOptions {
  adapter: string;
  allowFailingEvidence: boolean;
  captureObservations: boolean;
  capabilities: string[];
  certificationManifest: string;
  checks: string[];
  concurrency: number;
  controlReport?: string;
  evidenceOut?: string;
  packets: string[];
  plans: string[];
  requireCertified: boolean;
  shard?: {
    count: number;
    index: number;
  };
  summaryOnly: boolean;
}

interface ScheduledCheck {
  compiledCheck: CompiledConformancePlanCheck;
  index: number;
  plan: CompiledConformancePlan;
}

interface RunResult {
  checkResult: ConformanceCheckResult;
  index: number;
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
  processes?: Map<string, ProcessSupervisor>;
  storageIdentity?: unknown;
  thrown?: unknown;
}

const STDERR_TAIL_CHARS = 4096;
const _ENVIRONMENT_FAILURE =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|ENOSPC|connection refused|could not connect|too many clients|failed to provision|provisioning failed/iu;
const SHELL_SAFE = /^[\w@%+=:,./-]+$/u;

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireValue = (value: string | undefined, flag: string): string => {
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }

  return value;
};

const parsePositiveInteger = (value: string): number => {
  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`expected positive integer, received ${value}`);
  }

  return parsed;
};

const parseShard = (value: string): { count: number; index: number } => {
  const [indexText, countText] = value.split("/");
  const index = parsePositiveInteger(indexText ?? "") - 1;
  const count = parsePositiveInteger(countText ?? "");

  if (index >= count) {
    throw new Error("--shard index must be less than count");
  }

  return { count, index };
};

const parseArgs = (args: readonly string[]): CliOptions => {
  const options: CliOptions = {
    adapter: "",
    allowFailingEvidence: false,
    captureObservations: false,
    capabilities: [],
    certificationManifest: CERTIFICATION_MANIFEST_PATH,
    checks: [],
    concurrency: 1,
    packets: [],
    plans: [],
    requireCertified: false,
    summaryOnly: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];

    switch (arg) {
      case "--adapter": {
        options.adapter = requireValue(next, arg);
        index += 1;
        break;
      }
      case "--packet": {
        options.packets.push(requireValue(next, arg));
        index += 1;
        break;
      }
      case "--plan": {
        options.plans.push(requireValue(next, arg));
        index += 1;
        break;
      }
      case "--check": {
        options.checks.push(requireValue(next, arg));
        index += 1;
        break;
      }
      case "--capability": {
        options.capabilities.push(requireValue(next, arg));
        index += 1;
        break;
      }
      case "--shard": {
        options.shard = parseShard(requireValue(next, arg));
        index += 1;
        break;
      }
      case "--concurrency": {
        options.concurrency = parsePositiveInteger(requireValue(next, arg));
        index += 1;
        break;
      }
      case "--certification-manifest": {
        options.certificationManifest = requireValue(next, arg);
        index += 1;
        break;
      }
      case "--control-report": {
        options.controlReport = requireValue(next, arg);
        index += 1;
        break;
      }
      case "--evidence-out": {
        options.evidenceOut = requireValue(next, arg);
        index += 1;
        break;
      }
      case "--allow-failing-evidence": {
        options.allowFailingEvidence = true;
        break;
      }
      case "--capture-observations": {
        options.captureObservations = true;
        break;
      }
      case "--require-certified": {
        options.requireCertified = true;
        break;
      }
      case "--summary-only": {
        options.summaryOnly = true;
        break;
      }
      default: {
        throw new Error(`unknown runner argument ${arg}`);
      }
    }
  }

  if (options.adapter.length === 0) {
    throw new Error("--adapter is required");
  }

  return options;
};

import { getCompiledSchemaValidator } from "./assertion-engine/schema.js";
import {
  appendCleanupFailure,
  primaryError,
  readErrorMessage,
  withCheckCleanup,
} from "./core/check-cleanup.js";
import { createStepExecution } from "./core/step-execution.js";

/** The composed portable step-execution engine for this Node driver. */
const stepExecution = createStepExecution({
  controlInputProblem,
  operationInputProblem,
  readServerClockMs: postgresServerClockMs,
  schemaCompiler: getCompiledSchemaValidator,
  validateObservation,
});

const shellQuote = (part: string): string =>
  SHELL_SAFE.test(part) ? part : `'${part.replaceAll("'", `'"'"'`)}'`;

/** A repository-root command that reruns exactly one check. */
const createReplayCommand = (options: CliOptions, checkId: string): string =>
  [
    "bun",
    "tools/conformance/harness/run.ts",
    "--adapter",
    options.adapter,
    ...options.packets.flatMap((packet) => ["--packet", packet]),
    ...options.plans.flatMap((plan) => ["--plan", plan]),
    "--check",
    checkId,
  ]
    .map(shellQuote)
    .join(" ");

const retainFailureArtifacts = async (text: string): Promise<string> => {
  const logs = await createVerificationLogs(
    nodePath.resolve(
      REPO_ROOT,
      process.env.VERIFY_LOG_DIR ?? ".cache/verification"
    )
  );
  const file = await logs.create(text);
  await logs.finish(false);
  return file;
};

/** In-band failure blocks carry a bounded frame preview. */
const previewFailure = (
  checkResult: ConformanceCheckResult
): ConformanceCheckResult =>
  checkResult.failure?.frameLog === undefined
    ? checkResult
    : {
        ...checkResult,
        failure: {
          ...checkResult.failure,
          frameLog: previewFrames(checkResult.failure.frameLog),
        },
      };

const executeScheduledCheck = async (
  client: JsonRpcAdapterClient,
  manifest: AdapterManifest,
  scheduledCheck: ScheduledCheck,
  replayFor: (checkId: string) => string,
  recordCertification: boolean,
  assertionDependencies: AssertionEvaluationDependencies
): Promise<ConformanceCheckResult> => {
  let checkStorageRef: string | undefined;
  let supervision: ProcessSupervisor | undefined;
  const execute = async (
    storageRef?: string
  ): Promise<ConformanceCheckResult> => {
    checkStorageRef = storageRef;
    const lifecycle =
      scheduledCheck.compiledCheck.check.steps?.some(
        (step) =>
          stepExecution.isLifecycleAction(step.action) ||
          step.action === "spawn"
      ) === true;
    if (!lifecycle) {
      return await stepExecution.runCheck(
        client,
        manifest,
        scheduledCheck.plan,
        scheduledCheck.compiledCheck,
        replayFor(scheduledCheck.compiledCheck.check.checkId),
        recordCertification,
        assertionDependencies,
        storageRef
      );
    }
    if (manifest.executable === undefined || storageRef === undefined) {
      throw new Error(
        "lifecycle checks require a directly executable adapter and durable storage"
      );
    }
    const supervisor = await ProcessSupervisor.start({
      executable: manifest.executable,
      args: adapterCommand(manifest).slice(1),
      cwd: REPO_ROOT,
      packetId: scheduledCheck.plan.plan.packetId,
      planVersion: scheduledCheck.plan.plan.planVersion,
      validateHandshake: (capabilities) =>
        stepExecution.validateAdapterHandshake(
          capabilities,
          manifest,
          scheduledCheck.plan.plan.packetId,
          scheduledCheck.plan.plan.planVersion
        ),
    });
    supervision = supervisor;
    const checkResult = await withCheckCleanup(
      async () =>
        await stepExecution.runCheck(
          supervisor.client,
          manifest,
          scheduledCheck.plan,
          scheduledCheck.compiledCheck,
          replayFor(scheduledCheck.compiledCheck.check.checkId),
          recordCertification,
          assertionDependencies,
          storageRef,
          supervisor
        ),
      async () => await supervisor.close(),
      (result, error) =>
        appendCleanupFailure(result, error, replayFor(result.checkId))
    );
    const processCrash =
      scheduledCheck.compiledCheck.check.steps?.some(
        (step) => step.action === "armFault" && step.arguments?.mode === "block"
      ) === true;
    const processDetails = checkResult.details?.processes;
    const completedProcesses = Array.isArray(processDetails)
      ? processDetails.map((entry: unknown) =>
          isRecord(entry) && entry.name === "primary"
            ? {
                ...entry,
                pid: supervisor.current.pid,
                epochs: supervisor.history,
                exit: supervisor.current.exit,
                stderrTail: supervisor.stderr().slice(-STDERR_TAIL_CHARS),
              }
            : entry
        )
      : [
          {
            name: "primary",
            pid: supervisor.current.pid,
            epochs: supervisor.history,
            exit: supervisor.current.exit,
            stderrTail: supervisor.stderr().slice(-STDERR_TAIL_CHARS),
          },
        ];
    return recordCertification || processCrash
      ? {
          ...checkResult,
          details: {
            ...checkResult.details,
            ...(completedProcesses === undefined
              ? {}
              : { processes: completedProcesses }),
            ...(recordCertification
              ? { storageIdentity: { kind: manifest.storage, storageRef } }
              : {}),
            process: { epochs: supervisor.history },
          },
        }
      : checkResult;
  };
  let checkResult: ConformanceCheckResult;
  try {
    let resultBeforeStorageCleanup: ConformanceCheckResult | undefined;
    const trackedExecute = async (
      ref?: string
    ): Promise<ConformanceCheckResult> => {
      const serverVersion =
        recordCertification &&
        manifest.storage === "postgres-database" &&
        ref !== undefined
          ? await postgresServerVersion(ref)
          : undefined;
      const result = await execute(ref);
      resultBeforeStorageCleanup =
        serverVersion === undefined
          ? result
          : {
              ...result,
              details: {
                ...result.details,
                storageIdentity: {
                  kind: manifest.storage,
                  storageRef: ref,
                  serverVersion,
                },
              },
            };
      return resultBeforeStorageCleanup;
    };
    checkResult =
      manifest.storage === "sqlite-directory" ||
      manifest.storage === "postgres-database"
        ? await withCheckStorage(manifest.storage, trackedExecute).catch(
            (error: unknown) => {
              if (
                error instanceof CleanupError &&
                resultBeforeStorageCleanup !== undefined
              ) {
                return appendCleanupFailure(
                  resultBeforeStorageCleanup,
                  error,
                  replayFor(resultBeforeStorageCleanup.checkId)
                );
              }
              throw error;
            }
          )
        : await trackedExecute();
  } catch (error: unknown) {
    const checkId = scheduledCheck.compiledCheck.check.checkId;
    const message = readErrorMessage(error);
    const cause = primaryError(error);
    checkResult = {
      ...createCheckResult(
        checkId,
        [{ assertionId: `${checkId}.setup`, message, status: "fail" }],
        {
          adapterId: manifest.adapterId,
          planId: scheduledCheck.plan.plan.planId,
          ...(!recordCertification || supervision === undefined
            ? {}
            : { process: { epochs: supervision.history } }),
        }
      ),
      failure: {
        classification:
          cause instanceof StorageResourceError ||
          cause instanceof ProcessStartError
            ? "environment"
            : "adapter_protocol",
        replay: replayFor(checkId),
        ...(checkStorageRef === undefined
          ? {}
          : { storageRef: checkStorageRef }),
      },
    };
  }

  return checkResult;
};

export const runScheduledChecks = async (
  manifest: AdapterManifest,
  scheduled: readonly ScheduledCheck[],
  concurrency: number,
  replayFor: (checkId: string) => string,
  recordCertification: boolean,
  assertionDependencies?: AssertionEvaluationDependencies
): Promise<RunResult[]> => {
  const dependencies =
    assertionDependencies ??
    (await loadPacketAssertionDependencies(manifest.authorityPackets));
  const results: RunResult[] = [];
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, scheduled.length);
  const workers = Array.from({ length: workerCount }, async () => {
    const client = new JsonRpcAdapterClient({
      command: adapterCommand(manifest),
      cwd: REPO_ROOT,
    });

    const owned: RunResult[] = [];
    const visit = async (): Promise<void> => {
      if (nextIndex >= scheduled.length) {
        return;
      }
      // Each worker owns one adapter process and runs checks serially inside
      // that process, preventing stateful adapters from racing inspectState.
      const scheduledCheck = scheduled[nextIndex];
      nextIndex += 1;

      if (scheduledCheck === undefined) {
        return;
      }

      const checkResult = await executeScheduledCheck(
        client,
        manifest,
        scheduledCheck,
        replayFor,
        recordCertification,
        dependencies
      );
      const result = {
        checkResult,
        index: scheduledCheck.index,
      };
      results.push(result);
      owned.push(result);
      await visit();
    };
    try {
      await withCleanup(visit, async () => await client.shutdown());
    } catch (error: unknown) {
      if (
        !(error instanceof CleanupError && error.hasResult) ||
        owned.length === 0
      ) {
        throw error;
      }
      for (const result of owned) {
        result.checkResult = appendCleanupFailure(
          result.checkResult,
          error,
          replayFor(result.checkResult.checkId)
        );
      }
    }
    if (recordCertification) {
      const exit = await client.terminationStatus();
      for (const result of owned) {
        result.checkResult = {
          ...result.checkResult,
          details: {
            ...result.checkResult.details,
            process: result.checkResult.details?.process ?? {
              pid: client.processId(),
              exit: exit ?? null,
              supervisorTerminated: client.wasTerminatedBySupervisor(),
            },
          },
        };
      }
    }
  });

  await Promise.all(workers);
  return results;
};

const validateHandshakeForSelectedPlans = async (
  manifest: AdapterManifest,
  plans: readonly CompiledConformancePlan[],
  required: boolean
): Promise<void> => {
  if (!required) {
    return;
  }

  const uniquePackets = new Map<
    string,
    { packetId: string; planVersion: string }
  >();

  for (const plan of plans) {
    const key = `${plan.plan.packetId}@@${plan.plan.planVersion}`;

    if (!uniquePackets.has(key)) {
      uniquePackets.set(key, {
        packetId: plan.plan.packetId,
        planVersion: plan.plan.planVersion,
      });
    }
  }

  const client = new JsonRpcAdapterClient({
    command: adapterCommand(manifest),
    cwd: REPO_ROOT,
  });

  try {
    const packets = [...uniquePackets.values()];
    const visit = async (index: number): Promise<void> => {
      const packet = packets[index];
      if (packet === undefined) {
        return;
      }
      client.setLosslessObservations(false);
      const capabilities = await client.initialize(
        packet.packetId,
        packet.planVersion
      );
      stepExecution.validateAdapterHandshake(
        capabilities,
        manifest,
        packet.packetId,
        packet.planVersion
      );
      await visit(index + 1);
    };
    await visit(0);
  } finally {
    await client.shutdown();
  }
};

export const selectChecks = (
  plans: readonly CompiledConformancePlan[],
  manifest: AdapterManifest,
  options: CliOptions
): {
  applicable: ScheduledCheck[];
  selection: NonNullable<ConformanceEvidence["selection"]>;
} => {
  const adapterCapabilities = new Set(manifest.capabilities);
  const requestedCapabilities = new Set(options.capabilities);
  const requestedChecks = new Set(options.checks);
  const availableCapabilities = new Set<string>();
  const availableCheckIds = new Set<string>();
  const applicable: ScheduledCheck[] = [];
  const selection: { checkId: string; selected: boolean; reason?: string }[] =
    [];
  let index = 0;

  for (const plan of [...plans].toSorted((left, right) =>
    left.plan.planId.localeCompare(right.plan.planId)
  )) {
    for (const compiledCheck of [...plan.checks].toSorted((left, right) =>
      left.check.checkId.localeCompare(right.check.checkId)
    )) {
      const { check } = compiledCheck;
      availableCheckIds.add(check.checkId);

      if (requestedChecks.size > 0 && !requestedChecks.has(check.checkId)) {
        selection.push({
          checkId: check.checkId,
          reason: "not run: outside requested checks",
          selected: false,
        });
        continue;
      }

      const requiredCapabilities = [
        ...plan.plan.applicability.capabilities,
        ...(check.capabilities ?? []),
        ...(needsServerClock(check.steps) ? ["clock.backend-server"] : []),
      ];

      for (const capability of requiredCapabilities) {
        availableCapabilities.add(capability);
      }

      const entry = selectCheck({
        adapter: adapterCapabilities,
        checkId: check.checkId,
        protocolVersion: manifest.protocol.version,
        requested: requestedCapabilities,
        required: requiredCapabilities,
        steps: check.steps,
      });
      selection.push(entry);
      if (!entry.selected) {
        continue;
      }

      applicable.push({
        compiledCheck,
        index,
        plan,
      });
      index += 1;
    }
  }

  const unknownRequestedChecks = [...requestedChecks].filter(
    (checkId) => !availableCheckIds.has(checkId)
  );

  if (unknownRequestedChecks.length > 0) {
    throw new Error(
      `unknown --check value(s): ${unknownRequestedChecks.toSorted().join(", ")}`
    );
  }

  const unknownRequestedCapabilities = [...requestedCapabilities].filter(
    (capability) => !availableCapabilities.has(capability)
  );

  if (unknownRequestedCapabilities.length > 0) {
    throw new Error(
      `unknown --capability value(s): ${unknownRequestedCapabilities.toSorted().join(", ")}`
    );
  }

  return {
    applicable,
    selection,
  };
};

const applyShard = (
  scheduled: readonly ScheduledCheck[],
  options: CliOptions
): ScheduledCheck[] => {
  const { shard } = options;

  if (shard === undefined) {
    return [...scheduled];
  }

  return scheduled.filter(
    (_entry, index) => index % shard.count === shard.index
  );
};

interface ProfileFinding {
  checkId: string;
  details: Record<string, string>;
  message: string;
  replay: string;
}

const profileReplay = (
  options: CliOptions,
  project: string | undefined,
  checkId?: string
): string => {
  if (project === undefined) {
    return checkId === undefined
      ? `bun tools/conformance/harness/run.ts --adapter ${shellQuote(options.adapter)}`
      : createReplayCommand(options, checkId);
  }
  return [
    "bun",
    "tools/conformance/certification/replay.ts",
    "--project",
    project,
    ...options.packets.flatMap((packet) => ["--packet", packet]),
    ...options.plans.flatMap((plan) => ["--plan", plan]),
    ...(checkId === undefined ? [] : ["--check", checkId]),
  ]
    .map(shellQuote)
    .join(" ");
};

const collectProfileFindings = async (
  profiles: readonly CertificationProfile[],
  plans: readonly CompiledConformancePlan[],
  selection: NonNullable<ConformanceEvidence["selection"]>,
  manifest: AdapterManifest,
  options: CliOptions,
  project: string | undefined,
  authorityInput: CertificationAuthorityInput
): Promise<ProfileFinding[]> => {
  const complete =
    options.checks.length === 0 &&
    options.capabilities.length === 0 &&
    options.packets.length === 0 &&
    options.plans.length === 0 &&
    options.shard === undefined;
  const findings: ProfileFinding[] = findProfileSelectionFailures(
    profiles,
    plans,
    selection
  ).map((failure) => ({
    checkId: `profile.${failure.profileId}.required.${failure.requiredCheckId}`,
    details: {
      profileId: failure.profileId,
      requiredCheckId: failure.requiredCheckId,
      reason: failure.reason,
    },
    message: `claimed profile ${failure.profileId} requires check ${failure.requiredCheckId}, which is not applicable: ${failure.reason}`,
    replay: profileReplay(options, project, failure.requiredCheckId),
  }));
  if (!complete || profiles.length === 0) {
    return findings;
  }
  const authority = await readProfileAuthority(
    options.packets.length > 0 ? options.packets : manifest.authorityPackets,
    authorityInput
  );
  for (const profile of profiles) {
    assertProfileClaimInventory(profile, plans, authority);
    for (const capability of profile.requiredCapabilities) {
      if (!manifest.capabilities.includes(capability)) {
        findings.push({
          checkId: `profile.${profile.profileId}.capability.${capability}`,
          details: {
            profileId: profile.profileId,
            missingCapability: capability,
            reason: `missing capability: ${capability}`,
          },
          message: `claimed profile ${profile.profileId} requires capability ${capability}`,
          replay: profileReplay(options, project),
        });
      }
    }
  }
  return findings;
};

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));
  const authoritySource = createRepositoryAuthoritySource();
  if (
    options.controlReport !== undefined &&
    options.evidenceOut === undefined
  ) {
    throw new Error(
      "--control-report requires --evidence-out for certificate bundles"
    );
  }
  const adapterManifest = await readAdapterManifest(
    options.adapter,
    authoritySource
  );
  const certificationManifest = await readCertificationManifest(
    options.certificationManifest === CERTIFICATION_MANIFEST_PATH
      ? CERTIFICATION_MANIFEST_PATH
      : nodePath.resolve(REPO_ROOT, options.certificationManifest),
    authoritySource
  );
  const authorityInput = await loadCertificationAuthorityInput(authoritySource);
  const certifiedEntries = findCertifiedEntriesForAdapter(
    certificationManifest,
    options.adapter,
    REPO_ROOT
  );
  const plans = await readPlans(adapterManifest, options, authorityInput);
  const selected = selectChecks(plans, adapterManifest, options);
  const profiles = await readClaimedProfiles(
    adapterManifest,
    options.packets.length > 0
      ? options.packets
      : adapterManifest.authorityPackets,
    authorityInput
  );
  const certifiedProfiles = profiles.filter((profile) =>
    certifiedEntries.some((entry) => entry.profile === profile.profileId)
  );
  const missingCertifiedProfiles = certifiedEntries.filter(
    (entry) =>
      entry.profile !== adapterManifest.suiteId &&
      !certifiedProfiles.some((profile) => profile.profileId === entry.profile)
  );
  const profileFindings = await collectProfileFindings(
    profiles,
    plans,
    selected.selection,
    adapterManifest,
    options,
    options.certificationManifest === CERTIFICATION_MANIFEST_PATH
      ? certificationManifest.inventory.find(
          (entry) =>
            nodePath.resolve(REPO_ROOT, entry.adapter) ===
            nodePath.resolve(REPO_ROOT, options.adapter)
        )?.project
      : undefined,
    authorityInput
  );
  for (const finding of profileFindings) {
    process.stderr.write(`${finding.message}\n`);
  }
  await validateHandshakeForSelectedPlans(
    adapterManifest,
    plans,
    selected.applicable.length === 0
  );

  const scheduled = applyShard(selected.applicable, options);
  const scheduledIds = new Set(
    scheduled.map(({ compiledCheck }) => compiledCheck.check.checkId)
  );
  const selection = selected.selection.map((entry) =>
    entry.selected && !scheduledIds.has(entry.checkId)
      ? {
          checkId: entry.checkId,
          reason: "not run: assigned to another shard",
          selected: false,
        }
      : entry
  );
  selection.push(
    ...profileFindings.map((finding) => ({
      checkId: finding.checkId,
      selected: true,
    }))
  );
  const digestsBefore = await beginCertificate(
    options,
    adapterManifest,
    certifiedProfiles
  );
  const recordCertification =
    digestsBefore !== undefined || options.captureObservations;
  const assertionDependencies = await loadPacketAssertionDependencies(
    options.packets.length > 0
      ? options.packets
      : adapterManifest.authorityPackets,
    authorityInput.source
  );
  const results = await runScheduledChecks(
    adapterManifest,
    scheduled,
    options.concurrency,
    (checkId) => createReplayCommand(options, checkId),
    recordCertification,
    assertionDependencies
  );

  const checkResults = results
    .toSorted((left, right) => left.index - right.index)
    .map((result) => result.checkResult);
  checkResults.push(
    ...profileFindings.map((finding) => ({
      ...createCheckResult(
        finding.checkId,
        [
          {
            assertionId: `${finding.checkId}.applicability`,
            status: "fail",
            message: finding.message,
          },
        ],
        finding.details
      ),
      failure: {
        classification: "verification" as const,
        replay: finding.replay,
      },
    }))
  );
  const baseSummary = createConformanceEvidenceSummary(checkResults);
  const nonApplicableCheckIds = selection
    .filter(
      (entry) => !(entry.selected || entry.reason?.startsWith("not run:"))
    )
    .map((entry) => entry.checkId);
  const summary = {
    ...baseSummary,
    applicableChecks: checkResults.length,
    nonApplicableChecks: nonApplicableCheckIds.length,
    totalChecks: checkResults.length + nonApplicableCheckIds.length,
  };
  const evidence: ConformanceEvidence = {
    adapterId: adapterManifest.adapterId,
    ...(certifiedProfiles.length === 0 ? {} : { runId: randomUUID() }),
    boundary: adapterManifest.boundary,
    capabilities: [...adapterManifest.capabilities].toSorted(),
    checkResults,
    implementationId: adapterManifest.implementationId,
    language: adapterManifest.language,
    nonApplicableCheckIds,
    selection,
    status: deriveConformanceRunStatus(summary),
    suiteId: adapterManifest.suiteId,
    suiteVersion: adapterManifest.suiteVersion,
    summary,
  };
  const bundles = await finalizeProfileBundles(
    options,
    adapterManifest,
    certifiedProfiles,
    plans,
    evidence,
    digestsBefore,
    authorityInput
  );
  if (summary.failedChecks > 0) {
    process.stderr.write(
      `conformance failure artifacts retained at ${await retainFailureArtifacts(
        `${JSON.stringify(evidence, null, 2)}\n`
      )}\n`
    );
  }

  await writeRunOutput(options, evidence, bundles, previewFailure);

  if (evidence.status === "fail" && !options.allowFailingEvidence) {
    process.exitCode = 1;
  }
  if (
    !requiredCertificatesPassed(
      options.requireCertified,
      bundles,
      missingCertifiedProfiles
    )
  ) {
    process.exitCode = 1;
  }
  if (!certifiedSelectionPassed(certifiedEntries, selected.applicable.length)) {
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  await main();
}
