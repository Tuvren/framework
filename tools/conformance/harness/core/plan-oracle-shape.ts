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
 * Portable plan oracle-shape semantics: structural analysis of conformance
 * plan checks for boolean-oracle evidence paths, non-decisive assertions,
 * and fixture self-certification. Extracted to the portable core for
 * EPIC-DK; the guardrail driver re-uses these semantics while performing
 * repository-wide filesystem scanning itself.
 */

/** Guardrail failure record shared by authority guardrails. */
export interface GuardrailFailure {
  check: string;
  message: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBooleanOraclePath = (path: string): boolean =>
  path === "$.callables" ||
  path.startsWith("$.callables.") ||
  path.startsWith("callables.");

const collectEvidencePathOracleFailures = (
  check: Record<string, unknown>,
  planLabel: string
): GuardrailFailure[] => {
  if (!Array.isArray(check.evidence)) {
    return [];
  }

  return check.evidence
    .filter(
      (evidencePath): evidencePath is string =>
        typeof evidencePath === "string" && isBooleanOraclePath(evidencePath)
    )
    .map((evidencePath) => ({
      check: "plan-oracle-shape",
      message: `${planLabel} check ${String(check.checkId)} declares boolean-oracle evidence path ${evidencePath}`,
    }));
};

const collectSingleAssertionOracleFailures = (
  assertion: Record<string, unknown>,
  check: Record<string, unknown>,
  planLabel: string
): GuardrailFailure[] => {
  const assertionKind = assertion.kind;

  if (assertionKind !== "evidenceField" && assertionKind !== "stateField") {
    return [];
  }

  const failures: GuardrailFailure[] = [];
  const field =
    typeof assertion.field === "string" ? assertion.field : undefined;

  if (field !== undefined && isBooleanOraclePath(field)) {
    failures.push({
      check: "plan-oracle-shape",
      message: `${planLabel} check ${String(check.checkId)} asserts boolean-oracle field ${field}`,
    });
  }

  return failures;
};

const collectAssertionOracleFailures = (
  check: Record<string, unknown>,
  planLabel: string
): GuardrailFailure[] => {
  if (!Array.isArray(check.assertions)) {
    return [];
  }

  return check.assertions.flatMap((assertion) =>
    isRecord(assertion)
      ? collectSingleAssertionOracleFailures(assertion, check, planLabel)
      : []
  );
};

const readAssertions = (assertions: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(assertions)) {
    return [];
  }

  return assertions.filter(isRecord);
};

const isDecisiveAssertion = (assertion: Record<string, unknown>): boolean => {
  if (assertion.kind === "faultActivated") {
    return (
      typeof assertion.path === "string" &&
      assertion.path.startsWith("$.capture.")
    );
  }
  const { kind } = assertion;

  if (kind === "resultField") {
    return true;
  }

  if (
    kind === "stateField" ||
    kind === "eventSequence" ||
    kind === "terminalEvent" ||
    kind === "ordering" ||
    kind === "noEvent" ||
    kind === "errorEnvelope" ||
    // `secretAbsence` reads a concrete implementation surface from `$.result`
    // and fails the check when any configured secret (or a derived variant)
    // leaks into it. A leak is a real conformance failure, so the assertion is
    // decisive — not evidence-only bookkeeping.
    kind === "secretAbsence"
  ) {
    return true;
  }

  if (
    ![
      "schemaValid",
      "digest",
      "canonicalCbor",
      "identity",
      "referenceWalk",
    ].includes(String(kind))
  ) {
    return false;
  }

  const path = typeof assertion.path === "string" ? assertion.path : "$.result";
  return (
    path === "$.result" ||
    path.startsWith("$.result.") ||
    path === "$.events" ||
    path.startsWith("$.events.") ||
    path === "$.state" ||
    path.startsWith("$.state.")
  );
};

const hasDecisiveAssertion = (assertions: Record<string, unknown>[]): boolean =>
  assertions.some(isDecisiveAssertion);

const collectDecisiveAssertionFailures = (
  check: Record<string, unknown>,
  planLabel: string
): GuardrailFailure[] => {
  const assertions = readAssertions(check.assertions);

  if (assertions.length === 0) {
    return [];
  }

  if (hasDecisiveAssertion(assertions)) {
    return [];
  }

  return [
    {
      check: "plan-decisive-assertion",
      message: `${planLabel} promoted check ${String(check.checkId)} has no decisive assertion`,
    },
  ];
};

const isFixtureEventAssertion = (assertion: unknown): boolean => {
  if (!isRecord(assertion)) {
    return false;
  }

  return (
    assertion.kind === "eventSequence" ||
    assertion.kind === "terminalEvent" ||
    assertion.kind === "ordering" ||
    assertion.kind === "noEvent"
  );
};

const collectFixtureSelfCertificationFailures = (
  check: Record<string, unknown>,
  planLabel: string
): GuardrailFailure[] => {
  const operation =
    typeof check.operation === "string" ? check.operation : undefined;

  if (operation?.endsWith(".fixture-events") === true) {
    return [
      {
        check: "plan-self-certification",
        message: `${planLabel} check ${String(check.checkId)} replays authority fixture events as implementation conformance`,
      },
    ];
  }

  if (
    check.fixture !== undefined &&
    operation?.startsWith("event-stream.") === true
  ) {
    return [
      {
        check: "plan-self-certification",
        message: `${planLabel} check ${String(check.checkId)} uses fixture input for event-stream implementation conformance; event-stream checks must consume implementation-emitted events`,
      },
    ];
  }

  if (
    check.fixture !== undefined &&
    Array.isArray(check.assertions) &&
    check.assertions.length > 0 &&
    check.assertions.every(isFixtureEventAssertion)
  ) {
    return [
      {
        check: "plan-self-certification",
        message: `${planLabel} check ${String(check.checkId)} asserts only fixture event shape; fixture validation must not count as implementation conformance`,
      },
    ];
  }

  return [];
};

export const readPlanSteps = (
  check: Record<string, unknown>
): Record<string, unknown>[] => {
  if (!Array.isArray(check.steps)) {
    return [];
  }

  return check.steps.filter(isRecord);
};

const collectStepDecisiveAssertionFailures = (
  step: Record<string, unknown>,
  planLabel: string,
  checkId: string
): GuardrailFailure[] => {
  const assertions = readAssertions(step.assertions);

  if (assertions.length === 0) {
    return [];
  }

  if (hasDecisiveAssertion(assertions)) {
    return [];
  }

  return [
    {
      check: "step-decisive-assertion",
      message: `${planLabel} promoted check ${checkId} step ${String(step.stepId)} has no decisive assertion`,
    },
  ];
};

export const collectPlanEvidenceOracleShapeFailures = (
  planValue: unknown,
  planLabel: string
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  if (!(isRecord(planValue) && Array.isArray(planValue.checks))) {
    return failures;
  }

  for (const check of planValue.checks) {
    if (!isRecord(check)) {
      continue;
    }

    failures.push(
      ...collectEvidencePathOracleFailures(check, planLabel),
      ...collectAssertionOracleFailures(check, planLabel),
      ...collectDecisiveAssertionFailures(check, planLabel),
      ...collectFixtureSelfCertificationFailures(check, planLabel),
      ...readPlanSteps(check).flatMap((step) =>
        collectAssertionOracleFailures(
          {
            ...step,
            checkId: `${String(check.checkId)}.${String(step.stepId)}`,
          },
          planLabel
        )
      ),
      ...readPlanSteps(check).flatMap((step) =>
        collectStepDecisiveAssertionFailures(
          step,
          planLabel,
          String(check.checkId)
        )
      ),
      ...readPlanSteps(check).flatMap((step) =>
        collectFixtureSelfCertificationFailures(
          {
            ...check,
            ...step,
            checkId: `${String(check.checkId)}.${String(step.stepId)}`,
          },
          planLabel
        )
      )
    );
  }

  return failures;
};
