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

import { readPlanSteps } from "../../conformance/harness/core/plan-oracle-shape.js";
import { isRecord } from "./inputs.js";
import type { GuardrailFailure } from "./inputs.js";

const RUNNER_AGUI_EVENT_ENUM_PATTERN = /\bEventType\.[A-Z_]+\b/u;
const CALLABLES_NAMESPACE_PATTERN = /\bcallables\b/u;
const FORBIDDEN_RUNNER_OR_ADAPTER_TOKENS: readonly string[] = [
  "assertionResults",
  "checkId",
  "createCheckResult",
  "createConformanceEvidence",
  "emitEvidence",
  "failedChecks",
  "passedChecks",
  "requiredEvidence",
];

const GENERIC_RUNNER_LITERAL_ALLOWLIST = new Set([
  "completed",
  "end_turn",
  "error",
  "fail",
  "failed",
  "paused",
]);

export const collectCheckIdsFromPlanValue = (
  planValue: unknown,
  planCheckIds: Set<string>
): void => {
  if (!(isRecord(planValue) && Array.isArray(planValue.checks))) {
    return;
  }

  for (const check of planValue.checks) {
    if (isRecord(check) && typeof check.checkId === "string") {
      planCheckIds.add(check.checkId);
    }
  }
};

export const collectOperationNamesFromPlanValue = (
  planValue: unknown,
  operationNames: Set<string>
): void => {
  if (!(isRecord(planValue) && Array.isArray(planValue.checks))) {
    return;
  }

  for (const check of planValue.checks) {
    if (!isRecord(check)) {
      continue;
    }

    if (typeof check.operation === "string") {
      operationNames.add(check.operation);
    }

    for (const step of readPlanSteps(check)) {
      if (typeof step.operation === "string") {
        operationNames.add(step.operation);
      }
    }
  }
};

const collectStringLiterals = (value: unknown, literals: Set<string>): void => {
  if (typeof value === "string") {
    if (value.length >= 3 && !GENERIC_RUNNER_LITERAL_ALLOWLIST.has(value)) {
      literals.add(value);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringLiterals(item, literals);
    }
    return;
  }

  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      collectStringLiterals(item, literals);
    }
  }
};

const collectAssertionLiteralsFromAssertions = (
  assertions: unknown,
  literals: Set<string>
): void => {
  if (!Array.isArray(assertions)) {
    return;
  }

  for (const assertion of assertions) {
    if (!isRecord(assertion)) {
      continue;
    }

    collectStringLiterals(assertion.equals, literals);
    collectStringLiterals(assertion.contains, literals);
    collectStringLiterals(assertion.eventType, literals);
  }
};

export const collectAssertionLiteralsFromPlanValue = (
  planValue: unknown,
  literals: Set<string>
): void => {
  if (!(isRecord(planValue) && Array.isArray(planValue.checks))) {
    return;
  }

  for (const check of planValue.checks) {
    if (!isRecord(check)) {
      continue;
    }

    collectAssertionLiteralsFromAssertions(check.assertions, literals);

    for (const step of readPlanSteps(check)) {
      collectAssertionLiteralsFromAssertions(step.assertions, literals);
    }
  }
};

const collectForbiddenRunnerOrAdapterTokenFailures = (
  source: string,
  sourceLabel: string
): GuardrailFailure[] =>
  FORBIDDEN_RUNNER_OR_ADAPTER_TOKENS.filter((token) =>
    source.includes(token)
  ).map((token) => ({
    check: "runner-or-adapter-authority",
    message: `${sourceLabel} embeds ${token}; runner and adapter roots must not own check-scoped grading, required-evidence, or compatibility evidence semantics`,
  }));

const collectRunnerCheckIdFailures = (
  source: string,
  sourceLabel: string,
  planCheckIds: ReadonlySet<string>
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  for (const checkId of planCheckIds) {
    if (source.includes(checkId)) {
      failures.push({
        check: "runner-oracle",
        message: `${sourceLabel} embeds conformance-plan check id ${checkId}; runner source must load plan data instead`,
      });
    }
  }

  return failures;
};

const collectRunnerAssertionLiteralFailures = (
  source: string,
  sourceLabel: string,
  planAssertionLiterals: ReadonlySet<string>
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  for (const literal of planAssertionLiterals) {
    if (source.includes(JSON.stringify(literal))) {
      failures.push({
        check: "runner-oracle",
        message: `${sourceLabel} embeds conformance-plan assertion literal ${literal}; runner source must load semantic expectations from plans`,
      });
    }
  }

  return failures;
};

const isAllowedOperationRoutingLine = (
  line: string,
  quotedOperation: string,
  twoLinesBefore: string,
  previousLine: string,
  nextLine: string
): boolean =>
  line.includes(`case ${quotedOperation}:`) ||
  line.includes(`${quotedOperation} =>`) ||
  line.includes(`${quotedOperation}:`) ||
  line.includes(`readOperationScenario(input, ${quotedOperation})`) ||
  (line.includes(quotedOperation) &&
    (previousLine.includes("readOperationScenario(") ||
      twoLinesBefore.includes("readOperationScenario(")) &&
    nextLine.includes(")"));

const collectRunnerOperationLiteralFailures = (
  source: string,
  sourceLabel: string,
  planOperationNames: ReadonlySet<string>
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];
  const lines = source.split("\n");

  for (const operationName of planOperationNames) {
    const quotedOperation = JSON.stringify(operationName);
    if (!source.includes(quotedOperation)) {
      continue;
    }

    for (const [index, line] of lines.entries()) {
      if (
        line.includes(quotedOperation) &&
        !isAllowedOperationRoutingLine(
          line,
          quotedOperation,
          lines[index - 2] ?? "",
          lines[index - 1] ?? "",
          lines[index + 1] ?? ""
        )
      ) {
        failures.push({
          check: "runner-oracle",
          message: `${sourceLabel}:${index + 1} embeds promoted operation ${operationName} outside generic routing/scenario validation; select the operation from the adapter's binding inventory (e.g. CODEC_BINDINGS) instead`,
        });
      }
    }
  }

  return failures;
};

export const checkRunnerSourceText = (
  source: string,
  sourceLabel: string,
  planCheckIds: ReadonlySet<string>,
  planOperationNames: ReadonlySet<string>,
  planAssertionLiterals: ReadonlySet<string>
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [
    ...collectForbiddenRunnerOrAdapterTokenFailures(source, sourceLabel),
    ...collectRunnerCheckIdFailures(source, sourceLabel, planCheckIds),
    ...(sourceLabel.includes("/certification/")
      ? collectRunnerAssertionLiteralFailures(
          source,
          sourceLabel,
          planAssertionLiterals
        )
      : []),
    ...collectRunnerOperationLiteralFailures(
      source,
      sourceLabel,
      planOperationNames
    ),
  ];

  if (CALLABLES_NAMESPACE_PATTERN.test(source)) {
    failures.push({
      check: "runner-oracle",
      message: `${sourceLabel} embeds callables boolean-evidence namespace; promoted plans must assert raw observations`,
    });
  }

  if (RUNNER_AGUI_EVENT_ENUM_PATTERN.test(source)) {
    failures.push({
      check: "runner-oracle",
      message: `${sourceLabel} embeds AG-UI semantic event enum constants; runner source must read expected event names from plans`,
    });
  }

  if (source.includes("AUTHORITY_ORACLE_FIXTURE")) {
    failures.push({
      check: "runner-oracle",
      message: `${sourceLabel} contains a runner-oracle fixture marker`,
    });
  }

  return failures;
};
