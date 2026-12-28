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

/** Portable assertion evaluation semantics: assertion contexts, operator evaluation, diagnosis, and required-evidence derivation. */

import {
  assertionId as deriveAssertionId,
  requiredEvidenceAssertionId,
} from "./assertion-id.js";
import { evaluateIntegrity } from "./assertion-integrity.js";
import { UnresolvedOperandError } from "./assertion-operand-error.js";
import { readPath } from "./assertion-path.js";
import { assertSchemaValid } from "./assertion-schema.js";
import type { SchemaValidatorCompiler } from "./assertion-schema.js";
import { valuesAreEqual } from "./assertion-value-comparison.js";
import { isObservedHostExit } from "./host-exit.js";
import type { KernelIdentity } from "./kernel-integrity.js";
import type {
  CompiledConformancePlanCheck,
  ConformancePlanAssertion,
  ConformancePlanCheck,
  ConformancePlanElementAssertion,
  ConformancePlanNumericOperand,
  ConformancePlanValueOperators,
  ConformancePlanWhen,
} from "./plan.js";
import { findSecretLeaks, findSecretPatternLeaks } from "./secret-absence.js";
import type { SecretValuePattern } from "./secret-absence.js";
import type { StepExecutionHostExit } from "./step-execution.js";

export interface AssertionContext {
  arrivals?: Readonly<Record<string, number>>;
  processExits?: Readonly<
    Record<
      number,
      { code: number | null; signal: string | null } | StepExecutionHostExit
    >
  >;
  processExitsByProcess?: Readonly<
    Record<
      string,
      Readonly<
        Record<
          number,
          { code: number | null; signal: string | null } | StepExecutionHostExit
        >
      >
    >
  >;
  capture?: Readonly<Record<string, unknown>>;
  faultActivations?: readonly string[];
  events?: readonly unknown[];
  evidence?: Record<string, unknown>;
  fixture?: unknown;
  input?: unknown;
  result?: unknown;
  scenario?: unknown;
  state?: unknown;
}

export interface AssertionEvaluation {
  assertionId: string;
  message?: string;
  status: "fail" | "pass";
  when?: "applied" | "not_applied";
}

/** Authority and portable primitives supplied by the driver composition boundary. */
export interface AssertionEvaluationDependencies {
  kernelIdentity?: KernelIdentity;
  schemaCompiler?: SchemaValidatorCompiler;
  secretPatterns?: readonly SecretValuePattern[];
}

const readEvents = (context: AssertionContext): readonly unknown[] => {
  if (context.events === undefined) {
    throw new Error("assertion requires events");
  }

  return context.events;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const valueContains = (value: unknown, expected: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some((entry) => valuesAreEqual(entry, expected));
  }

  if (typeof value === "string" && typeof expected === "string") {
    return value.includes(expected);
  }

  if (isRecord(value) && typeof expected === "string") {
    return Object.hasOwn(value, expected);
  }

  return false;
};

const VALUE_OPERATOR_KEYS = [
  "contains",
  "containsPath",
  "equals",
  "equalsPath",
  "every",
  "greaterThan",
  "greaterThanOrEqual",
  "length",
  "lessThan",
  "lessThanOrEqual",
  "matches",
  "notEquals",
  "notEqualsPath",
  "some",
] as const satisfies readonly (keyof ConformancePlanValueOperators)[];

type ValueOperatorKey = (typeof VALUE_OPERATOR_KEYS)[number];

const LITERAL_OPERATOR_KEYS: ReadonlySet<ValueOperatorKey> = new Set([
  "contains",
  "equals",
  "notEquals",
]);

const declaresOperator = (
  operators: ConformancePlanValueOperators,
  key: ValueOperatorKey
): boolean =>
  LITERAL_OPERATOR_KEYS.has(key)
    ? key in operators
    : operators[key] !== undefined;

const resolveOperandPath = (
  context: AssertionContext,
  path: string,
  operator: string
): unknown => {
  const value = readPath(context, path);

  if (value === undefined) {
    throw new UnresolvedOperandError(`unresolved ${operator} operand ${path}`);
  }

  return value;
};

const resolveNumber = (
  context: AssertionContext,
  operand: ConformancePlanNumericOperand,
  operator: string
): number => {
  const value =
    typeof operand === "number"
      ? operand
      : resolveOperandPath(context, operand, operator);

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${operator} operand must be a finite number`);
  }

  return value;
};

const readArrayActual = (value: unknown, operator: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw new TypeError(`${operator} requires an array actual value`);
  }

  const entries: unknown[] = value;
  return entries;
};

const compareNumbers = (
  operator: ValueOperatorKey,
  actual: number,
  expected: number
): boolean => {
  switch (operator) {
    case "greaterThan": {
      return actual > expected;
    }
    case "greaterThanOrEqual": {
      return actual >= expected;
    }
    case "lessThan": {
      return actual < expected;
    }
    default: {
      return actual <= expected;
    }
  }
};

const elementSatisfies = (
  element: ConformancePlanElementAssertion,
  value: unknown,
  context: AssertionContext
): boolean => {
  try {
    return assertValue(element, readPath(value, element.field ?? "$"), context);
  } catch (error: unknown) {
    // Another element's match must not conceal an unresolved operand.
    if (error instanceof UnresolvedOperandError) {
      throw error;
    }
    return false;
  }
};

const applyOperator = (
  operators: ConformancePlanValueOperators,
  key: ValueOperatorKey,
  value: unknown,
  context: AssertionContext
): boolean => {
  switch (key) {
    case "equals": {
      return valuesAreEqual(value, operators.equals);
    }
    case "equalsPath": {
      return valuesAreEqual(
        value,
        resolveOperandPath(context, operators.equalsPath ?? "", key)
      );
    }
    case "notEquals": {
      return !valuesAreEqual(value, operators.notEquals);
    }
    case "notEqualsPath": {
      return !valuesAreEqual(
        value,
        resolveOperandPath(context, operators.notEqualsPath ?? "", key)
      );
    }
    case "contains": {
      return valueContains(value, operators.contains);
    }
    case "containsPath": {
      return valueContains(
        value,
        resolveOperandPath(context, operators.containsPath ?? "", key)
      );
    }
    case "matches": {
      return (
        typeof value === "string" &&
        new RegExp(operators.matches ?? "", "u").test(value)
      );
    }
    case "greaterThan":
    case "greaterThanOrEqual":
    case "lessThan":
    case "lessThanOrEqual": {
      if (typeof value !== "number") {
        throw new TypeError(`${key} requires a numeric actual value`);
      }
      return compareNumbers(
        key,
        value,
        resolveNumber(context, operators[key] ?? Number.NaN, key)
      );
    }
    case "length": {
      return (
        readArrayActual(value, key).length ===
        resolveNumber(context, operators.length ?? Number.NaN, key)
      );
    }
    case "every":
    case "some": {
      const element = operators[key];
      if (element === undefined) {
        return false;
      }
      if (operators.length === undefined) {
        throw new Error(`${key} requires an explicit length assertion`);
      }
      const entries = readArrayActual(value, key);
      // Evaluate every element so no unresolved operand is short-circuited.
      const results = entries.map((entry) =>
        elementSatisfies(element, entry, context)
      );
      return key === "every" ? results.every(Boolean) : results.some(Boolean);
    }
    default: {
      const unsupported: never = key;
      throw new Error(`unsupported operator ${String(unsupported)}`);
    }
  }
};

// Every declared operator must hold. An absent actual value is an unresolved
// operand and fails unless the assertion explicitly expects absence.
const assertValue = (
  operators: ConformancePlanValueOperators,
  value: unknown,
  context: AssertionContext
): boolean => {
  const declared = VALUE_OPERATOR_KEYS.filter((key) =>
    declaresOperator(operators, key)
  );

  if (operators.present === false) {
    if (declared.length > 0) {
      throw new Error("present: false cannot be combined with value operators");
    }
    return value === undefined;
  }

  if (declared.length === 0 && operators.present === undefined) {
    throw new Error(
      "assertion declares no operator; presence-only assertions must use present"
    );
  }

  if (value === undefined) {
    throw new UnresolvedOperandError("unresolved actual operand");
  }

  return declared.every((key) => applyOperator(operators, key, value, context));
};

const projectEvents = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): unknown[] => {
  const path = assertion.path ?? "$.type";
  return readEvents(context).map((event, index) => {
    const value = readPath(event, path);
    if (value === undefined) {
      throw new UnresolvedOperandError(
        `unresolved event projection ${path} at event ${index}`
      );
    }
    return value;
  });
};

const assertEventSequence = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): boolean =>
  assertValue(assertion, projectEvents(assertion, context), context);

const assertTerminalEvent = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): boolean => {
  const events = readEvents(context);
  const terminalEvent = events.at(-1);

  if (terminalEvent === undefined) {
    return false;
  }

  // When eventType is supplied, callers expect the assertion to read the
  // event's discriminant by default. Defaulting path to "$" forced every plan
  // to redundantly write path: "$.type" for the comparison to ever match.
  const defaultPath = assertion.eventType === undefined ? "$" : "$.type";
  const value = readPath(terminalEvent, assertion.path ?? defaultPath);

  return assertion.eventType === undefined
    ? assertValue(assertion, value, context)
    : value === assertion.eventType;
};

const assertErrorEnvelope = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): boolean => {
  const value = readPath(context, assertion.path ?? "$.result.error");

  if (
    !isRecord(value) ||
    typeof value.code !== "string" ||
    value.code.length === 0 ||
    typeof value.message !== "string"
  ) {
    return false;
  }

  const declaresValueOperator =
    assertion.present !== undefined ||
    VALUE_OPERATOR_KEYS.some((key) => declaresOperator(assertion, key));

  return declaresValueOperator ? assertValue(assertion, value, context) : true;
};

const assertField = (
  assertion: ConformancePlanAssertion,
  source: unknown,
  context: AssertionContext
): boolean => {
  if (assertion.field === undefined) {
    throw new Error(`${assertion.kind} assertion requires field`);
  }

  return assertValue(assertion, readPath(source, assertion.field), context);
};

const resolveExpectedPair = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): readonly unknown[] => {
  const contains =
    assertion.containsPath === undefined
      ? assertion.contains
      : readPath(context, assertion.containsPath);

  if (!Array.isArray(contains) || contains.length !== 2) {
    throw new Error(
      "ordering assertion requires contains with two event types"
    );
  }

  return contains;
};

const assertOrdering = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): boolean => {
  const contains = resolveExpectedPair(assertion, context);
  const [first, second] = contains;

  if (typeof first !== "string" || typeof second !== "string") {
    throw new TypeError("ordering assertion event types must be strings");
  }

  const eventTypes = projectEvents(assertion, context);
  const firstIndex = eventTypes.indexOf(first);
  const secondIndex = eventTypes.indexOf(second);
  return firstIndex !== -1 && secondIndex !== -1 && firstIndex < secondIndex;
};

const assertNoEvent = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): boolean => {
  if (assertion.eventType === undefined) {
    throw new Error("noEvent assertion requires eventType");
  }

  return projectEvents(assertion, context).every(
    (value) => value !== assertion.eventType
  );
};

const assertSecretAbsence = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): boolean => {
  if (assertion.field === undefined) {
    throw new Error("secretAbsence assertion requires field");
  }
  if (assertion.secretsPath === undefined) {
    throw new Error("secretAbsence assertion requires secretsPath");
  }

  const surface = readPath(context.result, assertion.field);
  // A secret-absence check must fail loud on a missing surface: absence cannot
  // be proven on something that was never scanned. `null` is treated the same
  // as `undefined` so a surface that resolves to an explicit null fails rather
  // than passing vacuously (which would silently report "secret-free").
  if (surface === undefined || surface === null) {
    throw new Error(
      `secretAbsence surface ${assertion.field} is missing from the result`
    );
  }

  const secretsValue = readPath(context, assertion.secretsPath);
  if (!Array.isArray(secretsValue)) {
    throw new TypeError(
      `secretAbsence secretsPath ${assertion.secretsPath} must resolve to an array`
    );
  }
  const secrets = secretsValue.filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  if (secrets.length === 0) {
    throw new Error("secretAbsence requires at least one configured secret");
  }

  const findings = findSecretLeaks(surface, secrets);
  if (findings.length > 0) {
    throw new Error(
      `secret leak detected in ${assertion.field}: ${findings
        .map((finding) => finding.variant)
        .join(", ")}`
    );
  }

  return true;
};

const assertSecretPatternAbsence = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies
): boolean => {
  if (assertion.field === undefined) {
    throw new Error("secretPatternAbsence assertion requires field");
  }

  const surface = readPath(context.result, assertion.field);
  // Mirrors assertSecretAbsence: a pattern-absence check must fail loud on a
  // missing surface too — absence cannot be proven on something that was
  // never scanned, and a surface that resolves to an explicit null must fail
  // rather than vacuously pass.
  if (surface === undefined || surface === null) {
    throw new Error(
      `secretPatternAbsence surface ${assertion.field} is missing from the result`
    );
  }

  if (
    dependencies.secretPatterns === undefined ||
    dependencies.secretPatterns.length === 0
  ) {
    throw new Error(
      "secretPatternAbsence requires injected secret value patterns"
    );
  }
  const findings = findSecretPatternLeaks(surface, dependencies.secretPatterns);
  if (findings.length > 0) {
    throw new Error(
      `secret-pattern leak detected in ${assertion.field}: ${findings
        .map((finding) => finding.pattern)
        .join(", ")}`
    );
  }

  return true;
};

const assertNever = (value: never): never => {
  throw new Error(`unsupported assertion kind ${String(value)}`);
};

const processExit = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
) => {
  if (assertion.epoch === undefined) {
    return undefined;
  }
  const traceProcess = assertion.process ?? "primary";
  return (
    context.processExitsByProcess?.[traceProcess]?.[assertion.epoch] ??
    (traceProcess === "primary"
      ? context.processExits?.[assertion.epoch]
      : undefined)
  );
};

const evaluateAssertionSync = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies
): boolean => {
  switch (assertion.kind) {
    case "processExit": {
      if (
        assertion.epoch === undefined ||
        !(
          Object.hasOwn(assertion, "signal") || Object.hasOwn(assertion, "code")
        )
      ) {
        throw new Error(
          "processExit requires an epoch and an exit expectation"
        );
      }
      const exit = processExit(assertion, context);
      if (exit !== undefined && "disposition" in exit) {
        return (
          assertion.hostHardTermination === true &&
          isObservedHostExit(exit, "hard-terminated") &&
          exit.epoch === assertion.epoch
        );
      }
      return (
        exit !== undefined &&
        (!Object.hasOwn(assertion, "signal") ||
          exit.signal === assertion.signal) &&
        (!Object.hasOwn(assertion, "code") || exit.code === assertion.code)
      );
    }
    case "arrival": {
      if (
        assertion.path === undefined ||
        !assertion.path.startsWith("$.arrivals.")
      ) {
        throw new Error("arrival requires a runner arrival path");
      }
      return assertField(
        { ...assertion, field: assertion.path },
        context,
        context
      );
    }
    case "faultActivated": {
      if (assertion.path === undefined) {
        throw new Error("faultActivated requires the armed token path");
      }
      const token = resolveOperandPath(
        context,
        assertion.path,
        "faultActivated"
      );
      return (
        typeof token === "string" &&
        context.faultActivations?.includes(token) === true
      );
    }
    case "digest":
    case "canonicalCbor":
    case "identity":
    case "referenceWalk": {
      throw new Error(
        "integrity assertions require evaluateAssertionsAsync because digesting is asynchronous"
      );
    }
    case "eventSequence": {
      return assertEventSequence(assertion, context);
    }
    case "terminalEvent": {
      return assertTerminalEvent(assertion, context);
    }
    case "schemaValid": {
      return assertSchemaValid(assertion, context, dependencies.schemaCompiler);
    }
    case "errorEnvelope": {
      return assertErrorEnvelope(assertion, context);
    }
    case "stateField": {
      return assertField(assertion, context.state, context);
    }
    case "evidenceField": {
      return assertField(assertion, context.evidence, context);
    }
    case "resultField": {
      return assertField(assertion, context.result, context);
    }
    case "ordering": {
      return assertOrdering(assertion, context);
    }
    case "noEvent": {
      return assertNoEvent(assertion, context);
    }
    case "secretAbsence": {
      return assertSecretAbsence(assertion, context);
    }
    case "secretPatternAbsence": {
      return assertSecretPatternAbsence(assertion, context, dependencies);
    }
    default: {
      return assertNever(assertion.kind);
    }
  }
};

const requireKernelIdentity = (
  dependencies: AssertionEvaluationDependencies
): KernelIdentity => {
  if (dependencies.kernelIdentity === undefined) {
    throw new Error("integrity assertions require injected identity recipes");
  }
  return dependencies.kernelIdentity;
};

const evaluateAssertionAsync = async (
  assertion: ConformancePlanAssertion,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies
): Promise<boolean> => {
  if (
    assertion.kind === "digest" ||
    assertion.kind === "canonicalCbor" ||
    assertion.kind === "identity" ||
    assertion.kind === "referenceWalk"
  ) {
    return await evaluateIntegrity(
      assertion,
      (path) => resolveOperandPath(context, path, assertion.kind),
      requireKernelIdentity(dependencies)
    );
  }

  return evaluateAssertionSync(assertion, context, dependencies);
};

export interface AssertionOperand {
  actual?: unknown;
  expected?: unknown;
  expectedSource: string;
  path: string;
}

/** An evaluation plus the operands a failure artifact records for it. */
export interface AssertionDiagnosis {
  evaluation: AssertionEvaluation;
  operands: AssertionOperand[];
  unresolved: boolean;
}

const FIELD_ROOTS: Partial<Record<ConformancePlanAssertion["kind"], string>> = {
  evidenceField: "$.evidence",
  resultField: "$.result",
  secretAbsence: "$.result",
  secretPatternAbsence: "$.result",
  stateField: "$.state",
};

const EVENT_PROJECTION_KINDS: ReadonlySet<ConformancePlanAssertion["kind"]> =
  new Set(["eventSequence", "noEvent", "ordering"]);

const joinPath = (root: string, path: string): string =>
  path === "$" ? root : `${root}${path.slice(1)}`;

const TRACE_PATH = /^\$\.(?:state|result|evidence)\.trace\./u;

const describePathSource = (path: string): string => {
  if (TRACE_PATH.test(path)) {
    return "trace";
  }

  switch (path.split(".")[1]) {
    case "fixture": {
      return "fixture";
    }
    case "capture": {
      return "capture";
    }
    case "input": {
      return "plan input";
    }
    case "scenario": {
      return "scenario";
    }
    default: {
      return "observation";
    }
  }
};

const readSubject = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): { actual: unknown; path: string } => {
  if (assertion.kind === "processExit") {
    return {
      actual: processExit(assertion, context),
      path: `$.processExitsByProcess.${assertion.process ?? "primary"}.${String(assertion.epoch)}`,
    };
  }
  const fieldRoot = FIELD_ROOTS[assertion.kind];

  if (fieldRoot !== undefined) {
    const path = joinPath(fieldRoot, assertion.field ?? "$");
    return { actual: readPath(context, path), path };
  }

  if (EVENT_PROJECTION_KINDS.has(assertion.kind)) {
    const projection = assertion.path ?? "$.type";
    return {
      actual: context.events?.map((event) => readPath(event, projection)),
      path: joinPath("$.events[*]", projection),
    };
  }

  if (assertion.kind === "terminalEvent") {
    const projection =
      assertion.path ?? (assertion.eventType === undefined ? "$" : "$.type");
    return {
      actual: readPath(context.events?.at(-1), projection),
      path: joinPath("$.events[-1]", projection),
    };
  }

  const path =
    assertion.path ??
    (assertion.kind === "errorEnvelope" ? "$.result.error" : "$.result");
  return { actual: readPath(context, path), path };
};

const PATH_OPERAND_KEYS: ReadonlySet<string> = new Set([
  "containsPath",
  "equalsPath",
  "notEqualsPath",
  "schema",
]);

const NUMERIC_OPERAND_KEYS: ReadonlySet<string> = new Set([
  "greaterThan",
  "greaterThanOrEqual",
  "length",
  "lessThan",
  "lessThanOrEqual",
]);

const describeExpected = (
  key: string,
  operand: unknown,
  context: AssertionContext
): Pick<AssertionOperand, "expected" | "expectedSource"> => {
  if (
    typeof operand === "string" &&
    (PATH_OPERAND_KEYS.has(key) || NUMERIC_OPERAND_KEYS.has(key))
  ) {
    return {
      expected: readPath(context, operand),
      expectedSource: `${key}: ${describePathSource(operand)} ${operand}`,
    };
  }

  return { expected: operand, expectedSource: `${key}: plan literal` };
};

const EXPECTATION_KEYS = [
  ...VALUE_OPERATOR_KEYS,
  "eventType",
  "present",
] as const;

interface OperandSubject {
  actual: unknown;
  path: string;
}

const elementPath = (path: string, index: number): string =>
  path.includes("[*]")
    ? path.replace("[*]", `.${index}`)
    : joinPath(path, `$.${index}`);

const elementOutcome = (
  element: ConformancePlanElementAssertion,
  value: unknown,
  context: AssertionContext
): "fails" | "holds" | "unresolved" => {
  try {
    return elementSatisfies(element, value, context) ? "holds" : "fails";
  } catch (error: unknown) {
    return error instanceof UnresolvedOperandError ? "unresolved" : "fails";
  }
};

// Quantifiers record the evaluated operands of each element that failed them.
const describeValueOperands = (
  operators: ConformancePlanValueOperators &
    Pick<ConformancePlanAssertion, "eventType">,
  subject: OperandSubject,
  context: AssertionContext
): AssertionOperand[] =>
  EXPECTATION_KEYS.filter((key) =>
    key === "present" || key === "eventType"
      ? operators[key] !== undefined
      : declaresOperator(operators, key)
  ).flatMap((key) => {
    if (key !== "every" && key !== "some") {
      return [
        { ...subject, ...describeExpected(key, operators[key], context) },
      ];
    }

    const element = operators[key];
    if (element === undefined || !Array.isArray(subject.actual)) {
      return [{ ...subject, expectedSource: `${key}: plan element assertion` }];
    }

    const entries: unknown[] = subject.actual;
    const outcomes = entries.map((entry) =>
      elementOutcome(element, entry, context)
    );
    // A matching element does not excuse another element's unresolved operand.
    const skipped: readonly string[] =
      key === "some" && outcomes.includes("holds")
        ? ["fails", "holds"]
        : ["holds"];

    const field = element.field ?? "$";
    return entries.flatMap((entry, index) =>
      skipped.includes(outcomes[index] ?? "holds")
        ? []
        : describeValueOperands(
            element,
            {
              actual: readPath(entry, field),
              path: joinPath(elementPath(subject.path, index), field),
            },
            context
          )
    );
  });

const describeOperands = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): AssertionOperand[] => {
  const subject = readSubject(assertion, context);

  if (assertion.kind === "processExit") {
    return [
      {
        ...subject,
        expected: {
          ...(Object.hasOwn(assertion, "signal")
            ? { signal: assertion.signal }
            : {}),
          ...(Object.hasOwn(assertion, "code") ? { code: assertion.code } : {}),
          ...(assertion.hostHardTermination === true
            ? { hostHardTermination: true }
            : {}),
        },
        expectedSource: "processExit: plan",
      },
    ];
  }

  if (assertion.kind === "secretAbsence") {
    // Configured secrets never leave the plan context.
    return [
      {
        ...subject,
        expectedSource: `secretsPath: ${describePathSource(assertion.secretsPath ?? "$")} ${assertion.secretsPath ?? ""}`,
      },
    ];
  }

  if (assertion.kind === "secretPatternAbsence") {
    return [{ ...subject, expectedSource: "secretPatternAbsence: harness" }];
  }

  if (assertion.kind === "schemaValid") {
    return [
      {
        ...subject,
        ...describeExpected("schema", assertion.schema, context),
      },
    ];
  }

  if (["digest", "canonicalCbor", "identity"].includes(assertion.kind)) {
    return [
      {
        ...subject,
        ...describeExpected("equalsPath", assertion.equalsPath, context),
      },
    ];
  }
  if (assertion.kind === "referenceWalk") {
    return (assertion.references ?? []).map((reference) => ({
      ...subject,
      ...describeExpected("equalsPath", reference.targetPath, context),
    }));
  }
  const operands = describeValueOperands(assertion, subject, context);

  return operands.length > 0
    ? operands
    : [{ ...subject, expectedSource: `${assertion.kind}: plan` }];
};

const describeOperandsSafely = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext
): AssertionOperand[] => {
  try {
    return describeOperands(assertion, context);
  } catch {
    return [];
  }
};

/**
 * Evaluates like evaluateAssertions and, for failed assertions, records the
 * operands read and whether an unresolved operand caused the failure.
 */
const ASYNC_ASSERTION_KINDS: ReadonlySet<string> = new Set([
  "canonicalCbor",
  "digest",
  "identity",
  "referenceWalk",
]);

const assertSynchronousAssertionSet = (check: ConformancePlanCheck): void => {
  if (
    check.assertions.some((assertion) =>
      ASYNC_ASSERTION_KINDS.has(assertion.kind)
    )
  ) {
    throw new Error(
      "integrity assertions require evaluateAssertionsAsync because digesting is asynchronous"
    );
  }
};

export const notAppliedMessage = (when: ConformancePlanWhen): string =>
  `when branch not applied: ${when.path} did not equal ${JSON.stringify(when.equals)}`;

/**
 * Synchronously evaluates assertions that cannot require asynchronous
 * digesting. This narrow compatibility surface exists for callers outside the
 * EPIC-DK write scope; it rejects integrity assertions explicitly instead of
 * hiding the WebCrypto async boundary. New and runner callers use the async
 * evaluation API below.
 */
export const diagnoseAssertions = (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): AssertionDiagnosis[] => {
  assertSynchronousAssertionSet(check);
  return check.assertions.map((assertion, index) => {
    const assertionId = deriveAssertionId(check.checkId, index, assertion.kind);
    const { when } = assertion;
    let branch: Pick<AssertionEvaluation, "when"> = {};
    const failed = (
      message: string | undefined,
      unresolved: boolean
    ): AssertionDiagnosis => ({
      evaluation: {
        assertionId,
        ...(message === undefined ? {} : { message }),
        status: "fail",
        ...branch,
      },
      operands: describeOperandsSafely(assertion, context),
      unresolved,
    });

    try {
      if (when !== undefined) {
        const condition = resolveOperandPath(context, when.path, "when");

        if (!valuesAreEqual(condition, when.equals)) {
          return {
            evaluation: {
              assertionId,
              message: notAppliedMessage(when),
              status: "pass",
              when: "not_applied",
            },
            operands: [],
            unresolved: false,
          };
        }

        branch = { when: "applied" };
      }

      return evaluateAssertionSync(assertion, context, dependencies)
        ? {
            evaluation: { assertionId, status: "pass", ...branch },
            operands: [],
            unresolved: false,
          }
        : failed(undefined, false);
    } catch (error: unknown) {
      return failed(
        error instanceof Error ? error.message : String(error),
        error instanceof UnresolvedOperandError
      );
    }
  });
};

/** Full assertion evaluation, including asynchronous WebCrypto integrity digests. */
export const diagnoseAssertionsAsync = async (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): Promise<AssertionDiagnosis[]> => {
  const diagnoses: AssertionDiagnosis[] = [];

  for (const [index, assertion] of check.assertions.entries()) {
    const assertionId = deriveAssertionId(check.checkId, index, assertion.kind);
    const { when } = assertion;
    let branch: Pick<AssertionEvaluation, "when"> = {};
    const failed = (
      message: string | undefined,
      unresolved: boolean
    ): AssertionDiagnosis => ({
      evaluation: {
        assertionId,
        ...(message === undefined ? {} : { message }),
        status: "fail",
        ...branch,
      },
      operands: describeOperandsSafely(assertion, context),
      unresolved,
    });

    try {
      if (when !== undefined) {
        const condition = resolveOperandPath(context, when.path, "when");

        if (!valuesAreEqual(condition, when.equals)) {
          diagnoses.push({
            evaluation: {
              assertionId,
              message: notAppliedMessage(when),
              status: "pass",
              when: "not_applied",
            },
            operands: [],
            unresolved: false,
          });
          continue;
        }

        branch = { when: "applied" };
      }

      diagnoses.push(
        (await evaluateAssertionAsync(assertion, context, dependencies))
          ? {
              evaluation: { assertionId, status: "pass", ...branch },
              operands: [],
              unresolved: false,
            }
          : failed(undefined, false)
      );
    } catch (error: unknown) {
      diagnoses.push(
        failed(
          error instanceof Error ? error.message : String(error),
          error instanceof UnresolvedOperandError
        )
      );
    }
  }

  return diagnoses;
};

export const evaluateAssertions = (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): AssertionEvaluation[] =>
  diagnoseAssertions(check, context, dependencies).map(
    ({ evaluation }) => evaluation
  );

export const evaluateAssertionsAsync = async (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): Promise<AssertionEvaluation[]> =>
  (await diagnoseAssertionsAsync(check, context, dependencies)).map(
    ({ evaluation }) => evaluation
  );

const hasRequiredEvidence = (
  context: AssertionContext,
  path: string,
  catalogued: boolean
): boolean => {
  if (path === "result") {
    return context.result !== undefined;
  }

  if (path.startsWith("result.")) {
    // resultField evidence is intentionally result-only; do not satisfy it
    // from mirrored evidence/state surfaces or the contract becomes fuzzy
    // again.
    return (
      context.result !== undefined &&
      readPath(context.result, `$.${path.slice("result.".length)}`) !==
        undefined
    );
  }

  const jsonPath = `$.${path}`;

  if (readPath(context, jsonPath) !== undefined) {
    return true;
  }

  if (readPath(context.evidence, jsonPath) !== undefined) {
    return true;
  }

  if (readPath(context.state, jsonPath) !== undefined) {
    return true;
  }

  if (
    context.events !== undefined &&
    readPath({ events: context.events }, jsonPath) !== undefined
  ) {
    return true;
  }

  return (
    catalogued &&
    context.result !== undefined &&
    (readPath(context.result, jsonPath) !== undefined ||
      readPath({ result: context.result }, jsonPath) !== undefined)
  );
};

export const evaluateRequiredEvidence = (
  compiledCheck: CompiledConformancePlanCheck,
  context: AssertionContext,
  catalogued = false
): AssertionEvaluation[] =>
  compiledCheck.requiredEvidence.map((path) => {
    const present = hasRequiredEvidence(context, path, catalogued);

    return {
      assertionId: requiredEvidenceAssertionId(
        compiledCheck.check.checkId,
        path
      ),
      ...(present ? {} : { message: `missing required evidence ${path}` }),
      status: present ? "pass" : "fail",
    };
  });

export const diagnoseRequiredEvidence = (
  compiledCheck: CompiledConformancePlanCheck,
  context: AssertionContext,
  catalogued = false
): AssertionDiagnosis[] =>
  evaluateRequiredEvidence(compiledCheck, context, catalogued).map(
    (evaluation, index) => ({
      evaluation,
      operands:
        evaluation.status === "pass"
          ? []
          : [
              {
                expected: true,
                expectedSource: "evidence: plan literal",
                path: `$.${compiledCheck.requiredEvidence[index] ?? ""}`,
              },
            ],
      unresolved: false,
    })
  );
