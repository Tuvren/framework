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

import { readFileSync } from "node:fs";

declare const __REPL_RUNTIME_VERSION__: string;

const readBuildMetadata = (): string => {
  const manifest: unknown = JSON.parse(
    readFileSync(
      new URL("../../../../runtime/package.json", import.meta.url),
      "utf-8"
    )
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("name" in manifest) ||
    manifest.name !== "@tuvren/runtime" ||
    !("version" in manifest) ||
    typeof manifest.version !== "string" ||
    !manifest.version
  ) {
    throw new Error("Invalid runtime build metadata");
  }
  return `${manifest.name}@${manifest.version}`;
};

// tsup stamps the same value that unbundled workspace entrypoints read.
export const REPL_RUNTIME_VERSION =
  typeof __REPL_RUNTIME_VERSION__ === "string"
    ? __REPL_RUNTIME_VERSION__
    : readBuildMetadata();
