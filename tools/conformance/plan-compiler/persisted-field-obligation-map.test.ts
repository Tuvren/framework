import { expect, test } from "bun:test";
import path from "node:path";

import {
  getChildren,
  isIdentifier,
  isInterfaceDeclaration,
  isLiteralTypeNode,
  isPropertySignatureDeclaration,
  isTypeAliasDeclaration,
  isTypeReferenceNode,
  isUnionTypeNode,
  SyntaxKind,
} from "typescript/ast";
import type {
  InterfaceDeclaration,
  SourceFile,
  TypeNode,
} from "typescript/ast";
import { API } from "typescript/async";

import { controls } from "../../../spec/conformance/kernel/negative-controls.json";
import inventory from "../../../spec/conformance/kernel/persisted-field-obligation-map.json";
import { profiles } from "../../../spec/conformance/kernel/profiles.json";
import packet from "../../../spec/kernel/authority-packet.json";
import { readPath } from "../harness/core/assertion-path.ts";
import { claimAssertions } from "../meta-conformance/claim-coverage.ts";
import type { CompiledConformancePlan, ConformancePlanCheck } from "./index.ts";
import { loadConformancePlan } from "./index.ts";

const INVENTORY_PATH =
  "spec/conformance/kernel/persisted-field-obligation-map.json";
const TYPES = "typescript/kernel/protocol/src/lib/kernel-types.ts";
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const RESULT_PATH = /^\$\.(?:result\.)?trace\.([^.]+)\.result(?:\.|$)/u;

type Presence = "present" | "absent" | "null";

interface PhaseCoverage {
  readonly sameInstance: string | readonly string[];
  readonly reopen: string | readonly string[];
}

type FieldCoverage = Partial<Record<Presence, PhaseCoverage>>;

interface ValueExemption {
  readonly field: string;
  readonly phase: keyof PhaseCoverage;
  readonly reason: string;
  readonly record: string;
  readonly rule: "default" | "sibling" | "clock";
}

interface Observation {
  readonly assertionId: string;
  readonly claimId: string;
  readonly literalAnchor?: string;
  readonly mutantId: string;
  readonly profileId: string;
  readonly property?: string;
  readonly recordPath?: string;
  readonly seam: string;
  readonly shape: string;
}

interface CitedAssertion {
  readonly plan: CompiledConformancePlan;
  readonly check: ConformancePlanCheck;
  readonly index: number;
  readonly claimIds: readonly string[];
}

const records: Readonly<
  Record<string, Readonly<Record<string, FieldCoverage>>>
> = inventory.records;
const observations: Readonly<Record<string, Observation>> =
  inventory.observations;
const valueExemptions: readonly ValueExemption[] = inventory.valueExemptions;

const DEFAULT_MEDIA_TYPE = "application/octet-stream";
const EMPTY_CBOR = new Set(["80", "a0"]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isDefaultValue = (value: unknown, property: string): boolean => {
  if (value === null || value === "" || value === 0 || value === false) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (isPlainObject(value)) {
    if (typeof value.$bytes === "string") {
      return value.$bytes === "" || EMPTY_CBOR.has(value.$bytes);
    }
    if (Array.isArray(value.$map)) {
      return value.$map.length === 0;
    }
    return Object.keys(value).length === 0;
  }
  return property === "mediaType" && value === DEFAULT_MEDIA_TYPE;
};

const isNullCitation = (value: unknown): boolean => value === null;

const aliasesOf = (
  coverage: FieldCoverage | undefined,
  presence: Presence,
  phase: keyof PhaseCoverage
): readonly string[] => {
  const cited = coverage?.[presence]?.[phase];
  return cited === undefined ? [] : [cited].flat();
};

const missingCases = (
  cases: readonly Presence[],
  coverage: FieldCoverage | undefined
): readonly string[] =>
  cases.flatMap((presence) =>
    (["sameInstance", "reopen"] as const)
      .filter((phase) => aliasesOf(coverage, presence, phase).length === 0)
      .map((phase) => `${presence}.${phase}`)
  );

const isTimestampProperty = (property: string): boolean =>
  property === "timestamp" || property.endsWith("AtMs");

const clockInForce = (
  check: ConformancePlanCheck,
  readIndex: number
): unknown =>
  check.steps
    ?.slice(0, readIndex)
    .findLast(
      (step) =>
        step.action === "setClock" && step.arguments?.domain === "backend"
    )?.arguments?.nowMs;

const isComparableScalar = (value: unknown): boolean =>
  isPlainObject(value)
    ? typeof value.$bytes === "string"
    : !Array.isArray(value);

const equalSiblings = (
  record: unknown,
  property: string
): readonly string[] => {
  if (!isPlainObject(record)) {
    return [];
  }
  const value = record[property];
  if (value === undefined || !isComparableScalar(value)) {
    return [];
  }
  const serialized = JSON.stringify(value);
  return Object.entries(record)
    .filter(
      ([name, sibling]) =>
        name !== property && JSON.stringify(sibling) === serialized
    )
    .map(([name]) => name);
};

const tail = (path: string): string => path.slice(path.lastIndexOf(".") + 1);

const assertedProperty = (assertion: {
  readonly every?: { readonly field?: string; readonly equalsPath?: string };
  readonly equalsPath?: string;
  readonly field?: string;
  readonly kind: string;
  readonly path?: string;
}): string | undefined => {
  if (assertion.kind === "digest") {
    return assertion.path?.endsWith(".result") === true ? "bytes" : undefined;
  }
  const field = assertion.every?.field ?? assertion.field;
  if (field === undefined) {
    return undefined;
  }
  const name = tail(field);
  if (name !== "result") {
    return name;
  }
  const target = assertion.every?.equalsPath ?? assertion.equalsPath;
  return target === undefined ? undefined : tail(target);
};

const exported = (node: InterfaceDeclaration): boolean =>
  node.modifiers?.some(
    (modifier) => modifier.kind === SyntaxKind.ExportKeyword
  ) ?? false;

const admitsNull = (type: TypeNode): boolean =>
  isUnionTypeNode(type) &&
  type.types.some(
    (variant) =>
      isLiteralTypeNode(variant) &&
      variant.literal.kind === SyntaxKind.NullKeyword
  );

const fieldCases = (
  declaration: InterfaceDeclaration,
  interfaces: ReadonlyMap<string, InterfaceDeclaration>,
  source: SourceFile
): Map<string, readonly Presence[]> => {
  const fields = new Map<string, readonly Presence[]>();
  for (const clause of declaration.heritageClauses ?? []) {
    for (const base of clause.types) {
      const baseName = getChildren(base, source).find(isIdentifier);
      if (baseName === undefined) {
        throw new Error("Unsupported stored record base");
      }
      const parent = interfaces.get(baseName.text);
      if (parent === undefined) {
        throw new Error(`Missing stored record base ${baseName.text}`);
      }
      for (const [field, cases] of fieldCases(parent, interfaces, source)) {
        fields.set(field, cases);
      }
    }
  }
  for (const member of declaration.members) {
    if (!(
      isPropertySignatureDeclaration(member) && isIdentifier(member.name)
    )) {
      throw new Error(`Unsupported member in ${declaration.name.text}`);
    }
    const optional = getChildren(member, source).some(
      (child) => child.kind === SyntaxKind.QuestionToken
    );
    if (member.type.kind === SyntaxKind.NeverKeyword) {
      fields.set(member.name.text, ["absent"]);
    } else {
      const cases: Presence[] = ["present"];
      if (optional) {
        cases.push("absent");
      }
      if (admitsNull(member.type)) {
        cases.push("null");
      }
      fields.set(member.name.text, cases);
    }
  }
  return fields;
};

const parseStoredRecords = async () => {
  await using api = new API();
  await using parsed = await api.createSourceFileFromFile(path.resolve(TYPES));
  const source = parsed.sourceFile;
  const interfaces = new Map(
    source.statements
      .filter(isInterfaceDeclaration)
      .map((node) => [node.name.text, node])
  );
  const stored = new Set(
    [...interfaces.values()]
      .filter((node) => node.name.text.startsWith("Stored") && exported(node))
      .map((node) => node.name.text)
  );
  for (const alias of source.statements.filter(isTypeAliasDeclaration)) {
    if (!alias.name.text.startsWith("Stored")) {
      continue;
    }
    if (!isUnionTypeNode(alias.type)) {
      throw new Error(`Unsupported stored record alias ${alias.name.text}`);
    }
    for (const variant of alias.type.types) {
      if (!(isTypeReferenceNode(variant) && isIdentifier(variant.typeName))) {
        throw new Error(`Unsupported variant in ${alias.name.text}`);
      }
      stored.add(variant.typeName.text);
    }
  }
  return new Map(
    [...stored].map((name) => {
      const declaration = interfaces.get(name);
      if (declaration === undefined) {
        throw new Error(`Missing stored record interface ${name}`);
      }
      return [name, fieldCases(declaration, interfaces, source)];
    })
  );
};

const indexAssertions = async (): Promise<Map<string, CitedAssertion>> => {
  const plans = await Promise.all(
    packet.conformancePlans.map(({ path: file }) => loadConformancePlan(file))
  );
  const byId = new Map<string, CitedAssertion>();
  for (const plan of plans) {
    for (const { check } of plan.checks) {
      const claimed = new Map(
        claimAssertions(check).map((entry) => [
          entry.assertionId,
          entry.claimIds,
        ])
      );
      for (const [index, assertion] of check.assertions.entries()) {
        const id = [check.checkId, index + 1, assertion.kind].join(".");
        const claimIds = claimed.get(id);
        if (claimIds !== undefined) {
          byId.set(id, { plan, check, index, claimIds });
        }
      }
    }
  }
  return byId;
};

const readExpected = (citation: CitedAssertion, index: number): unknown => {
  const { check, plan } = citation;
  const assertion = check.assertions[index];
  if (assertion === undefined) {
    throw new Error(`${check.checkId} lacks assertion ${index}`);
  }
  const comparison = assertion.every ?? assertion;
  if (assertion.every !== undefined) {
    expect(assertion.length, check.checkId).toBe(1);
  }
  if (comparison.equalsPath?.startsWith("$.fixture.") === true) {
    const fixture =
      check.fixture === undefined
        ? undefined
        : plan.fixtures.get(check.fixture);
    return readPath({ fixture }, comparison.equalsPath);
  }
  return comparison.equals;
};

const exemptionFor = (
  record: string,
  field: string,
  phase: keyof PhaseCoverage,
  rule: ValueExemption["rule"]
): ValueExemption | undefined =>
  valueExemptions.find(
    (entry) =>
      entry.record === record &&
      entry.field === field &&
      entry.phase === phase &&
      entry.rule === rule
  );

const readSiblingRecord = (
  citation: CitedAssertion,
  observation: Observation,
  expected: unknown
): unknown => {
  if (observation.shape === "record") {
    return observation.recordPath === undefined
      ? expected
      : readPath(expected, `$.${observation.recordPath}`);
  }
  const { check, plan, index } = citation;
  const assertion = check.assertions[index];
  const target = (assertion?.every ?? assertion)?.equalsPath;
  if (
    target === undefined ||
    !target.startsWith("$.fixture.") ||
    check.fixture === undefined
  ) {
    return undefined;
  }
  return readPath(
    { fixture: plan.fixtures.get(check.fixture) },
    target.slice(0, target.lastIndexOf("."))
  );
};

const assertDistinctValue = (
  citation: CitedAssertion,
  observation: Observation,
  context: {
    readonly field: string;
    readonly kind: string;
    readonly phase: keyof PhaseCoverage;
    readonly property: string;
    readonly problems: string[];
    readonly used: Set<ValueExemption>;
    readonly value: unknown;
    readonly expected: unknown;
    readonly clock: unknown;
  }
): void => {
  const {
    clock,
    expected,
    field,
    kind,
    phase,
    problems,
    property,
    used,
    value,
  } = context;
  const label = `${kind}.${field} ${phase} (${observation.assertionId})`;
  const defaulted = isDefaultValue(value, property);
  const defaultExemption = exemptionFor(kind, field, phase, "default");
  if (defaultExemption !== undefined) {
    used.add(defaultExemption);
  }
  if (defaulted && defaultExemption === undefined) {
    problems.push(`${label} cites a default value ${JSON.stringify(value)}`);
  }

  const clockExemption = exemptionFor(kind, field, phase, "clock");
  if (clockExemption !== undefined) {
    used.add(clockExemption);
  }
  if (
    isTimestampProperty(property) &&
    value === clock &&
    clockExemption === undefined
  ) {
    problems.push(
      `${label} equals the plan clock ${String(clock)} at its read`
    );
  }

  const siblings = equalSiblings(
    readSiblingRecord(citation, observation, expected),
    property
  );
  const siblingExemption = exemptionFor(kind, field, phase, "sibling");
  if (siblingExemption !== undefined) {
    used.add(siblingExemption);
  }
  if (siblings.length > 0 && siblingExemption === undefined) {
    problems.push(`${label} equals its sibling ${siblings.join(", ")}`);
  }
};

const assertFieldObservation = (
  citation: CitedAssertion,
  observation: Observation,
  phase: keyof PhaseCoverage,
  slot: { readonly kind: string; readonly field: string },
  presence: Presence,
  used: Set<ValueExemption>,
  problems: string[]
): void => {
  const { field, kind } = slot;
  const { check, index } = citation;
  const assertion = check.assertions[index];
  const stepId = RESULT_PATH.exec(
    assertion?.field ?? assertion?.path ?? ""
  )?.[1];
  const readIndex =
    check.steps?.findIndex((step) => step.stepId === stepId) ?? -1;
  const read = check.steps?.[readIndex];
  if (assertion === undefined || read === undefined) {
    throw new Error(`${observation.assertionId} does not assert a read result`);
  }

  const readAfterReopen = check.steps
    ?.slice(0, readIndex)
    .some((step) => step.action === "openInstance");
  expect(readAfterReopen, observation.assertionId).toBe(phase === "reopen");
  expect(
    read.operation.startsWith("kernel.backend."),
    observation.assertionId
  ).toBe(observation.seam === "spi");

  const clock = clockInForce(check, readIndex);
  const expected = readExpected(citation, index);
  if (assertion.kind === "digest") {
    const anchor = Number(observation.literalAnchor) - 1;
    expect(readExpected(citation, anchor), observation.assertionId).toMatch(
      SHA256_HEX
    );
    expect(assertion.equalsPath?.replace("$.result.trace.", "$.trace.")).toBe(
      check.assertions[anchor]?.field
    );
    expect(observation.property, observation.assertionId).toBe(
      assertedProperty(assertion)
    );
    return;
  }

  expect(assertion.kind).toBe("resultField");
  expect(expected, observation.assertionId).toBeDefined();
  if (observation.shape === "projection") {
    expect(presence, observation.assertionId).not.toBe("absent");
    expect(observation.property, observation.assertionId).toBeDefined();
    expect(observation.property, observation.assertionId).toBe(
      assertedProperty(assertion)
    );
    if (presence === "null") {
      expect(isNullCitation(expected), observation.assertionId).toBe(true);
      return;
    }
    assertDistinctValue(citation, observation, {
      clock,
      expected,
      field,
      kind,
      phase,
      problems,
      property: observation.property ?? field,
      used,
      value: expected,
    });
    return;
  }

  expect(observation.shape).toBe("record");
  const property = observation.property ?? field;
  const relative = [observation.recordPath, property].filter(Boolean).join(".");
  const value = readPath(expected, `$.${relative}`);
  expect(value !== undefined, `${observation.assertionId} ${relative}`).toBe(
    presence !== "absent"
  );
  if (presence === "null") {
    expect(
      isNullCitation(value),
      `${observation.assertionId} ${relative}`
    ).toBe(true);
    return;
  }
  if (presence === "present") {
    assertDistinctValue(citation, observation, {
      clock,
      expected,
      field,
      kind,
      phase,
      problems,
      property,
      used,
      value,
    });
  }
};

test("the persisted field map covers every declared field and every possible presence state", async () => {
  expect(packet.authoritativeSources).toContainEqual({
    format: "fixture-set",
    path: INVENTORY_PATH,
  });
  const declared = await parseStoredRecords();
  expect(Object.keys(records).toSorted()).toEqual(
    [...declared.keys()].toSorted()
  );
  const assertions = await indexAssertions();
  const used = new Set<string>();
  const usedExemptions = new Set<ValueExemption>();
  const problems: string[] = [];

  for (const [kind, fields] of declared) {
    const mapped = records[kind];
    expect(Object.keys(mapped ?? {}).toSorted(), kind).toEqual(
      [...fields.keys()].toSorted()
    );
    for (const [field, cases] of fields) {
      const coverage = mapped?.[field];
      expect(
        Object.keys(coverage ?? {}).toSorted(),
        `${kind}.${field}`
      ).toEqual(cases.toSorted());
      expect(missingCases(cases, coverage), `${kind}.${field}`).toEqual([]);
      for (const presence of cases) {
        for (const phase of ["sameInstance", "reopen"] as const) {
          for (const alias of aliasesOf(coverage, presence, phase)) {
            const observation = observations[alias];
            const citation =
              observation === undefined
                ? undefined
                : assertions.get(observation.assertionId);
            if (citation === undefined || observation === undefined) {
              throw new Error(
                [kind, field, presence, phase].join(".") +
                  " has no cited assertion"
              );
            }
            used.add(alias);
            assertFieldObservation(
              citation,
              observation,
              phase,
              { field, kind },
              presence,
              usedExemptions,
              problems
            );
          }
        }
      }
    }
  }
  expect([...used].toSorted()).toEqual(Object.keys(observations).toSorted());
  expect(problems).toEqual([]);
  expect(valueExemptions.filter((entry) => !usedExemptions.has(entry))).toEqual(
    []
  );
  for (const entry of valueExemptions) {
    expect(
      entry.reason.length,
      `${entry.record}.${entry.field}`
    ).toBeGreaterThan(20);
  }
});

test("each cited round trip uses a mutant tagged for its actual owning profile and observation seam", async () => {
  const assertions = await indexAssertions();
  const controlsById = new Map(
    controls.map((control) => [control.mutantId, control])
  );
  for (const observation of Object.values(observations)) {
    const { assertionId, claimId, mutantId, profileId, seam } = observation;
    const control = controlsById.get(mutantId);
    const profile = profiles.find((value) => value.profileId === profileId);
    expect(["syscall", "spi"]).toContain(seam);
    expect(profileId.startsWith("kernel.backend-spi"), assertionId).toBe(
      seam === "spi"
    );
    expect(profile?.claimIds, assertionId).toContain(claimId);
    expect(profile?.negativeControls, assertionId).toContain(mutantId);
    expect(assertions.get(assertionId)?.claimIds, assertionId).toContain(
      claimId
    );
    expect(control?.profiles, mutantId).toEqual([profileId]);
    expect(control?.claimIds, mutantId).toContain(claimId);
    expect(
      control?.designatedAssertions?.some((id) =>
        assertions.get(id)?.claimIds.includes(claimId)
      ),
      mutantId
    ).toBe(true);
  }
});

test("the default-value rule rejects what a field-dropping backend would read back", () => {
  for (const value of [
    null,
    "",
    0,
    false,
    [],
    { $bytes: "" },
    { $bytes: "80" },
    { $bytes: "a0" },
    { $map: [] },
  ]) {
    expect(isDefaultValue(value, "anything"), JSON.stringify(value)).toBe(true);
  }
  expect(isDefaultValue(DEFAULT_MEDIA_TYPE, "mediaType")).toBe(true);
  expect(isDefaultValue(DEFAULT_MEDIA_TYPE, "turnId")).toBe(false);
  for (const value of [
    "application/json",
    7,
    "persist_turn",
    [1],
    { $bytes: "81" },
    { $map: [["reason", "approval_required"]] },
  ]) {
    expect(isDefaultValue(value, "mediaType"), JSON.stringify(value)).toBe(
      false
    );
  }
});

test("the sibling rule rejects a value a sibling swap would leave unchanged", () => {
  expect(
    equalSiblings({ createdAtMs: 106, updatedAtMs: 106 }, "createdAtMs")
  ).toEqual(["updatedAtMs"]);
  expect(
    equalSiblings(
      { headTurnNodeHash: "aa", startTurnNodeHash: "aa", turnId: "t" },
      "startTurnNodeHash"
    )
  ).toEqual(["headTurnNodeHash"]);
  expect(
    equalSiblings(
      { annotation: { $bytes: "a1" }, node: { $bytes: "a1" } },
      "node"
    )
  ).toEqual(["annotation"]);
  expect(
    equalSiblings({ createdAtMs: 106, updatedAtMs: 115 }, "createdAtMs")
  ).toEqual([]);
  expect(equalSiblings("not a record", "createdAtMs")).toEqual([]);
  expect(equalSiblings({ list: [1], other: [1] }, "list")).toEqual([]);
});

test("a projection citation must name the field its assertion pins", () => {
  const turnIdAssertion = {
    equalsPath: "$.fixture.expected.turn.turnId",
    field: "$.trace.record.result.turnId",
    kind: "resultField",
  };
  expect(assertedProperty(turnIdAssertion)).toBe("turnId");
  expect(assertedProperty(turnIdAssertion)).not.toBe("parentTurnId");
  expect(
    assertedProperty({
      every: {
        equalsPath: "$.fixture.expected.leased.runId",
        field: "$.runId",
      },
      field: "$.trace.record.result",
      kind: "resultField",
    })
  ).toBe("runId");
  expect(
    assertedProperty({
      equalsPath: "$.fixture.expected.schema",
      field: "$.trace.record.result",
      kind: "resultField",
    })
  ).toBe("schema");
  expect(
    assertedProperty({
      kind: "digest",
      path: "$.result.trace.record.result",
    })
  ).toBe("bytes");
});

test("a nullable field must cite a non-default value and a null value in each phase", () => {
  const phases = { reopen: "b", sameInstance: "a" };
  expect(missingCases(["present", "null"], { present: phases })).toEqual([
    "null.sameInstance",
    "null.reopen",
  ]);
  expect(
    missingCases(["present", "null"], {
      null: { reopen: [], sameInstance: "a" },
      present: phases,
    })
  ).toEqual(["null.reopen"]);
  expect(
    missingCases(["present", "null"], { null: phases, present: phases })
  ).toEqual([]);
  expect(isNullCitation(null)).toBe(true);
  for (const value of ["", 0, "persist_turn", undefined, [], { $bytes: "" }]) {
    expect(isNullCitation(value), JSON.stringify(value)).toBe(false);
  }
});

test("a cited timestamp may not equal the plan clock in force at its read", () => {
  const check = {
    steps: [
      { action: "setClock", arguments: { domain: "backend", nowMs: 500 } },
      { action: "setClock", arguments: { domain: "worker", nowMs: 700 } },
      { action: "setClock", arguments: { domain: "backend", nowMs: 650 } },
      { operation: "kernel.thread.get", arguments: {} },
    ],
  } as unknown as ConformancePlanCheck;
  expect(clockInForce(check, 3)).toBe(650);
  expect(clockInForce(check, 2)).toBe(500);
  expect(clockInForce(check, 0)).toBeUndefined();
  expect(isTimestampProperty("createdAtMs")).toBe(true);
  expect(isTimestampProperty("timestamp")).toBe(true);
  expect(isTimestampProperty("threadId")).toBe(false);
});
