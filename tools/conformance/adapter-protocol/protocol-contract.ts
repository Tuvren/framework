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

import { readdir } from "node:fs/promises";
import nodePath from "node:path";

import type { ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type {
  AuthoritySource,
  SyncAuthoritySource,
} from "../harness/core/authority-source.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";

const PROTOCOL_DIR = import.meta.dirname;
const REPO_ROOT = nodePath.resolve(PROTOCOL_DIR, "../../..");
const ADAPTER_MANIFEST_ROOTS = ["typescript", "rust", "go", "python", "dart"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Explicit adapter-protocol schema documents. */
export interface AdapterProtocolSchemaDocuments {
  readonly adapterManifest: unknown;
  readonly protocol: unknown;
}

/** Compiled adapter-protocol validation bound to explicit schema input. */
export interface AdapterProtocolSchemaValidation {
  readonly documents: AdapterProtocolSchemaDocuments;
  validateDefinition(name: string, value: unknown): readonly string[];
  validateFrame(kind: AdapterFrameKind, frame: unknown): readonly string[];
  validateManifest(value: unknown): readonly string[];
}

const readSchemaDocument = (
  value: unknown,
  fileName: string
): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error(`${fileName} must contain a JSON Schema object`);
  }
  return value;
};

/**
 * Shape-check a parsed protocol schema document. Readers apply this before
 * the adapter manifest is consulted so corrupted authority keeps diagnosing
 * the protocol schema first, matching the legacy composition's precedence.
 */
const readProtocolSchemaDocument = (
  value: unknown
): Record<string, unknown> & { readonly $id: string } => {
  const schema = readSchemaDocument(value, "protocol.schema.json");
  if (typeof schema.$id !== "string") {
    throw new TypeError("protocol.schema.json must declare an $id");
  }
  return schema as Record<string, unknown> & { readonly $id: string };
};

/** Compile protocol validators without host I/O, preserving this family's exact compile-site options. */
export const createAdapterProtocolSchemaValidation = (
  documents: AdapterProtocolSchemaDocuments
): AdapterProtocolSchemaValidation => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const protocolSchema = readProtocolSchemaDocument(documents.protocol);
  const protocolId = protocolSchema.$id;

  ajv.addSchema(protocolSchema);
  const manifest = ajv.compile(
    readSchemaDocument(
      documents.adapterManifest,
      "adapter-manifest.schema.json"
    )
  );
  const definition = (name: string): ValidateFunction => {
    const validate = ajv.getSchema(`${protocolId}#/$defs/${name}`);

    if (validate === undefined) {
      throw new Error(`adapter protocol schema has no definition ${name}`);
    }

    return validate;
  };

  return {
    documents,
    validateDefinition: (name, value) => run(definition(name), value),
    validateFrame: (kind, frame) =>
      run(definition(FRAME_DEFINITIONS[kind]), frame),
    validateManifest: (value) => run(manifest, value),
  };
};

export const ADAPTER_PROTOCOL_SCHEMA_PATHS = {
  adapterManifest:
    "tools/conformance/adapter-protocol/adapter-manifest.schema.json",
  protocol: "tools/conformance/adapter-protocol/protocol.schema.json",
} as const;

// The protocol schema is read, parsed, and shape-checked before the
// adapter-manifest schema in both readers: the legacy composition
// shape-checked `protocol.schema.json` first, so missing, malformed, or
// shape-invalid authority must keep diagnosing the protocol schema ahead of
// the manifest schema.
/** Read adapter protocol schemas through an authority input port. */
export const readAdapterProtocolSchemaDocuments = async (
  source: AuthoritySource
): Promise<AdapterProtocolSchemaDocuments> => {
  const protocol = readProtocolSchemaDocument(
    (await source.readText(ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol)).parseJson()
  );
  const adapterManifest = (
    await source.readText(ADAPTER_PROTOCOL_SCHEMA_PATHS.adapterManifest)
  ).parseJson();
  return { adapterManifest, protocol };
};

/** Synchronous schema read for compatibility driver composition. */
export const readAdapterProtocolSchemaDocumentsSync = (
  source: SyncAuthoritySource
): AdapterProtocolSchemaDocuments => {
  const protocol = readProtocolSchemaDocument(
    source.readTextSync(ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol).parseJson()
  );
  const adapterManifest = source
    .readTextSync(ADAPTER_PROTOCOL_SCHEMA_PATHS.adapterManifest)
    .parseJson();
  return { adapterManifest, protocol };
};

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryValidation: AdapterProtocolSchemaValidation | undefined;
const repositoryAdapterProtocolValidation =
  (): AdapterProtocolSchemaValidation => {
    repositoryValidation ??= createAdapterProtocolSchemaValidation(
      readAdapterProtocolSchemaDocumentsSync(repositoryAuthoritySource)
    );
    return repositoryValidation;
  };

const run = (validate: ValidateFunction, value: unknown): readonly string[] =>
  validate(value)
    ? []
    : (validate.errors ?? []).map(
        (error) =>
          `${error.instancePath || "/"} ${error.message ?? "is invalid"}`
      );

export const validateAdapterDefinition = (
  name: string,
  value: unknown,
  validation: AdapterProtocolSchemaValidation = repositoryAdapterProtocolValidation()
): readonly string[] => validation.validateDefinition(name, value);

export type AdapterFrameKind = "notification" | "request" | "response";

const FRAME_DEFINITIONS: Readonly<Record<AdapterFrameKind, string>> = {
  notification: "JsonRpcNotification",
  request: "JsonRpcRequest",
  response: "JsonRpcResponse",
};

export const validateAdapterFrame = (
  kind: AdapterFrameKind,
  frame: unknown,
  validation: AdapterProtocolSchemaValidation = repositoryAdapterProtocolValidation()
): readonly string[] => validation.validateFrame(kind, frame);

export const validateAdapterManifest = (
  value: unknown,
  validation: AdapterProtocolSchemaValidation = repositoryAdapterProtocolValidation()
): readonly string[] => validation.validateManifest(value);

const findManifestsUnder = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = nodePath.resolve(directory, entry.name);

      if (entry.isDirectory()) {
        return await findManifestsUnder(entryPath);
      }

      return entry.isFile() &&
        entry.name.startsWith("adapter") &&
        entry.name.endsWith(".json")
        ? [entryPath]
        : [];
    })
  );

  return nested.flat();
};

export const findAdapterManifests = async (): Promise<string[]> => {
  const manifests = await Promise.all(
    ADAPTER_MANIFEST_ROOTS.map(
      async (root) =>
        await findManifestsUnder(nodePath.resolve(REPO_ROOT, root))
    )
  );

  return manifests.flat().toSorted();
};

interface Frame {
  id?: number | string;
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

const request = (id: number, method: string, params: unknown): Frame => ({
  id,
  jsonrpc: "2.0",
  method,
  params,
});

const notification = (method: string, params: unknown): Frame => ({
  jsonrpc: "2.0",
  method,
  params,
});

// Shapes the 0.1.0 runner sends today (tools/conformance/harness/adapter-client.ts).
export const PINNED_0_1_0_REQUESTS: readonly Frame[] = [
  request(1, "initialize", {
    packetId: "tuvren.kernel.protocol",
    planVersion: "0.1.0",
  }),
  request(2, "createInstance", { input: { checkInput: {} } }),
  request(3, "dispatch", {
    controls: { deadlineMs: 1000 },
    input: { checkInput: {} },
    instance: { id: "instance-1" },
    operation: "kernel.store.put",
  }),
  request(4, "events", {
    controls: {},
    input: {},
    operation: "kernel.store.put",
  }),
  request(5, "inspectState", { instance: null, query: { kind: "head" } }),
  request(6, "destroyInstance", { instance: null }),
  request(7, "shutdown", {}),
];

export const PINNED_0_2_0_REQUESTS: readonly Frame[] = [
  request(10, "createInstance", {
    clock: { backend: 1000 },
    input: {},
    scope: "tenant-a",
    storageRef: "storage-1",
  }),
  request(11, "openInstance", { scope: "tenant-a", storageRef: "storage-1" }),
  request(12, "startOperation", {
    arguments: { branchId: "main" },
    instance: "instance-1",
    operation: "kernel.run.commit",
  }),
  request(13, "awaitOperation", { operationHandle: "op-1" }),
  request(14, "cancelOperation", {
    operationHandle: "op-1",
    reason: "deadline",
  }),
  request(15, "subscribe", {
    channel: "run",
    instance: "instance-1",
    operationHandle: "op-1",
  }),
  request(16, "pull", { credit: 4, subscription: "sub-1" }),
  request(17, "armFault", {
    instance: "instance-1",
    mode: "block",
    occurrence: 1,
    point: "after-head-before-staging",
    selector: { operation: "kernel.run.commit" },
  }),
  request(18, "setClock", {
    domain: "backend",
    instance: "instance-1",
    nowMs: 1_700_000_000_000,
  }),
];

export const PINNED_0_2_0_NOTIFICATIONS: readonly Frame[] = [
  notification("event", {
    event: { type: "turn.start" },
    sequence: 0,
    subscription: "sub-1",
  }),
  notification("eventsEnd", { subscription: "sub-1", terminal: true }),
  notification("faultReached", {
    phase: "after-head-before-staging",
    processEpoch: 2,
    token: "fault-1",
  }),
];

export const PINNED_0_2_0_RESULTS: readonly (readonly [string, unknown])[] = [
  [
    "AdapterCapabilities",
    {
      adapterId: "typescript-kernel",
      capabilities: ["kernel.store"],
      packetId: "tuvren.kernel.protocol",
      planVersion: "0.12.0",
      profiles: ["kernel.memory"],
      protocolVersion: "0.2.0",
      storageKinds: ["none", "sqlite-directory"],
    },
  ],
  ["StartOperationResult", { operationHandle: "op-1" }],
  ["SubscribeResult", { subscription: "sub-1" }],
  ["ArmFaultResult", { token: "fault-1" }],
  [
    "OperationOutcome",
    {
      error: {
        code: "kernel_fault_injected",
        details: { token: "fault-1" },
        message: "fault",
      },
      kind: "error",
    },
  ],
];

export const PINNED_0_2_0_MANIFEST = {
  adapterId: "typescript-kernel-memory",
  authorityPackets: ["spec/kernel/authority-packet.json"],
  boundary: "kernel",
  capabilities: ["kernel.store"],
  command: ["bun", "typescript/kernel/conformance-adapter/src/main.ts"],
  executable: "typescript/kernel/conformance-adapter/dist/adapter",
  implementationId: "typescript-kernel",
  language: "typescript",
  profiles: ["kernel.memory"],
  protocol: {
    name: "tuvren.conformance-adapter",
    transport: "json-rpc-2.0-stdio",
    version: "0.2.0",
  },
  storage: "none",
  suiteId: "tuvren.kernel.protocol",
  suiteVersion: "0.12.0",
} as const;

export const MISMATCHED_PARAMETER_FRAMES: readonly {
  frame: Frame;
  kind: AdapterFrameKind;
  label: string;
}[] = [
  {
    frame: request(20, "cancelOperation", { handle: "op-1", reason: "x" }),
    kind: "request",
    label: "cancelOperation with handle instead of operationHandle",
  },
  {
    frame: request(21, "cancelOperation", { operationHandle: "op-1" }),
    kind: "request",
    label: "cancelOperation without a reason",
  },
  {
    frame: request(22, "awaitOperation", { operation: "op-1" }),
    kind: "request",
    label: "awaitOperation with operation instead of operationHandle",
  },
  {
    frame: request(23, "startOperation", {
      input: {},
      instance: "instance-1",
      operation: "kernel.run.commit",
    }),
    kind: "request",
    label: "startOperation with input instead of arguments",
  },
  {
    frame: request(24, "subscribe", {
      channel: "run",
      instance: "instance-1",
      operation: "op-1",
    }),
    kind: "request",
    label: "subscribe with operation instead of operationHandle",
  },
  {
    frame: request(25, "pull", { count: 1, subscription: "sub-1" }),
    kind: "request",
    label: "pull with count instead of credit",
  },
  {
    frame: request(26, "pull", { credit: 1.5, subscription: "sub-1" }),
    kind: "request",
    label: "pull with a fractional credit",
  },
  {
    frame: request(27, "pull", { credit: 0, subscription: "sub-1" }),
    kind: "request",
    label: "pull with zero credit",
  },
  {
    frame: request(28, "armFault", {
      instance: "instance-1",
      mode: "exit",
      occurrence: 1,
      point: "before-checkpoint-write",
      selector: {},
    }),
    kind: "request",
    label: "armFault with an unknown mode",
  },
  {
    frame: request(29, "armFault", {
      instance: "instance-1",
      mode: "throw",
      point: "before-checkpoint-write",
      selector: {},
    }),
    kind: "request",
    label: "armFault without an occurrence",
  },
  {
    frame: request(30, "setClock", {
      domain: "wall",
      instance: "instance-1",
      nowMs: 1,
    }),
    kind: "request",
    label: "setClock with an unknown domain",
  },
  {
    frame: request(31, "setClock", {
      domain: "worker",
      instance: "instance-1",
      now: 1,
    }),
    kind: "request",
    label: "setClock with now instead of nowMs",
  },
  {
    frame: request(32, "openInstance", { storage: "storage-1" }),
    kind: "request",
    label: "openInstance with storage instead of storageRef",
  },
  {
    frame: request(33, "createInstance", { input: {}, storage: "storage-1" }),
    kind: "request",
    label: "createInstance with storage instead of storageRef",
  },
  {
    frame: request(34, "dispatch", {
      controls: {},
      input: {},
      operationId: "kernel.store.put",
    }),
    kind: "request",
    label: "dispatch with operationId instead of operation",
  },
  {
    frame: request(35, "inspectState", { instance: null, state: {} }),
    kind: "request",
    label: "inspectState with state instead of query",
  },
  {
    frame: request(36, "teleport", {}),
    kind: "request",
    label: "an unknown method",
  },
  {
    frame: notification("event", { event: {}, seq: 0, subscription: "sub-1" }),
    kind: "notification",
    label: "event notification with seq instead of sequence",
  },
  {
    frame: notification("eventsEnd", { subscription: "sub-1" }),
    kind: "notification",
    label: "eventsEnd without terminal",
  },
  {
    frame: notification("faultReached", { phase: "x", token: "fault-1" }),
    kind: "notification",
    label: "faultReached without processEpoch",
  },
  {
    frame: { ...notification("faultReached", {}), id: 1 },
    kind: "notification",
    label: "a notification carrying an id",
  },
];

/** Throws unless every pinned frame validates and every mismatch is rejected. */
export const assertAdapterProtocolContracts = (
  validation: AdapterProtocolSchemaValidation = repositoryAdapterProtocolValidation()
): void => {
  const failures: string[] = [];
  const expectValid = (label: string, violations: readonly string[]): void => {
    if (violations.length > 0) {
      failures.push(`${label}: ${violations.join("; ")}`);
    }
  };

  for (const frame of [...PINNED_0_1_0_REQUESTS, ...PINNED_0_2_0_REQUESTS]) {
    expectValid(
      `${frame.method} request`,
      validateAdapterFrame("request", frame, validation)
    );
  }

  for (const frame of PINNED_0_2_0_NOTIFICATIONS) {
    expectValid(
      `${frame.method} notification`,
      validateAdapterFrame("notification", frame, validation)
    );
  }

  for (const [definition, value] of PINNED_0_2_0_RESULTS) {
    expectValid(
      definition,
      validateAdapterDefinition(definition, value, validation)
    );
  }

  expectValid(
    "0.2.0 manifest",
    validateAdapterManifest(PINNED_0_2_0_MANIFEST, validation)
  );

  for (const { frame, kind, label } of MISMATCHED_PARAMETER_FRAMES) {
    if (validateAdapterFrame(kind, frame, validation).length === 0) {
      failures.push(`accepted ${label}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `adapter protocol contract failed:\n${failures.join("\n")}`
    );
  }
};
