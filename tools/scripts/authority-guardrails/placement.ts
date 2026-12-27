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

import { readFile } from "node:fs/promises";
import nodePath from "node:path";

import { adapterManifestValidator } from "../../conformance/harness/generated/validators/index.js";
import { forEachSequential, isRecord, REPO_ROOT } from "./inputs.js";
import type { GuardrailFailure } from "./inputs.js";

const { basename, dirname, relative } = nodePath;

export const IMPLEMENTATION_DIRECTORIES: ReadonlySet<string> = new Set([
  "src",
  "dist",
  "test",
  "bench",
  "smoke",
  "testkit",
  "node_modules",
  "target",
  ".dart_tool",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
]);
const PORTS = new Set([
  "core",
  "extensions",
  "host",
  "interop",
  "kernel",
  "providers",
  "runners",
  "streaming",
  "telemetry",
  "tools",
]);
const CONFORMANCE_PORTS = new Set([...PORTS, "engine"]);
const PROTO_FILE =
  /^spec\/interop\/proto\/(?:[\w-]+\/)*(?:[\w-]+\.proto|README\.md|BUILD(?:\.bazel)?)$/u;
const BAZEL_FILE =
  /^(?:BUILD|WORKSPACE|.*\.(?:bazel|bzl|bazelrc|bazelignore|bazelversion|bazel\.lock))$/u;
const CONTRACT_SOURCE =
  /^(?:typespec\/(?:[\w.-]+\/)*[\w.-]+\.tsp|cddl\/(?:[\w-]+\/)*[\w-]+\.cddl)$/u;
const CONTRACT_METADATA =
  /^(?:typespec\/tspconfig\.yaml|bindings\/(?:typescript|rust|go|python|dart)\.(?:md|tsp)|artifacts\/README\.md)$/u;
const CONTRACT_DOC = /^(?:docs\/(?:[\w-]+\/)*)?[\w-]+\.md$/u;
const GENERATED_SCHEMA = /^artifacts\/json-schema\/(?:[\w-]+\/)*[\w-]+\.json$/u;
const OPENAPI = /^artifacts\/openapi\/(?:[\w-]+\/)*[\w-]+\.openapi\.json$/u;
const SEMCONV = /^spec\/telemetry\/semconv\/[\w-]+\.ya?ml$/u;
const CONFORMANCE_SCHEMA = /^schemas\/(?:[\w-]+\/)*[\w-]+\.schema\.json$/u;
const PLAN = /^plans\/[\w-]+(?:\.[\w-]+)*\.json$/u;
const CONFORMANCE_DATA =
  /^(?:fixtures|scenarios)\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.json$/u;
const DATA_NAME = /^[\w-]+(?:\.bytes)?$/u;
const RESERVED_JSON =
  /^(?:package(?:-lock)?|[tj]sconfig(?:\.[\w-]+)*|project|authority-packet)\.json$/u;
const PORT_METADATA = /^[\w-]+(?:\.[\w-]+)*\.json$/u;
const WEAVER_OUTPUT = /^spec\/telemetry\/artifacts\/[\w-]+\.(?:md|json)$/u;
const PACKET_REFERENCES = [
  "operationCatalog",
  "certificationProfiles",
  "negativeControlManifest",
  "identityRecipes",
];
const PLACEHOLDERS = new Set([
  "tests/fixtures/.gitkeep",
  "tests/scenarios/.gitkeep",
]);
const TEST_CONFIG =
  /^(?:(?:tsconfig[\w.-]*|project|package)\.json|pytest\.ini|(?:bunfig|pyproject)\.toml|analysis_options\.yaml|test\.config\.ya?ml)$/u;
export const SOURCE_FILE = /\.(?:rs|tsx?|go|py|dart)$/u;
const TEST_SOURCE = /\.(?:rs|[cm]?[jt]sx?|go|py|dart|sh)$/u;

const readJson = async (
  path: string,
  failures: GuardrailFailure[]
): Promise<unknown> => {
  const text = await readFile(path, "utf-8");
  try {
    return JSON.parse(text);
  } catch (error) {
    failures.push({
      check: "malformed-json",
      message: `${relative(REPO_ROOT, path)}: ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }
};

const isSchema = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.$schema === "string" &&
  value.$schema.startsWith("https://json-schema.org/");

const isSemconv = async (path: string): Promise<boolean> => {
  const text = await readFile(path, "utf-8");
  try {
    const value: unknown = globalThis.Bun.YAML.parse(text);
    if (!isRecord(value)) {
      return false;
    }
    return basename(path) === "manifest.yaml"
      ? typeof value.file_format === "string" &&
          value.file_format.startsWith("definition_manifest/")
      : Array.isArray(value.groups);
  } catch {
    return false;
  }
};

const isConformanceData = (asset: string, value: unknown): boolean => {
  const name = basename(asset, ".json");
  return (
    CONFORMANCE_DATA.test(asset) &&
    !RESERVED_JSON.test(basename(asset)) &&
    (DATA_NAME.test(name) ||
      (isRecord(value) &&
        (name === value.fixtureSetId || name === value.suiteId))) &&
    (Array.isArray(value) ||
      (isRecord(value) && !adapterManifestValidator(value)))
  );
};

const isConformanceAsset = (
  parts: string[],
  value: unknown,
  declared: boolean
): boolean => {
  const [port, ...tail] = parts;
  if (port === "schemas") {
    return CONFORMANCE_SCHEMA.test(parts.join("/")) && isSchema(value);
  }
  if (!CONFORMANCE_PORTS.has(port)) {
    return false;
  }
  if (tail.length === 1) {
    const [file] = tail;
    return (
      file === "README.md" ||
      file === "authority-packet.json" ||
      (declared &&
        PORT_METADATA.test(file) &&
        !RESERVED_JSON.test(file) &&
        isRecord(value))
    );
  }
  const asset =
    port === "interop" &&
    tail.length > 2 &&
    tail[0] !== "fixtures" &&
    tail[0] !== "schemas" &&
    tail[0] !== "scenarios"
      ? tail.slice(1).join("/")
      : tail.join("/");
  if (asset === "spec/authority-packet.json") {
    return true;
  }
  if (CONFORMANCE_SCHEMA.test(asset)) {
    return isSchema(value);
  }
  if (PLAN.test(asset)) {
    return (
      isRecord(value) &&
      typeof value.planId === "string" &&
      Array.isArray(value.checks)
    );
  }
  return isConformanceData(asset, value);
};

const hasResolvedKeys = (value: unknown, path: string): boolean => {
  let nodes = [value];
  for (const segment of path.split(".")) {
    nodes = nodes.flatMap((node): unknown[] => {
      if (segment === "*") {
        return Array.isArray(node) ? node : [undefined];
      }
      return [isRecord(node) ? node[segment] : undefined];
    });
  }
  return nodes.length > 0 && nodes.every((node) => typeof node === "string");
};

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const packetReferences = (packet: Record<string, unknown>): unknown[] => {
  const metadata = PACKET_REFERENCES.map((key) => packet[key]);
  if (isRecord(packet.undetectedRegisters)) {
    metadata.push(...Object.values(packet.undetectedRegisters));
  }
  for (const source of records(packet.authoritativeSources)) {
    if (source.format === "fixture-set") {
      metadata.push(source.path);
    }
  }
  return metadata;
};

const declaredAssets = (
  documents: ReadonlyMap<string, unknown>
): Set<string> => {
  const paths = new Set<string>();
  for (const [label, packet] of documents) {
    if (!(label.endsWith("/authority-packet.json") && isRecord(packet))) {
      continue;
    }
    for (const path of packetReferences(packet)) {
      if (typeof path === "string" && path.startsWith("spec/conformance/")) {
        paths.add(path);
      }
    }
    const checks = records(packet.verificationPaths);
    for (const { path, generator } of records(packet.generatedArtifacts)) {
      if (
        generator !== "weaver" ||
        typeof path !== "string" ||
        !WEAVER_OUTPUT.test(path)
      ) {
        continue;
      }
      if (
        path.endsWith(".md") ||
        checks.some(
          ({ kind, resolvedArtifact, resolvedKeyPath }) =>
            kind === "vocabulary-check" &&
            resolvedArtifact === path &&
            typeof resolvedKeyPath === "string" &&
            hasResolvedKeys(documents.get(path), resolvedKeyPath)
        )
      ) {
        paths.add(path);
      }
    }
  }
  return paths;
};

const isNeutralAsset = (
  label: string,
  documents: ReadonlyMap<string, unknown>,
  declared: ReadonlySet<string>
): boolean => {
  const value = documents.get(label);
  if (
    label === "spec/conformance/kernel/fixtures/BUILD.bazel" ||
    PROTO_FILE.test(label)
  ) {
    return true;
  }
  const [, port, ...parts] = label.split("/");
  if (port === "conformance") {
    return isConformanceAsset(parts, value, declared.has(label));
  }
  if (!PORTS.has(port)) {
    return false;
  }
  if (parts.length === 1 && parts[0] === "project.json") {
    return (
      isRecord(value) &&
      value.root === dirname(label) &&
      value.$schema === "../../node_modules/nx/schemas/project-schema.json"
    );
  }
  if (WEAVER_OUTPUT.test(label)) {
    return CONTRACT_METADATA.test(parts.join("/")) || declared.has(label);
  }
  if (documents.has(`spec/${port}/${parts[0]}/authority-packet.json`)) {
    parts.shift();
  }
  return isContractAsset(parts.join("/"), value);
};

const isContractAsset = (asset: string, value: unknown): boolean =>
  asset === "authority-packet.json" ||
  CONTRACT_DOC.test(asset) ||
  CONTRACT_SOURCE.test(asset) ||
  CONTRACT_METADATA.test(asset) ||
  (GENERATED_SCHEMA.test(asset) &&
    !RESERVED_JSON.test(basename(asset)) &&
    isSchema(value)) ||
  (OPENAPI.test(asset) && isRecord(value) && typeof value.openapi === "string");

export const checkSpecPlacement = async (
  paths: readonly string[],
  failures: GuardrailFailure[]
): Promise<ReadonlyMap<string, unknown>> => {
  const documents = new Map<string, unknown>();
  await forEachSequential(
    paths.filter((path) => path.endsWith(".json")),
    async (path) => {
      documents.set(relative(REPO_ROOT, path), await readJson(path, failures));
    }
  );
  const declared = declaredAssets(documents);
  await forEachSequential(paths, async (path) => {
    const label = relative(REPO_ROOT, path);
    const accepted = SEMCONV.test(label)
      ? await isSemconv(path)
      : isNeutralAsset(label, documents, declared);
    if (!accepted) {
      failures.push({
        check: "spec-placement",
        message: BAZEL_FILE.test(basename(path))
          ? `${label} is not an ADR-0073 exception; keep Bazel files with their owning targets outside spec/`
          : `${label} is not a governed neutral contract, conformance or interop asset; move implementation files to typescript/<area>/, rust/<area>/, go/<area>/, python/<area>/ or dart/<area>/ and global tooling to tools/`,
      });
    }
  });
  return documents;
};

export const checkTestPlacement = (
  paths: readonly string[]
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];
  for (const path of paths) {
    const label = relative(REPO_ROOT, path);
    if (
      TEST_SOURCE.test(path) ||
      TEST_CONFIG.test(basename(path)) ||
      PLACEHOLDERS.has(label)
    ) {
      continue;
    }
    failures.push({
      check: "root-semantic-fixture",
      message: `${label}: root tests/ accepts only cross-cutting test code, configuration and placeholders; move reusable data to spec/conformance/<port>/scenarios/ or spec/conformance/<port>/fixtures/`,
    });
  }
  return failures;
};
