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

const NON_RELATIVE_IMPORT_PATTERN = /^(?!\.\.?\/)/u;
const NODE_SPECIFIER_PATTERN = /(?:require\(|from\s+)["']node:/u;
const BUN_SPECIFIER_PATTERN = /(?:require\(|from\s+)["']bun/u;
const EVAL_CALL_PATTERN = /\beval\s*\(/u;
const NEW_FUNCTION_PATTERN = /new\s+Function\b/u;

test("portable core validation runs under node --disallow-code-generation-from-strings", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "tuvren-node-codegen-"));
  try {
    const outfile = path.join(directory, "portable-validation.mjs");
    // The lane must be genuinely portable, not merely browser-substituted:
    // reject every non-relative import specifier during resolution before
    // Bun's target-specific host substitution can mask a host dependency,
    // then scan the emitted bundle for surviving node:/bun: specifiers.
    // biome-ignore lint/correctness/noUndeclaredVariables: Bun.build is the runtime bundler global under test
    const build = await Bun.build({
      entrypoints: [
        "./tools/conformance/harness/test/node-no-codegen-entry.ts",
      ],
      format: "esm",
      minify: false,
      plugins: [
        {
          name: "strict-node-no-codegen-imports",
          setup(pluginBuild) {
            pluginBuild.onResolve(
              { filter: NON_RELATIVE_IMPORT_PATTERN },
              (args) => {
                throw new Error(
                  `non-relative import ${args.path} forbidden in node no-codegen lane`
                );
              }
            );
          },
        },
      ],
      target: "browser",
    });
    const messages = build.logs.map((log) => `${log.level}: ${log.message}`);
    expect(messages, messages.join("\n")).toEqual([]);
    expect(build.success).toBe(true);
    const bundled = await build.outputs[0].text();
    expect(bundled).not.toMatch(NODE_SPECIFIER_PATTERN);
    expect(bundled).not.toMatch(BUN_SPECIFIER_PATTERN);
    // Standalone Ajv output must be static code: the generated functions
    // compile validation logic ahead of time rather than delegating to
    // runtime eval/new Function code generation.
    expect(bundled).not.toMatch(EVAL_CALL_PATTERN);
    expect(bundled).not.toMatch(NEW_FUNCTION_PATTERN);
    writeFileSync(outfile, bundled);

    // Negative control: prove the node runtime flag is active and sensitive.
    // If `eval` were tolerated, the positive half of this lane could silently
    // pass for validators that secretly depend on runtime code generation.
    const sensitivity = spawnSync(
      "node",
      ["--disallow-code-generation-from-strings", "-e", "eval('1')"],
      { encoding: "utf8" }
    );
    expect(
      sensitivity.status,
      "node --disallow-code-generation-from-strings must reject eval"
    ).not.toBe(0);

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
}, 120_000);
