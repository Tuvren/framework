import { expect, test } from "bun:test";

import obligationMap from "../../../spec/conformance/kernel/backend-suite-obligation-map.json";
import invariantsFixtures from "../../../spec/conformance/kernel/fixtures/backend-spi/invariants.json";
import invariantsPlan from "../../../spec/conformance/kernel/plans/kernel-backend-spi-invariants.json";

interface PlanStep {
  arguments: Record<string, unknown>;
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

interface Write {
  args: unknown;
  fields: Map<string, string>;
  operation: string;
}

type Difference =
  | { kind: "added-write"; operation: string }
  | { kind: "changed-fields"; fields: string[]; write: number }
  | { kind: "removed-record"; operation: string; record: number }
  | { kind: "removed-write"; operation: string };

interface Exemption {
  checkId: string;
  difference?: Difference;
  reason: string;
}

const REJECTION_OUTCOME = "^(rolledBack|rejected)$";
const COMMIT_OPERATION = "kernel.backend.transaction.commit";
const OPEN_OPERATION = "kernel.backend.transaction.open";
const OUTCOME_FIELD = /^\$\.trace\.([^.]+)\.result\.outcome$/u;
const WRITE_OPERATION = /\.(?:clearRun|put|putMany|set)$/u;
const FIXTURE_REFERENCE = "fixture.input.";
const HANDLE_ARGUMENT = "transactionHandle";

const outcomeStep = (assertion: PlanAssertion): string | undefined =>
  OUTCOME_FIELD.exec(assertion.field)?.[1];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const resolveReferences = (
  value: unknown,
  fixtures: Record<string, unknown>
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => resolveReferences(item, fixtures));
  }
  if (!isRecord(value)) {
    return value;
  }
  const reference = value.$ref;
  if (
    typeof reference === "string" &&
    reference.startsWith(FIXTURE_REFERENCE)
  ) {
    return fixtures[reference.slice(FIXTURE_REFERENCE.length)];
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      resolveReferences(item, fixtures),
    ])
  );
};

const flatten = (
  value: unknown,
  prefix: string,
  out: Map<string, string>
): void => {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.set(prefix, "[]");
    }
    for (const [index, item] of value.entries()) {
      flatten(item, `${prefix}.${index}`, out);
    }
    return;
  }
  if (isRecord(value) && !("$bytes" in value)) {
    for (const [key, item] of Object.entries(value)) {
      flatten(item, prefix === "" ? key : `${prefix}.${key}`, out);
    }
    return;
  }
  out.set(prefix, JSON.stringify(value));
};

const writesBefore = (
  check: PlanCheck,
  commitIndex: number,
  fixtures: Record<string, unknown>
): Write[] => {
  const writes: Write[] = [];
  for (let index = commitIndex - 1; index >= 0; index -= 1) {
    const step = check.steps[index];
    if (step === undefined || step.operation === OPEN_OPERATION) {
      break;
    }
    if (WRITE_OPERATION.test(step.operation)) {
      const { [HANDLE_ARGUMENT]: _handle, ...rest } = step.arguments;
      const fields = new Map<string, string>();
      const args = resolveReferences(rest, fixtures);
      flatten(args, "", fields);
      writes.unshift({ args, fields, operation: step.operation });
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

const differingFields = (rejected: Write[], twin: Write[]): string[] | null => {
  if (
    rejected.length !== twin.length ||
    rejected.some((write, index) => write.operation !== twin[index]?.operation)
  ) {
    return null;
  }
  const differences: string[] = [];
  for (const [index, write] of rejected.entries()) {
    const other = twin[index]?.fields ?? new Map<string, string>();
    const paths = new Set([...write.fields.keys(), ...other.keys()]);
    for (const path of paths) {
      if (write.fields.get(path) !== other.get(path)) {
        differences.push(`${index}:${path}`);
      }
    }
  }
  return differences;
};

const sameWrite = (left: Write, right: Write | undefined): boolean =>
  right !== undefined &&
  left.operation === right.operation &&
  JSON.stringify([...left.fields].toSorted()) ===
    JSON.stringify([...right.fields].toSorted());

const sameWrites = (left: Write[], right: Write[]): boolean =>
  left.length === right.length &&
  left.every((write, index) => sameWrite(write, right[index]));

const withoutWrite = (writes: Write[], index: number): Write[] =>
  writes.filter((_write, position) => position !== index);

const matchesAddedWrite = (
  smaller: Write[],
  larger: Write[],
  operation: string
): boolean =>
  larger.length === smaller.length + 1 &&
  larger.some(
    (write, index) =>
      write.operation === operation &&
      sameWrites(withoutWrite(larger, index), smaller)
  );

const matchesRemovedRecord = (
  rejected: Write[],
  twin: Write[],
  operation: string,
  record: number
): boolean => {
  if (
    rejected.length !== twin.length ||
    rejected.some((write, index) => write.operation !== twin[index]?.operation)
  ) {
    return false;
  }
  const changed = rejected
    .map((write, index) => [write, twin[index]] as const)
    .filter(([write, other]) => !sameWrite(write, other));
  const [pair] = changed;
  if (changed.length !== 1 || pair === undefined) {
    return false;
  }
  const [write, other] = pair;
  const before = isRecord(write.args) ? write.args.records : undefined;
  const after = isRecord(other?.args) ? other.args.records : undefined;
  return (
    write.operation === operation &&
    Array.isArray(before) &&
    Array.isArray(after) &&
    before.length === after.length + 1 &&
    JSON.stringify(before.filter((_item, index) => index !== record)) ===
      JSON.stringify(after)
  );
};

const matchesDifference = (
  rejected: Write[],
  twin: Write[],
  difference: Difference
): boolean => {
  switch (difference.kind) {
    case "added-write": {
      return matchesAddedWrite(rejected, twin, difference.operation);
    }
    case "removed-write": {
      return matchesAddedWrite(twin, rejected, difference.operation);
    }
    case "removed-record": {
      return matchesRemovedRecord(
        rejected,
        twin,
        difference.operation,
        difference.record
      );
    }
    case "changed-fields": {
      const differing = differingFields(rejected, twin);
      return (
        differing !== null &&
        JSON.stringify(differing.toSorted()) ===
          JSON.stringify(
            difference.fields
              .map((field) => `${difference.write}:${field}`)
              .toSorted()
          )
      );
    }
    default: {
      return false;
    }
  }
};

const findTwinWrites = (
  check: PlanCheck,
  rejectedIndex: number,
  rejectedWrites: Write[],
  fixtures: Record<string, unknown>
): Write[][] => {
  const stepIds = check.steps.map((step) => step.stepId);
  const twins: Write[][] = [];
  for (const candidate of check.assertions) {
    const twin = outcomeStep(candidate);
    const twinIndex = twin === undefined ? -1 : stepIds.indexOf(twin);
    if (
      candidate.equals === "committed" &&
      twinIndex > rejectedIndex &&
      check.steps[twinIndex]?.operation === COMMIT_OPERATION
    ) {
      const writes = writesBefore(check, twinIndex, fixtures);
      if (
        writes.some(({ operation }) =>
          rejectedWrites.some((write) => write.operation === operation)
        )
      ) {
        twins.push(writes);
      }
    }
  }
  return twins;
};

type TwinKind = "single-field" | "structural";

interface TwinClassification {
  kind: TwinKind | "missing";
  problem?: string;
  rejected: Write[];
  twins: Write[][];
}

const classifyTwins = (
  check: PlanCheck,
  fixtures: Record<string, unknown>
): TwinClassification[] => {
  const stepIds = check.steps.map((step) => step.stepId);
  const results: TwinClassification[] = [];
  for (const assertion of check.assertions) {
    const rejected = outcomeStep(assertion);
    if (assertion.matches !== REJECTION_OUTCOME || rejected === undefined) {
      continue;
    }
    const rejectedIndex = stepIds.indexOf(rejected);
    const rejectedWrites = writesBefore(check, rejectedIndex, fixtures);
    const twins = findTwinWrites(
      check,
      rejectedIndex,
      rejectedWrites,
      fixtures
    );
    if (twins.length === 0) {
      results.push({
        kind: "missing",
        problem: `${check.checkId}: rejection at ${rejected} has no later committed transaction that repeats one of its write operations`,
        rejected: rejectedWrites,
        twins,
      });
      continue;
    }
    const isSingleField = twins.some(
      (twin) => differingFields(rejectedWrites, twin)?.length === 1
    );
    results.push({
      kind: isSingleField ? "single-field" : "structural",
      rejected: rejectedWrites,
      twins,
    });
  }
  return results;
};

const findTwinProblems = (
  check: PlanCheck,
  fixtures: Record<string, unknown>,
  exemptions: Exemption[]
): string[] => {
  const problems: string[] = [];
  const exemption = exemptions.find(({ checkId }) => checkId === check.checkId);
  for (const result of classifyTwins(check, fixtures)) {
    if (result.kind === "missing" && result.problem !== undefined) {
      problems.push(result.problem);
    } else if (result.kind === "structural" && exemption === undefined) {
      problems.push(
        `${check.checkId}: the twin is not a single-field difference of one write and the check has no structural-twin exemption`
      );
    } else if (result.kind === "structural" && exemption !== undefined) {
      const { difference } = exemption;
      if (difference === undefined) {
        problems.push(
          `${check.checkId}: the structural-twin exemption declares no difference`
        );
      } else if (
        !result.twins.some((twin) =>
          matchesDifference(result.rejected, twin, difference)
        )
      ) {
        problems.push(
          `${check.checkId}: no twin differs from the violating transaction only by the declared ${difference.kind}`
        );
      }
    } else if (result.kind === "single-field" && exemption !== undefined) {
      problems.push(
        `${check.checkId}: the structural-twin exemption is unnecessary because the twin differs in one field of one write`
      );
    }
  }
  return problems;
};

const synthetic = (
  twinRecord: string
): [PlanCheck, Record<string, unknown>] => [
  {
    assertions: [
      { field: "$.trace.violate.result.outcome", matches: REJECTION_OUTCOME },
      { equals: "committed", field: "$.trace.twinFinish.result.outcome" },
    ],
    checkId: "synthetic",
    steps: [
      { arguments: {}, operation: OPEN_OPERATION, stepId: "violateOpen" },
      {
        arguments: { record: { $ref: "fixture.input.bad" } },
        operation: "kernel.backend.runs.set",
        stepId: "violateWrite",
      },
      { arguments: {}, operation: COMMIT_OPERATION, stepId: "violate" },
      { arguments: {}, operation: OPEN_OPERATION, stepId: "twinOpen" },
      {
        arguments: { record: { $ref: `fixture.input.${twinRecord}` } },
        operation: "kernel.backend.runs.set",
        stepId: "twinWrite",
      },
      { arguments: {}, operation: COMMIT_OPERATION, stepId: "twinFinish" },
    ],
  },
  {
    bad: { a: 1, b: { c: 2 } },
    oneField: { a: 1, b: { c: 3 } },
    twoFields: { a: 2, b: { c: 3 } },
  },
];

const checks = (): PlanCheck[] => invariantsPlan.checks;
const fixtureInputs = (): Record<string, unknown> => invariantsFixtures.input;
interface RawDifference {
  fields?: string[];
  kind: string;
  operation?: string;
  record?: number;
  write?: number;
}

const toDifference = (raw: RawDifference): Difference => {
  const { fields, kind, operation, record, write } = raw;
  if (
    kind === "changed-fields" &&
    fields !== undefined &&
    write !== undefined
  ) {
    return { fields, kind, write };
  }
  if (
    kind === "removed-record" &&
    operation !== undefined &&
    record !== undefined
  ) {
    return { kind, operation, record };
  }
  if (
    (kind === "added-write" || kind === "removed-write") &&
    operation !== undefined
  ) {
    return { kind, operation };
  }
  throw new Error(`unrecognised structural-twin difference ${kind}`);
};

const exemptions = (): Exemption[] =>
  obligationMap.structuralTwinExemptions.map(
    ({ checkId, difference, reason }) => ({
      checkId,
      reason,
      ...(difference === undefined
        ? {}
        : { difference: toDifference(difference) }),
    })
  );
const notIsolable = (): { checkId: string; reason: string }[] =>
  obligationMap.notIsolable;

test("every rejection check in the invariants plan has a corrected twin that commits", () => {
  const rejection = checks().filter(isRejectionCheck);
  expect(rejection.length).toBeGreaterThan(30);
  expect(
    rejection.flatMap((check) =>
      findTwinProblems(check, fixtureInputs(), exemptions())
    )
  ).toEqual([]);
});

test("every twin repeats the rejected writes and differs in exactly one field of one write unless the map exempts it", () => {
  const rejection = checks().filter(isRejectionCheck);
  const kinds = new Map(
    rejection.map((check) => [
      check.checkId,
      classifyTwins(check, fixtureInputs()).map(({ kind }) => kind),
    ])
  );
  for (const { checkId } of exemptions()) {
    expect(kinds.get(checkId)).toEqual(["structural"]);
  }
  const unlisted = [...kinds.entries()]
    .filter(
      ([checkId, kind]) =>
        kind.includes("structural") &&
        !exemptions().some((entry) => entry.checkId === checkId)
    )
    .map(([checkId]) => checkId);
  expect(unlisted).toEqual([]);
});

test("the structural-twin exemptions and not-isolable records name rejection checks, give a reason and do not repeat", () => {
  const rejectionIds = new Set(
    checks()
      .filter(isRejectionCheck)
      .map(({ checkId }) => checkId)
  );
  for (const list of [exemptions(), notIsolable()]) {
    const seen = new Set<string>();
    for (const { checkId, reason } of list) {
      expect(rejectionIds.has(checkId)).toBe(true);
      expect(seen.has(checkId)).toBe(false);
      expect(reason.trim().length).toBeGreaterThan(40);
      seen.add(checkId);
    }
  }
  for (const { checkId, difference } of exemptions()) {
    expect(difference, checkId).toBeDefined();
  }
  expect(notIsolable().map(({ checkId }) => checkId)).toContain(
    "kernel.backend-spi.reject.cross-thread-archive-source"
  );
});

test("the twin audit fails a rejection check without a later committed twin", () => {
  const [check, fixtures] = synthetic("oneField");
  expect(findTwinProblems(check, fixtures, [])).toEqual([]);
  const withoutTwin: PlanCheck = {
    ...check,
    assertions: [
      check.assertions[0] as PlanAssertion,
      { equals: "committed", field: "$.trace.violate.result.outcome" },
    ],
  };
  expect(findTwinProblems(withoutTwin, fixtures, [])).toHaveLength(1);
});

test("the twin audit requires one field of one write and an exemption for anything wider", () => {
  const [oneField, fixtures] = synthetic("oneField");
  const [twoFields] = synthetic("twoFields");
  const wide: PlanCheck = {
    ...twoFields,
    steps: twoFields.steps.map((step) =>
      step.stepId === "twinWrite"
        ? {
            ...step,
            arguments: { record: { $ref: "fixture.input.twoFields" } },
          }
        : step
    ),
  };
  const entry: Exemption = {
    checkId: "synthetic",
    difference: {
      fields: ["record.a", "record.b.c"],
      kind: "changed-fields",
      write: 0,
    },
    reason: "structural by construction",
  };
  expect(findTwinProblems(wide, fixtures, [])).toHaveLength(1);
  expect(findTwinProblems(wide, fixtures, [entry])).toEqual([]);
  expect(findTwinProblems(oneField, fixtures, [entry])).toHaveLength(1);
  expect(
    findTwinProblems(wide, fixtures, [
      { checkId: "synthetic", reason: "no declared difference" },
    ])
  ).toHaveLength(1);
  expect(
    findTwinProblems(wide, fixtures, [
      {
        ...entry,
        difference: {
          fields: ["record.a"],
          kind: "changed-fields",
          write: 0,
        },
      },
    ])
  ).toHaveLength(1);
});

interface SyntheticWrite {
  key?: "record" | "records";
  operation: string;
  record: string;
}

const syntheticTransaction = (
  prefix: string,
  writes: SyntheticWrite[]
): PlanStep[] => [
  { arguments: {}, operation: OPEN_OPERATION, stepId: `${prefix}Open` },
  ...writes.map(({ key = "record", operation, record }, index) => ({
    arguments: { [key]: { $ref: `fixture.input.${record}` } },
    operation,
    stepId: `${prefix}Write${index}`,
  })),
  { arguments: {}, operation: COMMIT_OPERATION, stepId: `${prefix}Finish` },
];

const syntheticCheck = (
  violating: SyntheticWrite[],
  twin: SyntheticWrite[]
): PlanCheck => ({
  assertions: [
    {
      field: "$.trace.violateFinish.result.outcome",
      matches: REJECTION_OUTCOME,
    },
    { equals: "committed", field: "$.trace.twinFinish.result.outcome" },
  ],
  checkId: "synthetic",
  steps: [
    ...syntheticTransaction("violate", violating),
    ...syntheticTransaction("twin", twin),
  ],
});

const RUN = "kernel.backend.runs.set";
const OBJECT = "kernel.backend.objects.put";
const PATHS = "kernel.backend.turnTreePaths.putMany";
const syntheticFixtures = {
  base: { id: "a", parent: "p" },
  baseAndChange: { id: "b", parent: "q" },
  batch: [{ n: 1 }, { n: 2 }, { n: 3 }],
  batchWithoutSecond: [{ n: 1 }, { n: 3 }],
  object: { bytes: "01" },
  other: { id: "c", parent: "p" },
};

test("the twin audit checks an added, removed or shortened write against the declared difference", () => {
  const added: Exemption = {
    checkId: "synthetic",
    difference: { kind: "added-write", operation: OBJECT },
    reason: "adds the missing write",
  };
  const withObject = syntheticCheck(
    [{ operation: RUN, record: "base" }],
    [
      { operation: OBJECT, record: "object" },
      { operation: RUN, record: "base" },
    ]
  );
  expect(findTwinProblems(withObject, syntheticFixtures, [added])).toEqual([]);
  const withObjectAndChange = syntheticCheck(
    [{ operation: RUN, record: "base" }],
    [
      { operation: OBJECT, record: "object" },
      { operation: RUN, record: "baseAndChange" },
    ]
  );
  expect(
    findTwinProblems(withObjectAndChange, syntheticFixtures, [added])
  ).toHaveLength(1);

  const removed: Exemption = {
    checkId: "synthetic",
    difference: { kind: "removed-write", operation: RUN },
    reason: "drops the extra write",
  };
  const droppedRun = syntheticCheck(
    [
      { operation: RUN, record: "base" },
      { operation: RUN, record: "other" },
    ],
    [{ operation: RUN, record: "base" }]
  );
  expect(findTwinProblems(droppedRun, syntheticFixtures, [removed])).toEqual(
    []
  );
  const droppedAndChanged = syntheticCheck(
    [
      { operation: RUN, record: "base" },
      { operation: RUN, record: "other" },
    ],
    [{ operation: RUN, record: "baseAndChange" }]
  );
  expect(
    findTwinProblems(droppedAndChanged, syntheticFixtures, [removed])
  ).toHaveLength(1);

  const shortened: Exemption = {
    checkId: "synthetic",
    difference: { kind: "removed-record", operation: PATHS, record: 1 },
    reason: "drops one batch entry",
  };
  const batch = syntheticCheck(
    [{ key: "records", operation: PATHS, record: "batch" }],
    [{ key: "records", operation: PATHS, record: "batchWithoutSecond" }]
  );
  expect(findTwinProblems(batch, syntheticFixtures, [shortened])).toEqual([]);
  expect(
    findTwinProblems(batch, syntheticFixtures, [
      { ...shortened, difference: { ...shortened.difference, record: 0 } },
    ] as Exemption[])
  ).toHaveLength(1);
});
