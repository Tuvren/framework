/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { filterAffected } from "nx/src/project-graph/affected/affected-project-graph.js";
import { calculateFileChanges } from "nx/src/project-graph/file-utils.js";
import { createProjectGraphAsync } from "nx/src/project-graph/project-graph.js";
import { createTaskGraph } from "nx/src/tasks-runner/create-task-graph.js";

import { certificationRegistryValidators } from "../conformance/harness/generated/validators/index.js";
import { createCheckPhases } from "./check.js";
import { createCodegenPhases } from "./codegen.js";
import { runCommand } from "./lib/command-runner.js";
import {
  createGeneratedPrerequisitePhase,
  GENERATED_PREREQUISITE_PROJECT,
  prependGeneratedPrerequisitePhase,
} from "./lib/generated-prerequisites.js";
import { createKernelVerificationPhases } from "./verify-kernel.js";
import {
  createVerificationPhases,
  MACHINE_AUTHORITY_GUARDRAILS_STEP,
  runVerificationPhases,
} from "./verify.js";
import type { VerificationPhase, VerificationStep } from "./verify.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const scratchDirectories: string[] = [];

const createScratchDirectory = (): string => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "generated-prerequisites-test-")
  );
  scratchDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of scratchDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const SCRIPT = "tools/scripts/unimported.ts";
const HARNESS = "tools/conformance/harness/consumer.ts";
const IMPORTED = "typescript/core/src/index.ts";
const TOOLS_CONFIG = "tools/tsconfig.json";
const DIRECT_COMMAND = ["bun", "run", "typecheck:tools"];

const createToolsFixture = (fault?: string): string => {
  const root = createScratchDirectory();
  for (const directory of [
    "tools/scripts/lib",
    "tools/conformance/harness",
    "typescript/core/src",
  ]) {
    mkdirSync(path.join(root, directory), { recursive: true });
  }
  symlinkSync(
    path.join(REPO_ROOT, "node_modules"),
    path.join(root, "node_modules"),
    "dir"
  );
  for (const file of [
    "package.json",
    "tsconfig.base.json",
    TOOLS_CONFIG,
    "tools/scripts/typecheck-project.ts",
    "tools/scripts/lib/command-runner.ts",
  ]) {
    copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
  writeFileSync(path.join(root, SCRIPT), "export const count: number = 1;\n");
  writeFileSync(path.join(root, IMPORTED), "export const value = 1;\n");
  writeFileSync(
    path.join(root, HARNESS),
    'import { value } from "@tuvren/core";\nexport const count: number = value;\n'
  );
  if (fault === TOOLS_CONFIG) {
    rmSync(path.join(root, TOOLS_CONFIG));
  } else if (fault !== undefined) {
    writeFileSync(
      path.join(root, fault),
      'export const value: number = "broken";\n'
    );
  }
  return root;
};

test("check and verify reject Bun runtime and declaration drift", async () => {
  const root = createToolsFixture();
  const script = "tools/scripts/lib/bun-toolchain.ts";
  copyFileSync(path.join(REPO_ROOT, script), path.join(root, script));
  const command = [process.execPath, script];
  for (const phases of [
    await createCheckPhases({
      base: "master",
      changedFiles: ["package.json"],
      root,
    }),
    createVerificationPhases(),
  ]) {
    expect(
      phases.flatMap((phase) => phase.steps.map((step) => step.command))
    ).toContainEqual(command);
  }
  const options = { captureOutput: true, cwd: root };
  expect((await runCommand(command, options)).code).toBe(0);
  writeFileSync(path.join(root, "bun"), "#!/bin/sh\necho 0.0.0\n", {
    mode: 0o755,
  });
  const pathDrift = await runCommand(command, {
    ...options,
    env: { PATH: `${root}${path.delimiter}${process.env.PATH}` },
  });
  expect(pathDrift.code).toBe(1);
  expect(pathDrift.stderr).toContain("Bun on PATH is 0.0.0, expected");

  const update = await runCommand(
    ["bun", "pm", "pkg", "set", "devDependencies.@types/bun=0.0.0"],
    options
  );
  expect(update.code, update.stderr).toBe(0);
  const drift = await runCommand(command, options);
  expect(drift.code).toBe(1);
  expect(drift.stderr).toContain("@types/bun is 0.0.0, expected");
});

const toolsCommands = (phases: readonly VerificationPhase[]) =>
  phases
    .flatMap((phase) => phase.steps)
    .filter((step) => step.command.includes("typecheck:tools"))
    .map((step) => step.command);

describe("source-only tools typecheck", () => {
  for (const route of ["direct", "check", "verify"]) {
    for (const fault of [SCRIPT, HARNESS, TOOLS_CONFIG, undefined]) {
      test(`${route}: ${fault ?? "clean without declarations"}`, async () => {
        const root = createToolsFixture(fault);
        let commands: readonly (readonly string[])[] = [DIRECT_COMMAND];
        if (route === "check") {
          commands = toolsCommands(
            await createCheckPhases({
              base: "master",
              changedFiles: [fault ?? "tsconfig.base.json"],
              root,
            })
          );
        } else if (route === "verify") {
          commands = toolsCommands(createVerificationPhases());
        }
        expect(commands).toEqual([DIRECT_COMMAND]);
        const [command] = commands;
        const result = await runCommand(command, {
          captureOutput: true,
          cwd: root,
        });
        const output = result.stdout + result.stderr;
        if (fault === undefined) {
          expect(result.code, output).toBe(0);
          expect(existsSync(path.join(root, "typescript/core/dist"))).toBe(
            false
          );
          return;
        }
        expect(result.code, output).toBe(1);
        expect(output).toContain(
          fault === TOOLS_CONFIG
            ? "error TS5058"
            : `${fault}(1,14): error TS2322`
        );
        expect(output).toContain(fault);
      });
    }
  }

  test("check follows imported sources, not unrelated edits; verify is unconditional", async () => {
    const root = createToolsFixture(IMPORTED);
    const check = async (file: string) =>
      toolsCommands(
        await createCheckPhases({
          base: "master",
          changedFiles: [file],
          root,
        })
      );
    writeFileSync(path.join(root, "README.md"), "Documentation\n");
    writeFileSync(path.join(root, "other.ts"), "export {};\n");
    expect(await check("README.md")).toEqual([]);
    expect(await check("other.ts")).toEqual([]);
    expect(toolsCommands(createVerificationPhases())).toEqual([DIRECT_COMMAND]);
    const commands = await check(IMPORTED);
    expect(commands).toEqual([DIRECT_COMMAND]);
    const result = await runCommand(commands[0], {
      captureOutput: true,
      cwd: root,
    });
    const output = result.stdout + result.stderr;
    expect(result.code, output).toBe(1);
    expect(output).toContain(`${IMPORTED}(1,14): error TS2322`);
    rmSync(path.join(root, IMPORTED));
    expect(await check(IMPORTED)).toEqual([DIRECT_COMMAND]);
  });

  test("check surfaces a missing inherited config", async () => {
    const root = createToolsFixture();
    rmSync(path.join(root, "tsconfig.base.json"));
    const phases = await createCheckPhases({
      base: "master",
      changedFiles: ["tsconfig.base.json"],
      root,
    });
    const commands = toolsCommands(phases);
    expect(commands).toEqual([DIRECT_COMMAND]);
    const result = await runCommand(commands[0], {
      captureOutput: true,
      cwd: root,
    });
    const output = result.stdout + result.stderr;
    expect(result.code, output).toBe(1);
    expect(output).toContain("error TS5083");
    expect(output).toContain("tsconfig.base.json");
  });

  for (const fault of [SCRIPT, HARNESS]) {
    test(`focused harness probe: ${fault}`, async () => {
      const root = createToolsFixture(fault);
      const harness = "conformance/harness";
      const suite = `${harness}/test/kernel-integrity.test.ts`;
      mkdirSync(path.join(root, "probe", harness, "test"), { recursive: true });
      copyFileSync(
        path.join(REPO_ROOT, "tools", suite),
        path.join(root, "probe", suite)
      );
      symlinkSync(path.join(REPO_ROOT, "spec"), path.join(root, "spec"), "dir");
      for (const dependency of [
        "assertion-engine",
        "kernel-integrity.ts",
        "test/portable-core-closure.ts",
      ]) {
        symlinkSync(
          path.join(REPO_ROOT, "tools", harness, dependency),
          path.join(root, "probe", harness, dependency)
        );
      }
      const result = await runCommand(
        [
          "bun",
          "test",
          `probe/${suite}`,
          "-t",
          "conformance harness sources typecheck",
        ],
        { captureOutput: true, cwd: root }
      );
      const output = result.stdout + result.stderr;
      if (fault === SCRIPT) {
        expect(result.code, output).toBe(0);
        expect(output).toContain("1 pass");
      } else {
        expect(result.code, output).toBe(1);
        expect(output).toContain(`${HARNESS}(1,14): error TS2322`);
      }
    });
  }
});

const affectedAndRustPhases = async (
  changedFiles: readonly string[] | undefined
) => {
  const phases = await createCheckPhases({ base: "master", changedFiles });
  return phases.filter((phase) =>
    phase.steps.some(
      ({ command }) => command[0] === "cargo" || command.includes("affected")
    )
  );
};

const AFFECTED_TARGETS = ["typecheck", "test", "lint"];
const AFFECTED_COMMAND = [
  "bun",
  "run",
  "nx",
  "affected",
  "-t",
  AFFECTED_TARGETS.join(","),
  "--base=master",
];
const ADAPTERS = [
  {
    source: "rust/conformance-adapter/src/main.rs",
    project: "framework-rust-certification",
    targets: ["lint", "test"],
  },
  {
    source: "rust/kernel-conformance-adapter/src/main.rs",
    project: "kernel-rust-certification",
    targets: ["build", "lint", "test"],
  },
];

describe("conditional Rust workspace gate", () => {
  for (const { source, project, targets } of ADAPTERS) {
    test(`${source} alone selects exclusive Cargo tasks, including prerequisites`, async () => {
      const graph = await createProjectGraphAsync();
      const touched = await filterAffected(
        graph,
        calculateFileChanges([source])
      );
      const { tasks } = createTaskGraph(
        graph,
        {},
        Object.keys(touched.nodes),
        AFFECTED_TARGETS,
        undefined,
        {}
      );
      for (const target of targets) {
        const id = `${project}:${target}`;
        expect(tasks[id]?.parallelism, id).toBe(false);
      }
    });

    test(`check reports formatting drift in ${source} before affected targets, Clippy and tests`, async () => {
      const phases = await affectedAndRustPhases([source]);
      expect(phases).toHaveLength(2);
      const [affected, rust] = phases;
      expect(affected.concurrency).toBe(1);
      expect(rust.concurrency).toBe(1);
      expect(rust.steps.map((step) => step.command.slice(0, 2))).toEqual([
        ["cargo", "clippy"],
        ["cargo", "test"],
      ]);
      expect(affected.steps.map((step) => step.command)).toEqual([
        ["cargo", "fmt", "--all", "--", "--check"],
        AFFECTED_COMMAND,
      ]);
      const [format] = affected.steps;

      const root = createScratchDirectory();
      const file = path.join(root, source);
      copyFileSync(
        path.join(REPO_ROOT, "rust-toolchain.toml"),
        path.join(root, "rust-toolchain.toml")
      );
      cpSync(path.join(REPO_ROOT, path.dirname(source)), path.dirname(file), {
        recursive: true,
      });
      writeFileSync(
        path.join(root, "Cargo.toml"),
        `[workspace]
[package]
name = "format-probe"
version = "0.1.0"
edition = "2024"
[[bin]]
name = "adapter"
path = "${source}"
`
      );
      const check = async () =>
        await runCommand(format.command, { captureOutput: true, cwd: root });
      const clean = readFileSync(file, "utf-8");
      writeFileSync(file, `${clean}\n`);
      const failed = await check();
      const output = failed.stdout + failed.stderr;
      expect(failed.code, output).toBe(1);
      expect(output).toContain("Diff in ");
      expect(output).toContain(`${source}:`);
      expect(readFileSync(file, "utf-8")).toBe(`${clean}\n`);
      writeFileSync(file, clean);
      const restored = await check();
      expect(restored.code, restored.stdout + restored.stderr).toBe(0);
    });
  }

  test("check skips non-Rust edits but keeps the full gate for an unresolved base", async () => {
    const nonRust = await affectedAndRustPhases(["README.md"]);
    expect(
      nonRust.flatMap((phase) => phase.steps.map((step) => step.command))
    ).toEqual([AFFECTED_COMMAND]);
    const fallback = await affectedAndRustPhases(undefined);
    expect(fallback).toEqual(await affectedAndRustPhases([ADAPTERS[0].source]));
    expect(fallback).toEqual(await affectedAndRustPhases(["Cargo.toml"]));
  });
});

const GUARDRAIL = "tools/scripts/authority-guardrails/authority-guardrails.ts";
const SYSCALLS = "rust/kernel-conformance-adapter/src/host_syscalls.rs";
const HISTORICAL_DISPATCH = `${"\n".repeat(1008)}        let input = json!({"bytes":{"$bytes":"01"}});
        let error = syscalls
            .dispatch_instance(&instance, "kernel.codec.hashOpaque", &input, Some(context))
            .err()
            .unwrap();
        assert_eq!(error.code, "operation_cancelled_before_entry");
        assert_eq!(error.message, "before entry");
        assert!(
            syscalls
                .dispatch_instance(&instance, "kernel.codec.hashOpaque", &input, None)
                .is_ok()`;
const GENERATED_SCHEMA =
  "spec/core/artifacts/json-schema/AssistantMessage.json";
const VALIDATOR = "tools/conformance/harness/generated/validators/index.ts";

const CERTIFICATION_RUNNER = "typescript/kernel/certification/runner.ts";
const PYTHON_ADAPTER =
  "python/kernel-conformance-adapter/src/tuvren_kernel_adapter/__main__.py";
const GO_ADAPTER = "go/kernel-conformance-adapter/dispatch.go";
const DART_ADAPTER = "dart/kernel-conformance-adapter/lib/adapter.dart";
const WIRE_FIXTURE =
  "spec/conformance/streaming/fixtures/event-stream-ws-scenarios.json";
const EVENT_FIXTURE = "spec/conformance/streaming/fixtures/stream-events.json";
const RUNNER_FIXTURE =
  "tools/scripts/authority-guardrails/__fixtures__/runner-oracle/source.ts";
const OPERATION = "kernel.codec.hashOpaque";
const LITERAL_PROBES = [
  [
    PYTHON_ADAPTER,
    `dispatch('${OPERATION}')`,
    `dispatch(r'''${OPERATION}''')`,
    `dispatch(f"""${OPERATION}""")`,
  ],
  [GO_ADAPTER, `dispatch(\`${OPERATION}\`)`, `dispatch("${OPERATION}")`],
  [DART_ADAPTER, `dispatch('${OPERATION}')`, `dispatch(r"""${OPERATION}""")`],
  [
    SYSCALLS,
    `dispatch(r##"${OPERATION}"##);`,
    `dispatch("kernel.codec.hash\\u{4F}paque");`,
  ],
  [
    CERTIFICATION_RUNNER,
    `dispatch("${OPERATION}");`,
    `dispatch(\`${OPERATION}\`);`,
    `dispatch('kernel.codec.hash\\x4fpaque');`,
    `const select = (hash: boolean) => hash ? "${OPERATION}" : fallback;`,
    `const other = (hash: boolean) => hash ? fallback : "${OPERATION}";`,
    `const pick = hash ? /* codec */ "${OPERATION}" : fallback;`,
  ],
] as const;

const METRICS = "spec/telemetry/artifacts/otel-metrics.json";
const TELEMETRY = "spec/telemetry/authority-packet.json";
const ADAPTER_FIXTURE = "spec/conformance/kernel/fixtures/adapter.json";
const readRepo = (file: string) =>
  readFileSync(path.join(REPO_ROOT, file), "utf-8");
const writeFixture = (root: string, file: string, text: string) => {
  mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};

const validated = (schema: string, text: string): string => {
  const validate = certificationRegistryValidators[schema];
  if (!validate(JSON.parse(text))) {
    throw new Error(`${schema}: ${JSON.stringify(validate.errors)}`);
  }
  return text;
};
const kernel = (file: string) =>
  readRepo(`spec/conformance/kernel/${file}.json`);

const createGuardrailFixture = (): string => {
  const root = createScratchDirectory();
  mkdirSync(path.join(root, "reports/compatibility/evidence"), {
    recursive: true,
  });
  for (const file of [
    path.dirname(GUARDRAIL),
    "tools/scripts/lib/regenerate-command-argv.ts",
    "tools/conformance/harness/core/plan-oracle-shape.ts",
    "tests/fixtures/.gitkeep",
    "tests/scenarios/.gitkeep",
    "spec/conformance/kernel/fixtures/BUILD.bazel",
    "spec/conformance/schemas/fixture-set.schema.json",
    "spec/telemetry/semconv/manifest.yaml",
    "spec/telemetry/semconv/tuvren-runtime.yaml",
    "dart/kernel/analysis_options.yaml",
    "rust-toolchain.toml",
    "spec/providers/typespec/tspconfig.yaml",
    "spec/kernel/cddl/kernel-records.cddl",
    "spec/kernel/bindings/typescript.md",
    "spec/interop/proto/tuvren/kernel/interop/v1/kernel_types.proto",
    EVENT_FIXTURE,
    "go/kernel-conformance-adapter/go.mod",
    "dart/kernel-conformance-adapter/pubspec.yaml",
    GO_ADAPTER,
    PYTHON_ADAPTER,
    DART_ADAPTER,
    CERTIFICATION_RUNNER,
    "spec/core/project.json",
    "spec/host/project.json",
    "spec/interop/project.json",
    "spec/providers/project.json",
    "spec/runners/project.json",
    "spec/streaming/project.json",
    "spec/telemetry/project.json",
    "spec/tools/project.json",
    SYSCALLS,
    GENERATED_SCHEMA,
    path.dirname(VALIDATOR),
  ]) {
    cpSync(path.join(REPO_ROOT, file), path.join(root, file), {
      recursive: true,
    });
  }
  for (const [file, routing] of [
    [PYTHON_ADAPTER, `routes = { # codec\n '${OPERATION}': handler}`],
    [GO_ADAPTER, `switch op { case /* codec */ \`${OPERATION}\`: handler() }`],
    [DART_ADAPTER, `final routes = { // codec\n r'${OPERATION}': handler};`],
    [SYSCALLS, `match op { /* codec */ "${OPERATION}" => run(), _ => () }`],
    [
      CERTIFICATION_RUNNER,
      `switch (op) { case // codec\n '${OPERATION}': break; }\nconst routes = {other: fn, // group\n /* codec */ '${OPERATION}': handler};\nreadOperationScenario(input, '${OPERATION}');\nreadOperationScenario(\n  input,\n  \`${OPERATION}\`,\n);`,
    ],
  ]) {
    appendFileSync(path.join(root, file), `\n${routing}\n`);
  }
  for (const [file, text] of Object.entries({
    "python/setup.cfg": "",
    "typescript/client.js.map": "",
    "rust/client.pb.cc": "",
    "tests/workspace/test.config.yaml": "retries: 2",
    "tests/workspace/tsconfig.test.json": "{}",
    "tests/workspace/project.json": '{"name":"workspace"}',
    "tests/workspace/package.json": '{"private":true}',
    "tests/workspace/pytest.ini": "[pytest]",
    "tests/workspace/bunfig.toml": "[test]",
    "tests/workspace.test.ts":
      'import { expect, test } from "bun:test";\ntest("workspace metadata", () => expect(Bun.version).toBeDefined());\n',
    "spec/interop/proto/BUILD.bazel": "proto_library(name = 'kernel')\n",
    "spec/core/typespec/models/messages.tsp": "model Message { text: string; }",
    "spec/kernel/cddl/records/v1/message.cddl": "message = tstr",
    "spec/core/docs/messages/README.md": "# Messages",
    "spec/core/artifacts/json-schema/models/Message.json":
      readRepo(GENERATED_SCHEMA),
    "spec/core/artifacts/openapi/v1/messages.openapi.json":
      '{"openapi":"3.1.0"}',
    "spec/conformance/interop/schemas/v1/message.schema.json":
      readRepo(GENERATED_SCHEMA),
    "regenerate.ts": `await Bun.write("generator-ran", "yes"); await Bun.write("${METRICS}", "{}");`,
    "spec/telemetry/artifacts/README.md": "# Generated vocabulary\n",
    "spec/conformance/streaming/fixtures/tuvren.framework.event-stream-ws.scenarios.json":
      readRepo(WIRE_FIXTURE),
    [METRICS]: '{"metrics":[{"name":"tuvren.duration"}]}',
    [ADAPTER_FIXTURE]: '{"language":"typescript","command":["example"]}',
  })) {
    writeFixture(root, file, text);
  }
  const packet = readRepo(TELEMETRY)
    .replaceAll("otel-attributes.json", "otel-metrics.json")
    .replace("attributes.*.key", "metrics.*.name")
    .replaceAll("bun run nx run telemetry-spec:codegen", "bun regenerate.ts");
  writeFixture(root, TELEMETRY, validated("authorityPacket", packet));
  const codec = validated("conformancePlan", kernel("plans/kernel-codec"));
  const catalog = validated("operationCatalog", kernel("operations"));
  const controls = validated(
    "negativeControlManifest",
    kernel("negative-controls")
  );
  for (const port of ["streaming", "engine", "interop"]) {
    const base = `spec/conformance/${port}`;
    const surface = port === "interop" ? `${base}/channel` : base;
    const manifest = port === "interop" ? `${surface}/spec` : surface;
    const plan = `${surface}/plans/tuvren.kernel.codec.json`;
    const operationCatalog = `${base}/tuvren.kernel.operations.json`;
    const negativeControlManifest = `${base}/negative-controls.json`;
    writeFixture(root, plan, codec);
    writeFixture(root, operationCatalog, catalog);
    writeFixture(root, negativeControlManifest, controls);
    const behavior = JSON.stringify({
      packetId: "tuvren.kernel.protocol",
      version: "0.1.0",
      boundary: "kernel",
      surface: port,
      authoritativeSources: [{ path: plan, format: "conformance-plan" }],
      forbiddenAuthoritySources: ["docs"],
      conformancePlans: [
        { path: plan, planId: "tuvren.kernel.codec", planVersion: "0.1.0" },
      ],
      verificationPaths: [{ kind: "conformance-plan", target: plan }],
      operationCatalog,
      negativeControlManifest,
    });
    writeFixture(
      root,
      `${manifest}/authority-packet.json`,
      validated("authorityPacket", behavior)
    );
  }
  return root;
};

describe("read-only authority guardrails", () => {
  test.each(["const _AUTHORITY_ORACLE_FIXTURE = [];", "emitEvidence();"])(
    "runner self-test demands the promoted-operation diagnostic, not %s",
    async (text) => {
      const root = createGuardrailFixture();
      const run = async () =>
        await runCommand(["bun", GUARDRAIL, "--read-only"], {
          cwd: root,
          captureOutput: true,
        });
      writeFileSync(path.join(root, RUNNER_FIXTURE), text);
      const result = await run();
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        "guardrail-fixture: runner-oracle fixture did not reject promoted operation runtime.fixture-operation"
      );
      copyFileSync(
        path.join(REPO_ROOT, RUNNER_FIXTURE),
        path.join(root, RUNNER_FIXTURE)
      );
      const restored = await run();
      expect(restored.code, restored.stderr).toBe(0);
      expect(existsSync(path.join(root, "generator-ran"))).toBe(false);
    }
  );
  for (const lane of ["check", "verify:kernel", "verify:kernel:fresh"]) {
    test(`${lane} checks placement and rejects 5d07a7b dispatch literals without regeneration`, async () => {
      const phases =
        lane === "check"
          ? await createCheckPhases({ base: "master", changedFiles: [] })
          : createKernelVerificationPhases({
              fresh: lane === "verify:kernel:fresh",
            });
      const guards = phases
        .flatMap((phase) => phase.steps)
        .filter(({ command }) => command.includes(GUARDRAIL));
      expect(guards.map(({ command }) => command)).toEqual([
        ["bun", GUARDRAIL, "--read-only"],
      ]);
      const [guard] = guards;
      expect(phases[1].steps).toContain(guard);
      const root = createGuardrailFixture();
      const run = async () =>
        await runCommand(guard.command, { cwd: root, captureOutput: true });
      const bytes = () =>
        [GENERATED_SCHEMA, VALIDATOR, METRICS].map((file) =>
          readFileSync(path.join(root, file))
        );
      const before = bytes();
      const adapter = path.join(root, SYSCALLS);
      const current = readFileSync(adapter, "utf-8");
      expect(current).toContain("CODEC_BINDINGS");
      const clean = await run();
      expect(clean.code, clean.stdout + clean.stderr).toBe(0);
      expect(existsSync(path.join(root, "generator-ran"))).toBe(false);
      expect(bytes()).toEqual(before);

      writeFileSync(adapter, HISTORICAL_DISPATCH);
      const literal = await run();
      expect(literal.code, literal.stderr).toBe(1);
      for (const line of [1011, 1018]) {
        expect(literal.stderr).toContain(
          `runner-oracle: ${SYSCALLS}:${line} embeds promoted operation kernel.codec.hashOpaque`
        );
      }
      expect(literal.stderr).toContain(
        "binding inventory (e.g. CODEC_BINDINGS)"
      );
      expect(bytes()).toEqual(before);
      writeFileSync(adapter, current);

      const lines = new Map<string, number>();
      for (const [file, ...probes] of LITERAL_PROBES) {
        const target = path.join(root, file);
        lines.set(file, readFileSync(target, "utf-8").split("\n").length + 1);
        appendFileSync(target, `\n${probes.join("\n")}\n`);
      }
      const promoted = await run();
      expect(promoted.code, promoted.stderr).toBe(1);
      for (const [file, ...probes] of LITERAL_PROBES) {
        const firstLine = lines.get(file) ?? 0;
        for (const index of probes.keys()) {
          expect(promoted.stderr).toContain(
            `runner-oracle: ${file}:${firstLine + index} embeds promoted operation ${OPERATION}`
          );
        }
        copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
      }
      expect(promoted.stderr).not.toContain("runner-or-adapter-authority");

      const telemetry = readFileSync(path.join(root, TELEMETRY), "utf-8");
      writeFixture(
        root,
        TELEMETRY,
        telemetry.replace("metrics.*.name", "metrics.*.missing")
      );
      writeFixture(root, "spec/conformance/kernel/src/main.ts", "");
      writeFixture(root, "spec/core/typespec/models/src/messages.tsp", "");
      const options = readRepo("dart/kernel/analysis_options.yaml");
      const misplaced = {
        "spec/core/typespec/models/messages.ts": "",
        "spec/core/typespec/models/package.json": "{}",
        "spec/core/artifacts/json-schema/models/package.json":
          readRepo(GENERATED_SCHEMA),
        "spec/core/artifacts/json-schema/models/Invalid.json": "{}",
        "spec/kernel/Cargo.toml": "",
        "spec/kernel/package.json": "{}",
        "spec/kernel/tsconfig.build.json": "{}",
        "spec/kernel/go.mod": "",
        "spec/kernel/pyproject.toml": "",
        "spec/kernel/pubspec.yaml": "",
        "spec/kernel/setup.cfg": "",
        "spec/kernel/bindings/service.pb.go": "",
        "spec/kernel/bindings/client.js.map": "",
        "spec/kernel/bindings/client.pb.cc": "",
        "spec/kernel/other.json": "{}",
        "spec/conformance/kernel/plans/invalid.plan.json": "{}",
        "spec/conformance/kernel/bad.plan.json": kernel("plans/kernel-codec"),
        "spec/telemetry/artifacts/undeclared.md": "# Not a README\n",
        "spec/kernel/unrecognized.output": "",
        "spec/kernel/BUILD.bazel": "",
        [ADAPTER_FIXTURE]: readRepo(
          "typescript/kernel/conformance-adapter/adapter.json"
        ),
        "spec/kernel/analysis_options.yaml": options,
        "spec/kernel/rust-toolchain.toml": readRepo("rust-toolchain.toml"),
        "spec/telemetry/semconv/analysis_options.yaml": options,
        "spec/kernel/malformed.json": "{",
      };
      for (const [file, text] of Object.entries(misplaced)) {
        writeFixture(root, file, text);
      }
      const scenario =
        '{"completed-turn":{"operation":"runtime.execute-turn"},"input-signal-empty-parts":{"operation":"runtime.execute-turn","case":"empty_parts"}}';
      const data = {
        "scenarios/turn.json": scenario,
        "scenarios/turn.jsonl": scenario,
        "shared.json": scenario,
        "shared/turn.ndjson": scenario,
        "shared/tape.bin": scenario,
        "shared/wire.json": readRepo(WIRE_FIXTURE),
        "shared/config.yaml": readRepo(WIRE_FIXTURE),
        "shared/config.json": readRepo(EVENT_FIXTURE),
        "workspace/config.json": '{"operation":"lint"}',
        "config.json": '{"retries": 2}',
        "shared/malformed.json": "{",
        "shared/subset/config.json": scenario,
      };
      for (const [file, text] of Object.entries(data)) {
        writeFixture(root, `tests/${file}`, text);
      }
      const rejected = await run();
      expect(rejected.code, rejected.stderr).toBe(1);
      expect(rejected.stderr).not.toContain("runner-oracle:");
      for (const file of [METRICS, ...Object.keys(misplaced)]) {
        expect(rejected.stderr).toContain(`spec-placement: ${file} `);
      }
      expect(rejected.stderr).toContain(
        "spec-placement: spec/core/typespec/models/src "
      );
      expect(rejected.stderr).toContain("rust/<area>/");
      expect(rejected.stderr).toContain(
        "spec-placement: spec/conformance/kernel/src"
      );
      expect(rejected.stderr).toContain("typescript/<area>/");
      expect(rejected.stderr).toContain(
        "spec-placement: spec/kernel/BUILD.bazel is not an ADR-0073 exception"
      );
      expect(rejected.stderr).toContain(
        "malformed-json: spec/kernel/malformed.json:"
      );
      for (const file of Object.keys(data)) {
        expect(rejected.stderr).toContain(
          `root-semantic-fixture: tests/${file}`
        );
      }
      expect(rejected.stderr).toContain("spec/conformance/<port>/scenarios/");
      expect(existsSync(path.join(root, "generator-ran"))).toBe(false);
      expect(bytes()).toEqual(before);
    });
  }
});

describe("generated prerequisite phase", () => {
  const checkInput = { base: "generated-prerequisite-test", changedFiles: [] };

  test("uses the cache by default and bypasses it for a fresh lane", () => {
    expect(GENERATED_PREREQUISITE_PROJECT).toBe("kernel-interop-grpc");
    const command = ["bun", "run", "nx", "run", "kernel-interop-grpc:codegen"];
    for (const fresh of [false, true]) {
      expect(createGeneratedPrerequisitePhase({ fresh }).steps).toEqual([
        {
          command: fresh ? [...command, "--skipNxCache"] : command,
          id: "kernel interop generated prerequisite",
        },
      ]);
    }
  });

  test("places generation before authority validation", () => {
    const phases = prependGeneratedPrerequisitePhase(
      [{ id: "authority validation", steps: [] }],
      { fresh: false }
    );

    expect(phases.map((phase) => phase.id)).toEqual([
      "generated prerequisites",
      "authority validation",
    ]);
  });

  test("every executable lane factory prepends the shared cached prerequisite", async () => {
    const expected = createGeneratedPrerequisitePhase({ fresh: false });
    const plans: readonly [string, readonly VerificationPhase[]][] = [
      ["check", await createCheckPhases(checkInput)],
      ["codegen", createCodegenPhases()],
      ["verify-kernel", createKernelVerificationPhases({ fresh: false })],
      ["verify", createVerificationPhases()],
    ];

    for (const [lane, phases] of plans) {
      expect(phases[0], lane).toEqual(expected);
    }
  });

  for (const lane of ["cached", "fresh", "verify"]) {
    test.each(lane === "fresh" ? ["graph"] : ["graph", "leaf"])(
      `${lane} durability tests stop on private adapter %s failure`,
      async (failure) => {
        const fresh = lane === "fresh";
        const phases =
          lane === "verify"
            ? createVerificationPhases()
            : createKernelVerificationPhases({ fresh });
        expect(phases[0]).toEqual(createGeneratedPrerequisitePhase({ fresh }));
        const barrier =
          "tools/conformance/harness/test/durable-barrier.test.ts";
        const phase = phases.find(({ steps }) =>
          steps.some(({ command }) => command.includes(barrier))
        );
        if (phase?.concurrency !== 1) {
          throw new Error("expected serial durability phase");
        }
        const { steps } = phase;
        const reader = steps.findIndex(({ command }) =>
          command.includes(barrier)
        );
        expect(steps[reader].command.slice(0, 2)).toEqual(["bun", "test"]);
        expect(steps[reader].command).toContain(
          "tools/conformance/harness/test/durable-crash.test.ts"
        );
        const project = "kernel-typescript-conformance-adapter";
        const build = ["bun", "run", "nx", "run", `${project}:build`];
        const graph = reader - (fresh ? 1 : 2);
        const all = phases.flatMap((item) => item.steps);
        const builds = all.filter(({ command }) =>
          command.includes(`${project}:build`)
        );
        expect(builds).toEqual(
          steps.slice(lane === "verify" ? reader - 1 : graph, reader)
        );
        if (lane === "verify") {
          const { command } = steps[graph];
          expect(command.slice(0, 7).join(" ")).toBe(
            "bun run nx run-many -t build -p"
          );
          expect(command[7].split(",")).toContain(project);
        } else {
          expect(steps[graph].command).toEqual(
            fresh ? [...build, "--skipNxCache"] : build
          );
          const certification = steps[graph - 1].command;
          expect(certification).toContain("conformance");
          const projects = certification.flatMap((arg) => arg.split(","));
          for (const backend of ["", "-sqlite", "-postgres"]) {
            expect(projects).toContain(
              `kernel-typescript${backend}-certification`
            );
          }
        }
        if (!fresh) {
          expect(steps[reader - 1].command).toEqual([
            ...build,
            "--skipNxCache",
            "--excludeTaskDependencies",
          ]);
        }
        const failed = steps[failure === "graph" ? graph : reader - 1];
        const executed: VerificationStep[] = [];
        const results = await runVerificationPhases([phase], {
          executeStep: (step) => {
            executed.push(step);
            return step === failed ? 23 : 0;
          },
        });
        expect(results.at(-1)?.code).toBe(23);
        expect(executed.at(-1)).toBe(failed);
        expect(executed).not.toContain(steps[reader]);
      }
    );
  }

  test("artifact-writing freshness guardrails run in isolated phases", () => {
    expect(MACHINE_AUTHORITY_GUARDRAILS_STEP.command).toEqual([
      "bun",
      GUARDRAIL,
    ]);
    const codegenPhases = createCodegenPhases();
    const verificationPhases = createVerificationPhases();
    const plans: readonly [string, readonly VerificationPhase[]][] = [
      ["codegen", codegenPhases],
      ["verify", verificationPhases],
    ];

    for (const [lane, phases] of plans) {
      const containingPhases = phases.filter((phase) =>
        phase.steps.includes(MACHINE_AUTHORITY_GUARDRAILS_STEP)
      );

      expect(containingPhases, lane).toHaveLength(1);
      expect(containingPhases[0], lane).toEqual({
        concurrency: 1,
        id: "generated-artifact freshness guardrails",
        steps: [MACHINE_AUTHORITY_GUARDRAILS_STEP],
      });
    }

    expect(verificationPhases.map((phase) => phase.id).slice(1, 3)).toEqual([
      "static analysis and authority gates",
      "generated-artifact freshness guardrails",
    ]);
    expect(codegenPhases.map((phase) => phase.id).slice(1, 4)).toEqual([
      "codegen authority validators",
      "generated-artifact freshness guardrails",
      "artifact code generation",
    ]);

    const staticPhase = verificationPhases.find(
      (phase) => phase.id === "static analysis and authority gates"
    );
    expect(staticPhase).toBeDefined();
    expect(staticPhase?.steps.map((step) => step.id)).toContain(
      "Oxfmt formatting check (read-only)"
    );
    expect(staticPhase?.steps.map((step) => step.id)).toContain(
      "workspace lint"
    );
    expect(staticPhase?.steps).not.toContain(MACHINE_AUTHORITY_GUARDRAILS_STEP);
  });

  test("the actual check plan materializes a missing output before validation", async () => {
    const generatedDirectory = path.join(
      createScratchDirectory(),
      "generated/kernel-interop"
    );
    const plan = await createCheckPhases(checkInput);
    const phases = plan.slice(0, 2);
    const executed: string[] = [];
    const results = await runVerificationPhases(phases, {
      executeStep: (step) => {
        executed.push(step.id);
        if (step.id === "kernel interop generated prerequisite") {
          mkdirSync(generatedDirectory, { recursive: true });
          return 0;
        }
        return existsSync(generatedDirectory) ? 0 : 41;
      },
    });

    expect(phases.map((phase) => phase.id)).toEqual([
      "generated prerequisites",
      "inner-loop authority gate",
    ]);
    const workspaceLintSteps = phases[1]?.steps.filter(
      (step) => step.id === "workspace lint"
    );
    expect(workspaceLintSteps).toEqual([
      { command: ["bun", "run", "lint"], id: "workspace lint" },
    ]);
    expect(workspaceLintSteps).toEqual(
      createVerificationPhases()
        .flatMap((phase) => phase.steps)
        .filter((step) => step.id === "workspace lint")
    );
    expect(results.every((result) => result.code === 0)).toBe(true);
    expect(executed[0]).toBe("kernel interop generated prerequisite");
    expect(executed).toContain("workspace lint");
    expect(existsSync(generatedDirectory)).toBe(true);
  });

  test("the actual check plan does not validate after generation fails", async () => {
    const plan = await createCheckPhases(checkInput);
    const phases = plan.slice(0, 2);
    const executed: VerificationStep[] = [];
    const results = await runVerificationPhases(phases, {
      executeStep: (step) => {
        executed.push(step);
        return step.id === "kernel interop generated prerequisite" ? 23 : 0;
      },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.code).toBe(23);
    expect(executed.map((step) => step.id)).toEqual([
      "kernel interop generated prerequisite",
    ]);
  });

  test("the cached prerequisite target declares its generated bindings output", () => {
    const project: unknown = JSON.parse(readRepo("spec/interop/project.json"));
    const outputs = [
      "{workspaceRoot}/typescript/kernel/grpc-client/src/lib/generated/kernel-interop",
    ];
    expect(project).toMatchObject({ targets: { codegen: { outputs } } });
  });
});
