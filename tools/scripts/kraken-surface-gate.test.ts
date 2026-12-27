import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  allowedSurface,
  prohibitedSurface,
  surfaceDiagnostics,
  surfacePackage,
  writeSurface,
} from "./kraken-surface-fixtures.js";

const cleanInventory =
  /kraken-surface-gate: [1-9]\d* public entrypoints clean/u;

const runGate = (cwd: string) =>
  spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "kraken-surface-gate.ts")],
    { cwd, encoding: "utf-8" }
  );

const checkSurface = (source: string, exportsMap?: unknown) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "kraken-surface-"));
  try {
    writeSurface(cwd, source, exportsMap);
    return runGate(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test("the permanent checker scans a nonempty real entrypoint inventory", () => {
  const result = runGate(path.resolve(import.meta.dirname, "../.."));
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(cleanInventory);
});

test("internal bindings, clean aliases, comments and strings are not public Kraken names", () => {
  const result = checkSurface(allowedSurface);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("public entrypoints clean");
});

test("each actual wildcard and forbidden public name has its own actionable location", () => {
  const result = checkSurface(prohibitedSurface);
  expect(result.status, result.stderr).toBe(1);
  for (const expected of surfaceDiagnostics) {
    expect(result.stderr).toContain(expected);
  }
});

for (const { map, problem } of [
  { map: "./dist/index.js", problem: 'no "." subpaths' },
  { map: { import: "./dist/index.js" }, problem: 'no "." subpaths' },
  { map: { ".": null }, problem: 'unsupported exports target for "."' },
  {
    map: { ".": { import: "./dist/missing.js", default: "./dist/index.js" } },
    problem: 'unsupported exports target for "."',
  },
  {
    map: { ".": "./dist/index.js", import: "./dist/other.js" },
    problem: 'unsupported exports subpath "import"',
  },
  {
    map: { ".": "./dist/index.js", "./missing": "./dist/missing.js" },
    problem: 'exports subpath "./missing" but no source entry exists',
  },
]) {
  test(`entrypoint discovery fails on ${JSON.stringify(map)}`, () => {
    const result = checkSurface(allowedSurface, map);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `kraken-surface-gate: ${surfacePackage} (packages/sample)`
    );
    expect(result.stderr).toContain(problem);
  });
}
