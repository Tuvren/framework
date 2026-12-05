import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const wrappers = [
  {
    command: [
      "bun",
      "--tsconfig-override",
      "typescript/kernel/certification/tsconfig.runtime.json",
      "typescript/kernel/certification/certify.ts",
    ],
    adapter: "typescript/kernel/conformance-adapter/adapter.json",
    wrong: "typescript/kernel/conformance-adapter/adapter-sqlite.json",
  },
  {
    command: ["node", "typescript/kernel/certification/certify-sqlite.ts"],
    adapter: "typescript/kernel/conformance-adapter/adapter-sqlite.json",
    wrong: "typescript/kernel/conformance-adapter/adapter-postgres.json",
  },
  {
    command: ["node", "typescript/kernel/certification/certify-postgres.ts"],
    adapter: "typescript/kernel/conformance-adapter/adapter-postgres.json",
    wrong: "typescript/kernel/conformance-adapter/adapter-sqlite.json",
  },
];

for (const { command, adapter, wrong } of wrappers) {
  test(`${command.at(-1)} verifies its adapter and rejects another substrate`, () => {
    const [executable, ...args] = command;
    if (executable === undefined) {
      throw new Error("missing executable");
    }
    const valid = spawnSync(
      executable,
      [...args, "--adapter", adapter, "--check-adapter"],
      { encoding: "utf-8", timeout: 30_000 }
    );
    expect(valid.status, valid.stderr).toBe(0);
    expect(valid.stdout).toContain(`public-backend-adapter: ${adapter}`);
    const invalid = spawnSync(
      executable,
      [...args, "--adapter", wrong, "--check-adapter"],
      { encoding: "utf-8", timeout: 30_000 }
    );
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain(
      "adapter manifest does not match substrate"
    );
  });
}

test("a wrapper rejects a profile mismatch before a normal certification run", async () => {
  const cache = path.join(process.cwd(), ".cache", "adapter-identity-test");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "probe-"));
  try {
    const source: unknown = JSON.parse(
      await readFile(
        "typescript/kernel/conformance-adapter/adapter.json",
        "utf-8"
      )
    );
    if (
      typeof source !== "object" ||
      source === null ||
      !("profiles" in source) ||
      !Array.isArray(source.profiles)
    ) {
      throw new Error("invalid test manifest");
    }
    source.profiles.pop();
    const manifest = path.join(directory, "adapter.json");
    await writeFile(manifest, JSON.stringify(source));
    const result = spawnSync(
      "bun",
      [
        "--tsconfig-override",
        "typescript/kernel/certification/tsconfig.runtime.json",
        "typescript/kernel/certification/certify.ts",
        "--adapter",
        manifest,
      ],
      { encoding: "utf-8", timeout: 30_000 }
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "adapter manifest does not match substrate"
    );
    expect(result.stdout).not.toContain('"profile"');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
