import { describe, expect, test } from "bun:test";
import type { SpawnSyncReturns } from "node:child_process";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ScriptTarget } from "typescript/ast";
import { API, formatDiagnostics } from "typescript/async";

import {
  readWorkspaceTestCoverage,
  resolveTestProjects,
  trackedToolingSuites,
  workspaceTestCoverageProblems,
} from "./validate-workspace-test-coverage.js";
import {
  BUILT_ADAPTER_ACCEPTANCE_TESTS,
  DEFAULT_VERIFICATION_PHASES,
  ORIGINAL_BP_TOOLING_ACCEPTANCE_TESTS,
  TOOLING_ACCEPTANCE_STEP,
  TOOLING_ACCEPTANCE_TESTS,
} from "./verify.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GAP_PLAN_SCRIPT = "tools/scripts/epic-af-conformance-gap-plan.ts";
const GAP_PLAN_SCRIPT_PATH = path.join(REPO_ROOT, GAP_PLAN_SCRIPT);
const BIOME_BIN = path.join(REPO_ROOT, "node_modules/@biomejs/biome/bin/biome");
const OXLINT_BIN = path.join(REPO_ROOT, "node_modules/oxlint/bin/oxlint");
const OXFMT_BIN = path.join(REPO_ROOT, "node_modules/oxfmt/bin/oxfmt");
const OXLINT_CONFIG = path.join(REPO_ROOT, "oxlint.config.ts");
const OXFMT_CONFIG = path.join(REPO_ROOT, "oxfmt.config.ts");
const TSGOLINT_BIN = path.join(
  REPO_ROOT,
  "node_modules/oxlint-tsgolint/bin/tsgolint.js"
);

// ADR-0070 / KRT-BP001. The exact resolved versions installed by M3. The pins
// are asserted so an unpinned range or an unexpected bump fails the contract.
const OXLINT_PIN = "1.96.0";
const OXFMT_PIN = "0.81.0";
const OXLINT_TSGOLINT_PIN = "7.0.2009";
const ULTRACITE_PIN = "8.3.2";
const ULTRACITE_BIOME_ALIAS = "npm:ultracite@7.4.2";

// The repository-only additions KRT-BP001 layers on top of the shipped presets.
const CONSTITUTION_IGNORE = ".constitution/**";
const FORMATTER_EXCLUDED_TYPES = [
  "**/*.md",
  "**/*.mdx",
  "**/*.yaml",
  "**/*.yml",
  "**/*.toml",
];

// TS1354: "'readonly' type modifier is only permitted on array and tuple
// literal types." The measured declaration used `readonly Array<...>`, which
// oxfmt refuses to format. The TypeScript compiler reports it as a semantic
// grammar diagnostic, not as a parse or syntactic diagnostic.
const READONLY_ARRAY_GRAMMAR_ERROR = 1354;

interface GrammarDiagnostic {
  code: number;
  column: number;
  line: number;
  message: string;
}

interface OxlintConfigLike {
  extends?: unknown[];
  ignorePatterns?: string[];
  [key: string]: unknown;
}

interface OxfmtConfigLike {
  ignorePatterns?: string[];
  [key: string]: unknown;
}

interface OxlintJsonDiagnostic {
  code?: string;
  message?: string;
}

interface OxlintJsonReport {
  diagnostics?: OxlintJsonDiagnostic[];
  number_of_files?: number;
  rules?: Record<string, unknown>;
  [key: string]: unknown;
}

async function readonlyArrayGrammarDiagnostics(): Promise<GrammarDiagnostic[]> {
  await using api = new API();
  await using snapshot = await api.createSnapshot({
    createPrograms: [
      {
        compilerOptions: {
          noLib: true,
          skipLibCheck: true,
          target: ScriptTarget.ESNext,
        },
        rootFiles: [GAP_PLAN_SCRIPT_PATH],
      },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  return (await program.getSemanticDiagnostics())
    .filter((diagnostic) => diagnostic.code === READONLY_ARRAY_GRAMMAR_ERROR)
    .map((diagnostic) => {
      const position = diagnostic.startPosition;

      return {
        code: diagnostic.code,
        line: (position?.line ?? -1) + 1,
        column: (position?.character ?? -1) + 1,
        message: formatDiagnostics([diagnostic], api).trim(),
      };
    });
}

function runBun(args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

function printConfig(args: string[]): Record<string, unknown> {
  const result = runBun([OXLINT_BIN, ...args, "--print-config"]);
  expect(result.status, result.stderr).toBe(0);
  return parseJson<Record<string, unknown>>(result.stdout);
}

function collectConstitutionDigests(directory: string): Map<string, string> {
  const digests = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.isFile()) {
        digests.set(
          path.relative(REPO_ROOT, full),
          createHash("sha256").update(readFileSync(full)).digest("hex")
        );
      }
    }
  };
  walk(directory);
  return digests;
}

function sortedEntries(digests: Map<string, string>): [string, string][] {
  return [...digests.entries()].sort(([left], [right]) => {
    if (left < right) {
      return -1;
    }
    if (left > right) {
      return 1;
    }
    return 0;
  });
}

function parseBunLock(text: string): unknown {
  const bun = (
    globalThis as {
      Bun?: { JSONC?: { parse: (value: string) => unknown } };
    }
  ).Bun;
  if (!bun?.JSONC) {
    throw new Error("Bun.JSONC is unavailable in this runtime");
  }
  return bun.JSONC.parse(text);
}

describe("oxc toolchain pins", () => {
  test("manifest pins the OXC binaries and latest ultracite exactly", () => {
    const manifest = parseJson<{ devDependencies?: Record<string, string> }>(
      readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
    );

    expect(manifest.devDependencies?.oxlint).toBe(OXLINT_PIN);
    expect(manifest.devDependencies?.oxfmt).toBe(OXFMT_PIN);
    expect(manifest.devDependencies?.["oxlint-tsgolint"]).toBe(
      OXLINT_TSGOLINT_PIN
    );
    expect(manifest.devDependencies?.ultracite).toBe(ULTRACITE_PIN);
  });

  test("manifest keeps the retained Biome preset behind its alias", () => {
    const manifest = parseJson<{ devDependencies?: Record<string, string> }>(
      readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
    );

    expect(manifest.devDependencies?.["ultracite-biome"]).toBe(
      ULTRACITE_BIOME_ALIAS
    );
  });

  test("lockfile resolves every pin without moving the Biome alias", () => {
    const lock = parseBunLock(
      readFileSync(path.join(REPO_ROOT, "bun.lock"), "utf8")
    ) as {
      workspaces?: Record<string, { devDependencies?: Record<string, string> }>;
    };
    const workspaceDependencies = lock.workspaces?.[""]?.devDependencies ?? {};

    expect(workspaceDependencies.oxlint).toBe(OXLINT_PIN);
    expect(workspaceDependencies.oxfmt).toBe(OXFMT_PIN);
    expect(workspaceDependencies["oxlint-tsgolint"]).toBe(OXLINT_TSGOLINT_PIN);
    expect(workspaceDependencies.ultracite).toBe(ULTRACITE_PIN);
    expect(workspaceDependencies["ultracite-biome"]).toBe(
      ULTRACITE_BIOME_ALIAS
    );
  });

  test("the type-aware backend resolved to the pinned version", () => {
    const backendManifest = parseJson<{ version?: string }>(
      readFileSync(
        path.join(REPO_ROOT, "node_modules/oxlint-tsgolint/package.json"),
        "utf8"
      )
    );

    expect(backendManifest.version).toBe(OXLINT_TSGOLINT_PIN);
    expect(existsSync(TSGOLINT_BIN)).toBe(true);
  });
});

describe("oxc configuration contract", () => {
  test("oxlint config forwards the shipped preset verbatim with declared ignores", async () => {
    const core = (await import("ultracite/oxlint/core")).default as
      | OxlintConfigLike
      | undefined;
    const config = (
      (await import(pathToFileURL(OXLINT_CONFIG).href)) as {
        default: OxlintConfigLike;
      }
    ).default;

    expect(core).toBeDefined();
    // The preset is inherited verbatim: every key it ships is present at the
    // root with an identical value, and the only local change is the
    // repository-only `.constitution/**` ignore addition.
    expect(Object.keys(config).sort()).toEqual(Object.keys(core ?? {}).sort());
    for (const key of Object.keys(core ?? {})) {
      if (key === "ignorePatterns") {
        continue;
      }
      expect(config[key], key).toEqual(core?.[key]);
    }
    expect(config.ignorePatterns).toEqual([
      ...(core?.ignorePatterns ?? []),
      CONSTITUTION_IGNORE,
    ]);
  });

  test("oxfmt config spreads the shipped preset and excludes Markdown, YAML and TOML", async () => {
    const preset = (await import("ultracite/oxfmt")).default as
      | OxfmtConfigLike
      | undefined;
    const config = (
      (await import(pathToFileURL(OXFMT_CONFIG).href)) as {
        default: OxfmtConfigLike;
      }
    ).default;

    expect(preset).toBeDefined();
    expect(Object.keys(config).sort()).toEqual(
      Object.keys(preset ?? {}).sort()
    );
    for (const key of Object.keys(preset ?? {})) {
      if (key === "ignorePatterns") {
        continue;
      }
      expect(config[key], key).toEqual(preset?.[key]);
    }

    const expectedIgnores = [
      ...(preset?.ignorePatterns ?? []),
      CONSTITUTION_IGNORE,
      ...FORMATTER_EXCLUDED_TYPES,
    ];
    expect(config.ignorePatterns).toEqual(expectedIgnores);
    for (const pattern of [CONSTITUTION_IGNORE, ...FORMATTER_EXCLUDED_TYPES]) {
      expect(config.ignorePatterns, pattern).toContain(pattern);
    }
  });

  test("the entire effective oxlint config matches the shipped preset", async () => {
    const core = (await import("ultracite/oxlint/core")).default as unknown;
    const scratch = mkdtempSync(path.join(tmpdir(), "oxc-print-config-"));
    try {
      const coreConfigPath = path.join(scratch, "core.json");
      writeFileSync(coreConfigPath, JSON.stringify(core));

      const ours = printConfig([]);
      const reference = printConfig(["-c", coreConfigPath]);

      // Every effective policy field must be inherited verbatim: full rule
      // tuples (severity and options), env, plugins, settings, categories,
      // globals and the preset's own overrides. Only the deliberately added
      // ignore patterns may differ from a direct load of the preset.
      const policyKeys = [
        ...new Set([...Object.keys(reference), ...Object.keys(ours)]),
      ]
        .filter((key) => key !== "ignorePatterns")
        .sort();
      for (const key of policyKeys) {
        expect(ours[key], `effective ${key}`).toEqual(reference[key]);
      }

      expect(ours.ignorePatterns).toEqual([
        ...((reference.ignorePatterns as string[] | undefined) ?? []),
        CONSTITUTION_IGNORE,
      ]);
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  test("the formatter excludes Markdown, YAML, TOML and .constitution", () => {
    const excluded = [
      "README.md",
      "devenv.yaml",
      "Cargo.toml",
      ".constitution/tech-spec/stack.yaml",
    ];
    for (const relative of excluded) {
      const result = runBun([
        OXFMT_BIN,
        "-c",
        OXFMT_CONFIG,
        "--check",
        relative,
      ]);
      expect(result.status, `${relative}: ${result.stdout}`).toBe(2);
    }

    const included = ["oxlint.config.ts", "package.json"];
    for (const relative of included) {
      const result = runBun([
        OXFMT_BIN,
        "-c",
        OXFMT_CONFIG,
        "--check",
        relative,
      ]);
      expect(result.status, relative).not.toBe(2);
    }
  });

  test("oxlint inspects the gap-plan source without grammar failure", () => {
    const result = runBun([OXLINT_BIN, "--format=json", GAP_PLAN_SCRIPT]);
    const report = parseJson<OxlintJsonReport>(result.stdout);

    expect(report.number_of_files).toBe(1);
    for (const diagnostic of report.diagnostics ?? []) {
      // A parse/grammar failure carries no rule code; every reported diagnostic
      // here must be a rule diagnostic instead.
      expect(diagnostic.code, JSON.stringify(diagnostic)).toBeTruthy();
    }
  });

  test("neither OXC binary writes under .constitution", () => {
    const constitutionRoot = path.join(REPO_ROOT, ".constitution");
    const before = collectConstitutionDigests(constitutionRoot);
    expect(before.size).toBeGreaterThan(0);

    runBun([OXFMT_BIN, "-c", OXFMT_CONFIG, "--check", "."]);
    runBun([OXLINT_BIN, "--silent", "--no-error-on-unmatched-pattern", "."]);

    const after = collectConstitutionDigests(constitutionRoot);
    expect(sortedEntries(after)).toEqual(sortedEntries(before));
  });
});

describe("native read-only formatter check", () => {
  test("the declared format:check script is the native read-only Oxfmt check", () => {
    const manifest = parseJson<{ scripts?: Record<string, string> }>(
      readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
    );
    // ADR-0070: check and verify/CI call this single declared command; a
    // second formatter or a writing command would be a policy regression.
    expect(manifest.scripts?.["format:check"]).toBe(
      "bunx --bun oxfmt --check ."
    );
  });

  test("malformed TypeScript and JSON fail the check without being rewritten", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "oxfmt-check-"));
    try {
      const badTypeScript = path.join(directory, "bad.ts");
      const badJson = path.join(directory, "bad.json");
      const typeScriptSource =
        "const   value={a:1,b:2}\nexport default value\n";
      const jsonSource = '{ "a":1,   "b":2 }\n';
      writeFileSync(badTypeScript, typeScriptSource);
      writeFileSync(badJson, jsonSource);

      const fixtureConfig = path.join(directory, "oxfmt.config.mjs");
      const fixtureIgnore = path.join(directory, "empty.ignore");
      writeFileSync(
        fixtureConfig,
        `import config from ${JSON.stringify(pathToFileURL(OXFMT_CONFIG).href)};
export default { ...config, ignorePatterns: config.ignorePatterns.filter(pattern => pattern !== "**/.cache") };
`
      );
      writeFileSync(fixtureIgnore, "");

      // Preserve repository formatting options while allowing ignored TMPDIR fixtures.
      const result = runBun([
        OXFMT_BIN,
        "-c",
        fixtureConfig,
        "--ignore-path",
        fixtureIgnore,
        "--check",
        badTypeScript,
        badJson,
      ]);

      expect(result.status, result.stdout).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(
        "Format issues found"
      );
      // `--check` is read-only: the malformed bytes are untouched.
      expect(readFileSync(badTypeScript, "utf8")).toBe(typeScriptSource);
      expect(readFileSync(badJson, "utf8")).toBe(jsonSource);

      const goodTypeScript = path.join(directory, "good.ts");
      writeFileSync(goodTypeScript, "export const good = 1;\n");
      const good = runBun([
        OXFMT_BIN,
        "-c",
        fixtureConfig,
        "--ignore-path",
        fixtureIgnore,
        "--check",
        goodTypeScript,
      ]);
      expect(good.status, good.stdout).toBe(0);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});

describe("oxc preparation grammar contract", () => {
  test("the gap-plan script has no readonly-array grammar error", async () => {
    expect(await readonlyArrayGrammarDiagnostics()).toEqual([]);
  });

  test("the gap-plan freshness check succeeds", () => {
    const result = spawnSync(
      process.execPath,
      ["run", "docs:af-gap-plan:check"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );

    expect(result.status, result.stderr).toBe(0);
  });

  test("retained Biome inspects the gap-plan script without grammar failure", () => {
    const result = spawnSync(
      process.execPath,
      [BIOME_BIN, "lint", GAP_PLAN_SCRIPT, "--reporter=json", "--colors=off"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );

    const report = parseJson<{ diagnostics?: unknown[] }>(result.stdout);
    expect(result.status, result.stderr).toBe(0);
    expect(report.diagnostics ?? []).toEqual([]);
  });
});

describe("durable tooling acceptance lane", () => {
  // Round-1 finding 4: preserve the exact nine original and round-1 BP suites.
  // Follow-up suites extend the durable command through a separate registry,
  // so future additions cannot make this baseline assertion vacuous.
  const ORIGINAL_BP_TOOLING_SUITES = [
    "tools/scripts/biome-alias.test.ts",
    "tools/scripts/lib/biome-inventory.test.ts",
    "tools/scripts/lib/biome-lint-partition.test.ts",
    "tools/scripts/lib/biome-oxc-discovery.test.ts",
    "tools/scripts/biome-lint.test.ts",
    "tools/scripts/generator-oxfmt.test.ts",
    "tools/scripts/oxc-preparation.test.ts",
    "tools/scripts/oxc-project-discovery.test.ts",
    "tools/scripts/typecheck-source-aliases.test.ts",
  ];

  test("the original BP acceptance baseline remains exactly nine suites", () => {
    expect(ORIGINAL_BP_TOOLING_ACCEPTANCE_TESTS).toEqual(
      ORIGINAL_BP_TOOLING_SUITES
    );
    expect(ORIGINAL_BP_TOOLING_ACCEPTANCE_TESTS).toHaveLength(9);
  });

  test("the exported acceptance command runs every registered suite", () => {
    const [runtime, subcommand, ...suites] = TOOLING_ACCEPTANCE_STEP.command;
    expect(runtime).toBe("bun");
    expect(subcommand).toBe("test");
    expect(suites).toEqual([...TOOLING_ACCEPTANCE_TESTS]);
    for (const relative of TOOLING_ACCEPTANCE_TESTS) {
      expect(existsSync(path.join(REPO_ROOT, relative)), relative).toBe(true);
    }
  });

  test("the default plan runs the six follow-ups once after their producers", () => {
    const { phases } = readWorkspaceTestCoverage();
    const phaseOf = (argument: string): number => {
      const matches = phases.filter((phase) =>
        phase.steps.some((step) => step.command.includes(argument))
      );
      expect(matches, argument).toHaveLength(1);
      const [phase] = matches;
      if (phase === undefined) {
        throw new Error(`missing ${argument}`);
      }
      expect(phase.concurrency).toBe(1);
      return phases.indexOf(phase);
    };
    const generated = phaseOf("codegen");
    for (const file of [
      "tools/scripts/lib/nx-command-callers.test.ts",
      "tools/scripts/lib/nx-command-options.test.ts",
      "tools/scripts/lib/api-freeze-model.test.ts",
      "tools/scripts/lib/regenerate-command-argv.test.ts",
      "tools/conformance/harness/test/secret-absence.test.ts",
    ]) {
      expect(phaseOf(file)).toBeGreaterThan(generated);
    }
    const rust = phaseOf("kernel-rust-certification:conformance");
    expect(phases[rust]?.steps.map((step) => step.command)).toContainEqual([
      "bun",
      "run",
      "nx",
      "run",
      "kernel-rust-certification:conformance",
      "--skipNxCache",
    ]);
    const project: unknown = JSON.parse(
      readFileSync("rust/kernel-certification/project.json", "utf-8")
    );
    const command =
      "cargo build -p tuvren-kernel-rust-certification -p tuvren-kernel-rust-conformance-adapter";
    const dependsOn: unknown = expect.arrayContaining(["build"]);
    expect(project).toMatchObject({
      targets: {
        build: { options: { command } },
        conformance: { dependsOn },
      },
    });
    expect(
      phaseOf("tools/conformance/meta-conformance/rust-memory.test.ts")
    ).toBeGreaterThan(rust);
  });

  test("the Git inventory includes immediate and nested Bun suites, not untracked files", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "tools-inventory-"));
    try {
      const files = [
        "tools/unregistered.test.ts",
        "tools/nested/example.spec.ts",
        "tools/a_test.js",
        "tools/b_spec.jsx",
        "tools/c.TEST.tsx",
        "tools/d.spec.mts",
        "tools/e_test.cts",
        "tools/f.spec.mjs",
        "tools/nested/line\nbreak_spec.cjs",
      ];
      mkdirSync(path.join(cwd, "tools/nested"), { recursive: true });
      for (const file of [
        ...files,
        "tools/helper.ts",
        "tools/suite.test.ts.bak",
        "other.test.ts",
      ]) {
        writeFileSync(path.join(cwd, file), "");
      }
      execFileSync("git", ["init", "--quiet"], { cwd });
      execFileSync("git", ["add", "."], { cwd });
      writeFileSync(path.join(cwd, "tools/untracked.test.ts"), "");
      const tracked = trackedToolingSuites(cwd);
      expect(tracked).toEqual(new Set(files));
      const input = readWorkspaceTestCoverage();
      const problems = workspaceTestCoverageProblems({
        ...input,
        tracked: new Set([...input.tracked, ...tracked]),
      });
      for (const file of files) {
        expect(problems).toContain(
          `${file} — missing default test route; register it in tools/scripts/verify.ts`
        );
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("reconciles tracked files and actual default commands in both directions", () => {
    const input = readWorkspaceTestCoverage();
    expect(workspaceTestCoverageProblems(input)).toEqual([]);
    const missing = "tools/scripts/unregistered.test.ts";
    const stale = "tools/scripts/stale.test.ts";
    const duplicate = "tools/conformance/certification/control-link.test.ts";
    const phases = input.phases.map((phase) => ({
      ...phase,
      steps: phase.steps.map((step) =>
        step.id === TOOLING_ACCEPTANCE_STEP.id
          ? { ...step, command: [...step.command, stale, duplicate] }
          : step
      ),
    }));
    expect(
      workspaceTestCoverageProblems({
        ...input,
        phases,
        tracked: new Set([...input.tracked, missing]),
      })
    ).toEqual([
      `${stale} — stale registration in ${TOOLING_ACCEPTANCE_STEP.id}: bun test`,
      `${duplicate} has duplicate default routes: ${TOOLING_ACCEPTANCE_STEP.id}: bun test and static import from tools/conformance/meta-conformance/claim-coverage.test.ts`,
      `${missing} — missing default test route; register it in tools/scripts/verify.ts`,
    ]);
  });

  test("Cargo cannot cover a secondary Bun suite in either direction", () => {
    const input = readWorkspaceTestCoverage();
    const file = "tools/conformance/meta-conformance/rust-memory.test.ts";
    const projects = input.projects.map((project) => {
      if (project.name !== "kernel-rust-certification") {
        return project;
      }
      const target = project.project.targets?.test;
      const command = target?.options?.command;
      if (typeof command !== "string") {
        throw new TypeError("missing mixed Rust test command");
      }
      const testTarget = {
        ...target,
        options: { ...target?.options, command: command.split(" && ")[0] },
        configurations: { optional: { command } },
      };
      return { ...project, project: { targets: { test: testTarget } } };
    });
    expect(workspaceTestCoverageProblems({ ...input, projects })).toContain(
      `kernel-rust-certification:test missing secondary bun test command for ${file}`
    );
    const phases = input.phases.map((phase) => ({
      ...phase,
      steps: phase.steps.map((step) => ({
        ...step,
        command: step.command.filter((arg) => arg !== file),
      })),
    }));
    expect(
      workspaceTestCoverageProblems({ ...input, phases }).join("\n")
    ).toContain(
      `kernel-rust-certification:test — missing default route for ${file} from bun test`
    );
  });

  test("Nx routes require complete, unfiltered default commands", () => {
    const input = readWorkspaceTestCoverage();
    const kit = "kernel-testkit";
    const rust = "kernel-rust-certification";
    const kernel = "kernel-rust-kernel";
    const mutate = (
      name: string,
      options: Record<string, unknown>,
      optional = false
    ): string => {
      const projects = input.projects.map((project) => {
        if (project.name !== name) {
          return project;
        }
        const target = project.project.targets?.test;
        const testTarget = {
          ...target,
          options: { ...target?.options, ...options },
          ...(optional
            ? { configurations: { optional: target?.options ?? {} } }
            : {}),
        };
        return { ...project, project: { targets: { test: testTarget } } };
      });
      return workspaceTestCoverageProblems({ ...input, projects }).join("\n");
    };
    const commands = input.projects.find((project) => project.name === kit)
      ?.project.targets?.test?.options?.commands;
    const mixed = input.projects.find((project) => project.name === rust)
      ?.project.targets?.test?.options?.command;
    if (
      !Array.isArray(commands) ||
      typeof commands[1] !== "string" ||
      typeof mixed !== "string"
    ) {
      throw new TypeError("missing testkit or mixed Rust command");
    }
    const bun: string = commands[1];
    for (const command of [
      `true # && ${bun}`,
      `exit 0 && ${bun}`,
      `false || ${bun}`,
      `echo '${bun}'`,
      `${bun} -t claims`,
      `${bun} --only`,
      `${bun} --filter.test.ts`,
      `${bun} || true`,
      `${bun}\nexit 0`,
    ]) {
      const problems = mutate(kit, { commands: [commands[0], command] });
      expect(problems).toContain(
        `${kit}:test unsupported default command: ${command}`
      );
      expect(problems).toContain(
        "testkit-undetected-claims.test.ts — missing default test route"
      );
    }
    expect(mutate(kit, { commands: [bun, "exit 0"] })).toContain(
      "testkit-undetected-claims.test.ts — missing default test route"
    );
    for (const key of ["test-name-pattern", "args", "readyWhen", "unknown"]) {
      expect(mutate(kit, { [key]: "claims" })).toContain(
        `${kit}:test unsupported Nx options: ${key}`
      );
    }
    for (const command of [
      mixed.replace(" && ", " # && "),
      `${mixed} --only`,
      "cargo test --no-run",
    ]) {
      expect(mutate(rust, { command })).toContain(
        `${rust}:test unsupported default command: ${command}`
      );
    }
    expect(mutate(kernel, { command: "echo skipped" }, true)).toContain(
      `${kernel}:test unsupported default command: echo skipped`
    );
  });

  test("Nx defaults cannot filter a credited testkit route", async () => {
    const input = readWorkspaceTestCoverage();
    const options = { "test-name-pattern": "claims" };
    const projects = await resolveTestProjects({
      targetDefaults: { test: { options } },
    });
    const problems = workspaceTestCoverageProblems({ ...input, projects });
    expect(problems).toContain(
      "kernel-testkit:test unsupported Nx options: test-name-pattern"
    );
    expect(problems.join("\n")).toContain(
      "testkit-undetected-claims.test.ts — missing default test route"
    );
  });

  test("the plan rejects flags even when they look like suite paths", () => {
    const input = readWorkspaceTestCoverage();
    const phases = input.phases.map((phase) => ({
      ...phase,
      steps: phase.steps.map((step) => {
        if (step.id === TOOLING_ACCEPTANCE_STEP.id) {
          return { ...step, command: [...step.command, "--only.test.ts"] };
        }
        if (
          step.command.includes("run-many") &&
          step.command.includes("test")
        ) {
          return {
            ...step,
            command: [...step.command, "--test-name-pattern=claims"],
          };
        }
        return step;
      }),
    }));
    const problems = workspaceTestCoverageProblems({ ...input, phases }).join(
      "\n"
    );
    expect(problems).toContain(
      `${TOOLING_ACCEPTANCE_STEP.id}: unsupported bun test command:`
    );
    expect(problems).toContain(
      "oxc-preparation.test.ts — missing default test route"
    );
    expect(problems).toContain("unsupported Nx test command:");
    expect(problems).toContain(
      "testkit-undetected-claims.test.ts — missing default test route"
    );
  });

  test("indirect routes require an active testkit command and runtime import", () => {
    const input = readWorkspaceTestCoverage();
    const phases = input.phases.map((phase) => ({
      ...phase,
      steps: phase.steps.map((step) => ({
        ...step,
        command: step.command.map((arg) => arg.replace("kernel-testkit,", "")),
      })),
    }));
    const problems = workspaceTestCoverageProblems({
      ...input,
      phases,
      claimCoverage:
        'if (false) import("../certification/control-link.test.ts");',
    }).join("\n");
    expect(problems).toContain(
      "kernel-testkit:test missing default bun test command for tools/conformance/certification/testkit-undetected-claims.test.ts"
    );
    expect(problems).toContain(
      "control-link.test.ts requires a static import from routed tools/conformance/meta-conformance/claim-coverage.test.ts"
    );
    for (const claimCoverage of [
      'import * as controls from "../certification/control-link.test.ts"; export type Controls = typeof controls;',
      'import type { Controls } from "../certification/control-link.test.ts";',
      '// import "../certification/control-link.test.ts";',
    ]) {
      expect(
        workspaceTestCoverageProblems({ ...input, claimCoverage }).join("\n")
      ).toContain("control-link.test.ts requires a static import from routed");
    }
  });

  test("CI requires the complete blocking install, test and startup sequence", () => {
    const input = readWorkspaceTestCoverage();
    const suite = "bun test tools/scripts/changeset-check.test.ts";
    const stripped = input.workflow.replace("run: |", "run: |-");
    expect(stripped).not.toBe(input.workflow);
    expect(
      workspaceTestCoverageProblems({ ...input, workflow: stripped })
    ).toEqual([]);
    for (const replacement of [
      `# ${suite}`,
      `if false; then\n              ${suite}\n            fi`,
      `exit 0\n            ${suite}`,
      `${suite} --only`,
      `${suite} || true`,
      `${suite}\n            ${suite}`,
    ]) {
      const workflow = input.workflow.replace(suite, replacement);
      expect(() =>
        workspaceTestCoverageProblems({ ...input, workflow })
      ).toThrow("unsupported command at step 2");
    }
    for (const operation of [
      "bun install --frozen-lockfile",
      "bun run services:up",
      'bun tools/scripts/verify-ci.ts "$VERIFY_GROUP"',
    ]) {
      const workflow = input.workflow.replace(
        `            ${operation}\n`,
        "            true\n"
      );
      expect(() =>
        workspaceTestCoverageProblems({ ...input, workflow })
      ).toThrow("unsupported command at step");
    }
    const workflow = input.workflow.replace(
      "run: |",
      "shell: 'true {0}'\n        run: |"
    );
    expect(() => workspaceTestCoverageProblems({ ...input, workflow })).toThrow(
      "unsupported shell"
    );
  });

  test("CI rejects a late changeset diagnosis and non-SHA bases", () => {
    const input = readWorkspaceTestCoverage();
    const late = input.workflow.replace(
      "bun test tools/scripts/changeset-check.test.ts",
      "bun run services:up"
    );
    expect(() =>
      workspaceTestCoverageProblems({ ...input, workflow: late })
    ).toThrow("PR changeset:check must run before services:up");
    const branch = input.workflow.replace(
      "github.event.pull_request.base.sha",
      "github.event.pull_request.base.ref"
    );
    expect(() =>
      workspaceTestCoverageProblems({ ...input, workflow: branch })
    ).toThrow("exact pull-request base SHA");
  });

  test("real-adapter acceptance suites run after the targeted builds", () => {
    const phase = DEFAULT_VERIFICATION_PHASES.find(
      (item) => item.id === "transition-line builds, tests, and conformance"
    );
    const build =
      phase?.steps.findIndex(
        (step) => step.id === "transition-line targeted builds"
      ) ?? -1;
    const acceptance =
      phase?.steps.findIndex(
        (step) => step.id === "built-adapter tooling acceptance suites"
      ) ?? -1;
    expect(build).toBeGreaterThanOrEqual(0);
    expect(acceptance).toBeGreaterThan(build);
    expect(phase?.steps[acceptance]?.command).toEqual([
      "bun",
      "test",
      ...BUILT_ADAPTER_ACCEPTANCE_TESTS,
    ]);
    expect(
      BUILT_ADAPTER_ACCEPTANCE_TESTS.every(
        (file) => !TOOLING_ACCEPTANCE_TESTS.includes(file)
      )
    ).toBe(true);
  });
});
