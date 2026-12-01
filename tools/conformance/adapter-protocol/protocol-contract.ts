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

import type {
  AuthoritySource,
  SyncAuthoritySource,
} from "../harness/core/authority-source.js";
import type { GeneratedValidator } from "../harness/generated/validators/index.js";
import {
  adapterProtocolDefinitionValidators,
  adapterManifestValidator,
  precompiledSchemaKeys,
} from "../harness/generated/validators/index.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { assertPrecompiledAuthoritySchema } from "../harness/precompiled-validators.js";
import type { AdapterFrameKind } from "./pinned-contracts.js";
import {
  MISMATCHED_PARAMETER_FRAMES,
  PINNED_0_1_0_REQUESTS,
  PINNED_0_2_0_MANIFEST,
  PINNED_0_2_0_NOTIFICATIONS,
  PINNED_0_2_0_REQUESTS,
  PINNED_0_2_0_RESULTS,
} from "./pinned-contracts.js";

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
  const protocolSchema = readProtocolSchemaDocument(documents.protocol);
  assertPrecompiledAuthoritySchema(
    protocolSchema,
    precompiledSchemaKeys.adapterProtocol,
    "protocol.schema.json"
  );
  const manifestSchema = readSchemaDocument(
    documents.adapterManifest,
    "adapter-manifest.schema.json"
  );
  assertPrecompiledAuthoritySchema(
    manifestSchema,
    precompiledSchemaKeys.adapterManifest,
    "adapter-manifest.schema.json"
  );
  const manifest = adapterManifestValidator;
  const definition = (name: string): GeneratedValidator => {
    const validate = Object.hasOwn(adapterProtocolDefinitionValidators, name)
      ? adapterProtocolDefinitionValidators[name]
      : undefined;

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

const run = (
  validate: GeneratedValidator,
  value: unknown
): readonly string[] =>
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
