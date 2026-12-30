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

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  RuntimeBackend,
  RuntimeBackendTx,
  StoredRun,
} from "@tuvren/kernel-protocol";
import {
  decodeDeterministicKernelRecord,
  hashOpaqueObjectBytes,
} from "@tuvren/kernel-protocol";
import Ajv2020 from "ajv/dist/2020.js";

import {
  expected as spiRecords,
  input as spiInput,
} from "../../../../spec/conformance/kernel/fixtures/backend-spi/records.json";
import {
  input as turnOrder,
  expected as orderExpected,
} from "../../../../spec/conformance/kernel/fixtures/lineage/turn-order.json";
import type {
  FaultInjectingBackendFactory,
  KernelMutantCodec,
} from "../src/index.ts";
import {
  createHashFromIndex,
  listKernelMutants,
  selectKernelMutant,
} from "../src/index.ts";
import { rejectionOf } from "./rejection.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const MANIFEST_PATH = "spec/conformance/kernel/negative-controls.json";
const PACKET_PATH = "spec/kernel/authority-packet.json";
const SCHEMA_PATH = "tools/schemas/negative-control-manifest.schema.json";
const PLANS_DIRECTORY = "spec/conformance/kernel/plans";
const KERNEL_SPEC_PATH = "docs/KrakenKernelSpecification.md";
const ADR_DIRECTORY = ".constitution/tech-spec/adrs";

const EXPECTED_MUTANTS = [
  ["kernel.round-trip.truncate-large-object", "implementation"],
  ["kernel.round-trip.discard-schema-paths", "implementation"],
  ["kernel.round-trip.rotate-manifest-segments", "implementation"],
  ["kernel.round-trip.shift-thread-schema", "implementation"],
  ["kernel.round-trip.shift-branch-thread", "implementation"],
  ["kernel.round-trip.invent-parent-turn", "implementation"],
  ["kernel.round-trip.drop-node-event", "implementation"],
  ["kernel.round-trip.discard-interrupt-detail", "implementation"],
  ["kernel.round-trip.shift-lease-owner", "implementation"],
  ["kernel.round-trip.rewind-run-step-index", "implementation"],
  ["kernel.round-trip.reopen.truncate-large-object", "implementation"],
  ["kernel.round-trip.reopen.discard-schema-paths", "implementation"],
  ["kernel.round-trip.reopen.rotate-manifest-segments", "implementation"],
  ["kernel.round-trip.reopen.shift-thread-schema", "implementation"],
  ["kernel.round-trip.reopen.shift-branch-thread", "implementation"],
  ["kernel.round-trip.reopen.invent-parent-turn", "implementation"],
  ["kernel.round-trip.reopen.drop-node-event", "implementation"],
  ["kernel.round-trip.reopen.discard-interrupt-detail", "implementation"],
  ["kernel.round-trip.reopen.rewind-run-step-index", "implementation"],
  ["kernel.backend-spi.round-trip.swap-path-chunks", "implementation"],
  ["kernel.backend-spi.round-trip.drop-preemption-reason", "implementation"],
  ["kernel.backend-spi.round-trip.default-object-media-type", "implementation"],
  [
    "kernel.backend-spi.round-trip.reopen.default-object-media-type",
    "implementation",
  ],
  ["kernel.backend-spi.round-trip.reopen.swap-path-chunks", "implementation"],
  [
    "kernel.backend-spi.round-trip.reopen.drop-preemption-reason",
    "implementation",
  ],
  [
    "kernel.backend-spi.round-trip.reopen.replace-object-media-type",
    "implementation",
  ],
  [
    "kernel.backend-spi.round-trip.reopen.drop-archive-source",
    "implementation",
  ],
  ["kernel.accept-duplicate-map-key", "implementation"],
  ["kernel.accept-float64-value", "implementation"],
  ["kernel.accept-indefinite-length-array", "implementation"],
  ["kernel.accept-indefinite-length-map", "implementation"],
  ["kernel.accept-indefinite-length-text-string", "implementation"],
  ["kernel.accept-non-minimal-length-head", "implementation"],
  ["kernel.accept-noncanonical-cbor", "implementation"],
  ["kernel.accept-stale-head-update", "implementation"],
  ["kernel.accept-stale-owner-after-takeover", "implementation"],
  ["kernel.accept-stale-shared-writer", "implementation"],
  ["kernel.accept-tagged-value", "implementation"],
  ["kernel.accept-trailing-bytes", "implementation"],
  ["kernel.accept-truncated-input", "implementation"],
  ["kernel.accept-unsafe-negint", "implementation"],
  ["kernel.accept-unsafe-uint", "implementation"],
  ["kernel.accept-unsorted-map-keys", "implementation"],
  ["kernel.append-phantom-thread-member", "implementation"],
  ...[
    "allow-nested-reclaim",
    "allow-nested-scope-removal",
    "allow-nested-transaction",
    "clear-unrelated-run-staging",
    "commit-aborted-transaction",
    "deduplicate-invalid-path-batch",
    "erase-object-media-type",
    "flatten-undersized-chunked-path",
    "ignore-active-run-head-rejection",
    "ignore-archive-copies-head-rejection",
    "ignore-archive-requires-rewind-rejection",
    "ignore-branch-time-monotonic-rejection",
    "ignore-consumed-result-object-exists-rejection",
    "ignore-cross-thread-archive-source-rejection",
    "ignore-cross-thread-branch-head-rejection",
    "ignore-genesis-thread-root-rejection",
    "ignore-immutable-staged-result-rejection",
    "ignore-initial-run-status-rejection",
    "ignore-lateral-branch-move-rejection",
    "ignore-multiple-active-runs-rejection",
    "ignore-rewind-requires-archive-rejection",
    "ignore-run-created-lineage-rejection",
    "ignore-run-schema-rejection",
    "ignore-run-start-head-rejection",
    "ignore-run-time-monotonic-rejection",
    "ignore-run-turn-branch-rejection",
    "ignore-stage-only-running-runs-rejection",
    "ignore-thread-root-schema-rejection",
    "ignore-tree-manifest-path-agreement-rejection",
    "ignore-turn-branch-thread-rejection",
    "ignore-turn-node-identity-rejection",
    "ignore-turn-parent-exists-rejection",
    "ignore-turn-parent-predecessor-rejection",
    "ignore-turn-parent-required-rejection",
    "ignore-turn-time-monotonic-rejection",
    "include-live-lease",
    "leave-completed-run-staging",
    "leave-running-run-staging",
    "offset-transaction-clock",
    "omit-first-listed-thread",
    "omit-indexed-paths",
    "omit-observe-annotations",
    "omit-thread-turns",
    "rank-turns-by-time-and-id",
    "read-archivally-failed-run-as-active",
    "reclaim-reachable-objects",
    "report-healthy-backend-offline",
    "report-missing-object-present",
    "reverse-branch-runs",
    "reverse-run-staging",
    "reverse-thread-branches",
    "shift-branch-timestamp",
    "shift-node-creation",
    "shift-run-timestamp",
    "shift-schema-creation",
    "shift-staged-creation",
    "shift-thread-creation",
    "shift-tree-creation",
    "shift-turn-timestamp",
    "skip-reclaim-sweep",
    "skip-scope-removal",
    "zero-chunk-item-count",
    "zero-path-item-count",
  ].map((name) => [`kernel.backend-spi.${name}`, "implementation"] as const),
  ["kernel.corrupt-branch-head-list", "implementation"],
  ["kernel.corrupt-node-walk-lineage", "implementation"],
  ["kernel.corrupt-own-scope-store-read", "implementation"],
  ["kernel.corrupt-schema-roundtrip", "implementation"],
  ["kernel.corrupt-tree-manifest", "implementation"],
  ["kernel.delete-object-reachable-through-live-root", "implementation"],
  ["kernel.disorder-schema-paths", "implementation"],
  ["kernel.drop-canonical-map-entry", "implementation"],
  ["kernel.drop-consumed-staged-result-on-recovery", "implementation"],
  ["kernel.drop-uncommitted-staged-result-on-recovery", "implementation"],
  ["kernel.expose-incomplete-checkpoint", "implementation"],
  ["kernel.fault-seam-never-fires", "instrumentation"],
  ["kernel.ignore-expired-lease-preemption", "implementation"],
  ["kernel.ignore-thread-list-cursor", "implementation"],
  ["kernel.invert-expired-run-membership", "implementation"],
  ["kernel.leak-sibling-scope-threads", "implementation"],
  ["kernel.lease-takeover-before-expiry", "implementation"],
  ["kernel.list-paused-run-as-expired", "implementation"],
  ["kernel.misreport-diff-schema-rejection", "implementation"],
  ["kernel.misreport-duplicate-path-rejection", "implementation"],
  ["kernel.misreport-event-object-rejection", "implementation"],
  ["kernel.misreport-required-path-rejection", "implementation"],
  ["kernel.misreport-step-order-rejection", "implementation"],
  ["kernel.never-sweep-eligible-objects", "implementation"],
  ["kernel.non-atomic-checkpoint", "implementation"],
  ["kernel.noncanonical-changed-paths-order", "implementation"],
  ["kernel.promote-staged-before-checkpoint", "implementation"],
  ["kernel.release-object-consumed-by-live-lineage", "implementation"],
  ["kernel.reload-loses-checkpoint-lineage", "implementation"],
  ["kernel.reload-loses-committed-state", "implementation"],
  ["kernel.reload-loses-completed-step", "implementation"],
  ["kernel.reload-loses-recovery-head", "implementation"],
  ["kernel.resolve-object-across-scopes", "implementation"],
  ["kernel.reverse-modify-transform-order", "implementation"],
  ["kernel.rewind-completed-step-on-recovery", "implementation"],
  ["kernel.shift-staged-result-timestamp", "implementation"],
  ["kernel.stale-preemption-empty-checkpoint", "implementation"],
  ["kernel.sweep-inside-grace-window", "implementation"],
  ["kernel.worker-clock-expiry", "implementation"],
  ["kernel.wrong-opaque-object-hash", "implementation"],
  ["kernel.wrong-schema-record-hash", "implementation"],
  ["kernel.wrong-turn-node-record-hash", "implementation"],
  ["kernel.wrong-turn-tree-hash", "implementation"],
] as const;

interface ManifestControl {
  activation: { precondition: string; signal: string };
  claimIds: string[];
  designatedAssertions?: string[];
  expectedRejection?: string;
  kind: string;
  mutantId: string;
  profiles: string[];
  rule: string;
}

interface PlanCheck {
  assertions: { kind: string }[];
  checkId: string;
  claimIds: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (relativePath: string): unknown =>
  JSON.parse(readFileSync(path.join(REPO_ROOT, relativePath), "utf-8"));

const readRecords = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const readStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

const readOptionalStrings = (value: unknown): string[] | undefined =>
  value === undefined ? undefined : readStrings(value);

const readOptionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const readControl = (value: Record<string, unknown>): ManifestControl => {
  const activation = isRecord(value.activation) ? value.activation : {};
  const designatedAssertions = readOptionalStrings(value.designatedAssertions);
  const expectedRejection = readOptionalString(value.expectedRejection);
  return {
    activation: {
      precondition: String(activation.precondition),
      signal: String(activation.signal),
    },
    claimIds: readStrings(value.claimIds),
    ...(designatedAssertions === undefined ? {} : { designatedAssertions }),
    ...(expectedRejection === undefined ? {} : { expectedRejection }),
    kind: String(value.kind),
    mutantId: String(value.mutantId),
    profiles: readStrings(value.profiles),
    rule: String(value.rule),
  };
};

const readControls = (): ManifestControl[] => {
  const manifest = readJson(MANIFEST_PATH);
  if (!(isRecord(manifest) && Array.isArray(manifest.controls))) {
    throw new Error(`${MANIFEST_PATH} must declare controls`);
  }
  return readRecords(manifest.controls).map(readControl);
};

const readPlanChecks = (): Map<string, PlanCheck> => {
  const checks = new Map<string, PlanCheck>();
  for (const file of readdirSync(path.join(REPO_ROOT, PLANS_DIRECTORY))) {
    const plan = readJson(path.join(PLANS_DIRECTORY, file));
    for (const check of readRecords(isRecord(plan) ? plan.checks : [])) {
      const claimIds =
        check.claimIds === undefined
          ? [String(check.checkId)]
          : readStrings(check.claimIds);
      for (const step of readRecords(check.steps)) {
        checks.set(`${String(check.checkId)}.${String(step.stepId)}`, {
          assertions: readRecords(step.assertions).map((assertion) => ({
            kind: String(assertion.kind),
          })),
          checkId: String(check.checkId),
          claimIds:
            step.claimIds === undefined ? claimIds : readStrings(step.claimIds),
        });
      }
      checks.set(String(check.checkId), {
        assertions: readRecords(check.assertions).map((assertion) => ({
          kind: String(assertion.kind),
        })),
        checkId: String(check.checkId),
        claimIds,
      });
    }
  }
  return checks;
};

const ASSERTION_ID = /^(?<checkId>.+)\.(?<index>\d+)\.(?<kind>[A-Za-z]+)$/u;

const parseAssertionId = (
  assertionId: string
): { checkId: string; index: number; kind: string } => {
  const groups = ASSERTION_ID.exec(assertionId)?.groups;
  if (
    groups?.checkId === undefined ||
    groups.index === undefined ||
    groups.kind === undefined
  ) {
    throw new Error(`malformed designated assertion ${assertionId}`);
  }
  return {
    checkId: groups.checkId,
    index: Number(groups.index),
    kind: groups.kind,
  };
};

const slugHeading = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{Letter}\p{Number}\s-]/gu, "")
    .replaceAll(/\s/gu, "-");

const readKernelSpecAnchors = (): Set<string> =>
  new Set(
    readFileSync(path.join(REPO_ROOT, KERNEL_SPEC_PATH), "utf-8")
      .split("\n")
      .filter((line) => line.startsWith("#"))
      .map((line) => slugHeading(line.replace(/^#+/u, "")))
  );

const ruleResolves = (rule: string, anchors: ReadonlySet<string>): boolean => {
  if (rule.startsWith(`${KERNEL_SPEC_PATH}#`)) {
    return anchors.has(rule.slice(KERNEL_SPEC_PATH.length + 1));
  }
  if (/^ADR-\d{4}$/u.test(rule)) {
    return readdirSync(path.join(REPO_ROOT, ADR_DIRECTORY)).some((file) =>
      file.startsWith(`${rule}-`)
    );
  }
  return false;
};

const referenceCodec: KernelMutantCodec = {
  decodeDeterministicKernelRecord,
  hashOpaqueObjectBytes,
};

const unreachable = (): never => {
  throw new Error("fake backend member must not be called");
};

const fakeBackend: RuntimeBackend = {
  capabilities: () => ({ "thread.enumeration": false }),
  health: unreachable,
  purgeScope: unreachable,
  transact: unreachable,
};

const referenceFaultFactory: FaultInjectingBackendFactory = (inner) => inner;

describe("kernel mutant registry", () => {
  test("registers the ADR-0079 mutant set", () => {
    expect(
      listKernelMutants().map(({ kind, mutantId }) => [mutantId, kind])
    ).toEqual(
      EXPECTED_MUTANTS.toSorted(([left], [right]) =>
        left.localeCompare(right)
      ).map(([mutantId, kind]) => [mutantId, kind])
    );
  });

  test("rejects an unknown mutant id", () => {
    expect(() => selectKernelMutant("kernel.no-such-mutant")).toThrow(
      "unknown kernel mutant kernel.no-such-mutant"
    );
  });

  test("a selection starts with no recorded activation", () => {
    for (const { mutantId, kind, signal } of listKernelMutants()) {
      expect(selectKernelMutant(mutantId).readActivation()).toEqual({
        activated: false,
        activationCount: 0,
        kind,
        mutantId,
        signal,
      });
    }
  });

  test("only the selected mutant's seams alter the wrapped reference", () => {
    for (const { mutantId } of listKernelMutants()) {
      const mutant = selectKernelMutant(mutantId);
      const { seams } = mutant;
      expect(seams.length).toBeGreaterThan(0);
      expect(mutant.wrapCodec(referenceCodec) === referenceCodec).toBe(
        !seams.includes("codec")
      );
      expect(mutant.wrapBackend(fakeBackend) === fakeBackend).toBe(
        !seams.includes("backend")
      );
      expect(
        mutant.wrapFaultInjection(referenceFaultFactory) ===
          referenceFaultFactory
      ).toBe(!seams.includes("faultInjection"));
    }
  });

  test("the wrong-hash mutant alters opaque hashes and records activation", async () => {
    const bytes = new TextEncoder().encode("opaque");
    const selected = selectKernelMutant("kernel.wrong-opaque-object-hash");
    const other = selectKernelMutant("kernel.accept-noncanonical-cbor");
    const mutated = selected.wrapCodec(referenceCodec);

    expect(await mutated.hashOpaqueObjectBytes(bytes)).not.toBe(
      await hashOpaqueObjectBytes(bytes)
    );
    expect(
      await other.wrapCodec(referenceCodec).hashOpaqueObjectBytes(bytes)
    ).toBe(await hashOpaqueObjectBytes(bytes));
    expect(selected.readActivation().activationCount).toBe(1);
    expect(other.readActivation().activated).toBe(false);
  });

  test("the noncanonical-CBOR mutant accepts exactly a non-minimal integer head", () => {
    const selected = selectKernelMutant("kernel.accept-noncanonical-cbor");
    const mutated = selected.wrapCodec(referenceCodec);

    expect(mutated.decodeDeterministicKernelRecord(Uint8Array.of(24, 5))).toBe(
      5
    );
    expect(selected.readActivation().activationCount).toBe(1);
    expect(() =>
      mutated.decodeDeterministicKernelRecord(Uint8Array.of(152, 1, 0))
    ).toThrow();
    expect(mutated.decodeDeterministicKernelRecord(Uint8Array.of(5))).toBe(5);
    expect(selected.readActivation().activationCount).toBe(1);
  });

  const CANONICAL_CONTROL = Uint8Array.of(161, 97, 97, 1);

  const DECODE_ACCEPT_CASES: {
    readonly bytes: number[];
    readonly expected: ReturnType<typeof decodeDeterministicKernelRecord>;
    readonly mutantId: string;
  }[] = [
    {
      bytes: [152, 1, 0],
      expected: [0],
      mutantId: "kernel.accept-non-minimal-length-head",
    },
    {
      bytes: [162, 97, 98, 1, 97, 97, 2],
      expected: { a: 2, b: 1 },
      mutantId: "kernel.accept-unsorted-map-keys",
    },
    {
      bytes: [162, 97, 97, 1, 97, 97, 2],
      expected: { a: 2 },
      mutantId: "kernel.accept-duplicate-map-key",
    },
    {
      bytes: [251, 63, 240, 0, 0, 0, 0, 0, 0],
      expected: 1,
      mutantId: "kernel.accept-float64-value",
    },
    {
      bytes: [192, 97, 97],
      expected: "a",
      mutantId: "kernel.accept-tagged-value",
    },
    {
      bytes: [159, 1, 2, 255],
      expected: [1, 2],
      mutantId: "kernel.accept-indefinite-length-array",
    },
    {
      bytes: [191, 97, 97, 1, 255],
      expected: { a: 1 },
      mutantId: "kernel.accept-indefinite-length-map",
    },
    {
      bytes: [127, 97, 97, 255],
      expected: "a",
      mutantId: "kernel.accept-indefinite-length-text-string",
    },
    {
      bytes: [1, 2],
      expected: 1,
      mutantId: "kernel.accept-trailing-bytes",
    },
    {
      bytes: [161, 97, 97],
      expected: { a: null },
      mutantId: "kernel.accept-truncated-input",
    },
    {
      bytes: [27, 255, 255, 255, 255, 255, 255, 255, 255],
      expected: Number.MAX_SAFE_INTEGER,
      mutantId: "kernel.accept-unsafe-uint",
    },
    {
      bytes: [59, 255, 255, 255, 255, 255, 255, 255, 255],
      expected: Number.MIN_SAFE_INTEGER,
      mutantId: "kernel.accept-unsafe-negint",
    },
  ];

  test.each(DECODE_ACCEPT_CASES)(
    "$mutantId accepts exactly its designated noncanonical decode input",
    ({ bytes, expected, mutantId }) => {
      const selected = selectKernelMutant(mutantId);
      const mutated = selected.wrapCodec(referenceCodec);
      const input = Uint8Array.from(bytes);

      expect(() =>
        referenceCodec.decodeDeterministicKernelRecord(input)
      ).toThrow();
      expect(mutated.decodeDeterministicKernelRecord(input)).toEqual(expected);
      expect(selected.readActivation().activationCount).toBe(1);
      for (const other of DECODE_ACCEPT_CASES.filter(
        (entry) => entry.mutantId !== mutantId
      )) {
        expect(() =>
          mutated.decodeDeterministicKernelRecord(Uint8Array.from(other.bytes))
        ).toThrow();
      }
      expect(
        mutated.decodeDeterministicKernelRecord(CANONICAL_CONTROL)
      ).toEqual({ a: 1 });
      expect(selected.readActivation().activationCount).toBe(1);
    }
  );

  test("the canonical-map mutant drops the entry from the canonical control encoding", () => {
    const selected = selectKernelMutant("kernel.drop-canonical-map-entry");
    const mutated = selected.wrapCodec(referenceCodec);

    expect(
      referenceCodec.decodeDeterministicKernelRecord(CANONICAL_CONTROL)
    ).toEqual({ a: 1 });
    expect(mutated.decodeDeterministicKernelRecord(CANONICAL_CONTROL)).toEqual(
      {}
    );
    expect(selected.readActivation().activationCount).toBe(1);
    for (const { bytes } of DECODE_ACCEPT_CASES) {
      expect(() =>
        mutated.decodeDeterministicKernelRecord(Uint8Array.from(bytes))
      ).toThrow();
    }
    expect(mutated.decodeDeterministicKernelRecord(Uint8Array.of(5))).toBe(5);
    expect(selected.readActivation().activationCount).toBe(1);
  });

  test("activation counts are private to one selection", async () => {
    const first = selectKernelMutant("kernel.wrong-opaque-object-hash");
    const second = selectKernelMutant("kernel.wrong-opaque-object-hash");

    await first
      .wrapCodec(referenceCodec)
      .hashOpaqueObjectBytes(Uint8Array.of(1));

    expect(first.readActivation().activationCount).toBe(1);
    expect(second.readActivation().activationCount).toBe(0);
  });
});

describe("kernel negative-control manifest", () => {
  test("validates against the pinned negative-control manifest schema", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const schema = readJson(SCHEMA_PATH);
    if (!isRecord(schema)) {
      throw new Error(`${SCHEMA_PATH} must be a JSON Schema object`);
    }
    const validate = ajv.compile(schema);
    const valid = validate(readJson(MANIFEST_PATH));

    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
  });

  test("maps every control one-to-one onto a registered mutant", () => {
    const controls = readControls();
    const registered = new Map(
      listKernelMutants().map((mutant) => [mutant.mutantId, mutant])
    );

    expect(controls.map((control) => control.mutantId).toSorted()).toEqual(
      [...registered.keys()].toSorted()
    );
    const additionalProfiles: Readonly<Record<string, string[]>> = {
      "kernel.round-trip.reopen.truncate-large-object": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.discard-schema-paths": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.rotate-manifest-segments": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.shift-thread-schema": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.shift-branch-thread": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.invent-parent-turn": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.drop-node-event": ["kernel.persistent-reopen"],
      "kernel.round-trip.reopen.discard-interrupt-detail": [
        "kernel.persistent-reopen",
      ],
      "kernel.round-trip.reopen.rewind-run-step-index": [
        "kernel.persistent-reopen",
      ],
      "kernel.backend-spi.round-trip.reopen.swap-path-chunks": [
        "kernel.backend-spi.persistent-reopen",
      ],
      "kernel.backend-spi.round-trip.reopen.drop-preemption-reason": [
        "kernel.backend-spi.persistent-reopen",
      ],
      "kernel.backend-spi.round-trip.reopen.default-object-media-type": [
        "kernel.backend-spi.persistent-reopen",
      ],
      "kernel.backend-spi.round-trip.reopen.replace-object-media-type": [
        "kernel.backend-spi.persistent-reopen",
      ],
      "kernel.backend-spi.round-trip.reopen.drop-archive-source": [
        "kernel.backend-spi.persistent-reopen",
      ],
      "kernel.accept-stale-shared-writer": ["kernel.shared-backend"],
      "kernel.backend-spi.allow-nested-reclaim": [
        "kernel.backend-spi.reclamation",
      ],
      "kernel.backend-spi.allow-nested-scope-removal": [
        "kernel.backend-spi.scope-removal",
      ],
      "kernel.backend-spi.offset-transaction-clock": [
        "kernel.backend-spi.transaction-clock",
      ],
      "kernel.backend-spi.omit-first-listed-thread": [
        "kernel.backend-spi.thread-enumeration",
      ],
      "kernel.backend-spi.reclaim-reachable-objects": [
        "kernel.backend-spi.reclamation",
      ],
      "kernel.backend-spi.skip-reclaim-sweep": [
        "kernel.backend-spi.reclamation",
      ],
      "kernel.backend-spi.skip-scope-removal": [
        "kernel.backend-spi.scope-removal",
      ],
      "kernel.drop-uncommitted-staged-result-on-recovery": [
        "kernel.memory",
        "kernel.persistent-reopen",
      ],
      "kernel.expose-incomplete-checkpoint": ["kernel.process-crash"],
      "kernel.ignore-expired-lease-preemption": ["kernel.shared-backend"],
      "kernel.non-atomic-checkpoint": ["kernel.process-crash"],
      "kernel.reload-loses-checkpoint-lineage": ["kernel.persistent-reopen"],
      "kernel.reload-loses-committed-state": ["kernel.persistent-reopen"],
      "kernel.reload-loses-completed-step": ["kernel.persistent-reopen"],
      "kernel.reload-loses-recovery-head": ["kernel.persistent-reopen"],
      "kernel.worker-clock-expiry": ["kernel.shared-backend"],
    };
    for (const control of controls) {
      const mutant = registered.get(control.mutantId);
      expect(control.kind).toBe(mutant?.kind ?? "unregistered");
      expect(control.activation.signal).toBe(mutant?.signal ?? "unregistered");
      expect(control.activation.precondition.length).toBeGreaterThan(0);
      expect(control.profiles).toEqual(
        additionalProfiles[control.mutantId] ??
          (control.mutantId.startsWith("kernel.backend-spi.")
            ? ["kernel.backend-spi"]
            : ["kernel.memory"])
      );
    }
  });

  test("cites a resolvable authority rule for every control", () => {
    const anchors = readKernelSpecAnchors();
    for (const control of readControls()) {
      expect({
        mutantId: control.mutantId,
        resolves: ruleResolves(control.rule, anchors),
      }).toEqual({
        mutantId: control.mutantId,
        resolves: true,
      });
    }
  });

  test("implementation controls designate current plan assertions that their claims cover", () => {
    const checks = readPlanChecks();
    const claims = new Set(
      [...checks.values()].flatMap((check) => check.claimIds)
    );
    for (const control of readControls().filter(
      (entry) => entry.kind === "implementation"
    )) {
      expect(control.expectedRejection).toBeUndefined();
      expect(control.designatedAssertions?.length ?? 0).toBeGreaterThan(0);
      for (const assertionId of control.designatedAssertions ?? []) {
        const { checkId, index, kind } = parseAssertionId(assertionId);
        const check = checks.get(checkId);
        if (check === undefined) {
          throw new Error(`unknown designated assertion ${assertionId}`);
        }
        expect({
          assertionId,
          kind: check?.assertions[index - 1]?.kind,
        }).toEqual({
          assertionId,
          kind,
        });
        expect(
          check.claimIds.some((claim) => control.claimIds.includes(claim))
        ).toBe(true);
      }
      for (const claimId of control.claimIds) {
        expect(claims.has(claimId)).toBe(true);
      }
    }
  });

  test("instrumentation controls expect the missing fault-activation rejection", () => {
    const checks = readPlanChecks();
    const instrumentation = readControls().filter(
      (entry) => entry.kind !== "implementation"
    );

    expect(instrumentation.map((control) => control.mutantId)).toEqual([
      "kernel.fault-seam-never-fires",
    ]);
    for (const control of instrumentation) {
      expect(control.kind).toBe("instrumentation");
      expect(control.designatedAssertions).toBeUndefined();
      expect(control.expectedRejection).toBe("missing_fault_activation");
      for (const claimId of control.claimIds) {
        expect(checks.has(claimId)).toBe(true);
      }
    }
  });

  test("the kernel authority packet references the manifest", () => {
    const packet = readJson(PACKET_PATH);
    expect(isRecord(packet) ? packet.negativeControlManifest : undefined).toBe(
      MANIFEST_PATH
    );
  });
});

const listPackageManifests = (directory: string): string[] =>
  readdirSync(directory).flatMap((entry) => {
    if (entry === "node_modules" || entry === "dist") {
      return [];
    }
    const entryPath = path.join(directory, entry);
    if (statSync(entryPath).isDirectory()) {
      return listPackageManifests(entryPath);
    }
    return entry === "package.json" ? [entryPath] : [];
  });

const listSourceFiles = (directory: string): string[] =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter(
          (entry) => entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name)
        )
        .map((entry) => path.join(entry.parentPath, entry.name))
    : [];

describe("mutant containment", () => {
  test("no production package depends on or imports the mutant registry", () => {
    const productionPackages = listPackageManifests(
      path.join(REPO_ROOT, "typescript")
    ).flatMap((manifestPath) => {
      const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf-8"));
      return isRecord(manifest) &&
        manifest.private !== true &&
        manifest.name !== "@tuvren/backend-testkit"
        ? [{ directory: path.dirname(manifestPath), manifest }]
        : [];
    });

    expect(productionPackages.length).toBeGreaterThan(0);
    const offenders = productionPackages.flatMap(({ directory, manifest }) => [
      ...["dependencies", "optionalDependencies", "peerDependencies"]
        .filter((field) => {
          const deps = manifest[field];
          return isRecord(deps) && "@tuvren/backend-testkit" in deps;
        })
        .map((field) => `${directory} ${field}`),
      ...listSourceFiles(path.join(directory, "src")).filter((file) => {
        const source = readFileSync(file, "utf-8");
        return (
          source.includes("@tuvren/backend-testkit") ||
          source.includes("kernel-mutant")
        );
      }),
    ]);

    expect(offenders).toEqual([]);
  });
});

const transactionWithRuns = (
  runs: RuntimeBackendTx["runs"]
): RuntimeBackendTx => ({
  branches: { get: unreachable, listByThread: unreachable, set: unreachable },
  objects: { get: unreachable, has: unreachable, put: unreachable },
  observeAnnotations: { listByRun: unreachable, set: unreachable },
  orderedPathChunks: { get: unreachable, put: unreachable },
  runs,
  schemas: { get: unreachable, put: unreachable },
  stagedResults: {
    clearRun: unreachable,
    get: unreachable,
    listByRun: unreachable,
    set: unreachable,
  },
  threads: { get: unreachable, put: unreachable },
  turnNodes: { get: unreachable, put: unreachable },
  turnTreePaths: {
    get: unreachable,
    listByTurnTree: unreachable,
    putMany: unreachable,
  },
  turnTrees: { get: unreachable, put: unreachable },
  turns: { get: unreachable, listByThread: unreachable, set: unreachable },
});

test("the Turn histories preserve the complete clock and identifier matrix", () => {
  const { histories, matrix, variants } = turnOrder;
  const ordinary = ["increasing", "ascending", "descending"];
  expect(matrix).toEqual({
    root: ordinary,
    archived: [...ordinary, "mixed"],
    advancing: ordinary,
    fork: ordinary,
    staleFork: ordinary,
    olderMain: ordinary,
    invalidUpdate: ordinary,
    invalidArrival: ordinary,
  });
  expect(variants.increasing.tied).toBe(false);
  expect(variants.ascending).toEqual({
    ids: ["a", "b", "c", "d", "e"],
    tied: true,
  });
  expect(variants.descending).toEqual({
    ids: variants.ascending.ids.toReversed(),
    tied: true,
  });
  expect(variants.mixed).toEqual({ ids: ["b", "c", "a"], tied: true });
  expect(variants.increasing.ids).toEqual(variants.ascending.ids);
  expect(turnOrder.tieMs).toBe(1000);

  for (const [name, history] of Object.entries(histories)) {
    const committed: number[] = [];
    let previousTime = 0;
    for (const action of history) {
      expect(action.atMs).toBeGreaterThan(previousTime);
      previousTime = action.atMs;
      if (
        action.action === "create" &&
        typeof action.slot === "number" &&
        action.parent !== undefined
      ) {
        expect(action.slot).toBe(committed.length);
        if (action.parent !== null) {
          expect(committed).toContain(action.parent);
        }
        if (!("error" in action)) {
          committed.push(action.slot);
        }
      }
    }
    expect(orderExpected.committedSlots).toHaveProperty(name, committed);
  }
});

test("identifier ranking reverses the tied SPI history and selects the older main parent", async () => {
  const tx = transactionWithRuns({
    get: unreachable,
    listByBranch: unreachable,
    listExpired: unreachable,
    set: unreachable,
  });
  const records = [spiInput.turn, spiInput.tiedChild];
  const backend: RuntimeBackend = {
    ...fakeBackend,
    transact: async (work) =>
      await work({
        ...tx,
        turns: {
          ...tx.turns,
          listByThread: async () => await Promise.resolve(records),
        },
      }),
  };
  const mutant = selectKernelMutant(
    "kernel.backend-spi.rank-turns-by-time-and-id"
  );
  const { threadId } = spiInput.turn;
  const read = async (store: RuntimeBackend) =>
    await store.transact(
      async (draft) => await draft.turns.listByThread(threadId)
    );
  expect(await read(backend)).toEqual(spiRecords.turns);
  const ranked = await read(mutant.wrapBackend(backend));
  expect(mutant.readActivation().activated).toBe(true);
  expect(ranked).toEqual(spiRecords.turns.toReversed());
  expect(ranked).not.toEqual(spiRecords.turns);
  const newest = ranked.at(-1);
  expect(newest?.parentTurnId).toBeNull();
  expect(spiRecords.turns.at(-1)?.parentTurnId).toBe(newest?.turnId);
  const chosenSlot = records.findIndex(
    (record) => record.turnId === newest?.turnId
  );
  expect(chosenSlot).not.toBe(turnOrder.histories.archived.at(-1)?.parent);
  expect(turnOrder.histories.olderMain.at(-1)?.parent).toBe(chosenSlot);
  expect(turnOrder.histories.archived.at(-1)?.parent).toBe(1);
  expect(turnOrder.histories.olderMain.at(-1)?.parent).toBe(0);
  expect(turnOrder.histories.olderMain.at(-1)?.error).toBe(
    "kernel_runtime_turn_parent_not_immediate_predecessor"
  );
});

test.each([
  ["ignore-initial-run-status-rejection", "run_initial_status_invalid", true],
  ["ignore-initial-run-status-rejection", "run_schema_mismatch", false],
  [
    "ignore-initial-run-status-rejection",
    "sqlite_backend_run_initial_status_invalid",
    false,
  ],
  [
    "ignore-initial-run-status-rejection",
    "sqlite_backend_invalid_initial_run_status",
    false,
  ],
  [
    "ignore-stage-only-running-runs-rejection",
    "staged_result_run_not_running",
    true,
  ],
  [
    "ignore-stage-only-running-runs-rejection",
    "postgres_backend_run_has_terminal_staged_results",
    false,
  ],
] as const)(
  "%s handles commit rejection %s only when it is canonical for that control",
  async (name, code, activates) => {
    const native = Object.assign(new Error("native invariant rejection"), {
      code,
    });
    const tx = transactionWithRuns({
      get: unreachable,
      listByBranch: unreachable,
      listExpired: unreachable,
      set: unreachable,
    });
    const backend: RuntimeBackend = {
      ...fakeBackend,
      async transact(work) {
        await work(tx);
        throw native;
      },
    };
    const mutant = selectKernelMutant(`kernel.backend-spi.${name}`);
    const outcome = mutant
      .wrapBackend(backend)
      .transact(async () => await Promise.resolve("written"));
    if (activates) {
      expect(await outcome).toBe("written");
    } else {
      expect(await rejectionOf(outcome)).toBe(native);
    }
    expect(mutant.readActivation()).toMatchObject({
      activated: activates,
      activationCount: Number(activates),
    });
  }
);

for (const change of ["finish", "rollback", "retry"] as const) {
  test(`grace-window mutant preserves native lease state across ${change}`, async () => {
    let records = new Map<string, StoredRun>();
    let retry = false;
    const backend: RuntimeBackend = {
      ...fakeBackend,
      transact: async <T>(
        work: (tx: RuntimeBackendTx) => Promise<T>
      ): Promise<T> => {
        let draft = new Map(records);
        const result = await (async () => {
          const runs = {
            get: async (runId: string) =>
              await Promise.resolve(draft.get(runId) ?? null),
            listByBranch: async (branchId: string) =>
              await Promise.resolve(
                [...draft.values()].filter(
                  (record) => record.branchId === branchId
                )
              ),
            listExpired: async () => await Promise.resolve([]),
            set: async (record: StoredRun) => {
              draft.set(record.runId, structuredClone(record));
              await Promise.resolve();
            },
          };
          if (retry) {
            try {
              await work(transactionWithRuns(runs));
            } catch {
              /* Retry the aborted attempt. */
            }
            draft = new Map(records);
            retry = false;
          }
          return await work(transactionWithRuns(runs));
        })();
        records = draft;
        return result;
      },
    };
    const wrapped = selectKernelMutant(
      "kernel.sweep-inside-grace-window"
    ).wrapBackend(backend);
    const original: StoredRun = {
      branchId: "branch",
      createdAtMs: 1,
      createdTurnNodesCbor: new Uint8Array([128]),
      currentStepIndex: 0,
      executionOwnerId: "owner",
      fencingToken: "fence",
      leaseExpiresAtMs: 100,
      runId: "run",
      schemaId: "schema",
      startTurnNodeHash: createHashFromIndex(1),
      status: "running",
      stepSequenceCbor: new Uint8Array([128]),
      turnId: "turn",
      updatedAtMs: 1,
    };
    await wrapped.transact(async (tx) => {
      await tx.runs.set(original);
    });
    let expected = original;
    if (change === "finish") {
      const finished = { ...original, status: "completed" as const };
      delete finished.executionOwnerId;
      delete finished.fencingToken;
      delete finished.leaseExpiresAtMs;
      await wrapped.transact(async (tx) => {
        await tx.runs.set(finished);
      });
      expected = finished;
    } else if (change === "rollback") {
      expect(
        await rejectionOf(
          wrapped.transact(async (tx) => {
            await tx.runs.set({
              ...original,
              executionOwnerId: "aborted-owner",
            });
            throw new Error("rollback");
          })
        )
      ).toMatchObject({ message: "rollback" });
    } else {
      retry = true;
      let attempt = 0;
      await wrapped.transact(async (tx) => {
        attempt += 1;
        if (attempt === 1) {
          await tx.runs.set({ ...original, executionOwnerId: "aborted-owner" });
          throw new Error("retry");
        }
        expect(await tx.runs.get(original.runId)).toStrictEqual(original);
      });
    }
    await wrapped.transact(async (tx) => {
      expect(await tx.runs.listExpired(101)).toStrictEqual(
        expected.status === "running" ? [expected] : []
      );
      expect(await tx.runs.get(original.runId)).toStrictEqual(expected);
      expect(await tx.runs.listByBranch(original.branchId)).toStrictEqual([
        expected,
      ]);
    });
  });
}

const isTransactionStub = (value: unknown): value is RuntimeBackendTx =>
  typeof value === "object" && value !== null && "stagedResults" in value;

test("the durable mutant decorates close on a frozen backend", async () => {
  const cleared: string[] = [];
  let closes = 0;
  const stub: unknown = {
    stagedResults: {
      clearRun: async (runId: string) => {
        cleared.push(runId);
        await Promise.resolve();
      },
    },
  };
  if (!isTransactionStub(stub)) {
    throw new Error("transaction stub is unavailable");
  }
  const originalClose = async () => {
    closes += 1;
    await Promise.resolve();
  };
  const backend = Object.freeze({
    capabilities: () => ({ "thread.enumeration": false }),
    health: async () => await Promise.resolve({ ok: true as const }),
    transact: async (work) => await work(stub),
    close: originalClose,
  } satisfies RuntimeBackend & { close: () => Promise<void> });
  const wrapped = selectKernelMutant(
    "kernel.expose-incomplete-checkpoint"
  ).wrapBackend(backend);
  await wrapped.transact(async (tx) => {
    await tx.stagedResults.clearRun("run-1");
  });
  expect(cleared).toEqual([]);
  const close: unknown = Reflect.get(wrapped, "close");
  if (typeof close !== "function") {
    throw new TypeError("backend close is unavailable");
  }
  expect(backend.close).toBe(originalClose);
  await Reflect.apply(close, wrapped, []);
  expect(cleared).toEqual(["run-1"]);
  expect(closes).toBe(1);
});
