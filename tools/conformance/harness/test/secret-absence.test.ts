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

import { SECRET_VALUE_PATTERNS } from "@tuvren/core/security";

import {
  findSecretLeaks,
  findSecretPatternLeaks,
  hasSecretPatternResidue,
} from "../secret-absence/index.ts";

const SECRET = "tuvren-secretiso-mcp-bearer-3a1c5e7b9d2f4a6c8e0b1d3f5a7c9e1b";
const JWT_SHAPED =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQtYWJzZW5jZS10ZXN0In0.QVzX9k3f7c9a1e2b4d6f8a0c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1e3b";

describe("secret-absence scanner (KRT-BD004)", () => {
  test("reports no leak for a secret-free surface", () => {
    const surface = {
      events: [{ name: "tool", type: "tool.start" }],
      records: [{ message: "hello", role: "user" }],
    };
    expect(findSecretLeaks(surface, [SECRET])).toEqual([]);
  });

  test("detects a raw secret nested in the surface", () => {
    const surface = { records: [{ auth: { token: SECRET } }] };
    const findings = findSecretLeaks(surface, [SECRET]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.variant).toBe("raw");
  });

  test("detects each covered derived leak form", () => {
    // The leading label documents the derived leak form each surface exercises;
    // the scan only needs the surface, so the label is not bound in the loop.
    const cases: [string, unknown][] = [
      ["header-normalized", { v: SECRET.toUpperCase() }],
      ["bearer-prefixed", { authorization: `Bearer ${SECRET}` }],
      ["base64", { v: Buffer.from(SECRET, "utf-8").toString("base64") }],
      ["base64url", { v: Buffer.from(SECRET, "utf-8").toString("base64url") }],
      ["partial-token", { v: `prefix-${SECRET.slice(0, 24)}` }],
    ];
    for (const [, surface] of cases) {
      const findings = findSecretLeaks(surface, [SECRET]);
      expect(findings.length).toBeGreaterThan(0);
    }
  });

  test("detects a URL-encoded secret with special characters", () => {
    const special = "pg:pa ss/word@host";
    const surface = { dsn: encodeURIComponent(special) };
    const findings = findSecretLeaks(surface, [special]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.variant).toBe("url-encoded");
  });

  test("detects a secret embedded in raw Uint8Array bytes", () => {
    const surface = {
      record: new TextEncoder().encode(`prefix${SECRET}suffix`),
    };
    expect(findSecretLeaks(surface, [SECRET]).length).toBeGreaterThan(0);
  });

  test("scans multiple secrets and reports each leak independently", () => {
    const other = "sk-tuvren-secretiso-provider-7f3c9a1e2b4d6f8a";
    const surface = { a: SECRET, b: "clean" };
    const findings = findSecretLeaks(surface, [SECRET, other]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.secret).toBe(SECRET);
  });
});

describe("secret-pattern scanner (KRT-BK004)", () => {
  test("reports no leak for a pattern-free surface", () => {
    const surface = {
      events: [{ name: "tool", type: "tool.start" }],
      records: [{ message: "hello", role: "user" }],
    };
    expect(findSecretPatternLeaks(surface, SECRET_VALUE_PATTERNS)).toEqual([]);
    expect(hasSecretPatternResidue(surface, SECRET_VALUE_PATTERNS)).toBe(false);
  });

  test("detects a JWT-shaped value nested in the surface, structurally, with no configured secret list", () => {
    const surface = { aiSdkBridge: { requestBody: JWT_SHAPED } };
    const findings = findSecretPatternLeaks(surface, SECRET_VALUE_PATTERNS);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.pattern).toBe("jwt");
    expect(hasSecretPatternResidue(surface, SECRET_VALUE_PATTERNS)).toBe(true);
  });

  test("detects a connection-string-shaped value nested in an array", () => {
    // No embedded "user:pass@" credentials here (unlike url-credential-shaped
    // values), so this exercises the connection-string pattern specifically.
    const surface = {
      warnings: ["fine", ["mongodb://db.internal:27017/app"]],
    };
    const findings = findSecretPatternLeaks(surface, SECRET_VALUE_PATTERNS);
    expect(
      findings.some((finding) => finding.pattern === "connection-string")
    ).toBe(true);
  });

  test("detects a signed-URL-shaped response header value embedding a JWT", () => {
    const surface = {
      response: {
        headers: {
          "x-signed-url": `https://cdn.test/asset?token=${JWT_SHAPED}`,
        },
      },
    };
    expect(hasSecretPatternResidue(surface, SECRET_VALUE_PATTERNS)).toBe(true);
  });

  test("does not flag an ordinary short string", () => {
    const surface = { modelId: "gpt-test", provider: "mock" };
    expect(findSecretPatternLeaks(surface, SECRET_VALUE_PATTERNS)).toEqual([]);
  });

  test("finding previews never echo the full raw matched value", () => {
    const surface = { requestBody: JWT_SHAPED };
    const findings = findSecretPatternLeaks(surface, SECRET_VALUE_PATTERNS);
    expect(findings[0]?.preview.length).toBeLessThan(JWT_SHAPED.length);
  });
});

describe("secret scanner traversal and finding order", () => {
  test("scans cyclic objects and arrays without losing raw or encoded leaks", () => {
    const cycle: unknown[] = [];
    const surface = {
      cycle,
      encoded: Buffer.from(SECRET, "utf-8").toString("base64"),
      raw: "second-secret",
    };
    cycle.push(surface, cycle);

    expect(findSecretLeaks(surface, [SECRET, "second-secret", SECRET])).toEqual(
      [
        { secret: SECRET, variant: "base64" },
        { secret: "second-secret", variant: "raw" },
        { secret: SECRET, variant: "base64" },
      ]
    );
  });

  test("keeps pattern traversal order and deduplicates cyclic repeated values", () => {
    const cycle: unknown[] = [];
    cycle.push(
      JWT_SHAPED,
      cycle,
      "mongodb://db.internal:27017/app",
      JWT_SHAPED
    );

    expect(
      findSecretPatternLeaks(cycle, SECRET_VALUE_PATTERNS).map(
        (finding) => finding.pattern
      )
    ).toEqual(["jwt", "connection-string"]);
    expect(hasSecretPatternResidue(cycle, SECRET_VALUE_PATTERNS)).toBe(true);
  });
});
