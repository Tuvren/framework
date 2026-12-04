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

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

import { createCanonicalKernelTestSchema } from "@tuvren/backend-testkit";

describe("@tuvren/backend-testkit package exports", () => {
  test("exposes portable certification and the Node driver through package self resolution", () => {
    execFileSync("node", [
      "--input-type=module",
      "--eval",
      [
        'import assert from "node:assert/strict";',
        'import { certify, createBackendCertification } from "@tuvren/backend-testkit";',
        'import { createNodeProcessBoundary, serveNodeBackendCertification } from "@tuvren/backend-testkit/node";',
        'for (const entry of [certify, createBackendCertification, createNodeProcessBoundary, serveNodeBackendCertification]) { assert.equal(typeof entry, "function"); }',
      ].join("\n"),
    ]);
  });

  test("exposes kernel conformance helpers", () => {
    expect(createCanonicalKernelTestSchema().schemaId).toBe("schema_main");
    expect(createCanonicalKernelTestSchema().paths).toHaveLength(2);
  });
});
