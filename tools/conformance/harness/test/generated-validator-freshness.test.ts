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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkGeneratedValidatorsFresh,
  generateValidatorFiles,
  generatedValidatorFileMismatches,
} from "../generate-validators.js";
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
