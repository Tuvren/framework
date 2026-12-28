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

import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createMemoryAuthoritySource } from "../core/authority-source.js";
import { bytesEqual } from "../core/bytes.js";
import { canonicalSchemaKey } from "../core/schema-key.js";
import {
  checkGeneratedValidatorsFresh,
  generateValidatorFiles,
  generatedValidatorFileMismatches,
} from "../generate-validators.js";
import { createNodeFileSystemAuthoritySource } from "../node-authority-source.js";
import { collectValidatorInventory } from "../validator-inventory.js";

test("checked-in precompiled validators are fresh for current schema authority", async () => {
  expect(await checkGeneratedValidatorsFresh(process.cwd())).toEqual([]);
}, 180_000);

test("generated validator freshness comparison reacts to schema-driven content drift", async () => {
  const inventory = await collectValidatorInventory(process.cwd());
  const generated = await generateValidatorFiles(inventory);
  const directory = mkdtempSync(
    path.join(tmpdir(), "tuvren-validator-freshness-")
  );
  try {
    for (const [fileName, source] of generated) {
      writeFileSync(path.join(directory, fileName), source);
    }
    expect(
      generatedValidatorFileMismatches(directory, generated, "generated")
    ).toEqual([]);

    const driftedEncoding = structuredClone(inventory.encodingSchema) as {
      $defs?: { identifier?: { minLength?: number } };
    };
    const identifier = driftedEncoding.$defs?.identifier;
    if (identifier?.minLength !== 1) {
      throw new Error("encoding authority no longer provides the drift probe");
    }
    identifier.minLength = 2;
    const driftedGenerated = await generateValidatorFiles({
      ...inventory,
      encodingSchema: driftedEncoding,
    });
    expect(driftedGenerated.get("observation.ts")).not.toBe(
      generated.get("observation.ts")
    );
    expect(
      generatedValidatorFileMismatches(directory, driftedGenerated, "generated")
    ).toContain("generated/observation.ts is stale");

    writeFileSync(
      path.join(directory, "index.ts"),
      `${generated.get("index.ts")}\n// stale mutation\n`
    );
    writeFileSync(path.join(directory, "unexpected.ts"), "export {};\n");
    const failures = generatedValidatorFileMismatches(
      directory,
      generated,
      "generated"
    );
    expect(failures).toContain("generated/index.ts is stale");
    expect(failures).toContain("generated/unexpected.ts is unexpected");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 180_000);

test("generator discovers schemas from the check's selected fixture path", async () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "tuvren-validator-fixture-")
  );
  try {
    for (const relative of [
      "spec",
      "tools/schemas",
      "tools/conformance/adapter-protocol",
      "tools/conformance/plan-compiler/__fixtures__/certification/operations.json",
      "reports/compatibility/evidence",
    ]) {
      cpSync(relative, path.join(directory, relative), { recursive: true });
    }
    for (const port of ["typescript", "rust", "go", "python", "dart"]) {
      mkdirSync(path.join(directory, port));
    }
    const checksDirectory = "spec/conformance/engine/plans";
    const schema = { const: "nested-schema-proof" };
    writeFileSync(
      path.join(directory, checksDirectory, "nested-schema-fixture.json"),
      JSON.stringify({ wrapper: { selected: { schema } } })
    );
    writeFileSync(
      path.join(directory, checksDirectory, "nested-schema-plan.json"),
      JSON.stringify({
        fixtures: { probe: "./nested-schema-fixture.json" },
        checks: [
          {
            checkId: "nested.schema",
            fixture: "probe",
            input: { fixturePath: "$.wrapper.selected" },
            assertions: [{ kind: "schemaValid", schema: "$.fixture.schema" }],
          },
        ],
      })
    );
    const inventory = await collectValidatorInventory(directory);
    const generated = await generateValidatorFiles(inventory);

    expect(
      inventory.entries.some(
        (entry) =>
          entry.family === "schemaValid" &&
          canonicalSchemaKey(entry.schema) === canonicalSchemaKey(schema)
      )
    ).toBe(true);
    expect(
      [...generated].some(
        ([file, source]) =>
          file.startsWith("schema-valid-") &&
          source.includes("nested-schema-proof")
      )
    ).toBe(true);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 90_000);

test("authority readers preserve a UTF-8 BOM and reject BOM-prefixed JSON", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "tuvren-authority-bom-"));
  try {
    const id = "bom.json";
    const original = '\uFEFF{"answer":42}';
    await writeFile(path.join(directory, id), original);
    const exact = await readFile(path.join(directory, id));
    const legacyText = await readFile(path.join(directory, id), "utf8");
    expect(legacyText).toBe(original);
    expect(() => JSON.parse(legacyText)).toThrow(SyntaxError);
    const filesystem = createNodeFileSystemAuthoritySource(directory);
    const memory = createMemoryAuthoritySource({ [id]: exact });
    for (const source of [filesystem, memory]) {
      for (const document of [
        source.readTextSync(id),
        await source.readText(id),
      ]) {
        expect(document.text).toBe(legacyText);
        expect(bytesEqual(document.bytes, exact)).toBe(true);
        expect(document.parseJson).toThrow(SyntaxError);
      }
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
