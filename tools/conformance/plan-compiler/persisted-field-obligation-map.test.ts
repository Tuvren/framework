import { expect, test } from "bun:test";
import path from "node:path";

import {
  getChildren,
  isIdentifier,
  isInterfaceDeclaration,
  isPropertySignatureDeclaration,
  isTypeAliasDeclaration,
  isTypeReferenceNode,
  isUnionTypeNode,
  SyntaxKind,
} from "typescript/ast";
import type { InterfaceDeclaration, SourceFile } from "typescript/ast";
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

interface PhaseCoverage {
  readonly sameInstance: string;
  readonly reopen: string;
}

interface FieldCoverage {
  readonly present?: PhaseCoverage;
  readonly absent?: PhaseCoverage;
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

const exported = (node: InterfaceDeclaration): boolean =>
  node.modifiers?.some(
    (modifier) => modifier.kind === SyntaxKind.ExportKeyword
  ) ?? false;

const fieldCases = (
  declaration: InterfaceDeclaration,
  interfaces: ReadonlyMap<string, InterfaceDeclaration>,
  source: SourceFile
): Map<string, readonly ("present" | "absent")[]> => {
  const fields = new Map<string, readonly ("present" | "absent")[]>();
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
      fields.set(
        member.name.text,
        optional ? ["present", "absent"] : ["present"]
      );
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

const assertFieldObservation = (
  citation: CitedAssertion,
  observation: Observation,
  phase: keyof PhaseCoverage,
  field: string,
  presence: "present" | "absent"
): void => {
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

  const expected = readExpected(citation, index);
  if (assertion.kind === "digest") {
    const anchor = Number(observation.literalAnchor) - 1;
    expect(readExpected(citation, anchor), observation.assertionId).toMatch(
      SHA256_HEX
    );
    expect(assertion.equalsPath?.replace("$.result.trace.", "$.trace.")).toBe(
      check.assertions[anchor]?.field
    );
    return;
  }

  expect(assertion.kind).toBe("resultField");
  expect(expected, observation.assertionId).toBeDefined();
  if (observation.shape === "projection") {
    expect(presence, observation.assertionId).toBe("present");
    return;
  }

  expect(observation.shape).toBe("record");
  const relative = [observation.recordPath, observation.property ?? field]
    .filter(Boolean)
    .join(".");
  const value = readPath(expected, `$.${relative}`);
  expect(value !== undefined, `${observation.assertionId} ${relative}`).toBe(
    presence === "present"
  );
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
      for (const presence of cases) {
        for (const phase of ["sameInstance", "reopen"] as const) {
          const alias = coverage?.[presence]?.[phase];
          const observation =
            alias === undefined ? undefined : observations[alias];
          const citation =
            observation === undefined
              ? undefined
              : assertions.get(observation.assertionId);
          if (
            alias === undefined ||
            citation === undefined ||
            observation === undefined
          ) {
            throw new Error(
              [kind, field, presence, phase].join(".") +
                " has no cited assertion"
            );
          }
          used.add(alias);
          assertFieldObservation(citation, observation, phase, field, presence);
        }
      }
    }
  }
  expect([...used].toSorted()).toEqual(Object.keys(observations).toSorted());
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
