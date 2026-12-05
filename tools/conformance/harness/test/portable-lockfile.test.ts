import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { JSONC } from "bun";

import { normalizePortableLockfile } from "../authority-inventory.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

test("workspace version bumps preserve the portable lock digest input while resolution changes do not", async () => {
  const text = await readFile("bun.lock", "utf-8");
  const lock: unknown = JSONC.parse(text);
  if (!(
    isRecord(lock) &&
    isRecord(lock.workspaces) &&
    isRecord(lock.packages)
  )) {
    throw new Error("invalid lockfile");
  }
  const baseline = normalizePortableLockfile(text);
  for (const workspace of Object.values(lock.workspaces)) {
    if (isRecord(workspace) && "version" in workspace) {
      workspace.version = "99.0.0";
    }
  }
  expect(normalizePortableLockfile(JSON.stringify(lock))).toEqual(baseline);
  Object.assign(lock.packages, {
    "test-resolution-change": ["test-resolution-change@1.0.0"],
  });
  expect(normalizePortableLockfile(JSON.stringify(lock))).not.toEqual(baseline);
});
