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

import { isDeepStrictEqual } from "node:util";

import { notAppliedMessage } from "../../conformance/harness/core/assertion-evaluation.js";
import {
  assertionId,
  diagnosticAssertionIds,
  profileApplicabilityAssertionId,
  requiredEvidenceAssertionId,
} from "../../conformance/harness/core/assertion-id.js";
import { readPath } from "../../conformance/harness/core/assertion-path.js";
import { valuesAreEqual } from "../../conformance/harness/core/assertion-value-comparison.js";
import type { CatalogOperation } from "../../conformance/harness/core/certification-rules.js";
import type { ScheduledCheck } from "../../conformance/harness/core/check-selection.js";
import { claimAssertions } from "../../conformance/harness/core/claim-coverage.js";
import {
  assertConformanceSummary,
  type ConformanceCheckResult,
  findCheckedInFailureViolations,
  planAttribution,
  readConformanceCheckResults,
  type SuiteCheck,
  toCheckedInCheckResult,
} from "../../conformance/harness/core/evidence.js";
import type {
  ConformancePlanCheck,
  ConformancePlanWhen,
} from "../../conformance/harness/core/plan.js";

export type ExpectedCheck =
  | (ScheduledCheck & { adapterId: string })
  | SuiteCheck
  | "profile";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const attributionMismatches = (
  { details = {} }: ConformanceCheckResult,
  expected: ExpectedCheck
): string[] => {
  if (expected === "profile" || !("compiledCheck" in expected)) {
    return ["adapterId", "packetId", "planId", "planVersion"].filter((key) =>
      Object.hasOwn(details, key)
    );
  }
  return Object.entries(planAttribution(expected.adapterId, expected.plan))
    .filter(([key, value]) => details[key] !== value)
    .map(([key]) => key);
};

const hasKnownDetailIdentities = (
  { details = {}, status }: ConformanceCheckResult,
  { compiledCheck: { check }, plan }: ScheduledCheck
): boolean => {
  const { adapterErrors, traceStepIds, unsupported } = details;
  const steps = new Map((check.steps ?? []).map((step) => [step.stepId, step]));
  if (
    traceStepIds !== undefined &&
    !(
      Array.isArray(traceStepIds) &&
      new Set(traceStepIds).size === traceStepIds.length &&
      traceStepIds.every((id) => steps.has(id))
    )
  ) {
    return false;
  }
  if (adapterErrors !== undefined) {
    if (!isRecord(adapterErrors)) {
      return false;
    }
    for (const [id, error] of Object.entries(adapterErrors)) {
      const step = steps.get(id);
      if (
        !(step && isRecord(error)) ||
        typeof error.code !== "string" ||
        plan.catalog?.operations
          .get(step.operation)
          ?.errors?.includes(error.code) !== true
      ) {
        return false;
      }
    }
  }
  if (unsupported === undefined) {
    return status !== "unsupported";
  }
  return (
    status !== "pass" &&
    isRecord(unsupported) &&
    typeof unsupported.code === "string" &&
    (check.steps ?? []).some(
      (step) =>
        step.action === "armFault" &&
        plan.catalog?.operations.get(step.operation)?.faultOutcome
          ?.unsupportedCode === unsupported.code
    )
  );
};

export const hasKnownHarnessIdentities = (
  result: ConformanceCheckResult,
  expected: ExpectedCheck | undefined
): boolean => {
  if (
    expected === undefined ||
    attributionMismatches(result, expected).length > 0 ||
    (result.status === "fail") !== (result.failure !== undefined)
  ) {
    return false;
  }
  if (expected === "profile") {
    return (
      result.status === "fail" &&
      result.assertionResults.every(
        ({ assertionId: id, when }) =>
          id === profileApplicabilityAssertionId(result.checkId) &&
          when === undefined
      )
    );
  }
  if (!("compiledCheck" in expected)) {
    return false;
  }
  const { ids, messages } = assertionIdentities(expected);
  return (
    result.assertionResults.every(
      ({ assertionId: id, message, when }) =>
        ids.has(id) &&
        (when === undefined || messages.has(id)) &&
        (when !== "not_applied" || message === messages.get(id))
    ) && hasKnownDetailIdentities(result, expected)
  );
};

const assertionIdentities = ({
  compiledCheck: { check, requiredEvidence },
}: ScheduledCheck) => {
  const ids = new Set([
    ...claimAssertions(check).map((entry) => entry.assertionId),
    ...requiredEvidence.map((path) =>
      requiredEvidenceAssertionId(check.checkId, path)
    ),
    ...Object.values(diagnosticAssertionIds(check.checkId)),
  ]);
  const messages = new Map<string, string>();
  for (const section of [...(check.steps ?? []), check]) {
    const stepId = "stepId" in section ? section.stepId : undefined;
    for (const [index, { kind, when }] of (
      section.assertions ?? []
    ).entries()) {
      if (when) {
        messages.set(
          assertionId(check.checkId, index, kind, stepId),
          notAppliedMessage(when)
        );
      }
    }
  }
  return { ids, messages };
};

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

const isBooleanObservation = (
  observation: CatalogOperation["observation"] | undefined,
  path: string,
  fallback?: unknown
): boolean => {
  // Unresolved when operands fail live evaluation, but a capture default can substitute another type.
  if (fallback !== undefined && typeof fallback !== "boolean") {
    return false;
  }
  const [domain, ...fields] = path.split(".");
  let schema = readPath(observation, `$.${domain}`);
  for (const field of fields) {
    if (readPath(schema, "$.type") !== "object") {
      return false;
    }
    schema = readPath(schema, `$.properties.${field}`);
  }
  return readPath(schema, "$.type") === "boolean";
};

interface Branch {
  applied: boolean;
  id: string;
  when: ConformancePlanWhen;
}

const otherValue = Symbol("value unequal to every literal");

const hasPossibleValue = (
  branches: Branch[],
  booleanPath: boolean
): boolean => {
  const distinct: Branch[] = [];
  for (const branch of branches) {
    const same = distinct.find(({ when }) => valuesAreEqual(when, branch.when));
    if (!same) {
      distinct.push(branch);
    } else if (same.applied !== branch.applied) {
      return false;
    }
  }
  const equalities = distinct.filter(({ when }) =>
    Object.hasOwn(when, "equals")
  );
  const candidates = booleanPath
    ? [true, false]
    : [...equalities.map(({ when }) => when.equals), otherValue];
  return candidates.some((value) =>
    equalities.every(
      ({ when, applied }) => valuesAreEqual(value, when.equals) === applied
    )
  );
};

const compareBranches = (
  branches: Branch[],
  booleanCaptures: ReadonlySet<string>,
  observation: CatalogOperation["observation"] | undefined
): string | undefined => {
  for (const [path, group] of Map.groupBy(branches, ({ when }) => when.path)) {
    if (group.length < 2) {
      continue;
    }
    const booleanPath =
      booleanCaptures.has(path) ||
      isBooleanObservation(observation, path.slice(2));
    if (!hasPossibleValue(group, booleanPath)) {
      const markers = group.map(
        ({ id, applied }) => `${id}=${applied ? "applied" : "not_applied"}`
      );
      return `inconsistent when markers on ${path}: ${markers.join(", ")}`;
    }
  }
  return undefined;
};

const compareWhenMarkers = (
  result: ConformanceCheckResult,
  check: ConformancePlanCheck,
  { catalog }: ScheduledCheck["plan"]
): string | undefined => {
  const conditional = result.assertionResults.filter(
    ({ when }) => when !== undefined
  );
  if (conditional.length < 2) {
    return undefined;
  }
  const markers = new Map(
    conditional.map(({ when, assertionId: id }) => [id, when])
  );
  const booleanCaptures = new Set<string>();
  for (const section of [...(check.steps ?? []), check]) {
    const stepId = "stepId" in section ? section.stepId : undefined;
    const observation =
      section === check && check.steps?.length
        ? undefined
        : catalog?.operations.get(section.operation)?.observation;
    const captures = "capture" in section ? section.capture : undefined;
    for (const capture of captures ?? []) {
      if (isBooleanObservation(observation, capture.path, capture.default)) {
        booleanCaptures.add(`$.capture.${capture.name}`);
      }
    }
    const branches = (section.assertions ?? []).flatMap(
      ({ kind, when }, index) => {
        if (when === undefined) {
          return [];
        }
        const id = assertionId(check.checkId, index, kind, stepId);
        return markers.has(id)
          ? [{ id, when, applied: markers.get(id) === "applied" }]
          : [];
      }
    );
    const issue = compareBranches(branches, booleanCaptures, observation);
    if (issue) {
      return issue;
    }
  }
  return undefined;
};

const unsupportedMismatch =
  "does not match a catalogued unsupported fault point";

const compareUnsupportedFault = (
  result: ConformanceCheckResult,
  { compiledCheck: { check }, plan }: ScheduledCheck
): string | undefined => {
  const marker = diagnosticAssertionIds(check.checkId).faultSupport;
  const last = result.assertionResults.at(-1);
  if (
    last?.assertionId !== marker ||
    last.status !== "unsupported" ||
    result.assertionResults.slice(0, -1).some(({ status }) => status !== "pass")
  ) {
    return unsupportedMismatch;
  }
  const steps = check.steps ?? [];
  for (const [index, step] of steps.entries()) {
    const operation = plan.catalog?.operations.get(step.operation);
    const code = operation?.faultOutcome?.unsupportedCode;
    if (
      step.action !== "armFault" ||
      code === undefined ||
      !operation?.errors?.includes(code) ||
      readPath(result, "$.details.unsupported.code") !== code
    ) {
      continue;
    }
    // Fault arming interrupts execution before this step's assertions and final evidence.
    const prefix = { ...check, assertions: [], steps: steps.slice(0, index) };
    if (
      compareAssertions(result, [
        ...claimAssertions(prefix),
        { assertionId: marker, conditional: false },
      ]) === undefined
    ) {
      return compareWhenMarkers(result, prefix, plan);
    }
  }
  return unsupportedMismatch;
};

const checkNonFailingVerdict = (
  result: ConformanceCheckResult,
  expected: ExpectedCheck
): string | undefined => {
  if (expected === "profile") {
    return `profile selection diagnostic ${profileApplicabilityAssertionId(result.checkId)} must fail`;
  }
  if (result.status === "unsupported") {
    return "compiledCheck" in expected
      ? compareUnsupportedFault(result, expected)
      : unsupportedMismatch;
  }
  if (result.details?.unsupported !== undefined) {
    return "unsupported fault cannot pass";
  }
  if ("compiledCheck" in expected) {
    const { check, requiredEvidence } = expected.compiledCheck;
    return (
      compareAssertions(result, [
        ...claimAssertions(check),
        ...requiredEvidence.map((path) => ({
          assertionId: requiredEvidenceAssertionId(check.checkId, path),
          conditional: false,
        })),
      ]) ?? compareWhenMarkers(result, check, expected.plan)
    );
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

// A recorded outcome is a failing verdict or a measured status that differs from the certification inventory's declared state.
type EvidenceViolation =
  | { kind: "integrity"; message: string }
  | {
      kind: "recordedOutcome";
      reason: "failure" | "inventoryMismatch";
      message: string;
    };

export class EvidenceViolations {
  readonly entries: EvidenceViolation[] = [];

  integrity(message: string): void {
    this.entries.push({ kind: "integrity", message });
  }

  onlyFields(label: string, value: unknown, fields: readonly string[]) {
    if (isRecord(value)) {
      for (const key of Object.keys(value)) {
        if (!fields.includes(key)) {
          this.integrity(
            `${label} ${key} is ${JSON.stringify(value[key])}, expected absent`
          );
        }
      }
    }
  }

  recordedFailure(message: string): void {
    this.entries.push({ kind: "recordedOutcome", reason: "failure", message });
  }

  inventoryMismatch(message: string): void {
    this.entries.push({
      kind: "recordedOutcome",
      reason: "inventoryMismatch",
      message,
    });
  }

  get messages(): string[] {
    return this.entries.map(({ message }) => message);
  }
}

type Compare = (field: string, actual: unknown, expected: unknown) => void;

const checkTrace = (
  { details = {} }: ConformanceCheckResult,
  selected: ScheduledCheck,
  compare: Compare
) => {
  const {
    compiledCheck: { check },
    plan,
  } = selected;
  const steps = check.steps ?? [];
  const trace = steps
    .filter(({ action }) => action !== "start" && action !== "cancel")
    .map(({ stepId }) => stepId);
  if (
    details.traceStepIds !== undefined ||
    (trace.length && !Object.hasOwn(details, "[omitted]"))
  ) {
    compare("details.traceStepIds", details.traceStepIds, trace);
  }
  if (isRecord(details.adapterErrors)) {
    for (const [id, error] of Object.entries(details.adapterErrors)) {
      const step = steps.find(({ stepId }) => stepId === id);
      const codes =
        step && plan.catalog?.operations.get(step.operation)?.errors;
      const code = isRecord(error) ? error.code : undefined;
      if (typeof code !== "string" || !codes?.includes(code)) {
        compare(`details.adapterErrors.${id}.code`, code, codes ?? []);
      }
      const assertion = step?.assertions?.find(
        (entry) =>
          entry.kind === "stateField" &&
          entry.field === "$.adapterError.code" &&
          !entry.when &&
          typeof entry.equals === "string"
      );
      if (assertion) {
        compare(`details.adapterErrors.${id}.code`, code, assertion.equals);
      }
    }
  }
  checkFaults(details, selected, compare);
  checkProcesses(details, check, compare);
};

const checkFaults = (
  details: Record<string, unknown>,
  { compiledCheck: { check }, plan }: ScheduledCheck,
  compare: Compare
) => {
  const steps = check.steps ?? [];
  if (!(details.fault || steps.some((step) => step.action === "armFault"))) {
    return;
  }
  const epochs = new Map([["primary", 1]]);
  const armed: {
    token: string;
    epoch: number;
    process: string;
    outcomeCode?: string;
    point: unknown;
    selector: unknown;
    occurrence: unknown;
    mode: unknown;
  }[] = [];
  const receipts: {
    token: string;
    phase: unknown;
    processEpoch: number;
    process: string;
  }[] = [];
  for (const step of steps) {
    const process = step.process ?? "primary";
    const epoch = epochs.get(process) ?? 1;
    if (step.action === "respawn") {
      epochs.set(process, epoch + 1);
    }
    if (step.action !== "armFault") {
      continue;
    }
    const { point, selector, occurrence, mode } = step.arguments ?? {};
    const token: string = `fault-token-${armed.length + 1}`;
    const outcomeCode = plan.catalog?.operations.get(step.operation)
      ?.faultOutcome?.code;
    armed.push({
      epoch,
      process,
      outcomeCode,
      token,
      point,
      selector,
      occurrence,
      mode,
    });
    if (mode === "block") {
      receipts.push({ token, phase: point, processEpoch: epoch, process });
    }
    if (mode === "throw") {
      compareFaultError(
        details.adapterErrors,
        outcomeCode,
        point,
        token,
        compare
      );
    }
  }
  if (armed.length || details.fault !== undefined) {
    const fault = isRecord(details.fault) ? details.fault : {};
    compare("details.fault.armed", fault.armed, armed);
    compare("details.fault.receipts", fault.receipts, receipts);
    compare(
      "details.fault.activations",
      fault.activations,
      armed.map(({ token }) => token)
    );
  }
};

const compareFaultError = (
  errors: unknown,
  code: unknown,
  point: unknown,
  token: string,
  compare: Compare
) => {
  const observed = Object.values(isRecord(errors) ? errors : {})
    .filter(isRecord)
    .filter((error) => error.code === code)
    .map((error) => error.details);
  if (
    !observed.some(
      (data) => isRecord(data) && data.point === point && data.token === token
    )
  ) {
    compare("details.adapterErrors fault point/token", observed, {
      point,
      token,
    });
  }
};

const checkProcesses = (
  details: Record<string, unknown>,
  check: ConformancePlanCheck,
  compare: Compare
) => {
  if (!Array.isArray(details.processes)) {
    return;
  }
  const exits = (check.steps ?? [])
    .flatMap((step) => step.assertions ?? [])
    .filter((assertion) => assertion.kind === "processExit");
  for (const [index, entry] of details.processes.entries()) {
    if (!isRecord(entry)) {
      continue;
    }
    const label = `details.processes[${index}]`;
    if (index === 0) {
      compare(`${label}.name`, entry.name, "primary");
    }
    if (!Array.isArray(entry.epochs)) {
      continue;
    }
    if (entry.name === "primary") {
      compare(
        "details.process.epochs",
        readPath(details, "$.process.epochs"),
        entry.epochs
      );
    }
    for (const [i, record] of entry.epochs.entries()) {
      compare(`${label}.epochs[${i}].epoch`, record.epoch, i + 1);
      compare(
        `${label}.epochs[${i}].signal`,
        record.signal,
        record.exit?.signal
      );
      const exit = exits.find(
        (assertion) =>
          assertion.epoch === i + 1 &&
          (assertion.process ?? "primary") === entry.name
      );
      if (exit) {
        compare(`${label}.epochs[${i}].exit`, record.exit, {
          code: exit.code,
          signal: exit.signal,
        });
      }
    }
    compare(`${label}.exit`, entry.exit, entry.epochs.at(-1)?.exit);
  }
};

const omissionKey = /^\[omitted(?::[1-9][0-9]*)?\]$/u;

const checkCompactHarnessRow = (
  label: string,
  row: ConformanceCheckResult,
  expected: ExpectedCheck,
  replay: (id: string) => string,
  failures: EvidenceViolations
) => {
  const compare: Compare = (field, actual, wanted) => {
    if (!isDeepStrictEqual(actual, wanted)) {
      failures.integrity(
        `${label} ${field} is ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`
      );
    }
  };
  failures.onlyFields(label, row, [
    "checkId",
    "details",
    "assertionResults",
    "status",
    "failure",
  ]);
  for (const assertion of row.assertionResults) {
    failures.onlyFields(`${label} ${assertion.assertionId}`, assertion, [
      "assertionId",
      "message",
      "when",
      "status",
    ]);
  }
  const compact = toCheckedInCheckResult(row, replay);
  compare(
    "failure.replay",
    row.failure?.replay,
    row.status === "fail" ? replay(row.checkId) : undefined
  );
  // A reserved overflow marker costs no diagnostic nodes. Reprojecting it as
  // input at zero remaining budget can choose a different collision suffix.
  const unsupported = row.details?.unsupported;
  if (
    isRecord(unsupported) &&
    Object.keys(unsupported).length === 2 &&
    Object.entries(unsupported).some(
      ([key, value]) => value === true && omissionKey.test(key)
    )
  ) {
    compare("details", row.details, { ...compact.details, unsupported });
  } else {
    compare("details", row.details, compact.details);
  }
  compare("assertionResults", row.assertionResults, compact.assertionResults);
  if (expected === "profile") {
    compare("assertionResults", row.assertionResults, [
      {
        assertionId: profileApplicabilityAssertionId(row.checkId),
        status: "fail",
      },
    ]);
    return;
  }
  if (!("compiledCheck" in expected)) {
    return;
  }
  if (row.status === "pass") {
    checkTrace(row, expected, compare);
  }
  if (
    row.status === "fail" ||
    row.assertionResults.some(({ when }) => when !== undefined)
  ) {
    checkStoredMarkers(row, expected, compare, label, failures);
  }
};

const checkStoredMarkers = (
  row: ConformanceCheckResult,
  expected: ScheduledCheck,
  compare: Compare,
  label: string,
  failures: EvidenceViolations
) => {
  const { ids, messages } = assertionIdentities(expected);
  const support = diagnosticAssertionIds(row.checkId).faultSupport;
  for (const assertion of row.assertionResults) {
    const { assertionId: id, when, status } = assertion;
    if (status === "unsupported") {
      compare(`${id}.assertionId`, id, support);
    }
    if (messages.has(id) && when === undefined) {
      failures.integrity(
        `${label} ${id}.when is missing, expected applied or not_applied`
      );
    }
    if (row.status !== "fail" && when === "not_applied") {
      compare(`${id}.message`, assertion.message, messages.get(id));
    }
    if (when === "applied" && assertion.message === messages.get(id)) {
      compare(`${id}.message`, assertion.message, undefined);
    }
    if (!ids.has(id)) {
      failures.integrity(
        `${label} assertionId is ${id}, expected one of ${JSON.stringify([...ids])}`
      );
    }
    if (!messages.has(id)) {
      compare(`${id}.when`, when, undefined);
    }
  }
  if (row.status === "fail") {
    const issue = compareWhenMarkers(
      row,
      expected.compiledCheck.check,
      expected.plan
    );
    if (issue) {
      failures.integrity(`${label} ${issue}`);
    }
  }
};

const checkVerdict = (
  label: string,
  result: ConformanceCheckResult,
  expected: ExpectedCheck | undefined,
  failures: EvidenceViolations
): void => {
  if (expected === undefined) {
    failures.integrity(`${label} check was not selected`);
    return;
  }
  const mismatches = attributionMismatches(result, expected);
  if (mismatches.length) {
    failures.integrity(
      `${label} invalid attribution: ${mismatches.map((key) => `details.${key}`).join(", ")}`
    );
    return;
  }
  if (result.status === "fail") {
    const failed = result.assertionResults.filter(
      ({ status }) => status === "fail"
    );
    failures.recordedFailure(
      `${label} failed: ${failed.map(({ assertionId }) => assertionId).join(", ")}`
    );
    return;
  }
  const issue = checkNonFailingVerdict(result, expected);
  if (issue !== undefined) {
    failures.integrity(`${label} ${issue}`);
  }
};

const checkRunStatus = (
  path: string,
  evidence: Record<string, unknown>,
  failures: EvidenceViolations
) => {
  const { status, reportStatus } = evidence;
  if (evidence.exitCode !== undefined && evidence.exitCode !== 0) {
    const message = `${path} records nonzero exitCode ${String(evidence.exitCode)}`;
    if (status === "fail") {
      failures.recordedFailure(message);
    } else {
      failures.integrity(message);
    }
  }
  if (
    reportStatus !== undefined &&
    status !== "fail" &&
    (status === "pass"
      ? reportStatus !== "full_pass" &&
        reportStatus !== "capability_subset_pass"
      : reportStatus !== status)
  ) {
    failures.integrity(
      `${path} reportStatus ${String(reportStatus)} contradicts status ${String(status)}`
    );
  }
};

export const checkStoredVerdicts = (
  path: string,
  evidence: Record<string, unknown>,
  checks: ReadonlyMap<string, ExpectedCheck>,
  format: "harness" | "interop",
  failures: EvidenceViolations,
  replay?: (checkId: string) => string
): void => {
  const { status, nonApplicableCheckIds, summary } = evidence;
  checkRunStatus(path, evidence, failures);
  for (const issue of findCheckedInFailureViolations(evidence.checkResults)) {
    failures.integrity(`${path} ${issue}`);
  }
  const rawRows = Array.isArray(evidence.checkResults)
    ? evidence.checkResults
    : [];
  try {
    const results = readConformanceCheckResults(
      evidence.checkResults,
      `${path} checkResults`
    );
    const missing = new Set(checks.keys());
    for (const [index, result] of results.entries()) {
      missing.delete(result.checkId);
      const selected = checks.get(result.checkId);
      checkVerdict(`${path} ${result.checkId}`, result, selected, failures);
      if (replay && selected) {
        checkCompactHarnessRow(
          `${path} ${result.checkId}`,
          rawRows[index],
          selected,
          replay,
          failures
        );
      }
    }
    for (const checkId of missing) {
      failures.integrity(`${path} missing selected check ${checkId}`);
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
    failures.integrity(error instanceof Error ? error.message : String(error));
  }
};
