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

/** Portable negative-control semantics: mutant run classification, collateral analysis, baseline coverage gates. */

import type {
  ConformanceCheckResult,
  ConformanceEvidence,
  ConformanceEvidenceSummary,
  ConformanceRunStatus,
} from "./evidence.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const BACKEND_SPI_CAPABILITY = "kernel.backend-spi";

/** Profiles that require the backend SPI capability grade a control as killed only when every evaluated designated assertion fails. */
export const requiresEveryDesignatedFailure = (profile: {
  requiredCapabilities: readonly string[];
}): boolean => profile.requiredCapabilities.includes(BACKEND_SPI_CAPABILITY);

export type NegativeControlOutcome =
  | "equivalent"
  | "invalid"
  | "killed"
  | "survived"
  | "unsupported";

export interface CollateralFailure {
  assertionId: string;
  checkId: string;
  classification?: string;
}

export interface MutantReport {
  activated: boolean;
  activationCount: number;
  /** Retained harness failure artifacts, with replays against the real manifest. */
  artifacts?: string[];
  collateral: { assertions: CollateralFailure[]; count: number };
  designatedFailures: string[];
  designatedAssertionsEvaluated?: string[];
  detectionChecks?: string[];
  expectedRejection?: string;
  kind: string;
  mutantId: string;
  outcome: NegativeControlOutcome;
  reason?: string;
  replay?: string;
  summary?: ConformanceEvidenceSummary;
}

export interface NegativeControlReport {
  control: {
    adapter: string;
    artifacts?: string[];
    failedChecks?: string[];
    reason?: string;
    execution?: "in-process";
    status: ConformanceRunStatus | "error";
    postBaseline?: {
      status: ConformanceRunStatus | "error";
      failedChecks?: string[];
      reason?: string;
      conditionalAssertions?: readonly {
        assertionId: string;
        status: string;
        when?: string;
      }[];
    };
    summary?: ConformanceEvidenceSummary;
    conditionalAssertions?: readonly {
      assertionId: string;
      status: string;
      when?: string;
    }[];
    branchControls?: readonly {
      adapter: string;
      status: ConformanceRunStatus | "error";
      conditionalAssertions: readonly {
        assertionId: string;
        status: string;
        when?: string;
      }[];
      reason?: string;
    }[];
  };
  counted: boolean;
  findings: string[];
  manifest: string;
  mode: "enforcing" | "report";
  mutantAdapter: string;
  mutants: MutantReport[];
  notRun: string[];
  packet: string;
  port: string;
  profile: string;
  totals: Record<"activated" | NegativeControlOutcome, number>;
}

export interface ControlEntry {
  activation: { signal: string };
  claimIds: string[];
  designatedAssertions?: string[];
  expectedRejection?: string;
  kind: string;
  mutantId: string;
  profiles: string[];
}

export interface Activation {
  activated: boolean;
  activationCount: number;
  mutantId: unknown;
  signal: unknown;
}

/** Validate the raw reply from the mutant activation operation. */
export const parseControlActivation = (
  outcome: unknown
): Activation | undefined => {
  if (
    !isRecord(outcome) ||
    outcome.kind !== "result" ||
    !isRecord(outcome.value) ||
    !isRecord(outcome.value.result)
  ) {
    return undefined;
  }
  const { activation } = outcome.value.result;
  if (
    !isRecord(activation) ||
    typeof activation.mutantId !== "string" ||
    typeof activation.signal !== "string" ||
    typeof activation.activated !== "boolean" ||
    typeof activation.activationCount !== "number" ||
    !Number.isSafeInteger(activation.activationCount) ||
    activation.activationCount < 0 ||
    activation.activated !== activation.activationCount > 0
  ) {
    return undefined;
  }
  return {
    activated: activation.activated,
    activationCount: activation.activationCount,
    mutantId: activation.mutantId,
    signal: activation.signal,
  };
};

export interface HarnessRun {
  activations: Activation[];
  artifacts?: string[];
  evidence?: ConformanceEvidence;
  failure?: string;
  unanswered: string[];
}

export const failingAssertions = (
  evidence: ConformanceEvidence
): CollateralFailure[] =>
  evidence.checkResults.flatMap((checkResult) =>
    checkResult.assertionResults
      .filter((assertion) => assertion.status === "fail")
      .map((assertion) => ({
        assertionId: assertion.assertionId,
        checkId: checkResult.checkId,
        ...(checkResult.failure === undefined
          ? {}
          : { classification: checkResult.failure.classification }),
      }))
  );

export const locateDesignated = (
  evidence: ConformanceEvidence,
  assertionId: string
): "applicable" | "missing" | "not_applicable" => {
  if (
    evidence.checkResults.some((checkResult) =>
      checkResult.assertionResults.some(
        (assertion) => assertion.assertionId === assertionId
      )
    )
  ) {
    return "applicable";
  }
  return (evidence.nonApplicableCheckIds ?? []).some((checkId) =>
    assertionId.startsWith(`${checkId}.`)
  )
    ? "not_applicable"
    : "missing";
};

export const describeControl = (control: ControlEntry) => ({
  activated: false,
  activationCount: 0,
  collateral: { assertions: [] as CollateralFailure[], count: 0 },
  designatedFailures: [] as string[],
  designatedAssertionsEvaluated: [] as string[],
  ...(control.expectedRejection === undefined
    ? {}
    : { expectedRejection: control.expectedRejection }),
  kind: control.kind,
  mutantId: control.mutantId,
});

const gradeDesignatedFailures = (
  everyDesignatedMustFail: boolean,
  evaluated: readonly string[],
  failures: readonly string[]
): { outcome: "killed" | "survived"; reason?: string } => {
  if (failures.length === 0) {
    return {
      outcome: "survived",
      reason: "activated, but no designated assertion failed",
    };
  }
  const unflipped = everyDesignatedMustFail
    ? evaluated.filter((id) => !failures.includes(id))
    : [];
  return unflipped.length === 0
    ? { outcome: "killed" }
    : {
        outcome: "survived",
        reason: `designated assertions were evaluated but did not fail: ${unflipped.join(", ")}`,
      };
};

/** Classifies one mutant run under ADR-0079 decision 3. */
export const classifyMutantRun = (
  control: ControlEntry,
  run: HarnessRun,
  unsupportedReason?: string,
  profileAssertions?: readonly string[],
  profileClaims?: readonly string[],
  everyDesignatedMustFail = false
): Omit<MutantReport, "replay"> => {
  const activationCount = run.activations.reduce(
    (total, activation) => total + activation.activationCount,
    0
  );
  const base = {
    ...describeControl(control),
    activated: run.activations.some((activation) => activation.activated),
    activationCount,
  };
  const result = (
    outcome: NegativeControlOutcome,
    reason?: string
  ): Omit<MutantReport, "replay"> => ({
    ...base,
    outcome,
    ...(reason === undefined ? {} : { reason }),
    ...(run.evidence === undefined ? {} : { summary: run.evidence.summary }),
  });
  const nonActivation = (): Omit<MutantReport, "replay"> =>
    unsupportedReason?.trim()
      ? result("unsupported", unsupportedReason)
      : result(
          "invalid",
          "mutant never activated and has no recorded per-port unsupported reason"
        );

  const { evidence } = run;
  if (run.failure !== undefined || evidence === undefined) {
    return result("invalid", run.failure ?? "harness produced no evidence");
  }
  const designated = new Set(
    (control.designatedAssertions ?? []).filter(
      (id) =>
        profileAssertions === undefined ||
        !control.claimIds.some((claim) => profileClaims?.includes(claim)) ||
        profileAssertions.includes(id)
    )
  );
  base.designatedAssertionsEvaluated = evidence.checkResults.flatMap((check) =>
    check.assertionResults
      .filter(
        (assertion) =>
          designated.has(assertion.assertionId) &&
          assertion.when !== "not_applied"
      )
      .map((assertion) => assertion.assertionId)
  );
  const failing = failingAssertions(evidence);
  base.designatedFailures = failing
    .filter(({ assertionId }) => designated.has(assertionId))
    .map(({ assertionId }) => assertionId);
  const collateral = failing.filter(
    ({ assertionId }) => !designated.has(assertionId)
  );
  base.collateral = { assertions: collateral, count: collateral.length };

  if (run.activations.length === 0 && run.unanswered.length === 0) {
    return result("invalid", "no adapter process reached the activation probe");
  }
  if (run.unanswered.length > 0) {
    return result(
      "invalid",
      `activation unreadable: ${[...new Set(run.unanswered)].join("; ")}`
    );
  }
  const foreign = run.activations.find(
    (activation) =>
      activation.mutantId !== control.mutantId ||
      activation.signal !== control.activation.signal
  );
  if (foreign !== undefined) {
    return result(
      "invalid",
      `activation reported ${String(foreign.mutantId)} (${String(foreign.signal)}), expected ${control.mutantId} (${control.activation.signal})`
    );
  }

  if (control.kind !== "implementation") {
    if (!base.activated) {
      return nonActivation();
    }
    const rejections = evidence.checkResults.filter((check) => {
      const rejection = check.details?.rejection;
      return (
        check.status === "fail" &&
        isRecord(rejection) &&
        rejection.code === control.expectedRejection
      );
    });
    const infrastructure = evidence.checkResults.filter(
      (check) =>
        check.status === "fail" &&
        check.failure?.classification !== "implementation" &&
        !rejections.includes(check)
    );
    if (infrastructure.length > 0) {
      return result(
        "invalid",
        `unexpected runner failure: ${infrastructure.map((check) => check.checkId).join(", ")}`
      );
    }
    if (rejections.length > 0) {
      return {
        ...result("killed"),
        detectionChecks: rejections.map((check) => check.checkId),
      };
    }
    return result(
      "survived",
      `expected runner rejection ${control.expectedRejection ?? ""} did not occur`
    );
  }

  const located = [...designated].map((assertionId) => ({
    assertionId,
    where: locateDesignated(evidence, assertionId),
  }));
  if (!located.some(({ where }) => where === "applicable")) {
    return result(
      "invalid",
      `no designated assertion was evaluated: ${located
        .map(
          ({ assertionId, where }) =>
            `${assertionId} ${where === "missing" ? "absent from the run" : "not applicable (capability gap)"}`
        )
        .join(", ")}`
    );
  }
  // An accepting mutant leaves `$.adapterError` unset on the check whose
  // forbidden call succeeded, so the designated `stateField` operand is
  // unresolved and the check classifies as `verification`. That failure is the
  // designated semantic failure ADR-0084 decision 3 requires, not a runner
  // problem; any other non-implementation failure still invalidates the run.
  const acceptingVerification = (check: ConformanceCheckResult): boolean =>
    check.failure?.classification === "verification" &&
    check.details?.adapterError === undefined &&
    check.assertionResults.some(
      (assertion) =>
        designated.has(assertion.assertionId) &&
        assertion.assertionId.endsWith(".stateField") &&
        assertion.status === "fail" &&
        assertion.message?.startsWith("unresolved") === true
    );
  const infrastructure = evidence.checkResults.filter(
    (check) =>
      check.status === "fail" &&
      check.failure?.classification !== "implementation" &&
      !acceptingVerification(check)
  );
  if (infrastructure.length > 0) {
    return result(
      "invalid",
      `checks failed with ${infrastructure
        .map(
          ({ checkId, failure }) =>
            `${checkId}: ${failure?.classification ?? "unclassified"}`
        )
        .join(", ")}`
    );
  }
  if (!base.activated) {
    return nonActivation();
  }
  const graded = gradeDesignatedFailures(
    everyDesignatedMustFail,
    base.designatedAssertionsEvaluated,
    base.designatedFailures
  );
  return result(graded.outcome, graded.reason);
};

export const countMutantOutcomes = (report: NegativeControlReport): void => {
  for (const mutant of report.mutants) {
    report.totals[mutant.outcome] += 1;
    if (mutant.activated) {
      report.totals.activated += 1;
    }
  }
};

export const baselinesCoverKills = (
  before: ConformanceEvidence,
  after: ConformanceEvidence,
  mutants: readonly MutantReport[]
): boolean => {
  const passed = (
    evidence: ConformanceEvidence,
    mutant: MutantReport
  ): boolean =>
    [
      ...mutant.designatedFailures,
      ...(mutant.designatedAssertionsEvaluated ?? []),
    ].every((id) =>
      evidence.checkResults.some(
        (check) =>
          check.status === "pass" &&
          check.assertionResults.some(
            (assertion) =>
              assertion.assertionId === id &&
              assertion.status === "pass" &&
              assertion.when !== "not_applied"
          )
      )
    ) &&
    (mutant.detectionChecks ?? []).every((id) =>
      evidence.checkResults.some(
        (check) => check.checkId === id && check.status === "pass"
      )
    );
  return mutants
    .filter((mutant) => mutant.outcome === "killed")
    .every((mutant) => passed(before, mutant) && passed(after, mutant));
};

export const recordPostBaseline = (
  report: NegativeControlReport,
  postRun: HarnessRun,
  evidence: ConformanceEvidence
): void => {
  const postEvidence = postRun.evidence;
  report.control.postBaseline = {
    status: postEvidence?.status ?? "error",
    ...(postRun.failure === undefined ? {} : { reason: postRun.failure }),
    ...(postEvidence === undefined
      ? {}
      : {
          failedChecks: postEvidence.checkResults
            .filter(({ status }) => status === "fail")
            .map(({ checkId }) => checkId),
          conditionalAssertions: postEvidence.checkResults.flatMap((check) =>
            check.assertionResults.filter(
              (assertion) => assertion.when !== undefined
            )
          ),
        }),
  };
  if (
    postEvidence?.status !== "pass" ||
    !baselinesCoverKills(evidence, postEvidence, report.mutants)
  ) {
    report.counted = false;
    report.findings.push(
      "post-mutant baseline did not pass the designated checks; no mutant is counted"
    );
  }
};
