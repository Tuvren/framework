import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../../../..");
const entries = [
  "typescript/kernel/protocol/src/index.ts",
  "typescript/kernel/runtime/src/index.ts",
  "typescript/kernel/testkit/src/index.ts",
  "typescript/kernel/backends/shared/src/index.ts",
  "typescript/kernel/backends/memory/src/index.ts",
] as const;
const probeRoot = path.join(root, ".cache/portable-entries-probe");
const packageAliases: Record<string, string> = {
  "@tuvren/backend-memory": "typescript/kernel/backends/memory/src/index.ts",
  "@tuvren/backend-shared": "typescript/kernel/backends/shared/src/index.ts",
  "@tuvren/backend-shared/bench":
    "typescript/kernel/backends/shared/src/bench.ts",
  "@tuvren/core": "typescript/core/src/index.ts",
  "@tuvren/kernel-protocol": "typescript/kernel/protocol/src/index.ts",
};
// EPIC-DL M6 (KRT-DL005) deletes this expiring allowance: exactly the six
// legacy backend suite files may still import node:assert/strict.
const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const HOST_SPECIFIER_PATTERN = new RegExp(
  `^(?:node:|bun:|bun$|(?:${builtinModules.map(escapeRegExp).join("|")})$)`,
  "u"
);
const WORKSPACE_ALIAS_PATTERN = /^@tuvren\//u;
const BUNDLED_NODE_SPECIFIER_PATTERN =
  /(?:from\s+["]|require\(["]|import\s+["])node:(?!assert\/strict)/u;
const BUNDLED_BUN_SPECIFIER_PATTERN =
  /(?:from\s+["]|require\(["]|import\s+["])bun[:"]/u;
// cbor-x decodes indefinite-length byte strings with a bare Buffer.concat; this
// third-party allowance is the only free host global tolerated in the bundle.
const EXPIRING_CBOR_BUFFER_SECTION = "cbor-x/decode.js";
const FORBIDDEN_GLOBALS = [
  "process",
  "Buffer",
  "setImmediate",
  "clearImmediate",
  "__dirname",
  "__filename",
  "require",
] as const;
const FORBIDDEN_GLOBAL_PREFIX = "__TUVREN_FORBIDDEN_HOST_GLOBAL_";
const FORBIDDEN_GLOBAL_SENTINEL = new RegExp(
  `${FORBIDDEN_GLOBAL_PREFIX}(\\w+?)__`,
  "gu"
);
const forbiddenGlobalDefines = Object.fromEntries(
  FORBIDDEN_GLOBALS.map((name) => [name, `${FORBIDDEN_GLOBAL_PREFIX}${name}__`])
);

const expiringSuiteAssertFiles = new Set([
  "backend-conformance-suite.ts",
  "backend-invariant-suite-archive.ts",
  "backend-invariant-suite-foundation.ts",
  "backend-invariant-suite-run-state.ts",
  "backend-invariant-suite-turns.ts",
  "backend-recovery-suite.ts",
]);

const checkPortableBundle = async (
  entrypoints: readonly string[]
): Promise<string[]> => {
  // biome-ignore lint/correctness/noUndeclaredVariables: Bun.build is the runtime bundler global under test
  const result = await Bun.build({
    define: forbiddenGlobalDefines,
    entrypoints: [...entrypoints],
    plugins: [
      {
        name: "kernel-portable-entry-resolution",
        setup(build) {
          build.onResolve({ filter: WORKSPACE_ALIAS_PATTERN }, (args) => {
            const aliased = packageAliases[args.path];
            if (aliased === undefined) {
              throw new Error(`unmapped workspace import ${args.path}`);
            }
            return { path: path.join(root, aliased) };
          });
          build.onResolve({ filter: HOST_SPECIFIER_PATTERN }, (args) => {
            const importer = path.basename(args.importer);
            if (
              args.path === "node:assert/strict" &&
              expiringSuiteAssertFiles.has(importer)
            ) {
              return { external: true, path: args.path };
            }
            throw new Error(
              `host-only import ${args.path} in ${args.importer} forbidden in kernel portable bundle`
            );
          });
        },
      },
    ],
    target: "browser",
    throw: false,
  });
  const violations = result.logs.map((log) => `${log.level}: ${log.message}`);
  if (!result.success && violations.length === 0) {
    violations.push("bundle failed without diagnostics");
  }
  const bundledOutputs = await Promise.all(
    result.outputs.map(async (output) => await output.text())
  );
  if (result.success && bundledOutputs.length === 0) {
    violations.push("bundle produced no outputs");
  }
  for (const bundled of bundledOutputs) {
    let section = "";
    for (const line of bundled.split("\n")) {
      if (line.startsWith("// ")) {
        section = line.slice(3);
      }
      for (const match of line.matchAll(FORBIDDEN_GLOBAL_SENTINEL)) {
        if (
          match[1] === "Buffer" &&
          section.endsWith(`/${EXPIRING_CBOR_BUFFER_SECTION}`)
        ) {
          continue;
        }
        violations.push(`free use of host global ${match[1]} in ${section}`);
      }
    }
    if (BUNDLED_NODE_SPECIFIER_PATTERN.test(bundled)) {
      violations.push("bundled node: specifier");
    }
    if (BUNDLED_BUN_SPECIFIER_PATTERN.test(bundled)) {
      violations.push("bundled bun specifier");
    }
  }
  return violations;
};

const forbiddenProbes: Record<string, string> = {
  bareBuiltin:
    'import { randomUUID } from "crypto";\nexport const v = randomUUID;',
  bareBuiltinBuffer:
    'import { Buffer as B } from "buffer";\nexport const v = B;',
  buffer: "export const v = Buffer.from([1]);",
  builtinSubpath:
    'import { readFile } from "fs/promises";\nexport const v = readFile;',
  bunBare: 'import * as bun from "bun";\nexport const v = bun;',
  bunScheme:
    'import { Database } from "bun:sqlite";\nexport const v = Database;',
  clearImmediate: "export const v = clearImmediate;",
  dirname: "export const v = __dirname;",
  filename: "export const v = __filename;",
  nodeScheme:
    'import { readFileSync } from "node:fs";\nexport const v = readFileSync;',
  process: "export const v = process.cwd();",
  processTypeof: "export const v = typeof process;",
  require: 'export const v = require("x");',
  setImmediate: "export const v = setImmediate(() => {});",
};
const permittedProbe = [
  "const holder = { process: 1, Buffer: 2, require: 3, __dirname: 4 };",
  "export const property = holder.process + holder.Buffer + holder.require + holder.__dirname;",
  "// process Buffer setImmediate __filename require(x)",
  'export const text = "process Buffer setImmediate __dirname require(x) from crypto";',
  "export const shadowed = (process: number): number => process + 1;",
].join("\n");

test("kernel portable package entries bundle without node or bun specifiers", async () => {
  expect(
    await checkPortableBundle(entries.map((entry) => `./${entry}`))
  ).toEqual([]);
}, 120_000);

test("portable bundle check rejects every forbidden host form and permits lookalikes", async () => {
  await mkdir(probeRoot, { recursive: true });
  const directory = await mkdtemp(path.join(probeRoot, "run-"));
  try {
    for (const [name, source] of Object.entries({
      ...forbiddenProbes,
      permitted: permittedProbe,
    })) {
      await writeFile(path.join(directory, `${name}.ts`), source);
    }
    for (const name of Object.keys(forbiddenProbes)) {
      const violations = await checkPortableBundle([
        path.join(directory, `${name}.ts`),
      ]);
      expect(violations.length, `${name} must be rejected`).toBeGreaterThan(0);
    }
    expect(
      await checkPortableBundle([path.join(directory, "permitted.ts")])
    ).toEqual([]);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}, 120_000);
