import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";

import { isInside } from "../../../../tools/scripts/backend-testkit-consumer-smoke.js";

const fixture = new URL("../smoke/packed-consumer/", import.meta.url);
const publicEntries = new Set([
  "@tuvren/backend-testkit",
  "@tuvren/backend-testkit/node",
  "@tuvren/core",
  "@tuvren/kernel-protocol",
  "@tuvren/kernel-runtime",
]);
const staticImports = /\b(?:from|import)\s+["'](?<name>[^"']+)["']/gu;
const dynamicImports = /\b(?:import|require)\s*\(/u;

test("the packed fixture imports only public package entries, Node built-ins, and its own modules", async () => {
  const files = await readdir(fixture);
  await Promise.all(
    files.map(async (file) => {
      const source = await Bun.file(new URL(file, fixture)).text();
      expect(source, file).not.toMatch(dynamicImports);
      for (const [, name] of source.matchAll(staticImports)) {
        expect(name, file).toBeDefined();
        if (name !== undefined) {
          expect(
            name.startsWith("node:") ||
              publicEntries.has(name) ||
              files.some((local) => name === `./${local}`),
            `${file} imports ${name}`
          ).toBe(true);
        }
      }
    })
  );
});

test("scratch containment compares directory boundaries", () => {
  expect(isInside("/checkout", "/checkout")).toBe(true);
  expect(isInside("/checkout", "/checkout/nested/project")).toBe(true);
  expect(isInside("/checkout", "/checkout-sibling")).toBe(false);
  expect(isInside("/checkout", "/cache/project")).toBe(false);
});

test("the backend author guide covers the profile authority and published API", async () => {
  const [guide, profiles, readme, example] = await Promise.all([
    Bun.file(
      new URL(
        "../../../../docs/guides/add-a-kernel-backend.md",
        import.meta.url
      )
    ).text(),
    Bun.file(
      new URL(
        "../../../../spec/conformance/kernel/profiles.json",
        import.meta.url
      )
    ).text(),
    Bun.file(new URL("../README.md", import.meta.url)).text(),
    Bun.file(new URL("../smoke/readme-example.ts", import.meta.url)).text(),
  ]);
  const profileIds = [
    ...profiles.matchAll(/"profileId": "(?<name>[^"]+)"/gu),
  ].map(([, id]) => id);
  expect(profileIds.length).toBeGreaterThan(0);
  for (const id of profileIds) {
    expect(guide).toContain(`\`${id}\``);
  }
  for (const name of [
    "@tuvren/backend-testkit",
    "provision()",
    "open(storage, options)",
    "close(instance)",
    "release(storage)",
    "not_applicable",
    "invariantRejections",
    "negativeControlRunId",
    "undetectedClaims",
    "referenceMemory",
    "processBoundary",
    "implementationProvenance",
    "before-commit",
    "after-commit-before-ack",
    "replay",
  ]) {
    expect(guide).toContain(name);
  }
  const retired =
    /registerBackend(?:Conformance|Invariant|Recovery)Suite|FAULT_INJECTION_CONTROL/u;
  expect(guide).not.toMatch(retired);
  expect(readme).not.toMatch(retired);
  expect(readme).toContain(`\`\`\`ts\n${example}\`\`\``);
});
