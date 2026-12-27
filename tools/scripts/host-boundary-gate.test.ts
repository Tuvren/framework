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
    for (const file of [
      "tsconfig.base.json",
      "typescript/host/repl/tsconfig.lib.json",
      "typescript/host/repl/tsconfig.typecheck.json",
      "typescript/sdk/src/advanced.ts",
    ]) {
      copyFileSync(path.join(root, file), path.join(cwd, file));
    }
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
          `declare module "${specifier}" {}`,
          `import.meta.require("${specifier}");`,
          `import.meta["require"]("${specifier}");`,
          `await import(require.resolve("${specifier}"));`,
          `await import(import.meta.resolve(\`${specifier}\`));`,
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

test("the host's inherited and overridden paths identify the direct module, not re-exported types", () => {
  withHost((cwd) => {
    const project = path.join(cwd, "typescript/host/repl");
    writeFileSync(
      path.join(project, "tsconfig.lib.json"),
      JSON.stringify({
        extends: "../../../tsconfig.base.json",
        compilerOptions: {
          paths: {
            "@engine/*": ["../../runtime/src/*"],
            "@composition/options": ["../../sdk/src/advanced.ts"],
          },
        },
      })
    );
    const nested = path.join(project, "src/curated");
    mkdirSync(nested);
    writeFileSync(
      path.join(nested, "tsconfig.json"),
      JSON.stringify({
        extends: "../../tsconfig.typecheck.json",
        compilerOptions: {
          paths: {
            "@engine/index": ["../../../../sdk/src/advanced.ts"],
            "@composition/options": ["../../../../runtime/src/index.ts"],
          },
        },
        include: ["probe.ts"],
      })
    );
    const probe = [
      'type Options = import("@engine/index").RuntimeCoreOptions;',
      'type Public = import("@composition/options").RuntimeCoreOptions;',
      'require.resolve("@engine/index");',
      'import.meta.resolve("@composition/options");',
    ].join("\n");
    writeFileSync(path.join(nested, "probe.ts"), probe);
    writeFileSync(path.join(cwd, host), probe);
    const result = runGate(cwd);
    expect(result.status, result.stderr).toBe(1);
    for (const location of ["1:23", "3:17"]) {
      expect(result.stderr).toContain(
        `${host}:${location} imports forbidden engine specifier "@engine/index" (@tuvren/runtime, project framework-runtime)`
      );
    }
    for (const location of ["2:22", "4:21"]) {
      expect(result.stderr).toContain(
        `curated/probe.ts:${location} imports forbidden engine specifier "@composition/options" (@tuvren/runtime, project framework-runtime)`
      );
    }
    expect(result.stderr.match(/\[host-import-boundary\]/gu)).toHaveLength(4);
  });
});

test("relative, absolute, mapped and exported output imports keep their owners before and after builds", () => {
  withHost((cwd) => {
    const project = path.join(cwd, "typescript/host/repl");
    writeFileSync(
      path.join(project, "tsconfig.lib.json"),
      JSON.stringify({
        extends: "../../../tsconfig.base.json",
        compilerOptions: {
          paths: {
            "@output/*": ["../../runtime/dist/*"],
            "@output/advanced": ["../../sdk/dist/advanced.js"],
          },
        },
      })
    );
    const packages = path.join(project, "node_modules/@tuvren");
    mkdirSync(packages, { recursive: true });
    for (const name of ["runtime", "sdk"]) {
      const directory = path.join(cwd, "typescript", name);
      symlinkSync(directory, path.join(packages, name), "dir");
      symlinkSync(directory, path.join(packages, `${name}-alias`), "dir");
    }
    const runtime = path.join(cwd, "typescript/runtime/dist/index.js");
    const sdk = path.join(cwd, "typescript/sdk/dist/advanced.js");
    const forbidden = [
      "../../../runtime/dist/index.js",
      "../../../sdk/../runtime/dist/index.js",
      runtime,
      "@output/index.js",
      "@tuvren/runtime",
      "@tuvren/runtime-alias",
    ];
    const allowed = [
      "../../../sdk/dist/advanced.js",
      "../../../runtime/../sdk/dist/advanced.js",
      sdk,
      "@output/advanced",
      "@tuvren/sdk/advanced",
      "@tuvren/sdk-alias/advanced",
    ];
    const lines = [...forbidden, ...allowed].map(
      (specifier) => `await import(import.meta.resolve("${specifier}"));`
    );
    writeFileSync(path.join(cwd, host), lines.join("\n"));
    const expected = forbidden.map(
      (specifier, index) =>
        `  [host-import-boundary] ${host}:${index + 1}:34 imports forbidden engine specifier "${specifier}" (@tuvren/runtime, project framework-runtime); use @tuvren/sdk or @tuvren/sdk/advanced`
    );
    for (const built of [[], [runtime], [sdk], [runtime, sdk]]) {
      for (const file of [runtime, sdk]) {
        const directory = path.dirname(file);
        if (built.includes(file)) {
          mkdirSync(directory, { recursive: true });
          writeFileSync(file, "export {};");
        } else {
          rmSync(directory, { recursive: true, force: true });
        }
      }
      const result = runGate(cwd);
      expect(result.status, result.stderr).toBe(1);
      expect(
        result.stderr
          .split("\n")
          .filter((line) => line.includes("[host-import-boundary]")),
        `built: ${built.join(", ")}`
      ).toEqual(expected);
    }
  });
});

test("compiler reference directives resolve relative paths and type roots, not lookalike comments", () => {
  withHost((cwd) => {
    const project = path.join(cwd, "typescript/host/repl");
    writeFileSync(
      path.join(project, "tsconfig.typecheck.json"),
      JSON.stringify({
        extends: "./tsconfig.lib.json",
        compilerOptions: { typeRoots: ["./types"] },
      })
    );
    mkdirSync(path.join(project, "types"));
    for (const [name, target] of [
      ["engine", "runtime"],
      ["public", "sdk"],
    ]) {
      writeFileSync(
        path.join(cwd, "typescript", target, "src/index.d.ts"),
        "export {};"
      );
      symlinkSync(
        path.join(cwd, "typescript", target, "src"),
        path.join(project, "types", name),
        "dir"
      );
    }
    writeFileSync(
      path.join(cwd, host),
      `/// <reference path="../../../runtime/src/index.ts" />
/// <reference path="../../../sdk/src/advanced.ts" />
/// <reference types="engine" />
/// <reference types="public" />
// <reference path="../../../kernel/runtime/src/index.ts" />
export {};
/// <reference path="../../../kernel/protocol/src/index.ts" />`
    );
    const result = runGate(cwd);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      `${host}:1:21 imports forbidden engine specifier "../../../runtime/src/index.ts" (@tuvren/runtime, project framework-runtime)`
    );
    expect(result.stderr).toContain(
      `${host}:3:22 imports forbidden engine specifier "engine" (@tuvren/runtime, project framework-runtime)`
    );
    expect(result.stderr.match(/\[host-import-boundary\]/gu)).toHaveLength(2);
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
      `import "../../../composition/runtime";
import "../../../composition/src/index.js";
require("../../../composition/runtime/dist/index.js");
require("../../../composition/dist/index.js");`
    );
    const result = runGate(cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${host}:2:8 imports forbidden engine specifier "../../../composition/src/index.js" (@tuvren/runtime, project framework-runtime)`
    );
    expect(result.stderr).toContain(
      `${host}:4:9 imports forbidden engine specifier "../../../composition/dist/index.js" (@tuvren/runtime, project framework-runtime)`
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
      declare module "@tuvren/sdk/advanced" {}
      import.meta.require("../../../sdk/src/advanced.ts");
      import.meta["require"]("@tuvren/sdk");
      await import(require.resolve("@tuvren/sdk/advanced"));
      await import(import.meta.resolve(\`@tuvren/sdk\`));
      helper.require("@tuvren/runtime");
      helper.resolve("@tuvren/runtime");
      const name = "@tuvren/runtime";
      await import(name);
      import.meta.require(\`\${name}\`);
      require.resolve(name);
      import.meta.resolve("@tuvren/" + "runtime");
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
