import { expect, test } from "bun:test";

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
