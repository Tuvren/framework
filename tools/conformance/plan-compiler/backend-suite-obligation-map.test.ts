import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

import {
  getChildren,
  isArrowFunction,
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isStringLiteral,
} from "typescript/ast";
import type { Node, SourceFile } from "typescript/ast";
import { API } from "typescript/async";

import map from "../../../spec/conformance/kernel/backend-suite-obligation-map.json";
import { profiles } from "../../../spec/conformance/kernel/profiles.json";
import packet from "../../../spec/kernel/authority-packet.json";
import { claimAssertions } from "../meta-conformance/claim-coverage.ts";
import { loadConformancePlan } from "./index.ts";

const SUITES = "typescript/kernel/testkit/src/lib";
const LEGACY_SUITE =
  /^backend-(?:conformance-suite|recovery-suite|invariant-suite-.+)\.ts$/u;
const ASSERT_IMPORT = "node:assert/strict";

interface LegacyAssertion {
  assertion: string;
  assertionIndex: number;
  suiteFile: string;
  testName: string;
}

const descendants = function* descendants(
  node: Node,
  source: SourceFile
): Generator<Node> {
  yield node;
  for (const child of getChildren(node, source)) {
    yield* descendants(child, source);
  }
};

const assertionImports = (source: SourceFile): Set<string> => {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (
      isImportDeclaration(statement) &&
      isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === ASSERT_IMPORT
    ) {
      const bindings = statement.importClause?.namedBindings;
      if (
        statement.importClause?.name !== undefined ||
        bindings === undefined ||
        !isNamedImports(bindings)
      ) {
        throw new Error("expected named legacy assertion imports");
      }
      for (const imported of bindings.elements) {
        names.add(imported.name.text);
      }
    }
  }
  return names;
};

const assertionsIn = (
  suiteFile: string,
  source: SourceFile
): LegacyAssertion[] => {
  const names = assertionImports(source);
  const assertions: LegacyAssertion[] = [];
  const recorded = new Set<Node>();
  for (const candidate of descendants(source, source)) {
    if (
      !isCallExpression(candidate) ||
      candidate.expression.getText(source) !== "options.testApi.test"
    ) {
      continue;
    }
    const [name, callback] = candidate.arguments;
    if (
      name === undefined ||
      !isStringLiteral(name) ||
      callback === undefined ||
      !isArrowFunction(callback)
    ) {
      throw new Error(`${suiteFile} must have named test callbacks`);
    }
    let assertionIndex = 0;
    for (const node of descendants(callback.body, source)) {
      if (
        isCallExpression(node) &&
        isIdentifier(node.expression) &&
        names.has(node.expression.text)
      ) {
        if (recorded.has(node)) {
          throw new Error(
            `legacy assertion belongs to multiple tests in ${suiteFile}`
          );
        }
        recorded.add(node);
        assertionIndex += 1;
        assertions.push({
          assertion: node.expression.text,
          assertionIndex,
          suiteFile,
          testName: name.text,
        });
      }
    }
  }
  for (const node of descendants(source, source)) {
    if (
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      names.has(node.expression.text) &&
      !recorded.has(node)
    ) {
      throw new Error(`legacy assertion has no named test in ${suiteFile}`);
    }
  }
  return assertions;
};

const entryKey = (entry: LegacyAssertion): string =>
  JSON.stringify([entry.suiteFile, entry.testName, entry.assertionIndex]);

test("the audit covers each legacy assertion and individual rejects call exactly once", async () => {
  await using api = new API();
  const directory = await readdir(SUITES);
  const files = directory.filter((name) => LEGACY_SUITE.test(name));
  const byFile = await Promise.all(
    files.map(async (name) => {
      const file = `${SUITES}/${name}`;
      await using parsed = await api.createSourceFileFromFile(
        path.resolve(file)
      );
      return assertionsIn(file, parsed.sourceFile);
    })
  );
  const entries = byFile.flat();

  const actual = new Map(
    entries.map((entry) => [entryKey(entry), entry.assertion])
  );
  const mapped = new Map(
    map.obligations.map((entry) => [entryKey(entry), entry.assertion])
  );
  expect(actual.size).toBe(entries.length);
  expect(mapped.size).toBe(map.obligations.length);
  expect([...mapped.keys()].toSorted()).toEqual([...actual.keys()].toSorted());
  for (const [key, assertion] of mapped) {
    expect(actual.get(key)).toBe(assertion);
  }
  expect(
    Object.values(map.summary).reduce((sum, count) => sum + count, 0)
  ).toBe(entries.length);
  for (const [disposition, total] of Object.entries(map.summary)) {
    expect(
      map.obligations.filter((entry) => entry.disposition === disposition)
    ).toHaveLength(total);
  }
});

test("every mapped assertion belongs to its claim and the audit has no pending entries", async () => {
  expect(map.status).toBe("complete");
  const claimsByAssertion = new Map<string, readonly string[]>();
  const plans = await Promise.all(
    packet.conformancePlans.map(
      async (reference) => await loadConformancePlan(reference.path)
    )
  );
  for (const compiled of plans) {
    for (const { check } of compiled.checks) {
      for (const { assertionId, claimIds } of claimAssertions(check)) {
        claimsByAssertion.set(assertionId, claimIds);
      }
    }
  }
  for (const entry of map.obligations) {
    if (entry.disposition === "deletion") {
      expect(entry.reason?.trim()).toBeTruthy();
    } else {
      expect(entry.obligation?.trim()).toBeTruthy();
    }
    expect("status" in entry).toBe(false);
    if (entry.disposition !== "deletion") {
      if (entry.assertionId === undefined || entry.claimId === undefined) {
        throw new Error(`missing plan reference for ${entryKey(entry)}`);
      }
      expect(claimsByAssertion.get(entry.assertionId)).toContain(entry.claimId);
    }
  }
  const additionalAssertions = new Set<string>();
  for (const {
    assertionId,
    claimId,
    obligation,
    profileId,
  } of map.additionalSpiObligations) {
    expect(obligation.trim()).toBeTruthy();
    expect(additionalAssertions.has(assertionId)).toBe(false);
    additionalAssertions.add(assertionId);
    expect(claimsByAssertion.get(assertionId)).toContain(claimId);
    expect(
      profiles.find((profile) => profile.profileId === profileId)?.claimIds
    ).toContain(claimId);
  }
});
