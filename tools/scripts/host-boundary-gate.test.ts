import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const gate = "tools/scripts/host-boundary-gate.ts";
const host = "typescript/host/repl/src/probe.ts";
const cleanInventory =
  /passed \([1-9]\d* host source files scanned under typescript\/host/u;
const engines = [
  { dir: "runtime", name: "framework-runtime", pkg: "@tuvren/runtime" },
  {
    dir: "kernel/runtime",
    name: "kernel-runtime",
    pkg: "@tuvren/kernel-runtime",
  },
  {
    dir: "kernel/protocol",
    name: "kernel-contract-protocol",
    pkg: "@tuvren/kernel-protocol",
  },
];

const runGate = (cwd: string) =>
  spawnSync(process.execPath, [gate], { cwd, encoding: "utf-8" });

const withHost = (check: (cwd: string) => void): void => {
  const cwd = mkdtempSync(path.join(tmpdir(), "host-boundary-"));
  try {
    mkdirSync(path.join(cwd, "tools/scripts"), { recursive: true });
    copyFileSync(path.join(root, gate), path.join(cwd, gate));
    symlinkSync(
      path.join(root, "tools/scripts/lib"),
      path.join(cwd, "tools/scripts/lib"),
      "dir"
    );
    symlinkSync(
      path.join(root, "node_modules"),
      path.join(cwd, "node_modules"),
      "dir"
    );
    for (const dir of [
      "host/repl",
      "sdk",
      "core",
      "kernel/grpc-client",
      ...engines.map((engine) => engine.dir),
    ]) {
      const directory = path.join("typescript", dir);
      mkdirSync(path.join(cwd, directory, "src"), { recursive: true });
      for (const file of ["project.json", "package.json", "src/index.ts"]) {
        copyFileSync(
          path.join(root, directory, file),
          path.join(cwd, directory, file)
        );
      }
    }
    const advanced = "typescript/sdk/src/advanced.ts";
    copyFileSync(path.join(root, advanced), path.join(cwd, advanced));
    check(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test("the reference host inventory is nonempty and clean", () => {
  const result = runGate(root);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(cleanInventory);
});

test("engine package, subpath and resolved source all report the same direct project", () => {
  withHost((cwd) => {
    const lines: string[] = [];
    const expected: string[] = [];
    for (const { dir, name, pkg } of engines) {
      for (const specifier of [
        pkg,
        `${pkg}/internal`,
        `../../../${dir}/src/index.ts`,
        `../../../${dir}/src/index.js`,
        `../../../${dir}/src`,
      ]) {
        for (const source of [
          `import "${specifier}";`,
          `import { value } from '${specifier}';`,
          `import type { RuntimeCoreOptions } from "${specifier}";`,
          `export type { RuntimeCoreOptions } from "${specifier}";`,
          `type Options = import("${specifier}").RuntimeCoreOptions;`,
          `type Engine = typeof import(\`${specifier}\`);`,
          `import engine = require("${specifier}");`,
          `void import('${specifier}');`,
          `void import(\`${specifier}\`);`,
          `require("${specifier}");`,
          `(require)((\`${specifier}\` as const));`,
        ]) {
          lines.push(source);
          expected.push(
            `${host}:${lines.length}:${source.indexOf(specifier)} imports forbidden engine specifier "${specifier}" (${pkg}, project ${name}); use @tuvren/sdk or @tuvren/sdk/advanced`
          );
        }
      }
    }
    writeFileSync(path.join(cwd, host), lines.join("\n"));
    const result = runGate(cwd);
    expect(result.status, result.stderr).toBe(1);
    expect(
      result.stderr
        .split("\n")
        .filter((line) => line.includes("[host-import-boundary]"))
    ).toEqual(expected.map((message) => `  [host-import-boundary] ${message}`));
  });
});

test("relative ownership follows project inventory, not the engine's directory spelling", () => {
  withHost((cwd) => {
    const moved = path.join(cwd, "typescript/composition");
    renameSync(path.join(cwd, "typescript/runtime"), moved);
    writeFileSync(
      path.join(moved, "project.json"),
      JSON.stringify({
        name: "framework-runtime",
        root: "typescript/composition",
      })
    );
    const nested = path.join(moved, "runtime");
    mkdirSync(nested);
    writeFileSync(
      path.join(nested, "project.json"),
      JSON.stringify({ name: "local-support" })
    );
    writeFileSync(path.join(nested, "index.ts"), "export const local = true;");
    writeFileSync(
      path.join(cwd, host),
      `import "../../../composition/runtime";\nimport "../../../composition/src/index.js";`
    );
    const result = runGate(cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${host}:2:8 imports forbidden engine specifier "../../../composition/src/index.js" (@tuvren/runtime, project framework-runtime)`
    );
    expect(result.stderr).not.toContain("../../../composition/runtime");
  });
});

test("escaped literals and relative symlinks cannot disguise the engine project", () => {
  withHost((cwd) => {
    symlinkSync(
      path.join(cwd, "typescript/runtime/src/index.ts"),
      path.join(cwd, path.dirname(host), "alias.ts")
    );
    writeFileSync(
      path.join(cwd, host),
      String.raw`void import(
  /* module */ "@tuvren/ru\x6etime"
);
type Engine = import("./alias.js").RuntimeCoreOptions;`
    );
    const result = runGate(cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${host}:2:16 imports forbidden engine specifier "@tuvren/runtime" (@tuvren/runtime, project framework-runtime)`
    );
    expect(result.stderr).toContain(
      `${host}:4:22 imports forbidden engine specifier "./alias.js" (@tuvren/runtime, project framework-runtime)`
    );
  });
});

test("curated re-exports, local names, allowed leaves and demo text are not engine dependencies", () => {
  withHost((cwd) => {
    writeFileSync(
      path.join(cwd, path.dirname(host), "runtime.ts"),
      "export interface RuntimeCoreOptions {}"
    );
    writeFileSync(
      path.join(cwd, host),
      `
      import "@tuvren/core";
      import "@tuvren/sdk";
      import type { RuntimeCoreOptions as Options } from "@tuvren/sdk/advanced";
      type ViaSdk = import("@tuvren/sdk/advanced").RuntimeCoreOptions;
      type ViaSource = import("../../../sdk/src/advanced.js").RuntimeCoreOptions;
      import "@tuvren/kernel-grpc-client";
      import "@tuvren/runtime-example";
      import "../../../kernel/grpc-client/src/index.js";
      import "./runtime.js";
      interface RuntimeCoreOptions {}
      // import "@tuvren/kernel-runtime";
      const demo = 'type T = import("@tuvren/runtime").RuntimeCoreOptions';
      const other = "@tuvren/kernel-protocol";
    `
    );
    const result = runGate(cwd);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("host import boundary gate passed");
  });
});
