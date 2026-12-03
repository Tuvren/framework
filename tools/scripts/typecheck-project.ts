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

import { access } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { runCommand } from "./lib/command-runner.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DEFAULT_CONFIG = "tsconfig.typecheck.json";

const readDefaultTypecheckConfigs = async (
  projectRootPath: string
): Promise<string[]> => {
  const defaultConfigPath = path.resolve(
    REPO_ROOT,
    projectRootPath,
    DEFAULT_CONFIG
  );

  try {
    await access(defaultConfigPath);
    return [DEFAULT_CONFIG];
  } catch {
    // Declaration configs in this repo validate package output during build:
    // many of them intentionally resolve dependencies through built dist
    // declarations, so the read-only typecheck lane stays on source configs.
    return ["tsconfig.lib.json"];
  }
};

const runTypeScript = async (
  projectRootPath: string,
  config: string
): Promise<number> => {
  const result = await runCommand(
    [
      process.execPath,
      "check",
      "--no-script",
      "--no-pretty",
      "--threads",
      "2",
      "--project",
      path.resolve(REPO_ROOT, projectRootPath, config),
    ],
    {
      cwd: REPO_ROOT,
    }
  );

  return result.code;
};

const [projectRoot, ...requestedConfigs] = process.argv.slice(2);

if (projectRoot === undefined || projectRoot.length === 0) {
  throw new Error(
    "usage: bun tools/scripts/typecheck-project.ts <project-root> [tsconfig...]"
  );
}

const configs =
  requestedConfigs.length > 0
    ? requestedConfigs
    : await readDefaultTypecheckConfigs(projectRoot);

const runConfigs = async (index: number): Promise<void> => {
  const config = configs[index];
  if (config === undefined) {
    return;
  }

  const code = await runTypeScript(projectRoot, config);
  if (code !== 0) {
    process.exitCode = code;
    return;
  }

  await runConfigs(index + 1);
};

await runConfigs(0);
