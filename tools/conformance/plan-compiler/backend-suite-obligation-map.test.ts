import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";

import { CryptoHasher, spawnSync } from "bun";

import map from "../../../spec/conformance/kernel/backend-suite-obligation-map.json";
import { controls } from "../../../spec/conformance/kernel/negative-controls.json";
import invariantsPlan from "../../../spec/conformance/kernel/plans/kernel-backend-spi-invariants.json";
import { profiles } from "../../../spec/conformance/kernel/profiles.json";
import packet from "../../../spec/kernel/authority-packet.json";
import { claimAssertions } from "../meta-conformance/claim-coverage.ts";
import { loadConformancePlan } from "./index.ts";

const SUITES = "typescript/kernel/testkit/src/lib";
const LEGACY_SUITE_FILE =
  /^backend-(?:(?:conformance|invariant|recovery)-suite(?:-.+)?|test-suite-types)\.ts$/u;
const SOURCE_REVISION = /^[0-9a-f]{40}$/u;
const SOURCE_DIGEST = /^[0-9a-f]{64}$/u;

// existingClaim marks exactly the obligations the pilot plan family (base commit b3d99f5) already asserted.
const PILOT_OBLIGATIONS = new Set([
  "reports healthy status#1",
  "rolls back failed transactions without partially visible writes#2",
  "rolls back failed transactions without partially visible writes#3",
  "rolls back failed transactions without partially visible writes#4",
  "stores lineage and run-state records with deterministic list and clear helpers#1",
  "stores lineage and run-state records with deterministic list and clear helpers#2",
]);
const CORE_SPI_PROFILE = "kernel.backend-spi";
const PINNED_DELETIONS = 2;
const PINNED_SUITE_FILES = 7;
const PINNED_TESTS = 23;
const PINNED_ASSERTIONS = 65;
const PINNED_SUMMARY = {
  deletion: 2,
  existingClaim: 6,
  newSpiCheck: 57,
  newSyscallCheck: 0,
};
// SHA-256 of the inventory as JSON with object keys sorted recursively, array order kept, no whitespace.
const PINNED_INVENTORY_DIGEST =
  "f36ee192736d03d6c5f7f482d4b25cc8dfc41d7d38a54a418fd767408bde5525";
const REJECTION_OUTCOME = "^(rolledBack|rejected)$";
const OUTCOME_FIELD = /^\$\.trace\.[^.]+\.result\.outcome$/u;

const spiProfiles = profiles.filter(
  ({ profileId }) =>
    profileId === CORE_SPI_PROFILE ||
    profileId.startsWith(`${CORE_SPI_PROFILE}.`)
);

const citedAssertions = (): {
  assertionId: string;
  claimId: string;
}[] => [
  ...map.obligations.flatMap(({ assertionId, claimId }) =>
    assertionId === undefined || claimId === undefined
      ? []
      : [{ assertionId, claimId }]
  ),
  ...map.additionalSpiObligations,
];

const rejectionOutcomeAssertionIds = (): Set<string> => {
  const ids = new Set<string>();
  for (const check of invariantsPlan.checks) {
    for (const [index, assertion] of check.assertions.entries()) {
      if (
        "matches" in assertion &&
        assertion.matches === REJECTION_OUTCOME &&
        OUTCOME_FIELD.test(assertion.field)
      ) {
        ids.add(`${check.checkId}.${index + 1}.${assertion.kind}`);
      }
    }
  }
  return ids;
};

interface LegacyAssertion {
  assertion: string;
  assertionIndex: number;
  suiteFile: string;
  testName: string;
}

const entryKey = (entry: LegacyAssertion): string =>
  JSON.stringify([entry.suiteFile, entry.testName, entry.assertionIndex]);

const sha256Hex = (data: string | Uint8Array): string =>
  new CryptoHasher("sha256").update(data).digest("hex");

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const gitBytes = (args: string[]): Uint8Array | undefined => {
  try {
    const result = spawnSync(["git", ...args], {
      stderr: "ignore",
      stdout: "pipe",
    });
    return result.exitCode === 0 ? new Uint8Array(result.stdout) : undefined;
  } catch {
    return undefined;
  }
};

const auditFrozenInventory = (candidate: typeof map): void => {
  const { sourceRevision, suites } = candidate.legacySuiteInventory;
  expect(sourceRevision).toMatch(SOURCE_REVISION);
  expect(new Set(suites.map(({ suiteFile }) => suiteFile)).size).toBe(
    suites.length
  );
  for (const { suiteFile, sha256 } of suites) {
    expect(suiteFile.startsWith(`${SUITES}/`)).toBe(true);
    expect(LEGACY_SUITE_FILE.test(suiteFile.slice(SUITES.length + 1))).toBe(
      true
    );
    expect(sha256).toMatch(SOURCE_DIGEST);
  }
  const entries = suites.flatMap(({ suiteFile, assertions }) =>
    assertions.map((assertion) => ({ ...assertion, suiteFile }))
  );

  expect(suites).toHaveLength(PINNED_SUITE_FILES);
  expect(entries).toHaveLength(PINNED_ASSERTIONS);
  expect(
    new Set(
      entries.map(({ suiteFile, testName }) => `${suiteFile}#${testName}`)
    ).size
  ).toBe(PINNED_TESTS);
  expect(sha256Hex(canonicalJson(candidate.legacySuiteInventory))).toBe(
    PINNED_INVENTORY_DIGEST
  );
  expect(candidate.summary).toEqual(PINNED_SUMMARY);

  const actual = new Map(
    entries.map((entry) => [entryKey(entry), entry.assertion])
  );
  const mapped = new Map(
    candidate.obligations.map((entry) => [entryKey(entry), entry.assertion])
  );
  expect(actual.size).toBe(entries.length);
  expect(mapped.size).toBe(candidate.obligations.length);
  expect([...mapped.keys()].toSorted()).toEqual([...actual.keys()].toSorted());
  for (const [key, assertion] of mapped) {
    expect(actual.get(key)).toBe(assertion);
  }
  expect(
    Object.values(candidate.summary).reduce((sum, count) => sum + count, 0)
  ).toBe(entries.length);
  for (const [disposition, total] of Object.entries(candidate.summary)) {
    expect(
      candidate.obligations.filter((entry) => entry.disposition === disposition)
    ).toHaveLength(total);
  }
};

test("the frozen audit covers each legacy assertion and individual rejects call exactly once", () => {
  auditFrozenInventory(map);
});

test("the pinned inventory rejects an obligation dropped together with its inventory record", () => {
  const dropped = structuredClone(map);
  const [suite] = dropped.legacySuiteInventory.suites;
  const record = suite?.assertions.pop();
  if (record === undefined || suite === undefined) {
    throw new Error("expected an inventory record to drop");
  }
  const key = entryKey({ ...record, suiteFile: suite.suiteFile });
  dropped.obligations = dropped.obligations.filter(
    (entry) => entryKey(entry) !== key
  );
  dropped.summary.newSpiCheck -= 1;
  expect(() => auditFrozenInventory(dropped)).toThrow();
});

test("recorded suite digests match the source revision when it is available locally", () => {
  const { sourceRevision, suites } = map.legacySuiteInventory;
  if (
    gitBytes(["cat-file", "-e", `${sourceRevision}^{commit}`]) === undefined
  ) {
    return;
  }
  for (const { suiteFile, sha256 } of suites) {
    const content = gitBytes(["show", `${sourceRevision}:${suiteFile}`]);
    if (content === undefined) {
      throw new Error(`missing ${suiteFile} at ${sourceRevision}`);
    }
    expect(sha256Hex(content)).toBe(sha256);
  }
});

test("the legacy backend suite sources have been removed", async () => {
  const files = await readdir(SUITES);
  expect(files.filter((name) => LEGACY_SUITE_FILE.test(name))).toEqual([]);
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

test("every cited assertion is owned by an SPI profile and designated by one of its controls", () => {
  const cited = citedAssertions();
  expect(cited.length).toBeGreaterThan(0);
  const undesignated: string[] = [];
  for (const { assertionId, claimId } of cited) {
    const owners = spiProfiles
      .filter((profile) => profile.claimIds.includes(claimId))
      .map((profile) => profile.profileId);
    expect({ claimId, owners: owners.length }).toEqual({ claimId, owners: 1 });
    const designated = controls.some(
      (control) =>
        control.profiles.some((profileId) => owners.includes(profileId)) &&
        "designatedAssertions" in control &&
        control.designatedAssertions.includes(assertionId)
    );
    if (!designated) {
      undesignated.push(assertionId);
    }
  }
  expect(undesignated).toEqual([]);
});

test("legacy rejects entries target the outcome assertion of a rejection check", () => {
  const outcomes = rejectionOutcomeAssertionIds();
  const rejects = map.obligations.filter(
    ({ assertion, disposition }) =>
      assertion === "rejects" && disposition !== "deletion"
  );
  expect(rejects).toHaveLength(34);
  for (const entry of rejects) {
    expect(outcomes.has(entry.assertionId ?? "")).toBe(true);
  }
});

test("the audit pins its deletions and labels pilot obligations existingClaim", () => {
  const deletions = map.obligations.filter(
    ({ disposition }) => disposition === "deletion"
  );
  expect(deletions).toHaveLength(PINNED_DELETIONS);
  expect(map.summary.deletion).toBe(PINNED_DELETIONS);
  for (const entry of map.obligations) {
    const pilot = PILOT_OBLIGATIONS.has(
      `${entry.testName}#${entry.assertionIndex}`
    );
    if (entry.disposition === "existingClaim") {
      expect(pilot).toBe(true);
      const owners = spiProfiles.filter((profile) =>
        profile.claimIds.includes(entry.claimId ?? "")
      );
      expect(owners.map((profile) => profile.profileId)).toEqual([
        CORE_SPI_PROFILE,
      ]);
    } else if (entry.disposition === "newSpiCheck") {
      expect(pilot).toBe(false);
    }
  }
});
