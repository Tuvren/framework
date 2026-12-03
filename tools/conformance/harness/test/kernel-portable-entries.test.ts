import { expect, test } from "bun:test";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../../../..");
const entries = [
  "typescript/kernel/protocol/src/index.ts",
  "typescript/kernel/runtime/src/index.ts",
  "typescript/kernel/testkit/src/index.ts",
  "typescript/kernel/backends/shared/src/index.ts",
  "typescript/kernel/backends/memory/src/index.ts",
] as const;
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
const HOST_SPECIFIER_PATTERN = /^(?:node:|bun$)/u;
const WORKSPACE_ALIAS_PATTERN = /^@tuvren\//u;
const BUNDLED_NODE_SPECIFIER_PATTERN =
  /(?:from\s+["]|require\(["]|import\s+["])node:(?!assert\/strict)/u;
const BUNDLED_BUN_SPECIFIER_PATTERN = /from\s+["]bun["]|require\(["]bun["]/u;

const expiringSuiteAssertFiles = new Set([
  "backend-conformance-suite.ts",
  "backend-invariant-suite-archive.ts",
  "backend-invariant-suite-foundation.ts",
  "backend-invariant-suite-run-state.ts",
  "backend-invariant-suite-turns.ts",
  "backend-recovery-suite.ts",
]);

test("kernel portable package entries bundle without node or bun specifiers", async () => {
  // biome-ignore lint/correctness/noUndeclaredVariables: Bun.build is the runtime bundler global under test
  const result = await Bun.build({
    entrypoints: entries.map((entry) => `./${entry}`),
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
  });
  const messages = result.logs.map((log) => `${log.level}: ${log.message}`);
  expect(messages, messages.join("\n")).toEqual([]);
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBeGreaterThan(0);
  const bundledOutputs = await Promise.all(
    result.outputs.map(async (output) => await output.text())
  );
  for (const bundled of bundledOutputs) {
    expect(bundled).not.toMatch(BUNDLED_NODE_SPECIFIER_PATTERN);
    expect(bundled).not.toMatch(BUNDLED_BUN_SPECIFIER_PATTERN);
  }
}, 120_000);
