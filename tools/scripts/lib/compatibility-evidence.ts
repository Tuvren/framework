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

import { requiredEvidenceAssertionId } from "../../conformance/harness/core/assertion-id.js";
import { readPath } from "../../conformance/harness/core/assertion-path.js";
import type { ScheduledCheck } from "../../conformance/harness/core/check-selection.js";
import { claimAssertions } from "../../conformance/harness/core/claim-coverage.js";
import {
  assertConformanceSummary,
  type ConformanceCheckResult,
  findCheckedInFailureViolations,
  readConformanceCheckResults,
  type SuiteCheck,
} from "../../conformance/harness/core/evidence.js";

export type ExpectedCheck = ScheduledCheck | SuiteCheck | "profile";

interface ExpectedAssertion {
  assertionId: string;
  conditional: boolean;
}

const compareAssertions = (
  result: ConformanceCheckResult,
  expected: readonly ExpectedAssertion[]
): string | undefined => {
  const remaining = new Map(
    expected.map(({ assertionId, conditional }) => [assertionId, conditional])
  );
  for (const assertion of result.assertionResults) {
    const { assertionId, when } = assertion;
    const conditional = remaining.get(assertionId);
    if (conditional === undefined) {
      return `unexpected assertion ${assertionId}`;
    }
    if (conditional !== (when !== undefined)) {
      return `${assertionId} ${conditional ? "requires a when marker" : "is unconditional and must not have a when marker"}`;
    }
    remaining.delete(assertionId);
  }
  return remaining.size === 0
    ? undefined
    : `missing assertion ${[...remaining.keys()].join(", ")}`;
};

const matchesUnsupportedFault = (
  result: ConformanceCheckResult,
  { compiledCheck: { check }, plan }: ScheduledCheck
): boolean => {
  const marker = `${check.checkId}.faultSupport`;
  const last = result.assertionResults.at(-1);
  if (
    last?.assertionId !== marker ||
    last.status !== "unsupported" ||
    result.assertionResults.slice(0, -1).some(({ status }) => status !== "pass")
  ) {
    return false;
  }
  const steps = check.steps ?? [];
  return steps.some((step, index) => {
    const operation = plan.catalog?.operations.get(step.operation);
    const code = operation?.faultOutcome?.unsupportedCode;
    if (
      step.action !== "armFault" ||
      code === undefined ||
      !operation?.errors?.includes(code) ||
      readPath(result, "$.details.unsupported.code") !== code
    ) {
      return false;
    }
    // Fault arming interrupts execution before this step's assertions and final evidence.
    return (
      compareAssertions(result, [
        ...claimAssertions({
          ...check,
          assertions: [],
          steps: steps.slice(0, index),
        }),
        { assertionId: marker, conditional: false },
      ]) === undefined
    );
  });
};

const checkVerdict = (
  result: ConformanceCheckResult,
  expected: ExpectedCheck | undefined
): string | undefined => {
  if (expected === undefined) {
    return "check was not selected";
  }
  if (result.status === "fail") {
    const failed = result.assertionResults.filter(
      ({ status }) => status === "fail"
    );
    return `failed: ${failed.map(({ assertionId }) => assertionId).join(", ")}`;
  }
  if (expected === "profile") {
    return `profile selection diagnostic ${result.checkId}.applicability must fail`;
  }
  if (result.status === "unsupported") {
    return "compiledCheck" in expected &&
      matchesUnsupportedFault(result, expected)
      ? undefined
      : "does not match a catalogued unsupported fault point";
  }
  if (result.details?.unsupported !== undefined) {
    return "unsupported fault cannot pass";
  }
  if ("compiledCheck" in expected) {
    const { check, requiredEvidence } = expected.compiledCheck;
    return compareAssertions(result, [
      ...claimAssertions(check),
      ...requiredEvidence.map((path) => ({
        assertionId: requiredEvidenceAssertionId(check.checkId, path),
        conditional: false,
      })),
    ]);
  }
  return checkInteropVerdict(result, expected);
};

const checkInteropVerdict = (
  result: ConformanceCheckResult,
  expected: SuiteCheck
): string | undefined => {
  const missing = result.details?.missingScenarioIds;
  if (Array.isArray(missing) && missing.length > 0) {
    return "interop check with missing scenarios cannot pass";
  }
  for (const field of expected.expectedEvidence) {
    const value = readPath(result, `$.${field}`);
    if (value === undefined || value === null) {
      return `missing required interop evidence ${field}`;
    }
    if (field !== "details.scenario" && field !== "details.telemetry") {
      continue;
    }
    const ids = expected.scenarioIds ?? [];
    const scenarios = Array.isArray(value)
      ? value.map((item: unknown) =>
          field === "details.scenario" ? item : readPath(item, "$.scenario")
        )
      : [];
    if (
      scenarios.length !== ids.length ||
      ids.some((id) => !scenarios.includes(id))
    ) {
      return `missing required interop evidence ${field} for ${ids.join(", ")}`;
    }
  }
  return compareAssertions(
    result,
    expected.assertions.map((assertionId) => ({
      assertionId,
      conditional: false,
    }))
  );
};

export const checkStoredVerdicts = (
  path: string,
  evidence: Record<string, unknown>,
  checks: ReadonlyMap<string, ExpectedCheck>,
  format: "harness" | "interop",
  failures: string[]
): void => {
  if (evidence.exitCode !== undefined && evidence.exitCode !== 0) {
    failures.push(
      `${path} records nonzero exitCode ${String(evidence.exitCode)}`
    );
  }
  const { status, reportStatus, nonApplicableCheckIds, summary } = evidence;
  if (
    reportStatus !== undefined &&
    status !== "fail" &&
    (status === "pass"
      ? reportStatus !== "full_pass" &&
        reportStatus !== "capability_subset_pass"
      : reportStatus !== status)
  ) {
    failures.push(
      `${path} reportStatus ${String(reportStatus)} contradicts status ${String(status)}`
    );
  }
  failures.push(
    ...findCheckedInFailureViolations(evidence.checkResults).map(
      (issue) => `${path} ${issue}`
    )
  );
  try {
    const results = readConformanceCheckResults(
      evidence.checkResults,
      `${path} checkResults`
    );
    const missing = new Set(checks.keys());
    for (const result of results) {
      missing.delete(result.checkId);
      const issue = checkVerdict(result, checks.get(result.checkId));
      if (issue !== undefined) {
        failures.push(`${path} ${result.checkId} ${issue}`);
      }
    }
    for (const checkId of missing) {
      failures.push(`${path} missing selected check ${checkId}`);
    }
    // Interop stores only the base counts; every manifest-selected check is applicable.
    const counts =
      format === "interop" && typeof summary === "object" && summary !== null
        ? {
            applicableChecks: results.length,
            nonApplicableChecks: 0,
            ...summary,
          }
        : summary;
    assertConformanceSummary(
      { status, nonApplicableCheckIds, summary: counts },
      results,
      path
    );
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
};
