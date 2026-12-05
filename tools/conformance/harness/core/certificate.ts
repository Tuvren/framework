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

/** Portable certificate decision semantics: profile pass evaluation, evidence satisfaction, process completion evaluation, and bundle assembly predicates. */

import type { AdapterManifest } from "./adapter-manifest.js";
import type { CertificateDigests } from "./certification-digests.js";
import type {
  ConformanceCheckResult,
  ConformanceRunStatus,
  UndetectedClaim,
} from "./evidence.js";
import { isObservedHostExit } from "./host-exit.js";
import type { CompiledConformancePlan } from "./plan.js";
import { assertUndetectedClaimsMatch } from "./profile.js";
import type { CertificationProfile } from "./profile.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type CertificateTransport = "stdio" | "in-process" | "host";

export interface CertificateProcessBoundary {
  readonly kind: string;
  readonly description: string;
}

export interface BundleFields {
  certificate?: {
    complete: boolean;
    profile: string;
    status: "certified" | "uncertified";
  };
  digests?: CertificateDigests;
  environment?: Record<string, unknown>;
  negativeControlRunId?: string;
  controlRunExecution?: "in-process";
  undetectedClaims?: readonly UndetectedClaim[];
}

export interface CertificateSnapshot {
  digests?: CertificateDigests;
  undetectedClaims: readonly UndetectedClaim[];
}

export const backendKindForStorage = (storage: AdapterManifest["storage"]) => {
  switch (storage) {
    case "none":
      return "memory";
    case "sqlite-directory":
      return "sqlite";
    case "postgres-database":
      return "postgres";
    default:
      throw new Error("certificate adapter must declare its storage kind");
  }
};

export const profilePassed = (
  profile: CertificationProfile,
  plans: readonly CompiledConformancePlan[],
  results: readonly ConformanceCheckResult[]
): boolean => {
  const byId = new Map(results.map((result) => [result.checkId, result]));
  const claims = new Set(profile.claimIds);
  const required = plans
    .flatMap(({ checks }) => checks.map(({ check }) => check))
    .filter((check) =>
      [
        ...(check.claimIds ?? []),
        ...(check.steps ?? []).flatMap((step) => step.claimIds ?? []),
      ].some((id) => claims.has(id))
    );
  if (
    required.length === 0 ||
    required.some((check) => byId.get(check.checkId)?.status !== "pass")
  ) {
    return false;
  }
  if (
    !hasProfileEvidence(
      profile.requiredEvidence,
      required.map((check) => check.checkId),
      byId
    )
  ) {
    return false;
  }
  const points = new Set<string>();
  for (const result of results) {
    const fault = result.details?.fault;
    if (!(
      isRecord(fault) &&
      Array.isArray(fault.armed) &&
      Array.isArray(fault.activations)
    )) {
      continue;
    }
    for (const armed of fault.armed) {
      if (
        isRecord(armed) &&
        typeof armed.point === "string" &&
        fault.activations.includes(armed.token)
      ) {
        points.add(armed.point);
      }
    }
  }
  return profile.faultPoints.every((point) => points.has(point));
};

export const hasProfileEvidence = (
  paths: readonly string[],
  checkIds: readonly string[],
  results: ReadonlyMap<string, ConformanceCheckResult>
): boolean => {
  const satisfied = new Set<string>();
  for (const checkId of checkIds) {
    const prefix = `${checkId}.requiredEvidence.`;
    for (const assertion of results.get(checkId)?.assertionResults ?? []) {
      if (
        assertion.status === "pass" &&
        assertion.assertionId.startsWith(prefix)
      ) {
        satisfied.add(assertion.assertionId.slice(prefix.length));
      }
    }
  }
  return paths.every((path) => satisfied.has(path));
};

const completedHostEpoch = (
  epoch: unknown,
  index: number,
  ending: unknown,
  identities: Set<string>
): boolean => {
  if (!(isRecord(epoch) && isRecord(epoch.hostExit))) {
    return false;
  }
  const identity = epoch.runtimeId;
  if (
    typeof identity !== "string" ||
    identity.length === 0 ||
    identities.has(identity) ||
    epoch.epoch !== index + 1 ||
    epoch.hostExit.epoch !== epoch.epoch ||
    epoch.hostExit.runtimeId !== identity ||
    !isObservedHostExit(
      epoch.hostExit,
      ending === "kill" ? "hard-terminated" : "clean"
    )
  ) {
    return false;
  }
  identities.add(identity);
  return (
    epoch.hostExit.disposition ===
    (ending === "kill" ? "hard-terminated" : "clean")
  );
};

const completedChildEpoch = (
  epoch: unknown,
  index: number,
  ending: unknown,
  pids: Set<number>
): boolean => {
  if (
    !(isRecord(epoch) && isRecord(epoch.exit)) ||
    typeof epoch.pid !== "number" ||
    !Number.isSafeInteger(epoch.pid) ||
    epoch.pid <= 0 ||
    pids.has(epoch.pid) ||
    epoch.epoch !== index + 1 ||
    epoch.signal !== epoch.exit.signal
  ) {
    return false;
  }
  pids.add(epoch.pid);
  return ending === "kill"
    ? epoch.exit.code === null && epoch.exit.signal === "SIGKILL"
    : epoch.exit.code === 0 && epoch.exit.signal === null;
};

export const completedProcess = (
  value: unknown,
  schedule: unknown,
  allowHost = false,
  identities = new Set<string>(),
  pids = new Set<number>()
): boolean => {
  if (isRecord(value) && Array.isArray(value.epochs)) {
    if (!Array.isArray(schedule)) {
      return false;
    }
    const endings = schedule.flatMap((step: unknown) =>
      isRecord(step) && (step.action === "restart" || step.action === "kill")
        ? [step.action]
        : []
    );
    if (value.epochs.length !== endings.length + 1) {
      return false;
    }
    const hostEpochs = value.epochs.some(
      (epoch: unknown) => isRecord(epoch) && "hostExit" in epoch
    );
    if (hostEpochs && !allowHost) {
      return false;
    }
    return value.epochs.every((epoch: unknown, index: number) =>
      hostEpochs
        ? completedHostEpoch(epoch, index, endings[index], identities)
        : completedChildEpoch(epoch, index, endings[index], pids)
    );
  }
  if (!(isRecord(value) && isRecord(value.exit))) {
    return false;
  }
  if (
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    pids.has(value.pid)
  ) {
    return false;
  }
  pids.add(value.pid);
  return (
    value.exit.code === 0 ||
    (value.exit.signal === "SIGTERM" && value.supervisorTerminated === true)
  );
};

export const completedProcesses = (
  result: ConformanceCheckResult,
  allowHost = false
): boolean => {
  const details = result.details;
  const schedule = details?.schedule;
  const identities = new Set<string>();
  const pids = new Set<number>();
  if (!Array.isArray(details?.processes)) {
    return completedProcess(details?.process, schedule, allowHost);
  }
  return (
    details.processes.length > 0 &&
    details.processes.every((processRecord: unknown) => {
      if (!(
        isRecord(processRecord) &&
        typeof processRecord.name === "string" &&
        Array.isArray(schedule)
      )) {
        return false;
      }
      const ownSchedule = schedule.filter(
        (step: unknown) =>
          isRecord(step) && (step.process ?? "primary") === processRecord.name
      );
      return completedProcess(
        processRecord,
        ownSchedule,
        allowHost,
        identities,
        pids
      );
    })
  );
};

/** Certificate completeness decision over injected environment, control linkage, and run outcomes. */
export const certificateComplete = ({
  environment,
  negativeControlRunId,
  plans,
  profile,
  results,
  status,
  transport,
}: {
  readonly environment: Record<string, unknown> | undefined;
  readonly negativeControlRunId: string | undefined;
  readonly plans: readonly CompiledConformancePlan[];
  readonly profile: CertificationProfile;
  readonly results: readonly ConformanceCheckResult[];
  readonly status: ConformanceRunStatus;
  readonly transport?: CertificateTransport;
}): boolean =>
  environment !== undefined &&
  negativeControlRunId !== undefined &&
  status === "pass" &&
  profilePassed(profile, plans, results) &&
  results.every(
    (result) =>
      ((transport === "in-process" &&
        result.details?.process === undefined &&
        result.details?.processes === undefined) ||
        completedProcesses(result, transport === "host")) &&
      result.details?.schedule !== undefined &&
      result.details?.storageIdentity !== undefined
  );

export interface CertificateSelection {
  readonly capabilities: readonly string[];
  readonly checks: readonly string[];
  readonly packets: readonly string[];
  readonly plans: readonly string[];
  readonly shard?: unknown;
}

export const captureCertificateBefore = async (
  selection: CertificateSelection,
  hasControlReport: boolean,
  profiles: readonly CertificationProfile[],
  captureDigests: () => Promise<CertificateDigests>
): Promise<CertificateDigests | undefined> =>
  hasControlReport &&
  selection.checks.length === 0 &&
  selection.capabilities.length === 0 &&
  selection.packets.length === 0 &&
  selection.plans.length === 0 &&
  selection.shard === undefined &&
  profiles.length > 0
    ? await captureDigests()
    : undefined;

export interface CertificateObservations {
  readonly captureDigests: () => Promise<CertificateDigests>;
  readonly readEnvironment: (
    results: readonly ConformanceCheckResult[]
  ) => Promise<Record<string, unknown> | undefined>;
  readonly readUndetectedClaims: (
    profile: CertificationProfile
  ) => Promise<readonly UndetectedClaim[]>;
  readonly findControlRun: (
    profile: CertificationProfile,
    plans: readonly CompiledConformancePlan[],
    digests: CertificateDigests,
    results: readonly ConformanceCheckResult[]
  ) => Promise<string | undefined>;
  readonly publishedTestkit: boolean;
  readonly transport?: CertificateTransport;
}

export const assembleCertificate = async (
  observations: CertificateObservations,
  profile: CertificationProfile | undefined,
  plans: readonly CompiledConformancePlan[],
  results: readonly ConformanceCheckResult[],
  status: ConformanceRunStatus,
  before: CertificateDigests | undefined,
  snapshotAfter?: CertificateSnapshot
): Promise<BundleFields> => {
  if (profile === undefined) {
    return {};
  }
  const undetectedClaims = await observations.readUndetectedClaims(profile);
  if (snapshotAfter !== undefined) {
    assertUndetectedClaimsMatch(
      snapshotAfter.undetectedClaims,
      undetectedClaims,
      profile.profileId
    );
  }

  const incomplete = {
    undetectedClaims,
    certificate: {
      complete: false,
      profile: profile.profileId,
      status: "uncertified" as const,
    },
  };
  if (before === undefined) {
    return incomplete;
  }

  const after = snapshotAfter?.digests ?? (await observations.captureDigests());
  const environment = await observations.readEnvironment(results);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    return { ...incomplete, environment };
  }

  const negativeControlRunId = await observations.findControlRun(
    profile,
    plans,
    after,
    results
  );
  const complete = certificateComplete({
    environment,
    negativeControlRunId,
    plans,
    profile,
    results,
    status,
    transport: observations.transport,
  });
  return {
    undetectedClaims,
    certificate: {
      complete,
      profile: profile.profileId,
      status: complete ? "certified" : "uncertified",
    },
    digests: after,
    environment,
    ...(negativeControlRunId === undefined
      ? {}
      : {
          negativeControlRunId,
          ...(observations.publishedTestkit
            ? { controlRunExecution: "in-process" as const }
            : {}),
        }),
  };
};
