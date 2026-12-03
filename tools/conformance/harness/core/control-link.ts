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

/** Portable certification control-run linkage semantics: control digests, outcome normalization, and run matching. */

import type {
  CertificateDigests,
  VerifierDigests,
} from "./certification-digests.js";
import {
  profileConditionalGroups,
  profileSemanticAssertions,
} from "./claim-coverage.js";
import { sha256HexDigest } from "./digest.js";
import type { ConformanceCheckResult } from "./evidence.js";
import { requiresEveryDesignatedFailure } from "./negative-controls.js";
import type { CompiledConformancePlan } from "./plan.js";
import type { CertificationProfile } from "./profile.js";

export interface ControlAdapterDigest {
  adapter: string;
  adapterManifest: string;
  implementation: string;
}

export interface ControlRunIdentity {
  profile: string;
  status: "pass" | "fail";
  verifierDigests: VerifierDigests;
  adapters: readonly ControlAdapterDigest[];
  outcomes: readonly unknown[];
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;

export const profileControlReport = (
  value: unknown,
  profile: string,
  adapter?: string
): { controlRun: unknown; reports: unknown[] } | undefined => {
  const document = object(value);
  if (!Array.isArray(document?.reports)) {
    return undefined;
  }
  if (Array.isArray(document.controlRuns)) {
    const runs = document.controlRuns.filter((value: unknown) => {
      const run = object(value);
      return (
        run?.profile === profile &&
        (adapter === undefined ||
          (Array.isArray(run.adapters) &&
            run.adapters.some(
              (entry: unknown) => object(entry)?.adapter === adapter
            )))
      );
    });
    if (runs.length !== 1) {
      return undefined;
    }
    const run = object(runs[0]);
    const names = new Set(
      Array.isArray(run?.adapters)
        ? run.adapters.map((entry: unknown) => object(entry)?.adapter)
        : []
    );
    return {
      controlRun: runs[0],
      reports: document.reports.filter((value: unknown) => {
        const report = object(value);
        return (
          report?.profile === profile &&
          names.has(object(report.control)?.adapter)
        );
      }),
    };
  }
  return { controlRun: document.controlRun, reports: document.reports };
};

export const controlOutcomes = (reports: readonly unknown[]): unknown[] =>
  reports.map((value) => {
    const report = object(value);
    const control = object(report?.control);
    return {
      adapter: control?.adapter,
      baseline: control?.status,
      postBaseline: control?.postBaseline,
      execution: control?.execution,
      conditionalAssertions: control?.conditionalAssertions ?? [],
      ...(control?.branchControls === undefined
        ? {}
        : { branchControls: control.branchControls }),
      counted: report?.counted,
      findings: report?.findings,
      mode: report?.mode,
      mutants: Array.isArray(report?.mutants)
        ? report.mutants.map((value: unknown) => {
            const mutant = object(value);
            return {
              activated: mutant?.activated,
              designatedFailures: mutant?.designatedFailures,
              designatedAssertionsEvaluated:
                mutant?.designatedAssertionsEvaluated,
              detectionChecks: mutant?.detectionChecks,
              expectedRejection: mutant?.expectedRejection,
              kind: mutant?.kind,
              mutantId: mutant?.mutantId,
              outcome: mutant?.outcome,
              reason: mutant?.reason,
            };
          })
        : [],
      notRun: report?.notRun,
      profile: report?.profile,
    };
  });

export const controlRunId = async (
  identity: ControlRunIdentity
): Promise<string> =>
  sha256HexDigest(new TextEncoder().encode(JSON.stringify(identity)));

interface ControlExpectation {
  adapter: string;
  adapterManifest: string;
  implementation: string;
  negativeControls: readonly string[];
  conditionalAssertions: readonly string[];
  everyDesignatedMustFail?: boolean;
  semanticAssertions: readonly string[];
  scopedControls: readonly string[];
  profile: string;
  verifierDigests: VerifierDigests;
  publishedTestkit?: boolean;
}

const parseAdapters = (
  values: readonly unknown[]
): ControlAdapterDigest[] | undefined => {
  const adapters: ControlAdapterDigest[] = [];
  for (const value of values) {
    const adapter = object(value);
    if (
      typeof adapter?.adapter !== "string" ||
      typeof adapter.adapterManifest !== "string" ||
      typeof adapter.implementation !== "string"
    ) {
      return undefined;
    }
    adapters.push({
      adapter: adapter.adapter,
      adapterManifest: adapter.adapterManifest,
      implementation: adapter.implementation,
    });
  }
  return adapters;
};

const validMutants = (
  values: readonly unknown[],
  expected: ControlExpectation,
  killed: Set<string>
): boolean => {
  const seen = new Set<string>();
  for (const value of values) {
    const mutant = object(value);
    if (typeof mutant?.mutantId !== "string" || seen.has(mutant.mutantId)) {
      return false;
    }
    seen.add(mutant.mutantId);
    const mutantId = mutant.mutantId;
    const evaluated = mutant.designatedAssertionsEvaluated;
    const detected =
      mutant.kind === "implementation"
        ? Array.isArray(mutant.designatedFailures) &&
          Array.isArray(evaluated) &&
          (expected.everyDesignatedMustFail !== true ||
            evaluated.every((id: unknown) =>
              (mutant.designatedFailures as unknown[]).includes(id)
            )) &&
          mutant.designatedFailures.some(
            (id: unknown) =>
              typeof id === "string" &&
              evaluated.includes(id) &&
              (!expected.scopedControls.includes(mutantId) ||
                expected.semanticAssertions.includes(id))
          )
        : (mutant.kind === "observation" ||
            mutant.kind === "instrumentation") &&
          typeof mutant.expectedRejection === "string" &&
          mutant.expectedRejection.trim().length > 0 &&
          Array.isArray(mutant.detectionChecks) &&
          mutant.detectionChecks.some(
            (id: unknown) => typeof id === "string" && id.length > 0
          );
    if (!(
      mutant.outcome === "killed" &&
      mutant.activated === true &&
      detected
    )) {
      return false;
    }
    killed.add(mutant.mutantId);
  }
  return expected.negativeControls.every((id) => seen.has(id));
};

const collectBranches = (
  assertions: readonly unknown[],
  branches: Set<string>
): void => {
  for (const value of assertions) {
    const assertion = object(value);
    if (
      typeof assertion?.assertionId === "string" &&
      assertion.status === "pass" &&
      assertion.when === "applied"
    ) {
      branches.add(assertion.assertionId);
    }
  }
};

const validReport = (
  value: unknown,
  expected: ControlExpectation,
  killed: Set<string>
): boolean => {
  const report = object(value);
  const control = object(report?.control);
  if (
    report?.counted !== true ||
    report.mode !== "enforcing" ||
    report.profile !== expected.profile ||
    control?.status !== "pass" ||
    object(control.postBaseline)?.status !== "pass" ||
    (expected.publishedTestkit === true &&
      control.execution !== "in-process") ||
    !Array.isArray(report.findings) ||
    report.findings.length > 0 ||
    !Array.isArray(report.notRun) ||
    report.notRun.length > 0 ||
    !Array.isArray(report.mutants)
  ) {
    return false;
  }
  const before = new Set<string>();
  const after = new Set<string>();
  if (Array.isArray(control.conditionalAssertions)) {
    collectBranches(control.conditionalAssertions, before);
  }
  const postBaseline = object(control.postBaseline);
  if (Array.isArray(postBaseline?.conditionalAssertions)) {
    collectBranches(postBaseline.conditionalAssertions, after);
  }
  return (
    expected.conditionalAssertions.every(
      (id) => before.has(id) && after.has(id)
    ) && validMutants(report.mutants, expected, killed)
  );
};

const validOwnReport = (
  reports: readonly unknown[],
  expected: ControlExpectation
): boolean => {
  const own = reports.filter(
    (report) => object(object(report)?.control)?.adapter === expected.adapter
  );
  if (own.length !== 1) {
    return false;
  }
  const killed = new Set<string>();
  return (
    validReport(own[0], expected, killed) &&
    expected.negativeControls.every((id) => killed.has(id))
  );
};

export const matchesControlRun = async (
  value: unknown,
  expected: ControlExpectation
): Promise<string | undefined> => {
  const document = profileControlReport(
    value,
    expected.profile,
    expected.adapter
  );
  const run = object(document?.controlRun);
  const actualDigests = object(run?.verifierDigests);
  if (
    run === undefined ||
    run.status !== "pass" ||
    run.profile !== expected.profile ||
    typeof run.id !== "string" ||
    !Array.isArray(run.adapters) ||
    !Array.isArray(document?.reports) ||
    actualDigests === undefined ||
    Object.entries(expected.verifierDigests).some(
      ([key, digest]) => actualDigests[key] !== digest
    )
  ) {
    return undefined;
  }
  const adapters = parseAdapters(run.adapters);
  if (
    adapters === undefined ||
    adapters.filter((adapter) => adapter.adapter === expected.adapter)
      .length !== 1 ||
    !adapters.some(
      (adapter) =>
        adapter.adapter === expected.adapter &&
        adapter.adapterManifest === expected.adapterManifest &&
        adapter.implementation === expected.implementation
    )
  ) {
    return undefined;
  }
  const identity = {
    profile: expected.profile,
    status: "pass" as const,
    verifierDigests: expected.verifierDigests,
    adapters,
    outcomes: controlOutcomes(document.reports),
  };
  return JSON.stringify(run.outcomes) === JSON.stringify(identity.outcomes) &&
    (await controlRunId(identity)) === run.id &&
    validOwnReport(document.reports, expected)
    ? run.id
    : undefined;
};

export interface CertificateControlReport {
  readonly adapter: string;
  readonly publishedTestkit: boolean;
  readonly readReport: () => Promise<unknown>;
  readonly readScopedControls: (
    profile: CertificationProfile
  ) => Promise<readonly string[]>;
}

/** Link only a readable and verifiable report covering the applied conditional branches. */
export const linkCertificateControlRun = async (
  report: CertificateControlReport | undefined,
  profile: CertificationProfile,
  plans: readonly CompiledConformancePlan[],
  digests: CertificateDigests,
  results: readonly ConformanceCheckResult[]
): Promise<string | undefined> => {
  if (report === undefined) {
    return undefined;
  }
  try {
    const value = await report.readReport();
    const applied = new Set(
      results.flatMap((result) =>
        result.assertionResults
          .filter(
            (assertion) =>
              assertion.when === "applied" && assertion.status === "pass"
          )
          .map((assertion) => assertion.assertionId)
      )
    );
    const groups = profileConditionalGroups(profile.claimIds, plans);
    if (groups.some((group) => !group.some((id) => applied.has(id)))) {
      return undefined;
    }
    const { implementation, adapterManifest, ...verifierDigests } = digests;
    return await matchesControlRun(value, {
      adapter: report.adapter,
      adapterManifest,
      implementation,
      negativeControls: profile.negativeControls,
      scopedControls: await report.readScopedControls(profile),
      conditionalAssertions: groups.flat().filter((id) => applied.has(id)),
      everyDesignatedMustFail: requiresEveryDesignatedFailure(profile),
      publishedTestkit: report.publishedTestkit,
      semanticAssertions: profileSemanticAssertions(profile.claimIds, plans),
      profile: profile.profileId,
      verifierDigests,
    });
  } catch {
    return undefined;
  }
};
