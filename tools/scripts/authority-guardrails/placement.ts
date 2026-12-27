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
import { isDeepStrictEqual } from "node:util";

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
const PROTO_FILE =
  /^spec\/interop\/proto\/(?:[\w-]+\/)*(?:[\w-]+\.proto|README\.md|BUILD(?:\.bazel)?)$/u;
const BAZEL_FILE =
  /^(?:BUILD|WORKSPACE|.*\.(?:bazel|bzl|bazelrc|bazelignore|bazelversion|bazel\.lock))$/u;
const CONTRACT_SOURCE =
  /^(?:typespec\/(?:[\w-]+\.tsp|tspconfig\.yaml)|cddl\/[\w-]+\.cddl|bindings\/(?:typescript|rust|go|python|dart)\.(?:md|tsp)|artifacts\/README\.md)$/u;
const CONTRACT_DOC = /^[\w-]+\.md$/u;
const GENERATED_SCHEMA = /^artifacts\/json-schema\/[\w-]+\.json$/u;
const OPENAPI = /^artifacts\/openapi\/[\w-]+\.openapi\.json$/u;
const SEMCONV = /^spec\/telemetry\/semconv\/[\w-]+\.ya?ml$/u;
const CONFORMANCE_SCHEMA = /^schemas\/[\w-]+\.schema\.json$/u;
const PLAN = /^plans\/[\w-]+\.json$/u;
const CONFORMANCE_DATA =
  /^(?:fixtures|scenarios)\/(?:[\w-]+\/)*[\w-]+(?:\.bytes)?\.json$/u;
const RESERVED_JSON =
  /^(?:package(?:-lock)?|tsconfig|jsconfig|project|authority-packet)\.json$/u;
const PORT_METADATA = /^spec\/conformance\/[\w-]+\/[\w-]+\.json$/u;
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
  /^(?:(?:[\w-]+\.)?config|tsconfig(?:\.[\w-]+)?|bunfig|pytest|pyproject|analysis_options)\.(?:json|toml|ya?ml)$/u;
const RESERVED_TEST_DIRECTORY = /\/(?:fixtures?|scenarios?)\//iu;
const ROOT_TUVREN_IMPORT = /@tuvren\//u;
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
    const value: unknown = Bun.YAML.parse(text);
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

const isConformanceAsset = (parts: string[], value: unknown): boolean => {
  const [port, ...tail] = parts;
  if (port === "schemas") {
    return CONFORMANCE_SCHEMA.test(parts.join("/")) && isSchema(value);
  }
  if (port !== "engine" && !PORTS.has(port)) {
    return false;
  }
  if (port === "interop" && tail.length > 2) {
    tail.shift();
  }
  const asset = tail.join("/");
  if (asset === "README.md" || asset === "spec/authority-packet.json") {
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
  return (
    CONFORMANCE_DATA.test(asset) &&
    !RESERVED_JSON.test(basename(asset)) &&
    (isRecord(value) || Array.isArray(value))
  );
};

const declaredAssets = (
  documents: ReadonlyMap<string, unknown>
): Set<string> => {
  const paths = new Set<string>();
  for (const [label, packet] of documents) {
    if (!label.endsWith("/authority-packet.json") || !isRecord(packet)) {
      continue;
    }
    for (const key of PACKET_REFERENCES) {
      const path = packet[key];
      if (typeof path === "string") {
        paths.add(path);
      }
    }
    if (isRecord(packet.undetectedRegisters)) {
      for (const path of Object.values(packet.undetectedRegisters)) {
        if (typeof path === "string") {
          paths.add(path);
        }
      }
    }
    for (const entries of [
      packet.authoritativeSources,
      packet.generatedArtifacts,
    ]) {
      if (!Array.isArray(entries)) {
        continue;
      }
      for (const item of entries) {
        if (
          isRecord(item) &&
          typeof item.path === "string" &&
          (item.format === "fixture-set" || item.generator === "weaver")
        ) {
          paths.add(item.path);
        }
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
    if (
      PORT_METADATA.test(label) &&
      PORTS.has(parts[0]) &&
      !RESERVED_JSON.test(basename(label))
    ) {
      return declared.has(label) && isRecord(value);
    }
    return isConformanceAsset(parts, value);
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
  if (WEAVER_OUTPUT.test(label) && declared.has(label)) {
    return (
      label.endsWith(".md") ||
      (isRecord(value) && Array.isArray(value.attributes))
    );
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
  (GENERATED_SCHEMA.test(asset) && isSchema(value)) ||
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

const isFixture = (
  value: Record<string, unknown>,
  documents: ReadonlyMap<string, unknown>
): boolean => {
  for (const [label, document] of documents) {
    if (!label.startsWith("spec/conformance/")) {
      continue;
    }
    if (
      (label.includes("/fixtures/") ||
        label.includes("/scenarios/") ||
        label.includes("/plans/")) &&
      isDeepStrictEqual(value, document)
    ) {
      return true;
    }
    if (
      label.endsWith(".schema.json") &&
      isRecord(document) &&
      Array.isArray(document.required) &&
      document.required.length > 0 &&
      document.required.every(
        (key: unknown) => typeof key === "string" && Object.hasOwn(value, key)
      )
    ) {
      return true;
    }
  }
  return (
    typeof value.fixtureSetId === "string" &&
    typeof value.fixtureVersion === "string" &&
    typeof value.sourceAuthority === "string"
  );
};

const readTestConfig = async (
  path: string,
  failures: GuardrailFailure[]
): Promise<unknown> => {
  if (path.endsWith(".json")) {
    return await readJson(path, failures);
  }
  const text = await readFile(path, "utf-8");
  try {
    return path.endsWith(".toml") ? Bun.TOML.parse(text) : Bun.YAML.parse(text);
  } catch {
    return null;
  }
};

export const checkTestPlacement = async (
  paths: readonly string[],
  documents: ReadonlyMap<string, unknown>
): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];
  await forEachSequential(paths, async (path) => {
    const label = relative(REPO_ROOT, path);
    if (PLACEHOLDERS.has(label)) {
      const contents = await readFile(path, "utf-8");
      if (contents.trim() === "") {
        return;
      }
    }
    if (TEST_SOURCE.test(path)) {
      if (
        !path.endsWith(".d.ts") &&
        ROOT_TUVREN_IMPORT.test(await readFile(path, "utf-8"))
      ) {
        failures.push({
          check: "root-typescript-fixture",
          message: `${label} imports a Tuvren TypeScript package; keep package tests with their implementation and reusable fixtures in spec/conformance/<port>/fixtures/`,
        });
      }
      return;
    }
    const config =
      TEST_CONFIG.test(basename(path)) && !RESERVED_TEST_DIRECTORY.test(label);
    if (config || path.endsWith(".json")) {
      const value = await readTestConfig(path, failures);
      if (
        value === undefined ||
        (config && isRecord(value) && !isFixture(value, documents))
      ) {
        return;
      }
    }
    failures.push({
      check: "root-semantic-fixture",
      message: `${label}: root tests/ accepts only cross-cutting test code, configuration and placeholders; move reusable data to spec/conformance/<port>/scenarios/ or spec/conformance/<port>/fixtures/`,
    });
  });
  return failures;
};
