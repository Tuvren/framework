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

/**
 * KRT-DK004 freshness proof: the one generator regenerates byte-identical
 * checked-in authority modules for current authority, and mutation of every
 * included spec file — plans, fixtures, the packet, catalogs, profiles,
 * negative controls, identity recipes, schemas, and every packet-referenced
 * undetected register — fails freshness.
 */

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { collectAuthorityInventory } from "../authority-inventory.js";
import {
  checkGeneratedAuthorityFresh,
  generateAuthorityFiles,
  generatedAuthorityFileMismatches,
  renderAuthorityFiles,
} from "../generate-validators.js";
import { generatedAuthorityInventory } from "../generated/authority/index.js";

test("checked-in generated authority modules are fresh for current authority", async () => {
  expect(await checkGeneratedAuthorityFresh(process.cwd())).toEqual([]);
}, 120_000);

test("the generated inventory covers the complete kernel closure consciously", async () => {
  const inventory = await collectAuthorityInventory(process.cwd());
  const ids = inventory.entries.map((entry) => entry.id).toSorted();
  expect(ids).toContain("spec/kernel/authority-packet.json");
  expect(ids).toContain("spec/conformance/kernel/operations.json");
  expect(ids).toContain(
    "spec/conformance/kernel/backend-suite-obligation-map.json"
  );
  expect(ids).toContain("spec/conformance/kernel/profiles.json");
  expect(ids).toContain(
    "spec/conformance/kernel/persisted-field-obligation-map.json"
  );
  expect(ids).toContain(
    "spec/conformance/kernel/plans/kernel-backend-spi.json"
  );
  expect(ids).toContain(
    "spec/conformance/kernel/fixtures/backend-spi/records.json"
  );
  expect(ids).toContain(
    "spec/conformance/kernel/plans/kernel-backend-spi-invariants.json"
  );
  expect(ids).toContain(
    "spec/conformance/kernel/fixtures/backend-spi/invariants.json"
  );
  expect(ids).toContain("spec/kernel/bindings/typescript.md");
  expect(ids).toContain("spec/conformance/kernel/negative-controls.json");
  expect(ids).toContain("spec/conformance/kernel/identity-recipes.json");
  expect(ids).toContain("spec/kernel/cddl/kernel-records.cddl");
  // The identity-recipes inventory entry is resolved from the packet's own
  // reference; runner composition resolves the same reference packet-side
  // rather than hardcoding it.
  expect(generatedAuthorityInventory.identityRecipes).toBe(
    "spec/conformance/kernel/identity-recipes.json"
  );
  // Every packet-referenced undetected register participates.
  for (const register of generatedAuthorityInventory.kernelUndetectedRegisters) {
    expect(ids).toContain(register);
  }
  expect(
    generatedAuthorityInventory.kernelUndetectedRegisters.toSorted()
  ).toEqual(
    [
      "spec/conformance/kernel/kernel-backend-spi-persistent-reopen-undetected.json",
      "spec/conformance/kernel/kernel-backend-spi-reclamation-undetected.json",
      "spec/conformance/kernel/kernel-backend-spi-scope-removal-undetected.json",
      "spec/conformance/kernel/kernel-backend-spi-thread-enumeration-undetected.json",
      "spec/conformance/kernel/kernel-backend-spi-transaction-clock-undetected.json",
      "spec/conformance/kernel/kernel-backend-spi-undetected.json",
      "spec/conformance/kernel/kernel-memory-undetected.json",
      "spec/conformance/kernel/kernel-persistent-reopen-undetected.json",
      "spec/conformance/kernel/kernel-process-crash-undetected.json",
      "spec/conformance/kernel/kernel-shared-backend-undetected.json",
    ].toSorted()
  );
  // Legacy closure for transitional lanes.
  expect(ids).toContain("spec/kernel/legacy/authority-packet.json");
  expect(ids).toContain("spec/conformance/kernel/legacy-operations.json");
  // Certification schemas including the encoding schema, plus the adapter
  // manifest and protocol schemas module-backed protocol composition reads.
  expect(ids).toContain(
    "tools/schemas/conformance-observation-encoding.schema.json"
  );
  expect(ids).toContain("tools/schemas/conformance-plan.schema.json");
  expect(ids).toContain(
    "tools/conformance/adapter-protocol/adapter-manifest.schema.json"
  );
  expect(ids).toContain(
    "tools/conformance/adapter-protocol/protocol.schema.json"
  );
  expect(ids.length).toBe(generatedAuthorityInventory.fileCount);
  // Inventory bytes equal the exact file bytes on disk for every entry.
  const nodeSource = await import("../node-authority-source.js");
  const source = nodeSource.createRepositoryAuthoritySource();
  for (const entry of inventory.entries) {
    const disk = await source.readBytes(entry.id);
    expect(
      Buffer.compare(Buffer.from(entry.bytes), Buffer.from(disk.bytes))
    ).toBe(0);
  }
}, 120_000);

test("mutation of any included spec file or register fails freshness", async () => {
  const inventory = await collectAuthorityInventory(process.cwd());
  const baseline = renderAuthorityFiles(inventory);
  const directory = mkdtempSync(
    path.join(tmpdir(), "tuvren-authority-freshness-")
  );
  try {
    for (const [fileName, source] of baseline) {
      writeFileSync(path.join(directory, fileName), source);
    }
    expect(
      generatedAuthorityFileMismatches(directory, baseline, "generated")
    ).toEqual([]);

    // Mutate each inventory entry exactly once. Mutation of every included
    // spec file — including every packet-referenced undetected register —
    // must produce detectably stale generated output.
    const undetected = new Set(
      generatedAuthorityInventory.kernelUndetectedRegisters
    );
    const failures: string[] = [];
    let registerMutations = 0;
    for (const entry of inventory.entries) {
      const mutatedBytes = new Uint8Array(entry.bytes);
      mutatedBytes[0] = 255 - (mutatedBytes[0] ?? 0);
      const mutatedInventory = {
        ...inventory,
        entries: inventory.entries.map((candidate) =>
          candidate.id === entry.id
            ? { ...candidate, bytes: mutatedBytes }
            : candidate
        ),
      };
      const mutated = renderAuthorityFiles(mutatedInventory);
      const mismatches = generatedAuthorityFileMismatches(
        directory,
        mutated,
        "generated"
      );
      if (mismatches.length === 0) {
        failures.push(`${entry.id} mutation did not fail freshness`);
      }
      if (undetected.has(entry.id)) {
        registerMutations += 1;
        if (!mismatches.some((message) => message.includes("is stale"))) {
          failures.push(`${entry.id} register mutation not reported stale`);
        }
      }
    }
    expect(registerMutations).toBe(
      generatedAuthorityInventory.kernelUndetectedRegisters.length
    );
    expect(failures).toEqual([]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 300_000);

test("mutating an undetected register on disk fails end-to-end freshness", async () => {
  // End-to-end proof through real file collection: copy the inventory into a
  // scratch tree, mutate one register on disk, and show the regenerated
  // output diverges from the unmolested tree's output.
  const inventory = await collectAuthorityInventory(process.cwd());
  const baseline = await generateAuthorityFiles(inventory);
  const directory = mkdtempSync(path.join(tmpdir(), "tuvren-authority-tree-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: directory });
    for (const entry of inventory.entries) {
      const target = path.join(directory, entry.id);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(entry.bytes));
    }
    for (const id of inventory.portableHarnessInputs) {
      const target = path.join(directory, id);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.join(process.cwd(), id), target);
    }
    const register = generatedAuthorityInventory.kernelUndetectedRegisters[0];
    if (register === undefined) {
      throw new Error("missing undetected register inventory");
    }
    const registerPath = path.join(directory, register);
    const original = await import("node:fs/promises").then((fs) =>
      fs.readFile(registerPath)
    );
    writeFileSync(registerPath, Buffer.concat([original, Buffer.from("\n")]));

    const scratchInventory = await collectAuthorityInventory(directory);
    const scratchGenerated = await generateAuthorityFiles(scratchInventory);
    expect(scratchGenerated).not.toBe(baseline);
    const drifted = [...scratchGenerated.entries()].filter(
      ([fileName, source]) => baseline.get(fileName) !== source
    );
    expect(drifted.length).toBeGreaterThan(0);
    // The drift is exactly the mutation: an unmolested scratch tree
    // regenerates byte-identical output.
    writeFileSync(registerPath, original);
    const restored = await generateAuthorityFiles(
      await collectAuthorityInventory(directory)
    );
    expect(
      [...restored.entries()].filter(
        ([fileName, source]) => baseline.get(fileName) !== source
      )
    ).toEqual([]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 300_000);
