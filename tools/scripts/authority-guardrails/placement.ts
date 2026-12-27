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

import { forEachSequential, isRecord, REPO_ROOT } from "./inputs.js";
import type { GuardrailFailure } from "./inputs.js";

const { basename, relative } = nodePath;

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
const IMPLEMENTATION_MANIFESTS = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "go.work",
  "go.work.sum",
  "pyproject.toml",
  "uv.lock",
  "requirements.txt",
  "pubspec.yaml",
  "pubspec.lock",
]);
const TYPESCRIPT_CONFIG = /^tsconfig.*\.json$/u;
const IMPLEMENTATION_FILE =
  /\.(?:[cm]?[jt]sx?|tsbuildinfo|rs|go|py[ico]?|dart|wasm|node|rlib|rmeta|so|dylib|dll|exe|o)$/u;
const BAZEL_FILE =
  /^(?:BUILD|WORKSPACE|.*\.(?:bazel|bzl|bazelrc|bazelignore|bazelversion|bazel\.lock))$/u;
const PROTO_BUILD = /^spec\/interop\/proto\/(?:[^/]+\/)*BUILD(?:\.bazel)?$/u;
const SCENARIO_PATH = /(?:^|[./_-])(?:fixtures?|scenarios?)(?:[./_-]|$)/iu;
const ROOT_TUVREN_IMPORT = /@tuvren\//u;
export const SOURCE_FILE = /\.(?:rs|tsx?|go|py|dart)$/u;

export const checkSpecPlacement = (
  paths: readonly string[]
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];
  for (const path of paths) {
    const name = basename(path);
    const label = relative(REPO_ROOT, path);
    if (BAZEL_FILE.test(name)) {
      if (
        label !== "spec/conformance/kernel/fixtures/BUILD.bazel" &&
        !PROTO_BUILD.test(label)
      ) {
        failures.push({
          check: "spec-placement",
          message: `${label} is not an ADR-0073 exception; keep Bazel files with their owning targets outside spec/`,
        });
      }
    } else if (
      IMPLEMENTATION_DIRECTORIES.has(name) ||
      IMPLEMENTATION_MANIFESTS.has(name) ||
      TYPESCRIPT_CONFIG.test(name) ||
      IMPLEMENTATION_FILE.test(name)
    ) {
      failures.push({
        check: "spec-placement",
        message: `${label} is language-specific; move it to the consuming implementation under typescript/<area>/, rust/<area>/, go/<area>/, python/<area>/ or dart/<area>/`,
      });
    }
  }
  return failures;
};

const hasScenarioData = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(hasScenarioData);
  }
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.operation === "string" ||
    typeof value.scenarioId === "string" ||
    typeof value.checkId === "string" ||
    Object.hasOwn(value, "scenarios") ||
    (Object.hasOwn(value, "input") && Object.hasOwn(value, "expected")) ||
    Object.values(value).some(hasScenarioData)
  );
};

export const checkTestPlacement = async (
  paths: readonly string[]
): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];
  await forEachSequential(paths, async (path) => {
    const label = relative(REPO_ROOT, path);
    if (path.endsWith(".json")) {
      if (
        SCENARIO_PATH.test(label) ||
        hasScenarioData(JSON.parse(await readFile(path, "utf-8")))
      ) {
        failures.push({
          check: "root-semantic-fixture",
          message: `${label} owns reusable scenario data; move it to spec/conformance/<port>/scenarios/ or spec/conformance/<port>/fixtures/`,
        });
      }
    } else if (
      SOURCE_FILE.test(path) &&
      !path.endsWith(".d.ts") &&
      ROOT_TUVREN_IMPORT.test(await readFile(path, "utf-8"))
    ) {
      failures.push({
        check: "root-typescript-fixture",
        message: `${label} imports a Tuvren TypeScript package; keep package tests with their implementation and reusable fixtures in spec/conformance/<port>/fixtures/`,
      });
    }
  });
  return failures;
};
