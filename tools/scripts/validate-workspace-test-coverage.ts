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

import { changesetWorkflowCommands } from "./lib/changeset-workflow.js";
import { loadNxProjectFiles, targetCommandStrings } from "./lib/nx-projects.js";
import type { NxProjectFile, NxProjectTarget } from "./lib/nx-projects.js";
import { createVerificationPhases } from "./verify.js";
import type { VerificationPhase } from "./verify.js";

const CARGO_TEST = /^\s*cargo\s+test(?:\s|$)/u;
const AND = /\s*&&\s*/u;
const SPACE = /\s+/u;
const TEST_PATH = /^(?:\.\/)?[\w./-]+\.test\.ts$/u;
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
const CHANGESET_SUITE = "tools/scripts/changeset-check.test.ts";

interface CoverageInputs {
  claimCoverage: string;
  phases: readonly VerificationPhase[];
  projects: readonly NxProjectFile[];
  tracked: ReadonlySet<string>;
  workflow: string;
}

export const readWorkspaceTestCoverage = (): CoverageInputs => ({
  claimCoverage: readFileSync(CLAIM_COVERAGE, "utf-8"),
  phases: createVerificationPhases(),
  projects: loadNxProjectFiles(process.cwd()),
  tracked: new Set(
    execFileSync("git", ["ls-files", "-z", "--", "tools/**/*.test.ts"], {
      encoding: "utf-8",
    })
      .split("\0")
      .filter(Boolean)
  ),
  workflow: readFileSync(".github/workflows/ci.yml", "utf-8"),
});

const defaultCommands = (target: NxProjectTarget): string[] => {
  const configuration = target.defaultConfiguration;
  const options = {
    ...target.options,
    ...(configuration === undefined
      ? {}
      : target.configurations?.[configuration]),
  };
  if (
    (options.cwd ?? ".") !== "." ||
    options.args !== undefined ||
    options.__unparsed__ !== undefined
  ) {
    return [];
  }
  return targetCommandStrings({ executor: target.executor, options }).flatMap(
    (command) => command.split(AND)
  );
};

const bunSuites = (argv: readonly string[]): string[] => {
  const [runtime, subcommand, ...files] = argv;
  if (
    runtime !== "bun" ||
    subcommand !== "test" ||
    !files.every((file) => TEST_PATH.test(file))
  ) {
    return [];
  }
  return files
    .map((file) => path.posix.normalize(file))
    .filter((file) => file.startsWith("tools/"));
};

const checkProjects = (
  projects: readonly NxProjectFile[],
  registered: ReadonlySet<string>,
  problems: string[]
): Map<string, NxProjectTarget> => {
  const targets = new Map<string, NxProjectTarget>();
  for (const { name, path: file, project } of projects) {
    const target = project.targets?.test;
    if (target === undefined) {
      continue;
    }
    targets.set(name, target);
    if (CARGO_PROJECTS.has(name)) {
      if (registered.has(name)) {
        problems.push(
          `${name} (${file}) is both in WORKSPACE_TEST_PROJECTS and excluded — pick one`
        );
      }
      if (
        !targetCommandStrings(target).some((command) =>
          CARGO_TEST.test(command)
        )
      ) {
        problems.push(
          `${name}:test (${file}) no longer invokes cargo test; cargo test --workspace cannot justify this exclusion`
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
  target: NxProjectTarget,
  routes: ReadonlyMap<string, string>,
  problems: string[]
): void => {
  const secondary = new Set<string>();
  const commands = defaultCommands(target);
  const mixed = commands.length > 1 || name === MIXED_TARGET;
  if (mixed && !commands.some((command) => CARGO_TEST.test(command))) {
    problems.push(
      `${name}:test has no default cargo test command to justify its exclusion`
    );
  }
  for (const command of commands) {
    if (CARGO_TEST.test(command)) {
      continue;
    }
    const files = bunSuites(command.split(SPACE));
    if (files.length === 0 && (mixed || command.startsWith("bun test"))) {
      problems.push(
        `${name}:test — cargo test --workspace does not cover secondary command: ${command}`
      );
    }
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
  targets: ReadonlyMap<string, NxProjectTarget>,
  registered: ReadonlySet<string>,
  register: (file: string, command: string) => void,
  problems: string[]
): void => {
  const testkitSuites = new Set<string>();
  for (const name of registered) {
    const target = targets.get(name);
    if (!target) {
      continue;
    }
    for (const command of defaultCommands(target)) {
      const files = bunSuites(command.split(SPACE));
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

export const workspaceTestCoverageProblems = (
  input: CoverageInputs
): string[] => {
  const problems: string[] = [];
  const routes = new Map<string, string>();
  const register = (file: string, command: string): void => {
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

  const steps = input.phases.flatMap((phase) => phase.steps);
  const projects: string[] = [];
  for (const { command, id } of steps) {
    if (matches(command.slice(0, -1), WORKSPACE_TEST)) {
      projects.push(...(command.at(-1) ?? "").split(","));
    }
    for (const file of bunSuites(command)) {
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
  const targets = checkProjects(input.projects, registered, problems);
  registerNxSuites(targets, registered, register, problems);
  const { imports } = new Transpiler({ loader: "ts" }).scan(
    input.claimCoverage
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
      `${CONTROL_LINK} requires a static import from routed ${CLAIM_COVERAGE}`
    );
  }
  const commands = changesetWorkflowCommands(input.workflow);
  const suiteCommand = `bun test ${CHANGESET_SUITE}`;
  if (
    commands.filter((command) => command === suiteCommand).length === 1 &&
    commands.indexOf(suiteCommand) <
      commands.indexOf('bun run changeset:check --base="$CHANGESET_BASE"')
  ) {
    register(CHANGESET_SUITE, ".github/workflows/ci.yml verify: bun test");
  } else {
    problems.push(
      `.github/workflows/ci.yml verify must run bun test ${CHANGESET_SUITE} once`
    );
  }
  for (const name of CARGO_PROJECTS) {
    const target = targets.get(name);
    if (target) {
      checkMixedCommands(name, target, routes, problems);
    }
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
