import { expect, test } from "bun:test";

import invariantsPlan from "../../../spec/conformance/kernel/plans/kernel-backend-spi-invariants.json";

interface PlanStep {
  operation: string;
  stepId: string;
}

interface PlanAssertion {
  equals?: unknown;
  field: string;
  matches?: string;
}

interface PlanCheck {
  assertions: PlanAssertion[];
  checkId: string;
  steps: PlanStep[];
}

const REJECTION_OUTCOME = "^(rolledBack|rejected)$";
const COMMIT_OPERATION = "kernel.backend.transaction.commit";
const OPEN_OPERATION = "kernel.backend.transaction.open";
const OUTCOME_FIELD = /^\$\.trace\.([^.]+)\.result\.outcome$/u;
const WRITE_OPERATION = /\.(?:clearRun|put|putMany|set)$/u;

const outcomeStep = (assertion: PlanAssertion): string | undefined =>
  OUTCOME_FIELD.exec(assertion.field)?.[1];

const writesBefore = (check: PlanCheck, commitIndex: number): string[] => {
  const writes: string[] = [];
  for (let index = commitIndex - 1; index >= 0; index -= 1) {
    const step = check.steps[index];
    if (step === undefined || step.operation === OPEN_OPERATION) {
      break;
    }
    if (WRITE_OPERATION.test(step.operation)) {
      writes.push(step.operation);
    }
  }
  return writes;
};

const isRejectionCheck = (check: PlanCheck): boolean =>
  check.assertions.some(
    (assertion) =>
      assertion.matches === REJECTION_OUTCOME &&
      outcomeStep(assertion) !== undefined
  );

const findTwinProblems = (check: PlanCheck): string[] => {
  const problems: string[] = [];
  const stepIds = check.steps.map((step) => step.stepId);
  for (const assertion of check.assertions) {
    const rejected = outcomeStep(assertion);
    if (assertion.matches !== REJECTION_OUTCOME || rejected === undefined) {
      continue;
    }
    const rejectedIndex = stepIds.indexOf(rejected);
    const rejectedWrites = writesBefore(check, rejectedIndex);
    const twins = check.assertions.filter((candidate) => {
      const twin = outcomeStep(candidate);
      const twinIndex = twin === undefined ? -1 : stepIds.indexOf(twin);
      return (
        candidate.equals === "committed" &&
        twinIndex > rejectedIndex &&
        check.steps[twinIndex]?.operation === COMMIT_OPERATION &&
        writesBefore(check, twinIndex).some((operation) =>
          rejectedWrites.includes(operation)
        )
      );
    });
    if (twins.length === 0) {
      problems.push(
        `${check.checkId}: rejection at ${rejected} has no later committed transaction that repeats one of its write operations`
      );
    }
  }
  return problems;
};

const synthetic = (twin: boolean): PlanCheck => ({
  assertions: [
    {
      field: "$.trace.violate.result.outcome",
      matches: REJECTION_OUTCOME,
    },
    ...(twin
      ? [{ equals: "committed", field: "$.trace.twinFinish.result.outcome" }]
      : [{ equals: "committed", field: "$.trace.setup.result.outcome" }]),
  ],
  checkId: "synthetic",
  steps: [
    { operation: OPEN_OPERATION, stepId: "setupOpen" },
    { operation: "kernel.backend.runs.set", stepId: "setupWrite" },
    { operation: COMMIT_OPERATION, stepId: "setup" },
    { operation: OPEN_OPERATION, stepId: "violateOpen" },
    { operation: "kernel.backend.runs.set", stepId: "violateWrite" },
    { operation: COMMIT_OPERATION, stepId: "violate" },
    { operation: OPEN_OPERATION, stepId: "twinOpen" },
    { operation: "kernel.backend.runs.set", stepId: "twinWrite" },
    { operation: COMMIT_OPERATION, stepId: "twinFinish" },
  ],
});

test("every rejection check in the invariants plan has a corrected twin that commits", () => {
  const checks: PlanCheck[] = invariantsPlan.checks;
  const rejection = checks.filter(isRejectionCheck);
  expect(rejection.length).toBeGreaterThan(30);
  expect(rejection.flatMap(findTwinProblems)).toEqual([]);
});

test("the twin audit fails a rejection check without a later committed twin", () => {
  expect(findTwinProblems(synthetic(true))).toEqual([]);
  expect(findTwinProblems(synthetic(false))).toHaveLength(1);
});
