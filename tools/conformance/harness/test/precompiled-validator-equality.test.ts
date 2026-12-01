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

import assert from "node:assert/strict";
import test from "node:test";

import type { AnySchema, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type { GeneratedValidator } from "../generated/validators/index.js";
import {
  adapterManifestValidator,
  adapterProtocolDefinitionValidators,
  certificationEvidenceContractValidator,
  certificationRegistryValidators,
  conformancePlanValidator,
  controlInputValidatorEntries,
  fixtureManifestValidators,
  observationValidatorEntries,
  schemaValidValidatorEntries,
} from "../generated/validators/index.js";
import type {
  ValidatorInventory,
  ValidatorInventoryEntry,
} from "../validator-inventory.js";
import { collectValidatorInventory } from "../validator-inventory.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ErrorLike {
  readonly instancePath?: string;
  readonly keyword?: string;
  readonly message?: string;
  readonly params?: unknown;
  readonly schemaPath?: string;
}

const normalizedErrors = (
  errors: readonly ErrorLike[] | null | undefined
): string =>
  JSON.stringify(
    (errors ?? []).map((error) => ({
      instancePath: error.instancePath,
      keyword: error.keyword,
      message: error.message,
      params: error.params,
      schemaPath: error.schemaPath,
    }))
  );

const runtimeValidator = (
  inventory: ValidatorInventory,
  entry: ValidatorInventoryEntry,
  certificationAjv?: Ajv2020,
  protocolAjv?: Ajv2020
): ValidateFunction => {
  const options = {
    allErrors: true,
    strict: false,
    ...(entry.validateFormats ? {} : { validateFormats: false }),
  };
  if (entry.compile === "certification-registry") {
    if (certificationAjv === undefined) {
      throw new Error("certification registry oracle was not initialized");
    }
    const id = isRecord(entry.schema) ? entry.schema.$id : undefined;
    const validate = certificationAjv.getSchema(String(id));
    if (validate === undefined) {
      throw new Error(`missing runtime oracle ${entry.name}`);
    }
    return validate;
  }
  if (entry.compile === "protocol-definition") {
    if (protocolAjv === undefined) {
      throw new Error("adapter protocol oracle was not initialized");
    }
    const id = isRecord(entry.schema) ? entry.schema.$id : undefined;
    const validate = protocolAjv.getSchema(`${String(id)}${entry.ref ?? ""}`);
    if (validate === undefined) {
      throw new Error(`missing runtime oracle ${entry.name}`);
    }
    return validate;
  }
  const ajv = new Ajv2020(options);
  if (entry.compile === "encoding") {
    ajv.addSchema(inventory.encodingSchema);
  }
  return ajv.compile(entry.schema as AnySchema);
};

const standaloneFor = (entry: ValidatorInventoryEntry): GeneratedValidator => {
  if (entry.family === "certification-registry") {
    return certificationRegistryValidators[entry.name];
  }
  if (entry.family === "adapter-protocol") {
    return adapterProtocolDefinitionValidators[entry.name];
  }
  if (entry.family === "adapter-manifest") {
    return adapterManifestValidator;
  }
  if (entry.family === "certification-evidence-contract") {
    return certificationEvidenceContractValidator;
  }
  if (entry.family === "conformance-plan") {
    return conformancePlanValidator;
  }
  if (entry.family === "fixture-manifest") {
    return fixtureManifestValidators[entry.name];
  }
  let entries = observationValidatorEntries;
  if (entry.family === "schemaValid") {
    entries = schemaValidValidatorEntries;
  } else if (
    entry.family === "catalog-input" ||
    entry.family === "projected-input"
  ) {
    entries = controlInputValidatorEntries;
  }
  const found = entries.find(([key]) => key === entry.key);
  if (found === undefined) {
    throw new Error(
      `missing standalone validator ${entry.family}:${entry.name}`
    );
  }
  return found[1];
};

test("precompiled validators exactly match runtime Ajv verdicts and normalized diagnostics", async () => {
  const inventory = await collectValidatorInventory(process.cwd());
  const certificationAjv = new Ajv2020({
    allErrors: true,
    strict: false,
    validateFormats: false,
  });
  for (const document of Object.values(inventory.certificationDocuments)) {
    certificationAjv.addSchema(document as object);
  }
  const protocolEntry = inventory.entries.find(
    (entry) => entry.family === "adapter-protocol"
  );
  const protocolAjv = new Ajv2020({ allErrors: true, strict: false });
  protocolAjv.addSchema(protocolEntry?.schema as object);

  let totalCases = 0;
  let accepted = 0;
  let rejected = 0;
  const mismatches: string[] = [];
  const familyTotals = new Map<
    string,
    { accept: number; cases: number; validators: number }
  >();

  for (const entry of inventory.entries) {
    const runtime = runtimeValidator(
      inventory,
      entry,
      certificationAjv,
      protocolAjv
    );
    const standalone = standaloneFor(entry);
    const totals = familyTotals.get(entry.family) ?? {
      accept: 0,
      cases: 0,
      validators: 0,
    };
    totals.validators += 1;
    for (const item of entry.cases) {
      const runtimeVerdict = runtime(item.value);
      const runtimeErrors = normalizedErrors(runtime.errors);
      const standaloneVerdict = standalone(item.value);
      const standaloneErrors = normalizedErrors(standalone.errors);
      totalCases += 1;
      totals.cases += 1;
      if (runtimeVerdict) {
        accepted += 1;
        totals.accept += 1;
      } else {
        rejected += 1;
      }
      if (
        runtimeVerdict !== standaloneVerdict ||
        runtimeErrors !== standaloneErrors
      ) {
        mismatches.push(
          `${entry.family}:${entry.name}:${item.label} verdict ${runtimeVerdict}/${standaloneVerdict}\nruntime=${runtimeErrors}\nstandalone=${standaloneErrors}`
        );
      }
    }
    familyTotals.set(entry.family, totals);
  }

  assert.deepEqual(mismatches.slice(0, 10), []);
  assert.equal(mismatches.length, 0);
  assert.ok(
    accepted > 500,
    `expected broad positive coverage, got ${accepted}`
  );
  assert.ok(
    rejected > 1000,
    `expected broad negative coverage, got ${rejected}`
  );
  assert.ok(
    totalCases > 2000,
    `expected broad equality corpus, got ${totalCases}`
  );
  for (const [family, totals] of familyTotals) {
    assert.ok(
      totals.accept > 0,
      `${family} must have positive authority corpus coverage`
    );
    assert.ok(
      totals.cases > totals.accept,
      `${family} must have negative authority corpus coverage`
    );
  }
  console.log(
    JSON.stringify({
      accepted,
      rejected,
      totalCases,
      uniqueValidators: inventory.entries.length,
      logicalValidators: inventory.logicalValidators,
      familyTotals: Object.fromEntries(familyTotals),
    })
  );
});
