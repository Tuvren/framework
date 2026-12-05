import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { build, spawnSync } from "bun";

const workspace = path.resolve(import.meta.dirname, "../../../..");
const memoryEntry = path.join(
  workspace,
  "typescript/kernel/certification/certify.ts"
);

const runtimeConfig = path.join(
  workspace,
  "typescript/kernel/certification/tsconfig.runtime.json"
);

test.each([
  [
    "Bun",
    ["bun", "--tsconfig-override", runtimeConfig, memoryEntry, "kernel.memory"],
  ],
  [
    "Node without code generation",
    [
      "node",
      "--disallow-code-generation-from-strings",
      memoryEntry,
      "kernel.memory",
    ],
  ],
] as const)(
  "%s certifies kernel.memory through the public entry",
  (_runtime, command) => {
    const result = spawnSync([...command], {
      cwd: workspace,
      stderr: "pipe",
      stdout: "pipe",
      timeout: 90_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain('"profile":"kernel.memory"');
  },
  90_000
);

test("workerd without Node compatibility certifies kernel.memory through the public entry", async () => {
  const cache = path.join(workspace, ".cache");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "backend-testkit-workerd-"));
  try {
    const bundle = await build({
      entrypoints: [path.join(import.meta.dirname, "workerd-memory.ts")],
      format: "esm",
      naming: "worker.mjs",
      outdir: directory,
      target: "browser",
      tsconfig: runtimeConfig,
    });
    expect(bundle.success).toBe(true);
    const configuration = path.join(directory, "workerd.capnp");
    await copyFile(
      path.join(import.meta.dirname, "workerd.capnp"),
      configuration
    );
    const result = spawnSync(
      [
        path.join(workspace, "node_modules/.bin/workerd"),
        "test",
        configuration,
        "certify:memory",
      ],
      { cwd: workspace, stderr: "pipe", stdout: "pipe", timeout: 90_000 }
    );
    expect(
      result.exitCode,
      `${result.stdout.toString()}\n${result.stderr.toString()}`
    ).toBe(0);
    expect(
      `${result.stdout.toString()}\n${result.stderr.toString()}`
    ).toContain('"profile":"kernel.memory"');
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}, 90_000);
