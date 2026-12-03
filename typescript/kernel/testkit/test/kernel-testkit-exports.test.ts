import { expect, test } from "bun:test";

import { Glob, file as bunFile } from "bun";

import * as testkit from "../src/index.ts";

const RETIRED_REGISTRARS = [
  "registerBackendConformanceSuite",
  "registerBackendInvariantSuite",
  "registerBackendRecoverySuite",
];
const BACKEND_SUITE_REGISTRAR = /^registerBackend.*Suite$/u;

test("the kernel testkit entry exports no backend suite registrars", () => {
  const names = Object.keys(testkit);
  for (const registrar of RETIRED_REGISTRARS) {
    expect(names).not.toContain(registrar);
  }
  expect(names.filter((name) => BACKEND_SUITE_REGISTRAR.test(name))).toEqual(
    []
  );
});

const TESTKIT_ROOT = new URL("../", import.meta.url).pathname;
const ASSERT_SPECIFIER = ["node", "assert"].join(":");
const ASSERT_IMPORT = new RegExp(
  `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s+)["']${ASSERT_SPECIFIER}(?:/strict)?["']`,
  "u"
);

const importsNodeAssert = (source: string): boolean =>
  ASSERT_IMPORT.test(source);

test("the node assert import detector matches every import form", () => {
  const specifier = ["node", "assert/strict"].join(":");
  expect(importsNodeAssert(`import { ok } from "${specifier}";`)).toBe(true);
  expect(importsNodeAssert(`import assert from '${ASSERT_SPECIFIER}'`)).toBe(
    true
  );
  expect(importsNodeAssert(`import "${ASSERT_SPECIFIER}";`)).toBe(true);
  expect(
    importsNodeAssert(`const a = await import("${ASSERT_SPECIFIER}");`)
  ).toBe(true);
  expect(importsNodeAssert(`const a = require("${specifier}");`)).toBe(true);
  expect(importsNodeAssert(`import { ok } from "node:fs";`)).toBe(false);
});

const listFiles = async (directory: string): Promise<string[]> =>
  await Array.fromAsync(
    new Glob("**/*.ts").scan({ absolute: true, cwd: directory })
  );

test("no testkit source or test file imports node assert", async () => {
  const groups = await Promise.all(
    ["src", "test"].map(
      async (directory) => await listFiles(`${TESTKIT_ROOT}${directory}`)
    )
  );
  const files = groups.flat();
  expect(files.length).toBeGreaterThan(0);
  const scanned = await Promise.all(
    files.map(async (path) => ({
      offends: importsNodeAssert(await bunFile(path).text()),
      path,
    }))
  );
  expect(
    scanned.filter(({ offends }) => offends).map(({ path }) => path)
  ).toEqual([]);
});
