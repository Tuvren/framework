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

/** Driver-side inventory of every runner schema family and its authority-derived equality corpus. */

import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import nodePath from "node:path";

import { PINNED_CERTIFICATION_EXAMPLES } from "../../scripts/conformance/certification-schema-examples.js";
import {
  MISMATCHED_PARAMETER_FRAMES,
  PINNED_0_1_0_REQUESTS,
  PINNED_0_2_0_MANIFEST,
  PINNED_0_2_0_NOTIFICATIONS,
  PINNED_0_2_0_REQUESTS,
  PINNED_0_2_0_RESULTS,
} from "../adapter-protocol/pinned-contracts.js";
import {
  META_CONFORMANCE_SCHEMA_VALID_POSITIVE,
  META_CONFORMANCE_SCHEMA_VALID_SCHEMA,
} from "../meta-conformance/schema-valid-fixture.js";
import {
  compileTimeControlStepInput,
  projectedSchema,
  projectionNode,
  unwrapLiterals,
} from "./core/control-input.js";
import { canonicalSchemaKey } from "./core/schema-key.js";

export type ValidatorFamily =
  | "adapter-manifest"
  | "adapter-protocol"
  | "catalog-input"
  | "catalog-observation"
  | "certification-evidence-contract"
  | "certification-registry"
  | "conformance-plan"
  | "control-input"
  | "encoding-record"
  | "fixture-manifest"
  | "observation"
  | "projected-input"
  | "schemaValid";

export interface ValidatorCase {
  readonly label: string;
  readonly value: unknown;
}

export interface ValidatorInventoryEntry {
  readonly cases: readonly ValidatorCase[];
  readonly compile:
    | "certification-registry"
    | "encoding"
    | "independent"
    | "protocol-definition";
  readonly exportName?: string;
  readonly family: ValidatorFamily;
  readonly key: string;
  readonly logicalCount: number;
  readonly name: string;
  readonly ref?: string;
  readonly schema: unknown;
  readonly validateFormats: boolean;
}

export interface ValidatorInventory {
  readonly certificationDocuments: Record<string, unknown>;
  readonly encodingSchema: Record<string, unknown>;
  readonly entries: readonly ValidatorInventoryEntry[];
  readonly logicalValidators: Readonly<Record<string, number>>;
  readonly planDocuments: readonly unknown[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const cloned = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const normalizeJson = (value: unknown): string => JSON.stringify(value);
const ADAPTER_MANIFEST_FILE_PATTERN = /\/adapter[^/]*\.json$/u;

const readJson = async (root: string, relative: string): Promise<unknown> =>
  JSON.parse(await readFile(nodePath.join(root, relative), "utf8")) as unknown;

const walkJson = async (root: string, relative: string): Promise<string[]> => {
  const directory = nodePath.join(root, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const child = nodePath.join(relative, entry.name);
      if (entry.isDirectory()) {
        return await walkJson(root, child);
      }
      return entry.isFile() && entry.name.endsWith(".json") ? [child] : [];
    })
  );
  return nested.flat().toSorted();
};

const probes = [
  null,
  true,
  false,
  0,
  1,
  -1,
  "",
  "x",
  [],
  [null],
  {},
  { unknown: null },
  { h: "0".repeat(64) },
  {
    id: "x",
    jsonrpc: "2.0",
    method: "initialize",
    params: { packetId: "p", planVersion: "0.1.0" },
  },
] as const;

const probeCases = (): ValidatorCase[] =>
  probes.map((value, index) => ({
    label: `probe${index}:${JSON.stringify(value)?.slice(0, 40)}`,
    value,
  }));

const readPath = (source: unknown, path: string): unknown => {
  if (path === "$") {
    return source;
  }
  let current = source;
  for (const part of path.slice(2).split(".")) {
    if (Array.isArray(current)) {
      current = current[Number(part)];
    } else if (isRecord(current)) {
      current = current[part];
    } else {
      current = undefined;
    }
  }
  return current;
};

const hasReference = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(hasReference);
  }
  if (isRecord(value)) {
    return (
      Object.hasOwn(value, "$ref") || Object.values(value).some(hasReference)
    );
  }
  return false;
};

class InventoryBuilder {
  readonly entries: ValidatorInventoryEntry[] = [];
  readonly logical: Record<string, number> = {};
  private readonly keys = new Set<string>();

  add(
    family: ValidatorFamily,
    name: string,
    schema: unknown,
    cases: readonly ValidatorCase[],
    options: {
      compile?: ValidatorInventoryEntry["compile"];
      logicalCount?: number;
      ref?: string;
      validateFormats?: boolean;
    } = {}
  ): void {
    const key = canonicalSchemaKey(schema);
    const identity = `${family}:${options.ref ?? ""}:${key}`;
    this.logical[family] =
      (this.logical[family] ?? 0) + (options.logicalCount ?? 1);
    if (this.keys.has(identity)) {
      const existing = this.entries.find(
        (entry) =>
          `${entry.family}:${entry.ref ?? ""}:${entry.key}` === identity
      );
      if (existing !== undefined) {
        const mergedCases = [...existing.cases];
        for (const item of cases) {
          if (!mergedCases.some((current) => current.label === item.label)) {
            mergedCases.push(item);
          }
        }
        this.entries[this.entries.indexOf(existing)] = {
          ...existing,
          cases: mergedCases,
          logicalCount: existing.logicalCount + (options.logicalCount ?? 1),
        };
      }
      return;
    }
    this.keys.add(identity);
    this.entries.push({
      cases,
      compile: options.compile ?? "independent",
      family,
      key,
      logicalCount: options.logicalCount ?? 1,
      name,
      ...(options.ref === undefined ? {} : { ref: options.ref }),
      schema: cloned(schema),
      validateFormats: options.validateFormats ?? true,
    });
  }
}

/** Collect the complete runner schema inventory and authority-derived equality corpus. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this collector is a linear authority-corpus assembly script whose branches are independent inventory cases; keeping the enumeration in one place makes schema-family provenance and closure auditable.
export async function collectValidatorInventory(
  root = process.cwd()
): Promise<ValidatorInventory> {
  const builder = new InventoryBuilder();
  const encoding = (await readJson(
    root,
    "tools/schemas/conformance-observation-encoding.schema.json"
  )) as Record<string, unknown>;
  const encodingId = String(encoding.$id);
  const pinnedExample = (name: string): unknown =>
    PINNED_CERTIFICATION_EXAMPLES.find((entry) => entry.name === name)?.value;

  const certificationPaths: Record<string, string> = {
    authorityPacket: "tools/schemas/authority-packet.schema.json",
    certificationEvidence: "tools/schemas/certification-evidence.schema.json",
    certificationProfile: "tools/schemas/certification-profile.schema.json",
    conformancePlan: "tools/schemas/conformance-plan.schema.json",
    negativeControlManifest:
      "tools/schemas/negative-control-manifest.schema.json",
    observationEncoding:
      "tools/schemas/conformance-observation-encoding.schema.json",
    operationCatalog: "tools/schemas/conformance-operation-catalog.schema.json",
    undetectedRegister:
      "tools/schemas/certification-undetected-register.schema.json",
  };
  const certificationDocuments: Record<string, unknown> = {};
  for (const name of Object.keys(certificationPaths)) {
    certificationDocuments[name] = await readJson(
      root,
      certificationPaths[name]
    );
  }

  const validDocuments: Record<string, string> = {
    authorityPacket: "spec/kernel/authority-packet.json",
    certificationProfile: "spec/conformance/kernel/profiles.json",
    negativeControlManifest: "spec/conformance/kernel/negative-controls.json",
    operationCatalog: "spec/conformance/kernel/operations.json",
    undetectedRegister: "spec/conformance/kernel/kernel-memory-undetected.json",
  };
  const evidenceDirectory = nodePath.join(
    root,
    "reports/compatibility/evidence"
  );
  const evidenceFiles = (await readdir(evidenceDirectory))
    .filter(
      (file) =>
        file.startsWith("certification-harness.kernel-") &&
        file.endsWith(".json")
    )
    .toSorted();
  const evidenceDocs = evidenceFiles
    .filter((file) =>
      [
        "certification-harness.kernel-typescript-certification.json",
        "certification-harness.kernel-rust-certification.json",
      ].includes(file)
    )
    .map((file) => `reports/compatibility/evidence/${file}`);
  const errorScanDocs = evidenceFiles.map(
    (file) => `reports/compatibility/evidence/${file}`
  );

  for (const name of Object.keys(certificationPaths)) {
    const schema = certificationDocuments[name];
    const cases: ValidatorCase[] = [];
    const validPath = validDocuments[name];
    if (validPath === undefined) {
      cases.push(
        { label: "null", value: null },
        { label: "empty-object", value: {} },
        { label: "empty-array", value: [] }
      );
    } else {
      const good = await readJson(root, validPath);
      cases.push({ label: `valid:${validPath}`, value: good });
      const bad = cloned(good);
      if (isRecord(bad)) {
        delete bad[Object.keys(bad)[0] ?? ""];
      }
      cases.push({ label: "missing-first-key", value: bad });
      cases.push(
        { label: "null", value: null },
        { label: "empty-object", value: {} }
      );
    }
    const pinnedValue = pinnedExample(name);
    if (pinnedValue !== undefined) {
      cases.unshift({ label: `pinned-example:${name}`, value: pinnedValue });
      const mutated = cloned(pinnedValue);
      if (isRecord(mutated)) {
        mutated.unknownFieldMutation = true;
        cases.push({ label: "pinned-plus-unknown-field", value: mutated });
      }
    }
    if (name === "certificationEvidence") {
      for (const documentPath of evidenceDocs) {
        const document = await readJson(root, documentPath);
        cases.push({
          label: `valid-checked-in-evidence:${documentPath}`,
          value: document,
        });
        const mutated = cloned(document);
        if (isRecord(mutated)) {
          mutated.checkResults = [];
        }
        cases.push({
          label: `mutated-empty-checkResults:${nodePath.basename(documentPath)}`,
          value: mutated,
        });
      }
    }
    builder.add("certification-registry", name, schema, cases, {
      compile: "certification-registry",
      validateFormats: false,
    });
  }

  {
    const cases: ValidatorCase[] = [
      { label: "null", value: null },
      { label: "empty-object", value: {} },
    ];
    const pinnedValue = pinnedExample("certificationEvidence");
    if (pinnedValue !== undefined) {
      cases.unshift({ label: "pinned-example", value: pinnedValue });
    }
    for (const documentPath of evidenceDocs) {
      cases.push({
        label: `valid-checked-in-evidence:${documentPath}`,
        value: await readJson(root, documentPath),
      });
    }
    builder.add(
      "certification-evidence-contract",
      "certificationEvidence",
      certificationDocuments.certificationEvidence,
      cases
    );
  }

  const allFiles = await walkJson(root, "spec/conformance");
  const planFiles = allFiles.filter((file) => file.includes("/plans/"));
  const plans = await Promise.all(
    planFiles.map(async (file) => ({
      path: file,
      value: await readJson(root, file),
    }))
  );
  const planSchema = certificationDocuments.conformancePlan;
  builder.add(
    "conformance-plan",
    "conformance-plan",
    planSchema,
    [
      ...plans.map(({ path, value }) => ({
        label: `valid-plan:${path}`,
        value,
      })),
      { label: "pinned-example-plan", value: pinnedExample("conformancePlan") },
      { label: "null", value: null },
      { label: "empty-object", value: {} },
      {
        label: "missing-checks",
        value: {
          applicability: { capabilities: [] },
          packetId: "p",
          planId: "p",
          planVersion: "0.1.0",
        },
      },
    ],
    { logicalCount: plans.length + 1 }
  );

  const manifestSchema = await readJson(
    root,
    "tools/conformance/adapter-protocol/adapter-manifest.schema.json"
  );
  const manifestCases: ValidatorCase[] = [
    { label: "pinned-0.2.0-manifest", value: PINNED_0_2_0_MANIFEST },
    {
      label: "valid-minimal",
      value: {
        adapterId: "a",
        authorityPackets: ["spec/kernel/authority-packet.json"],
        boundary: "kernel",
        capabilities: ["kernel.memory"],
        command: ["x"],
        implementationId: "i",
        language: "typescript",
        protocol: {
          name: "tuvren.conformance-adapter",
          transport: "json-rpc-2.0-stdio",
          version: "0.2.0",
        },
        storage: "none",
        suiteId: "s",
        suiteVersion: "0.1.0",
      },
    },
    {
      label: "bad-transport",
      value: {
        adapterId: "a",
        authorityPackets: [],
        boundary: "kernel",
        capabilities: [],
        command: [],
        implementationId: "i",
        language: "typescript",
        protocol: {
          name: "tuvren.conformance-adapter",
          transport: "in-process",
          version: "0.2.0",
        },
        storage: "none",
        suiteId: "s",
        suiteVersion: "0.1.0",
      },
    },
    { label: "empty", value: {} },
  ];
  const manifestFiles = (
    await Promise.all(
      ["typescript", "rust", "go", "python", "dart"].map(async (port) =>
        (await walkJson(root, port)).filter(
          (file) =>
            ADAPTER_MANIFEST_FILE_PATTERN.test(file) &&
            !file.includes("node_modules") &&
            !file.includes("dist/") &&
            !file.includes(".cache")
        )
      )
    )
  ).flat();
  for (const file of manifestFiles.toSorted()) {
    manifestCases.push({
      label: `valid-repo-manifest:${file}`,
      value: await readJson(root, file),
    });
  }
  builder.add(
    "adapter-manifest",
    "adapter-manifest",
    manifestSchema,
    manifestCases
  );

  const protocolSchema = await readJson(
    root,
    "tools/conformance/adapter-protocol/protocol.schema.json"
  );
  const allRequests = [...PINNED_0_1_0_REQUESTS, ...PINNED_0_2_0_REQUESTS];
  const resultPositive = (name: string): unknown =>
    PINNED_0_2_0_RESULTS.find(([resultName]) => resultName === name)?.[1];
  const protocolDefinitions = [
    "JsonRpcRequest",
    "JsonRpcNotification",
    "JsonRpcResponse",
    "AdapterCapabilities",
    "StartOperationResult",
    "SubscribeResult",
    "ArmFaultResult",
    "OperationOutcome",
  ];
  for (const definition of protocolDefinitions) {
    let cases: ValidatorCase[];
    if (definition === "JsonRpcRequest") {
      cases = [
        ...allRequests.map((frame, index) => ({
          label: `pinned-request-${index}:${frame.method}`,
          value: frame,
        })),
        {
          label: "initialize-missing",
          value: { id: 1, jsonrpc: "2.0", method: "initialize", params: {} },
        },
        {
          label: "setClock-conditional-missing-nowMs",
          value: {
            id: 2,
            jsonrpc: "2.0",
            method: "setClock",
            params: { domain: "backend", instance: "i" },
          },
        },
        {
          label: "unknown-method",
          value: { id: 9, jsonrpc: "2.0", method: "teleport", params: {} },
        },
        ...MISMATCHED_PARAMETER_FRAMES.filter(
          (entry) => entry.kind === "request"
        ).map((entry) => ({
          label: `mismatched:${entry.label}`,
          value: entry.frame,
        })),
      ];
    } else if (definition === "JsonRpcNotification") {
      cases = [
        ...PINNED_0_2_0_NOTIFICATIONS.map((frame, index) => ({
          label: `pinned-notification-${index}:${frame.method}`,
          value: frame,
        })),
        {
          label: "event-conditional-bad",
          value: {
            jsonrpc: "2.0",
            method: "event",
            params: { event: { type: "x" }, seq: 0, subscription: "s" },
          },
        },
        {
          label: "fault-conditional-missing-epoch",
          value: {
            jsonrpc: "2.0",
            method: "faultReached",
            params: { phase: "x", token: "t" },
          },
        },
        ...MISMATCHED_PARAMETER_FRAMES.filter(
          (entry) => entry.kind === "notification"
        ).map((entry) => ({
          label: `mismatched:${entry.label}`,
          value: entry.frame,
        })),
      ];
    } else if (definition === "JsonRpcResponse") {
      const outcome = resultPositive("OperationOutcome");
      cases = [
        {
          label: "constructed-result-response",
          value: {
            id: 1,
            jsonrpc: "2.0",
            result: resultPositive("StartOperationResult"),
          },
        },
        {
          label: "constructed-result-null",
          value: { id: 2, jsonrpc: "2.0", result: null },
        },
        {
          label: "constructed-error-response",
          value: {
            id: 3,
            jsonrpc: "2.0",
            error: isRecord(outcome)
              ? outcome.error
              : { code: "x", message: "x" },
          },
        },
        {
          label: "constructed-string-id",
          value: {
            id: "abc",
            jsonrpc: "2.0",
            result: { subscription: "sub-1" },
          },
        },
        {
          label: "both-result-and-error",
          value: {
            id: 1,
            jsonrpc: "2.0",
            result: {},
            error: { code: "x", message: "x" },
          },
        },
        { label: "neither-result-nor-error", value: { id: 1, jsonrpc: "2.0" } },
        { label: "missing-id", value: { jsonrpc: "2.0", result: {} } },
        {
          label: "extra-property",
          value: { id: 1, jsonrpc: "2.0", result: {}, extra: 1 },
        },
        {
          label: "wrong-jsonrpc-const",
          value: { id: 1, jsonrpc: "2.1", result: {} },
        },
        { label: "null", value: null },
        { label: "empty-object", value: {} },
      ];
    } else {
      const positive = resultPositive(definition);
      cases = [
        { label: "null", value: null },
        { label: "empty-object", value: {} },
        {
          label: "valid-error-outcome",
          value: { error: { code: "x", message: "x" }, kind: "error" },
        },
      ];
      if (positive !== undefined) {
        cases.unshift({
          label: `pinned-positive:${definition}`,
          value: positive,
        });
        const missing = cloned(positive);
        if (isRecord(missing)) {
          const firstKey = Object.keys(missing)[0];
          if (firstKey !== undefined) {
            delete missing[firstKey];
            cases.push({ label: "pinned-missing-first-key", value: missing });
          }
          const extra = cloned(positive);
          if (isRecord(extra)) {
            extra.unexpectedMutationField = 1;
            cases.push({ label: "pinned-plus-unknown-field", value: extra });
          }
        }
      }
    }
    builder.add("adapter-protocol", definition, protocolSchema, cases, {
      compile: "protocol-definition",
      ref: `#/$defs/${definition}`,
    });
  }
  // The contract exposes definition(name) as a general protocol-schema API,
  // not only the eight frame/result validators above. Precompile every
  // definition so that API remains total without runtime compilation. The
  // eight primary definitions keep their pinned authority corpus; the rest
  // receive the shared positive/negative probe matrix.
  const protocolDefinitionsInSchema = Object.keys(
    isRecord(protocolSchema) && isRecord(protocolSchema.$defs)
      ? protocolSchema.$defs
      : {}
  ).toSorted();
  for (const definition of protocolDefinitionsInSchema) {
    if (protocolDefinitions.includes(definition)) {
      continue;
    }
    builder.add("adapter-protocol", definition, protocolSchema, probeCases(), {
      compile: "protocol-definition",
      ref: `#/$defs/${definition}`,
    });
  }

  const fixtureFamilies = [
    [
      "kernel-suite-manifest",
      "spec/conformance/kernel/schemas/suite-manifest.schema.json",
      "spec/conformance/kernel/scenarios/suite-manifest.json",
    ],
    [
      "kernel-fixture-index",
      "spec/conformance/kernel/schemas/kernel-fixture-index.schema.json",
      undefined,
    ],
    [
      "interop-suite-manifest",
      "spec/conformance/interop/rust-kernel/schemas/suite-manifest.schema.json",
      "spec/conformance/interop/rust-kernel/scenarios/suite-manifest.json",
    ],
    [
      "provider-suite-manifest",
      "spec/conformance/providers/schemas/suite-manifest.schema.json",
      "spec/conformance/providers/scenarios/suite-manifest.json",
    ],
    [
      "base-fixture-set",
      "spec/conformance/schemas/fixture-set.schema.json",
      "spec/conformance/streaming/fixtures/stream-events.json",
    ],
  ] as const;
  for (const [name, schemaPath, positivePath] of fixtureFamilies) {
    const positive =
      positivePath === undefined
        ? {
            canonicalSchemaPath: "../fixtures/canonical-turn-tree-schema.json",
            deterministicFixturePath:
              "../fixtures/kernel-protocol-deterministic.json",
            logicalFixturePath: "../fixtures/kernel-protocol-logical.json",
          }
        : await readJson(root, positivePath);
    const cases: ValidatorCase[] = [
      { label: "valid-document", value: positive },
      { label: "null", value: null },
      { label: "empty-object", value: {} },
    ];
    const missing = cloned(positive);
    if (isRecord(missing)) {
      delete missing[Object.keys(missing)[0] ?? ""];
      cases.push({ label: "missing-first-key", value: missing });
    }
    const extra = cloned(positive);
    if (isRecord(extra)) {
      extra.mutationField = true;
      cases.push({ label: "unknown-extra-field", value: extra });
    }
    builder.add(
      "fixture-manifest",
      name,
      await readJson(root, schemaPath),
      cases
    );
  }

  const encodedSamples: unknown[] = [];
  const collectEncoded = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) {
        collectEncoded(child);
      }
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    if (Object.hasOwn(value, "$bytes") || Object.hasOwn(value, "$map")) {
      if (encodedSamples.length < 12) {
        encodedSamples.push(value);
      }
      return;
    }
    for (const child of Object.values(value)) {
      collectEncoded(child);
    }
  };
  for (const documentPath of evidenceDocs) {
    collectEncoded(await readJson(root, documentPath));
  }
  const recordSchema = { $ref: `${encodingId}#/$defs/record` };
  builder.add(
    "encoding-record",
    "observation-encoding-record",
    recordSchema,
    [
      ...encodedSamples.map((value, index) => ({
        label: `evidence-encoded-${index}`,
        value,
      })),
      {
        label: "pinned-observation-record",
        value: pinnedExample("observationEncoding"),
      },
      { label: "scalar-string", value: "abc" },
      { label: "scalar-integer", value: 42 },
      { label: "scalar-null", value: null },
      { label: "scalar-boolean", value: true },
      { label: "bytes-valid", value: { $bytes: "00ff" } },
      { label: "bytes-empty", value: { $bytes: "" } },
      { label: "map-valid", value: { $map: [["a", 1]] } },
      { label: "map-nested-bytes", value: { $map: [["k", { $bytes: "ff" }]] } },
      { label: "nested-plain", value: { a: [1, 2, { b: null }] } },
      { label: "bytes-nonhex", value: { $bytes: "zz" } },
      { label: "bytes-odd-length", value: { $bytes: "0ff" } },
      { label: "bytes-non-string", value: { $bytes: 4 } },
      { label: "map-non-array", value: { $map: { a: 1 } } },
      { label: "map-entry-not-pair", value: { $map: ["a"] } },
      { label: "array-with-bytes", value: [{ $bytes: "00ff" }] },
    ],
    { compile: "encoding" }
  );

  const catalogFiles = [
    "spec/conformance/kernel/operations.json",
    "spec/conformance/kernel/legacy-operations.json",
  ];
  const catalogOperations: {
    operation: Record<string, unknown>;
    path: string;
  }[] = [];
  for (const catalogPath of catalogFiles) {
    const catalog = (await readJson(root, catalogPath)) as Record<
      string,
      unknown
    >;
    for (const operation of Array.isArray(catalog.operations)
      ? catalog.operations
      : []) {
      if (isRecord(operation)) {
        catalogOperations.push({ operation, path: catalogPath });
      }
    }
  }

  const planInputs = new Map<string, unknown[]>();
  for (const { value: plan } of plans) {
    for (const check of (isRecord(plan) && Array.isArray(plan.checks)
      ? plan.checks
      : []
    ).filter(isRecord)) {
      const note = (operation: unknown, input: unknown): void => {
        if (
          typeof operation !== "string" ||
          input === undefined ||
          hasReference(input)
        ) {
          return;
        }
        const unwrapped = unwrapLiterals(input);
        const list = planInputs.get(operation) ?? [];
        if (
          list.length < 4 &&
          !list.some(
            (current) => normalizeJson(current) === normalizeJson(unwrapped)
          )
        ) {
          list.push(unwrapped);
        }
        planInputs.set(operation, list);
      };
      note(check.operation, check.input);
      for (const step of Array.isArray(check.steps) ? check.steps : []) {
        if (isRecord(step)) {
          note(step.operation, step.arguments);
        }
      }
    }
  }

  let inputSlots = 0;
  let observationSlots = 0;
  for (const { operation, path } of catalogOperations) {
    const operationId = String(operation.operationId);
    if (operation.input !== undefined) {
      inputSlots += 1;
      const realInputs = (planInputs.get(operationId) ?? []).map(
        (value, index) => ({
          label: `plan-input-${index}`,
          value,
        })
      );
      builder.add(
        "catalog-input",
        `${path}:${operationId}`,
        operation.input,
        [...realInputs, ...probeCases()],
        { compile: "encoding" }
      );
    }
    const observation = isRecord(operation.observation)
      ? operation.observation
      : {};
    for (const domain of ["result", "events", "state"] as const) {
      if (observation[domain] !== undefined) {
        observationSlots += 1;
        builder.add(
          "catalog-observation",
          `${path}:${operationId}.${domain}`,
          observation[domain],
          probeCases(),
          { compile: "encoding" }
        );
      }
    }
  }
  builder.logical["catalog-input"] = inputSlots;
  builder.logical["catalog-observation"] = observationSlots;

  const operationsById = new Map(
    catalogOperations.map(({ operation }) => [
      String(operation.operationId),
      operation,
    ])
  );
  const syscallSamples = new Map<string, unknown[]>();
  const sampleSyscall = (id: string, input: unknown): void => {
    const samples = syscallSamples.get(id) ?? [];
    if (samples.length < 12) {
      samples.push(unwrapLiterals(input));
      syscallSamples.set(id, samples);
    }
  };
  const projected = new Map<
    string,
    { cases: ValidatorCase[]; operation: string; schema: unknown }
  >();
  for (const { value: plan } of plans) {
    for (const check of (isRecord(plan) && Array.isArray(plan.checks)
      ? plan.checks
      : []
    ).filter(isRecord)) {
      const work = (operationId: unknown, input: unknown): void => {
        if (typeof operationId !== "string" || input === undefined) {
          return;
        }
        const operation = operationsById.get(operationId);
        if (operation?.input === undefined) {
          return;
        }
        if (operation.kind === "syscall" && operation.deprecated !== true) {
          sampleSyscall(operationId, input);
          return;
        }
        const schema = projectedSchema(operation.input as never, input);
        const key = canonicalSchemaKey(schema);
        const record = projected.get(key) ?? {
          cases: [],
          operation: operationId,
          schema,
        };
        if (record.cases.length < 12) {
          record.cases.push({
            label: `case:${String(check.checkId)}:${operationId}`,
            value: unwrapLiterals(input),
          });
        }
        projected.set(key, record);
      };
      if (check.input !== undefined && !Array.isArray(check.steps)) {
        work(check.operation, check.input);
      }
      for (const step of Array.isArray(check.steps) ? check.steps : []) {
        if (!isRecord(step) || step.arguments === undefined) {
          continue;
        }
        // Control steps must project exactly the input compile-time
        // certification rules validate: barrier and release actions
        // synthesize their control arguments from step fields rather than
        // `step.arguments`, and instance-consuming controls receive the
        // synthetic runner instance handle — overwriting any plan-authored
        // `instance` entry. Projecting raw control-step arguments instead
        // would compile validators for schemas the compiler never uses while
        // missing the transformed schemas it does use. Canonical syscall
        // projections instead come from the catalog, not observed plans.
        const stepOperation =
          typeof step.operation === "string"
            ? operationsById.get(String(step.operation))
            : undefined;
        if (stepOperation?.kind === "control") {
          work(
            step.operation,
            compileTimeControlStepInput(stepOperation as never, step as never)
          );
          if (step.action === "start") {
            work(step.operation, step.arguments);
          }
        } else {
          work(step.operation, step.arguments);
        }
      }
    }
  }
  let projectedIndex = 0;
  for (const record of projected.values()) {
    builder.add(
      "projected-input",
      `${projectedIndex++}:${record.operation}`,
      record.schema,
      [...record.cases, ...probeCases().slice(0, 5)],
      { compile: "encoding" }
    );
  }

  const visited = new Set<unknown>();
  const addProjection = (schema: unknown, samples: unknown[]): void => {
    if (
      visited.has(schema) ||
      !(isRecord(schema) || typeof schema === "boolean")
    ) {
      return;
    }
    visited.add(schema);
    const node = projectionNode(schema, encoding);
    const label = `node:${visited.size}`;
    for (const { branches } of node.groups) {
      for (const branch of branches) {
        addProjection(branch, samples);
      }
    }
    if (node.shape === true) {
      return;
    }
    builder.add(
      "projected-input",
      label,
      node.shape,
      [
        ...samples.map((value, index) => ({
          label: `${label}:${index}`,
          value,
        })),
        ...probeCases(),
      ],
      { compile: "encoding" }
    );
    for (const [key, field] of node.properties ?? []) {
      addProjection(
        field,
        samples
          .filter(isRecord)
          .filter((sample) => Object.hasOwn(sample, key))
          .map((sample) => sample[key])
      );
    }
    const arrays = samples.filter(Array.isArray);
    for (const [index, field] of (node.prefix ?? []).entries()) {
      addProjection(
        field,
        arrays
          .filter((sample) => sample.length > index)
          .map((sample) => sample[index])
      );
    }
    if (node.items !== undefined) {
      addProjection(node.items, arrays.flat().slice(0, 12));
    }
  };
  for (const { operation } of catalogOperations) {
    if (operation.kind === "syscall" && operation.deprecated !== true) {
      addProjection(
        operation.input,
        syscallSamples.get(String(operation.operationId)) ?? []
      );
    }
  }

  const schemaValid = new Map<
    string,
    { label: string; schema: unknown; schemaPath: string }
  >();
  for (const { path: planPath, value: plan } of plans) {
    if (!isRecord(plan)) {
      continue;
    }
    const loadReferences = (references: unknown): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(isRecord(references) ? references : {}).map(
          ([id, reference]) => [
            id,
            JSON.parse(
              readFileSync(
                nodePath.join(
                  root,
                  nodePath.dirname(planPath),
                  String(reference)
                ),
                "utf8"
              )
            ),
          ]
        )
      );
    const fixtures = loadReferences(plan.fixtures);
    const scenarios = loadReferences(plan.scenarios);
    for (const check of Array.isArray(plan.checks) ? plan.checks : []) {
      if (!isRecord(check)) {
        continue;
      }
      const input = isRecord(check.input) ? check.input : {};
      const fixtureSource =
        typeof check.fixture === "string" ? fixtures[check.fixture] : undefined;
      const fixture =
        typeof input.fixturePath === "string"
          ? readPath(fixtureSource, input.fixturePath)
          : fixtureSource;
      const scenarioSource =
        typeof check.scenario === "string"
          ? scenarios[check.scenario]
          : undefined;
      const scenario =
        typeof input.scenarioPath === "string"
          ? readPath(scenarioSource, input.scenarioPath)
          : scenarioSource;
      const assertions = [
        ...(Array.isArray(check.assertions) ? check.assertions : []),
        ...(Array.isArray(check.steps) ? check.steps : []).flatMap((step) =>
          isRecord(step) && Array.isArray(step.assertions)
            ? step.assertions
            : []
        ),
      ];
      for (const assertion of assertions.filter(isRecord)) {
        if (
          assertion.kind !== "schemaValid" ||
          typeof assertion.schema !== "string"
        ) {
          continue;
        }
        const schema = readPath(
          { fixture, input: check.input, scenario },
          assertion.schema
        );
        if (
          (typeof schema === "boolean" || isRecord(schema)) &&
          schema !== undefined
        ) {
          const key = canonicalSchemaKey(schema);
          if (!schemaValid.has(key)) {
            schemaValid.set(key, {
              label: `${planPath}:${String(check.checkId)}:${assertion.schema}`,
              schema,
              schemaPath: assertion.schema,
            });
          }
        }
      }
    }
  }

  const errorByCode = new Map<string, unknown>();
  const collectErrors = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) {
        collectErrors(child);
      }
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    if (
      typeof value.code === "string" &&
      typeof value.message === "string" &&
      !errorByCode.has(value.code)
    ) {
      errorByCode.set(value.code, value);
    }
    for (const child of Object.values(value)) {
      collectErrors(child);
    }
  };
  for (const documentPath of errorScanDocs) {
    collectErrors(await readJson(root, documentPath));
  }
  const engineScenarios = (await readJson(
    root,
    "spec/conformance/engine/scenarios/runtime-api-scenarios.json"
  )) as Record<string, unknown>;
  const toolScenario = engineScenarios["tool-execute-search"];
  const toolPositive = isRecord(toolScenario)
    ? toolScenario.toolResult
    : undefined;

  let schemaValidIndex = 0;
  for (const record of schemaValid.values()) {
    const properties = isRecord(record.schema)
      ? record.schema.properties
      : undefined;
    const codeSchema = isRecord(properties) ? properties.code : undefined;
    const code = isRecord(codeSchema) ? codeSchema.const : undefined;
    let positive: ValidatorCase | undefined;
    if (typeof code === "string" && errorByCode.has(code)) {
      positive = {
        label: `recorded-adapter-error:${code}`,
        value: errorByCode.get(code),
      };
    } else if (
      record.schemaPath.includes("toolResultSchema") &&
      toolPositive !== undefined
    ) {
      positive = { label: "scenario-toolResult", value: toolPositive };
    }
    const cases: ValidatorCase[] = positive === undefined ? [] : [positive];
    if (positive !== undefined && isRecord(positive.value)) {
      const required =
        isRecord(record.schema) && Array.isArray(record.schema.required)
          ? record.schema.required
          : [];
      for (const key of required) {
        if (typeof key === "string" && key in positive.value) {
          const missing = cloned(positive.value);
          if (isRecord(missing)) {
            delete missing[key];
          }
          cases.push({
            label: `mutated-missing-required:${key}`,
            value: missing,
          });
        }
      }
      for (const [key, child] of Object.entries(
        isRecord(record.schema) && isRecord(record.schema.properties)
          ? record.schema.properties
          : {}
      )) {
        if (
          isRecord(child) &&
          Object.hasOwn(child, "const") &&
          key in positive.value
        ) {
          const wrong = cloned(positive.value);
          if (isRecord(wrong)) {
            wrong[key] = `mutation_wrong_${key}`;
          }
          cases.push({ label: `mutated-wrong-const:${key}`, value: wrong });
        }
      }
      if (
        isRecord(record.schema) &&
        record.schema.additionalProperties === false
      ) {
        const extra = cloned(positive.value);
        if (isRecord(extra)) {
          extra.mutationUnknownField = true;
        }
        cases.push({ label: "mutated-unknown-field", value: extra });
      }
    }
    cases.push(...probeCases());
    builder.add(
      "schemaValid",
      `${schemaValidIndex++}:${record.label}`,
      record.schema,
      cases
    );
  }
  builder.add(
    "schemaValid",
    `${schemaValidIndex++}:meta-conformance-embedded`,
    META_CONFORMANCE_SCHEMA_VALID_SCHEMA,
    [
      {
        label: "positive-input",
        value: META_CONFORMANCE_SCHEMA_VALID_POSITIVE,
      },
      { label: "mutated-missing-answer", value: {} },
      { label: "mutated-non-string-answer", value: { answer: 7 } },
      { label: "mutated-extra-property", value: { answer: "ready", extra: 1 } },
      { label: "null", value: null },
      { label: "string", value: "ready" },
    ]
  );

  return {
    certificationDocuments,
    encodingSchema: encoding,
    entries: builder.entries,
    logicalValidators: builder.logical,
    planDocuments: plans.map(({ value }) => value),
  };
}
