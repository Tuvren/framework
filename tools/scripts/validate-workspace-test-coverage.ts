#!/usr/bin/env bun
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

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { Transpiler } from "bun";
import { readNxJson } from "nx/src/config/nx-json.js";
import { getPluginsSeparated } from "nx/src/project-graph/plugins/get-plugins.js";
import { retrieveProjectConfigurations } from "nx/src/project-graph/utils/retrieve-workspace-files.js";

import {
  CHANGESET_SUITE,
  changesetWorkflowCommands,
} from "./lib/changeset-workflow.js";
import { loadNxProjectFiles, targetCommandStrings } from "./lib/nx-projects.js";
import type { NxProjectFile, NxProjectTarget } from "./lib/nx-projects.js";
import { createVerificationPhases } from "./verify.js";
import type { VerificationPhase } from "./verify.js";

const CARGO_TEST =
  /^cargo test(?: -p \w[\w-]*)*(?: && (?<secondary>bun test .+))?$/u;
const PROJECT_LIST = /^\w[\w-]*(?:,\w[\w-]*)*$/u;
const TEST_NAME = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/iu;
const TEST_PATH =
  /^(?:\.\/)?(?:tools|typescript)\/(?:[\w-][\w.-]*\/)*[\w.-]+$/u;
const NX_OPTIONS = new Set([
  "command",
  "commands",
  "cwd",
  "parallel",
  "forwardAllArgs",
]);
const WORKSPACE_TEST = ["bun", "run", "nx", "run-many", "-t", "test", "-p"];
const CARGO_WORKSPACE = ["cargo", "test", "--workspace"];
const matches = (
  argv: readonly string[],
  expected: readonly string[]
): boolean =>
  argv.length === expected.length &&
  expected.every((arg, index) => argv[index] === arg);
const CARGO_PROJECTS = new Set([
  "kernel-rust-kernel",
  "kernel-rust-grpc-service",
  "kernel-rust-certification",
  "framework-rust-certification",
]);
const MIXED_TARGET = "kernel-rust-certification";
const MIXED_SUITES = [
  "tools/conformance/meta-conformance/disagreements.test.ts",
  "tools/conformance/meta-conformance/rust-memory.test.ts",
];
const TESTKIT_SUITES = [
  "tools/conformance/harness/test/kernel-portable-entries.test.ts",
  "tools/conformance/certification/testkit-undetected-claims.test.ts",
];
const CLAIM_COVERAGE =
  "tools/conformance/meta-conformance/claim-coverage.test.ts";
const CONTROL_LINK = "tools/conformance/certification/control-link.test.ts";

interface CoverageInputs {
  claimCoverage: string;
  phases: readonly VerificationPhase[];
  projects: readonly NxProjectFile[];
  tracked: ReadonlySet<string>;
  workflow: string;
}

export const trackedToolingSuites = (cwd: string): Set<string> =>
  new Set(
    execFileSync("git", ["ls-files", "-z", "--", "tools"], {
      cwd,
      encoding: "utf-8",
    })
      .split("\0")
      .filter((file) => TEST_NAME.test(file))
  );

const resolveInProcess = async (
  root: string,
  config: ReturnType<typeof readNxJson>
) => {
  const { NX_DAEMON, NX_ISOLATE_PLUGINS } = process.env;
  try {
    process.env.NX_DAEMON = "false";
    process.env.NX_ISOLATE_PLUGINS = "false";
    const plugins = await getPluginsSeparated(config, root);
    return await retrieveProjectConfigurations(plugins, root, config);
  } finally {
    if (NX_DAEMON === undefined) {
      delete process.env.NX_DAEMON;
    } else {
      process.env.NX_DAEMON = NX_DAEMON;
    }
    if (NX_ISOLATE_PLUGINS === undefined) {
      delete process.env.NX_ISOLATE_PLUGINS;
    } else {
      process.env.NX_ISOLATE_PLUGINS = NX_ISOLATE_PLUGINS;
    }
  }
};

export const resolveTestProjects = async (
  config = readNxJson()
): Promise<NxProjectFile[]> => {
  const root = process.cwd();
  const { projects } = await resolveInProcess(root, config);
  const files = loadNxProjectFiles(root);
  const unresolved = new Map(files.map((file) => [file.path, file]));
  const resolved: NxProjectFile[] = [];
  for (const project of Object.values(projects)) {
    if (!project.targets?.test) {
      continue;
    }
    const file = unresolved.get(path.join(project.root, "project.json"));
    if (!file || file.name !== project.name) {
      throw new Error(
        `Nx test target without matching project.json at ${project.root}`
      );
    }
    resolved.push({ ...file, project });
    unresolved.delete(file.path);
  }
  for (const file of unresolved.values()) {
    if (file.project.targets?.test) {
      throw new Error(`${file.path}: test target not resolved by Nx`);
    }
  }
  return resolved;
};

const workspaceProjects = await resolveTestProjects();

export const readWorkspaceTestCoverage = (): CoverageInputs => ({
  claimCoverage: readFileSync(CLAIM_COVERAGE, "utf-8"),
  phases: createVerificationPhases(),
  projects: workspaceProjects,
  tracked: trackedToolingSuites(process.cwd()),
  workflow: readFileSync(".github/workflows/ci.yml", "utf-8"),
});

const bunSuites = (argv: readonly string[]): string[] | undefined => {
  const [runtime, subcommand, ...files] = argv;
  if (
    runtime !== "bun" ||
    subcommand !== "test" ||
    files.length === 0 ||
    !files.every((file) => TEST_PATH.test(file) && TEST_NAME.test(file))
  ) {
    return undefined;
  }
  return files.map((file) => (file.startsWith("./") ? file.slice(2) : file));
};

interface SuiteCommand {
  command: string;
  files: string[];
}

const defaultSuites = (
  name: string,
  target: NxProjectTarget,
  problems: string[]
): SuiteCommand[] => {
  targetCommandStrings(target);
  const configuration = target.defaultConfiguration ?? "";
  const options = {
    ...target.options,
    ...(configuration === "" ? {} : target.configurations?.[configuration]),
  };
  const commands = targetCommandStrings({ executor: target.executor, options });
  const atRoot = (options.cwd ?? ".") === ".";
  if (
    !CARGO_PROJECTS.has(name) &&
    name !== "kernel-testkit" &&
    !(atRoot && commands.some((command) => command.includes("tools/")))
  ) {
    return [];
  }
  const unsupported = Object.keys(options).filter(
    (key) => !NX_OPTIONS.has(key)
  );
  if (!atRoot) {
    unsupported.push("cwd");
  }
  if (unsupported.length > 0) {
    problems.push(
      `${name}:test unsupported Nx options: ${unsupported.join(", ")}`
    );
    return [];
  }
  return parseTestCommands(name, commands, problems);
};

const parseTestCommands = (
  name: string,
  commands: readonly string[],
  problems: string[]
): SuiteCommand[] => {
  const suites: SuiteCommand[] = [];
  const excluded = CARGO_PROJECTS.has(name);
  let cargo = false;
  for (const raw of commands) {
    if (
      name === "kernel-testkit" &&
      raw === "bun test ./typescript/kernel/testkit/test"
    ) {
      continue;
    }
    const match = excluded ? CARGO_TEST.exec(raw) : null;
    if (match !== null) {
      cargo = true;
      if (match.groups?.secondary === undefined) {
        continue;
      }
    }
    const command = match?.groups?.secondary ?? raw;
    const files = bunSuites(command.split(" "));
    if (
      !files ||
      (excluded && files.some((file) => !file.startsWith("tools/")))
    ) {
      problems.push(`${name}:test unsupported default command: ${raw}`);
      return [];
    }
    suites.push({ command, files });
  }
  if (excluded && !cargo) {
    problems.push(
      `${name}:test has no default cargo test command to justify its exclusion`
    );
    return [];
  }
  return suites;
};

const checkProjects = (
  projects: readonly NxProjectFile[],
  registered: ReadonlySet<string>,
  problems: string[]
): Map<string, SuiteCommand[]> => {
  const targets = new Map<string, SuiteCommand[]>();
  for (const { name, path: file, project } of projects) {
    const target = project.targets?.test;
    if (target === undefined) {
      continue;
    }
    targets.set(name, defaultSuites(name, target, problems));
    if (CARGO_PROJECTS.has(name)) {
      if (registered.has(name)) {
        problems.push(
          `${name} (${file}) is both in WORKSPACE_TEST_PROJECTS and excluded — pick one`
        );
      }
    } else if (!registered.has(name)) {
      problems.push(
        `${name} (${file}) declares a test target but runs in no verify lane — add it to WORKSPACE_TEST_PROJECTS in tools/scripts/verify.ts`
      );
    }
  }
  for (const name of [...registered, ...CARGO_PROJECTS]) {
    if (!targets.has(name)) {
      problems.push(
        `${CARGO_PROJECTS.has(name) ? "exclusion" : WORKSPACE_TEST.join(" ")} for ${name} is stale — no Nx project with that name declares a test target`
      );
    }
  }
  return targets;
};

const checkMixedCommands = (
  name: string,
  suites: readonly SuiteCommand[],
  routes: ReadonlyMap<string, string>,
  problems: string[]
): void => {
  const secondary = new Set<string>();
  for (const { command, files } of suites) {
    for (const file of files) {
      secondary.add(file);
      if (!routes.has(file)) {
        problems.push(
          `${name}:test — missing default route for ${file} from ${command}`
        );
      }
    }
  }
  if (name !== MIXED_TARGET) {
    return;
  }
  for (const file of MIXED_SUITES) {
    if (!secondary.has(file)) {
      problems.push(
        `${name}:test missing secondary bun test command for ${file}`
      );
    }
  }
};

const registerNxSuites = (
  targets: ReadonlyMap<string, SuiteCommand[]>,
  registered: ReadonlySet<string>,
  register: (file: string, command: string) => void,
  problems: string[]
): void => {
  const testkitSuites = new Set<string>();
  for (const name of registered) {
    for (const { command, files } of targets.get(name) ?? []) {
      for (const file of files) {
        register(file, `${name}:test — ${command}`);
        if (name === "kernel-testkit") {
          testkitSuites.add(file);
        }
      }
    }
  }
  for (const file of TESTKIT_SUITES) {
    if (!testkitSuites.has(file)) {
      problems.push(
        `kernel-testkit:test missing default bun test command for ${file}`
      );
    }
  }
};

const registerPlan = (
  phases: readonly VerificationPhase[],
  register: (file: string, command: string) => void,
  problems: string[]
): Set<string> => {
  const steps = phases.flatMap((phase) => phase.steps);
  const projects: string[] = [];
  for (const { command, id } of steps) {
    if (matches(command.slice(0, WORKSPACE_TEST.length), WORKSPACE_TEST)) {
      const names = command[WORKSPACE_TEST.length] ?? "";
      if (
        command.length !== WORKSPACE_TEST.length + 1 ||
        !PROJECT_LIST.test(names)
      ) {
        problems.push(
          `${id}: unsupported Nx test command: ${command.join(" ")}`
        );
      } else {
        projects.push(...names.split(","));
      }
      continue;
    }
    if (command[0] !== "bun" || command[1] !== "test") {
      continue;
    }
    const files = bunSuites(command);
    if (!files) {
      problems.push(
        `${id}: unsupported bun test command: ${command.join(" ")}`
      );
      continue;
    }
    for (const file of files) {
      register(file, `${id}: bun test`);
    }
  }
  const registered = new Set(projects);
  if (registered.size !== projects.length) {
    problems.push("WORKSPACE_TEST_PROJECTS lists a duplicate project id");
  }
  if (!steps.some(({ command }) => matches(command, CARGO_WORKSPACE))) {
    problems.push(
      `missing cargo test --workspace for ${[...CARGO_PROJECTS].join(", ")}`
    );
  }
  return registered;
};

export const workspaceTestCoverageProblems = (
  input: CoverageInputs
): string[] => {
  const problems: string[] = [];
  const routes = new Map<string, string>();
  const register = (file: string, command: string): void => {
    if (!file.startsWith("tools/")) {
      return;
    }
    const previous = routes.get(file);
    if (previous !== undefined) {
      problems.push(
        `${file} has duplicate default routes: ${previous} and ${command}`
      );
    }
    if (!(input.tracked.has(file) && existsSync(file))) {
      problems.push(`${file} — stale registration in ${command}`);
    }
    routes.set(file, command);
  };

  const registered = registerPlan(input.phases, register, problems);
  const targets = checkProjects(input.projects, registered, problems);
  registerNxSuites(targets, registered, register, problems);
  const transpiler = new Transpiler({ loader: "ts", trimUnusedImports: true });
  const { imports } = transpiler.scan(
    transpiler.transformSync(input.claimCoverage)
  );
  if (
    routes.has(CLAIM_COVERAGE) &&
    imports.some(
      (item) =>
        item.kind === "import-statement" &&
        item.path === "../certification/control-link.test.ts"
    )
  ) {
    register(CONTROL_LINK, `static import from ${CLAIM_COVERAGE}`);
  } else {
    problems.push(
      `${CONTROL_LINK} requires a static import from routed ${CLAIM_COVERAGE} that survives Bun transpilation`
    );
  }
  changesetWorkflowCommands(input.workflow);
  register(CHANGESET_SUITE, ".github/workflows/ci.yml packages: bun test");
  for (const name of CARGO_PROJECTS) {
    checkMixedCommands(name, targets.get(name) ?? [], routes, problems);
  }
  for (const file of input.tracked) {
    if (!routes.has(file)) {
      problems.push(
        `${file} — missing default test route; register it in tools/scripts/verify.ts`
      );
    }
  }
  return problems;
};

export const runWorkspaceTestCoverage = (input: CoverageInputs): void => {
  const problems = workspaceTestCoverageProblems(input);
  if (problems.length > 0) {
    console.error("workspace-test-coverage: FAIL");
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    process.exit(1);
  }
  const count = input.projects.filter(
    (file) => file.project.targets?.test !== undefined
  ).length;
  console.log(
    `workspace-test-coverage: OK — ${count} test-target projects, ${CARGO_PROJECTS.size} cargo-covered exclusions, ${input.tracked.size} tracked tooling suites with unique default routes`
  );
};

if (import.meta.main) {
  runWorkspaceTestCoverage(readWorkspaceTestCoverage());
}
