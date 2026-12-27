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

const FLAT_CERTIFICATION =
  /^typescript\/(?:[^/]+\/)?certification(?:-[^/]+)?\/[^/]+\.tsx?$/u;
const CERTIFICATION_REPORT_FIELDS = new Set([
  "assertionResults",
  "checkId",
  "failedChecks",
  "passedChecks",
]);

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
  FORBIDDEN_RUNNER_OR_ADAPTER_TOKENS.filter(
    (token) =>
      source.includes(token) &&
      !(
        FLAT_CERTIFICATION.test(sourceLabel) &&
        CERTIFICATION_REPORT_FIELDS.has(token)
      )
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

const PYTHON_LITERAL =
  /#.*|(?<prefix>[bruf]{0,2})(?<quote>'''|"""|'|")(?<body>(?:[^\\]|\\[\s\S])*?)\k<quote>/giu;
const DART_LITERAL =
  /\/\/.*|\/\*[\s\S]*?\*\/|(?<prefix>r?)(?<quote>'''|"""|'|")(?<body>(?:[^\\]|\\[\s\S])*?)\k<quote>/gu;
const RUST_LITERAL =
  /\/\/.*|\/\*[\s\S]*?\*\/|(?<prefix>[bc]?(?:r(?<hashes>#*))?)"(?<body>(?:[^\\]|\\[\s\S])*?)"\k<hashes>/gu;
const GO_LITERAL =
  /\/\/.*|\/\*[\s\S]*?\*\/|(?<quote>"|`)(?<body>(?:[^\\]|\\[\s\S])*?)\k<quote>/gu;
const TYPESCRIPT_LITERAL =
  /\/\/.*|\/\*[\s\S]*?\*\/|(?<quote>['"`])(?<body>(?:[^\\]|\\[\s\S])*?)\k<quote>/gu;
const literalPattern = (label: string): RegExp => {
  if (label.endsWith(".py")) {
    return PYTHON_LITERAL;
  }
  if (label.endsWith(".dart")) {
    return DART_LITERAL;
  }
  if (label.endsWith(".rs")) {
    return RUST_LITERAL;
  }
  if (label.endsWith(".go")) {
    return GO_LITERAL;
  }
  return TYPESCRIPT_LITERAL;
};
const ESCAPE =
  /\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[0-7]{1,3}|\r?\n\s*|.)/gu;
const OCTAL_ESCAPE = /^\\[0-7]/u;
const DIGIT_SEPARATOR = /[{}_]/gu;
const RAW_PREFIX = /r/iu;
const MATCH_ARM = /^\s*=>/u;
const CASE_OR_MAP_KEY = /(?:\bcase|[{,])\s*$/u;
const COLON = /^\s*:/u;
const SCENARIO_CALL = /readOperationScenario\(\s*input,\s*$/u;
const SCENARIO_END = /^\s*,?\s*\)/u;

const operationText = (
  body: string,
  prefix: string,
  quote: string,
  label: string
): string => {
  if (RAW_PREFIX.test(prefix) || (label.endsWith(".go") && quote === "`")) {
    return body;
  }
  return body.replaceAll(ESCAPE, (escapeSequence) => {
    if (escapeSequence.includes("\n")) {
      return "";
    }
    if (escapeSequence.length === 2) {
      return escapeSequence.slice(1);
    }
    const code = OCTAL_ESCAPE.test(escapeSequence)
      ? Number.parseInt(escapeSequence.slice(1), 8)
      : Number.parseInt(
          escapeSequence.slice(2).replaceAll(DIGIT_SEPARATOR, ""),
          16
        );
    return code <= 0x10_ff_ff ? String.fromCodePoint(code) : escapeSequence;
  });
};

const isOperationRouting = (
  source: string,
  start: number,
  end: number
): boolean => {
  const after = source.slice(end);
  return (
    MATCH_ARM.test(after) ||
    (COLON.test(after) && CASE_OR_MAP_KEY.test(source.slice(0, start))) ||
    (SCENARIO_END.test(after) && SCENARIO_CALL.test(source.slice(0, start)))
  );
};

const collectRunnerOperationLiteralFailures = (
  source: string,
  sourceLabel: string,
  planOperationNames: ReadonlySet<string>
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];
  let commentStart: number | undefined;
  let commentEnd = 0;
  for (const match of source.matchAll(literalPattern(sourceLabel))) {
    if (
      commentStart !== undefined &&
      source.slice(commentEnd, match.index).trim()
    ) {
      commentStart = undefined;
    }
    if (match.groups?.body === undefined) {
      commentStart ??= match.index;
      commentEnd = match.index + match[0].length;
      continue;
    }
    const contextEnd = commentStart ?? match.index;
    commentStart = undefined;
    const { body, prefix = "", quote } = match.groups;
    const operationName = operationText(body, prefix, quote, sourceLabel);
    if (
      !planOperationNames.has(operationName) ||
      isOperationRouting(source, contextEnd, match.index + match[0].length)
    ) {
      continue;
    }
    const line = source.slice(0, match.index).split("\n").length;
    failures.push({
      check: "runner-oracle",
      message: `${sourceLabel}:${line} embeds promoted operation ${operationName} outside generic routing/scenario validation; select the operation from the adapter's binding inventory (e.g. CODEC_BINDINGS) instead`,
    });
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
    ...(sourceLabel.includes("/certification/") &&
    !FLAT_CERTIFICATION.test(sourceLabel)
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

  return failures;
};
