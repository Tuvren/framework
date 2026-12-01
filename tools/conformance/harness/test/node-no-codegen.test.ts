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

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("portable core validation runs under node --disallow-code-generation-from-strings", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "tuvren-node-codegen-"));
  try {
    const outfile = path.join(directory, "portable-validation.mjs");
    // biome-ignore lint/correctness/noUndeclaredVariables: Bun.build is the runtime bundler global under test
    const build = await Bun.build({
      entrypoints: [path.join(import.meta.dirname, "node-no-codegen-entry.ts")],
      format: "esm",
      minify: false,
      target: "browser",
    });
    expect(build.success).toBe(true);
    writeFileSync(outfile, await build.outputs[0].text());
    const result = spawnSync(
      "node",
      ["--disallow-code-generation-from-strings", outfile],
      { encoding: "utf8" }
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "node no-codegen portable validation passed"
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
