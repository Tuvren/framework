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
import { readFileSync } from "node:fs";
import test from "node:test";

import type { AnySchema, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type { CatalogOperation } from "../core/certification-rules.js";
import {
  createControlInputValidationWithCompiler,
  unwrapLiterals,
} from "../core/control-input.js";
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

function* inputNodes(
  schema: unknown,
  path: string
): Generator<[string, boolean | Record<string, unknown>]> {
  if (typeof schema === "boolean") {
    yield [path, schema];
  }
  if (!isRecord(schema)) {
    return;
  }
  yield [path, schema];
  if (isRecord(schema.properties)) {
    for (const [name, child] of Object.entries(schema.properties)) {
      yield* inputNodes(child, `${path}/${name}`);
    }
  }
  yield* inputNodes(schema.items, `${path}/items`);
  for (const key of ["prefixItems", "allOf", "anyOf", "oneOf"]) {
    const children = schema[key];
    if (Array.isArray(children)) {
      for (const [index, child] of children.entries()) {
        yield* inputNodes(child, `${path}/${key}/${index}`);
      }
    }
  }
}

const projectionWithAjv = (encoding: Record<string, unknown>) => {
  const ajv = new Ajv2020({ strict: false });
  ajv.addSchema(encoding);
  return createControlInputValidationWithCompiler(encoding, {
    compile: (schema) => ajv.compile(schema as AnySchema),
    errorsText: () => "invalid",
  });
};

test("projection retains composition siblings and enforces oneOf on known values", () => {
  const validation = projectionWithAjv({});
  const operation: CatalogOperation = {
    kind: "syscall",
    observation: {},
    operationId: "composition",
    input: {
      required: ["pending", "known"],
      anyOf: [{ type: "object" }],
      properties: {
        known: { oneOf: [{ type: "integer" }, { const: 1 }], minimum: 0 },
      },
    },
  };
  const pending = { $ref: "input.pending" };
  const problem = (value: unknown) =>
    validation.operationInputProblem(operation, value, true);
  assert.equal(problem({ pending, known: 0 }), undefined);
  assert.notEqual(problem({ pending }), undefined);
  assert.notEqual(problem({ pending, known: -1 }), undefined);
  assert.notEqual(problem({ pending, known: 1 }), undefined);
});

test("syscall projection agrees with complete catalog validation for every known input node", async () => {
  const inventory = await collectValidatorInventory();
  const samples = new Map<string, unknown>();
  const overlongPair = ["x", null, 0];
  for (const value of [
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
    overlongPair,
    { $map: [overlongPair] },
  ]) {
    samples.set(JSON.stringify(value), value);
  }
  for (const entry of inventory.entries) {
    if (
      !["catalog-input", "projected-input", "encoding-record"].includes(
        entry.family
      )
    ) {
      continue;
    }
    for (const { value } of entry.cases) {
      const references = new Set<unknown>();
      unwrapLiterals(value, references);
      if (references.size === 0) {
        samples.set(JSON.stringify(value), value);
      }
    }
  }
  const ajv = new Ajv2020({ strict: false });
  ajv.addSchema(inventory.encodingSchema);
  const validation = projectionWithAjv(inventory.encodingSchema);
  const catalog = JSON.parse(
    readFileSync("spec/conformance/kernel/operations.json", "utf8")
  ) as { operations: CatalogOperation[] };
  const mismatches: string[] = [];
  let accepted = 0;
  let rejected = 0;
  for (const operation of catalog.operations) {
    if (operation.kind !== "syscall" || operation.deprecated) {
      continue;
    }
    for (const [path, schema] of inputNodes(
      operation.input,
      operation.operationId
    )) {
      const complete = ajv.compile(schema);
      // A pending sibling forces assessment through projection, not its reference-free fast path.
      const wrapped = {
        ...operation,
        input: { properties: { known: schema, pending: true } },
      };
      for (const [label, value] of samples) {
        const expected = complete(value);
        const actual =
          validation.operationInputProblem(
            wrapped,
            { known: { $literal: value }, pending: { $ref: "input.pending" } },
            true
          ) === undefined;
        if (expected) {
          accepted += 1;
        } else {
          rejected += 1;
        }
        if (actual !== expected) {
          mismatches.push(
            `${path}: ${label} complete=${expected} projected=${actual}`
          );
        }
      }
    }
  }
  assert.ok(accepted > 0 && rejected > 0);
  console.log({ samples: samples.size, accepted, rejected });
  assert.deepEqual(mismatches, []);
});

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
