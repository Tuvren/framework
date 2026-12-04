import type { AdapterManifest } from "../../../../../tools/conformance/harness/core/adapter-manifest.js";
import { selectChecks } from "../../../../../tools/conformance/harness/core/check-selection.js";
import type { ScheduledCheck } from "../../../../../tools/conformance/harness/core/check-selection.js";
import type { ConformanceCheckResult } from "../../../../../tools/conformance/harness/core/evidence.js";
import type { CompiledConformancePlan } from "../../../../../tools/conformance/harness/core/plan.js";
import type { CertificationProfile } from "../../../../../tools/conformance/harness/core/profile.js";
import { supportsDurableFaultPoint } from "./durable-fault-control.js";

export type BackendCheckApplicability =
  | { readonly status: "applicable" }
  | {
      readonly status: "not_applicable" | "unsupported";
      readonly reason: string;
    };

export type BackendCertificationCheck = BackendCheckApplicability & {
  readonly checkId: string;
};

export type BackendCertificationFaultPoint = BackendCheckApplicability & {
  readonly point: string;
};

export interface BackendCertificationInventory {
  readonly faultPoints: readonly BackendCertificationFaultPoint[];
  readonly checks: readonly BackendCertificationCheck[];
  readonly profile: string;
  readonly applicability: BackendCheckApplicability;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const readBackendFaultPointInventory = (
  plans: readonly CompiledConformancePlan[],
  capabilities: readonly string[]
): BackendCertificationFaultPoint[] => {
  const input = plans
    .map(({ catalog }) => catalog?.operations.get("kernel.fault.arm")?.input)
    .find(record);
  const point = record(input?.properties) ? input.properties.point : undefined;
  if (!record(point) || !Array.isArray(point.enum)) {
    throw new Error(
      "kernel fault-arm authority must declare its fault point enum"
    );
  }
  return point.enum.map((value: unknown) => {
    if (typeof value !== "string") {
      throw new TypeError(
        "kernel fault-arm authority declares a non-string fault point"
      );
    }
    if (!supportsDurableFaultPoint(value)) {
      return {
        point: value,
        status: "unsupported",
        reason:
          "the RuntimeBackend transaction seam cannot observe this fault point",
      };
    }
    return capabilities.includes("kernel.fault-injection")
      ? { point: value, status: "applicable" }
      : {
          point: value,
          status: "not_applicable",
          reason: "missing capability: kernel.fault-injection",
        };
  });
};

/** Select profile claims before applying the shared plan and check selectors. */
export const selectBackendCertificationChecks = (
  plans: readonly CompiledConformancePlan[],
  manifest: AdapterManifest,
  profile: CertificationProfile,
  applicability: BackendCheckApplicability,
  requested: readonly string[],
  supportsSpawn: boolean
) => {
  const claims = new Set(profile.claimIds);
  const scopedPlans = plans.map((plan) => ({
    ...plan,
    checks: plan.checks.filter(({ check }) =>
      [
        ...(check.claimIds ?? []),
        ...(check.steps ?? []).flatMap(({ claimIds }) => claimIds ?? []),
      ].some((claim) => claims.has(claim))
    ),
  }));
  const { applicable, selection } = selectChecks(scopedPlans, manifest, {
    capabilities: [],
    checks: [],
  });
  const requestedIds = new Set(requested);
  const selected = new Map(
    applicable.map((entry) => [entry.compiledCheck.check.checkId, entry])
  );
  const checks: BackendCertificationCheck[] = [];
  const scheduled: ScheduledCheck[] = [];
  const problems: string[] = [];
  for (const entry of selection) {
    const { checkId } = entry;
    const schedule = selected.get(checkId);
    const needsSeparateRuntime = schedule?.compiledCheck.check.steps?.some(
      ({ action }) => action === "spawn"
    );
    if (applicability.status !== "applicable") {
      checks.push({ checkId, ...applicability });
    } else if (requestedIds.size > 0 && !requestedIds.has(checkId)) {
      checks.push({
        checkId,
        status: "not_applicable",
        reason: "outside requested checks",
      });
    } else if (
      schedule === undefined ||
      (needsSeparateRuntime === true && !supportsSpawn)
    ) {
      const reason =
        entry.reason ?? "requires a process boundary for concurrent attachment";
      checks.push({ checkId, status: "not_applicable", reason });
      problems.push(`${checkId}: ${reason}`);
    } else {
      checks.push({ checkId, status: "applicable" });
      scheduled.push(schedule);
    }
  }
  if (applicability.status !== "applicable") {
    problems.push(applicability.reason);
  }
  if (requestedIds.size > 0) {
    problems.push("certification inventory was filtered");
  }
  if (scheduled.length === 0) {
    problems.push("certification inventory has no applicable checks");
  }
  return { checks, scheduled, problems };
};

export const applyBackendCheckOutcomes = (
  checks: readonly BackendCertificationCheck[],
  results: readonly ConformanceCheckResult[]
): BackendCertificationCheck[] => {
  const unsupported = new Map(
    results
      .filter(({ status }) => status === "unsupported")
      .map(({ checkId, assertionResults }) => [
        checkId,
        assertionResults.find(({ status }) => status === "unsupported")
          ?.message ?? "the fault seam cannot reach this point",
      ])
  );
  return checks.map((entry) => {
    const reason = unsupported.get(entry.checkId);
    return reason === undefined
      ? entry
      : { checkId: entry.checkId, status: "unsupported", reason };
  });
};
