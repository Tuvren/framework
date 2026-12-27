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

// Fast inner-loop lane. Sits between `verify:kernel` (focused kernel boundary)
// and `verify` (full release gate): it always runs the workspace lint, the
// read-only formatting check, and the cheap authority gate so the inner loop
// can never drift from the constitution, the formatter, or the lint rules, then
// uses Nx `affected` to typecheck/test/lint only the projects touched by the
// working tree. Rust is graph-coarse under Nx (the cargo wrappers carry no
// source-level edges), so a workspace-wide cargo gate runs only when Rust
// sources actually changed.

import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { API } from "typescript/async";

import { runCommand } from "./lib/command-runner.js";
import { prependGeneratedPrerequisitePhase } from "./lib/generated-prerequisites.js";
import {
  FORMAT_CHECK_STEP,
  runVerificationMain,
  selectAuthorityGateSteps,
  TOOLS_TYPECHECK_STEP,
} from "./verify.js";
import type { VerificationPhase, VerificationStep } from "./verify.js";

const BASE_FLAG = "--base=";
const DEFAULT_BASE = "master";
const CARGO_MANIFEST_PATTERN = /(?:^|\/)Cargo\.(?:toml|lock)$/u;
const SOURCE_PATTERN = /\.(?:[cm]?[jt]sx?|json)$/u;
const RUST_FORMAT_STEP: VerificationStep = {
  command: ["cargo", "fmt", "--all", "--", "--check"],
  id: "Rust workspace formatting (rust files changed)",
};
const WORKSPACE_LINT_STEP: VerificationStep = {
  command: ["bun", "run", "lint"],
  id: "workspace lint",
};

// The constitutional gate for the inner loop: the cheap, read-only authority
// and conformance validators, always run regardless of which files changed —
// drift here is cheap to detect and expensive to discover late. We select these
// by ID from verify's shared AUTHORITY_GATE_STEPS rather than re-declaring the
// commands, so the inner loop cannot silently diverge from `verify`'s gate: if
// one of these IDs stops matching a verify step, selectAuthorityGateSteps
// throws instead of quietly dropping that check.
//
// `machine authority guardrails` is intentionally omitted: it is not read-only.
// Its freshness proof runs each packet's declared regenerate commands, which
// rewrite derived artifacts, so `verify` gives it a singleton phase instead of
// running it beside readers; the inner-loop gate is one concurrent phase. It
// stays enforced by `verify` and `codegen`.
const INNER_LOOP_AUTHORITY_GATE_IDS: readonly string[] = [
  "docs-to-authority freeze gate",
  "Epic AL portability gate",
  "ADR-0057 host import boundary gate",
  // ~1.4s (one in-memory tsc program over the core+sdk source barrels) —
  // slower than the <500ms of the other gates but still cheap enough for the
  // inner loop, and a stable-surface break is exactly the drift the inner loop
  // must surface before a contributor builds on it (KRT-BL002).
  "ADR-0054/0056 API-surface freeze gate",
  "Epic AF conformance gap plan freshness",
  "authority packet validation",
  "conformance plan validation",
  "adapter protocol validation",
  "certification discovery parity",
  "workspace test-lane coverage",
  "certification harness meta-conformance",
  "vocabulary-check verification",
];

const toolsChanged = async (
  files: readonly string[],
  root: string
): Promise<boolean> => {
  const config = path.join(root, "tools/tsconfig.json");
  if (
    !existsSync(config) ||
    files.some(
      (file) =>
        file === "tools/tsconfig.json" ||
        file === "tsconfig.base.json" ||
        file === "bun.lock" ||
        path.basename(file) === "package.json"
    )
  ) {
    return true;
  }

  const candidates = files.filter((file) => SOURCE_PATTERN.test(file));
  if (candidates.length === 0) {
    return false;
  }
  // Deleted inputs no longer appear in the current compiler graph.
  if (candidates.some((file) => !existsSync(path.join(root, file)))) {
    return true;
  }

  await using api = new API();
  const parsed = await api.parseConfigFile(config);
  if (parsed.errors.length > 0) {
    return true;
  }
  await using snapshot = await api.createSnapshot({
    createPrograms: [
      { compilerOptions: parsed.options, rootFiles: parsed.fileNames },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  const sources = await program.getSourceFileNames();
  const changed = new Set(candidates);
  return sources.some((file) => changed.has(path.relative(root, file)));
};

// The authority validators are the same independent family verify's first
// phase already runs concurrently, so they share one concurrent phase here
// too (KRT-BM002). The affected lane gets its own phase (Nx parallelizes
// internally), and the Rust gate stays serial — clippy and cargo test share
// the target dir and interleaving two large Rust builds helps nothing.
export interface CheckPhaseOptions {
  base: string;
  changedFiles: readonly string[] | undefined;
  root?: string;
}

export const createCheckPhases = async (
  options: CheckPhaseOptions
): Promise<VerificationPhase[]> => {
  const { changedFiles, root = process.cwd() } = options;
  const includeRust =
    changedFiles === undefined || changedFiles.some(isRustInput);
  const includeTools =
    changedFiles === undefined || (await toolsChanged(changedFiles, root));
  const phases = prependGeneratedPrerequisitePhase(
    [
      {
        id: "inner-loop authority gate",
        steps: [
          WORKSPACE_LINT_STEP,
          ...(includeTools ? [TOOLS_TYPECHECK_STEP] : []),
          ...selectAuthorityGateSteps(INNER_LOOP_AUTHORITY_GATE_IDS, "check"),
          // ADR-0070: the inner loop must not accept a tree the Oxfmt writer would
          // change, now that Biome's formatter is disabled. Read-only native check.
          FORMAT_CHECK_STEP,
        ],
      },
      {
        concurrency: 1,
        id: `affected typecheck/test/lint (base ${options.base})`,
        steps: [
          ...(includeRust ? [RUST_FORMAT_STEP] : []),
          {
            command: [
              "bun",
              "run",
              "nx",
              "affected",
              "-t",
              "typecheck,test,lint",
              `--base=${options.base}`,
            ],
            id: `affected typecheck/test/lint (base ${options.base})`,
          },
        ],
      },
    ],
    { fresh: false }
  );

  if (includeRust) {
    phases.push({
      concurrency: 1,
      id: "Rust workspace gate (rust files changed)",
      steps: [
        {
          command: [
            "cargo",
            "clippy",
            "--workspace",
            "--all-targets",
            "--",
            "-D",
            "warnings",
          ],
          id: "Rust workspace lint (rust files changed)",
        },
        {
          command: ["cargo", "test", "--workspace"],
          id: "Rust workspace tests (rust files changed)",
        },
      ],
    });
  }

  return phases;
};

const isRustInput = (file: string): boolean =>
  file.endsWith(".rs") ||
  CARGO_MANIFEST_PATTERN.test(file) ||
  file === "rust-toolchain.toml";

const gitPaths = async (
  command: readonly string[]
): Promise<string[] | undefined> => {
  const result = await runCommand(command, {
    captureOutput: true,
    cwd: process.cwd(),
  });

  if (result.code !== 0) {
    return undefined;
  }

  return result.stdout.split("\0").filter((file) => file.length > 0);
};

const changesSince = async (ref: string): Promise<string[] | undefined> => {
  // Diff the working tree against the base ref directly. This matches how
  // `nx affected --base=<ref>` selects projects by default — its default head is
  // the current file system, not a committed SHA — so the Rust gate and the
  // affected lane react to the same working-tree change set. If a long-diverged
  // branch ever makes the two disagree, this errs toward over-running the gate
  // (a `.rs` file already on the base still counts), which is the safe direction.
  const tracked = await gitPaths([
    "git",
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    ref,
    "--",
  ]);
  const untracked = await gitPaths([
    "git",
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);

  if (tracked === undefined || untracked === undefined) {
    console.warn(
      `check: could not enumerate changes against "${ref}"; running the tools and Rust gates defensively.`
    );
    return undefined;
  }

  return [...tracked, ...untracked];
};

const runCheckCli = async (args: readonly string[]): Promise<void> => {
  const baseArg = args.find((arg) => arg.startsWith(BASE_FLAG));
  const base =
    baseArg === undefined ? DEFAULT_BASE : baseArg.slice(BASE_FLAG.length);
  const phases = await createCheckPhases({
    base,
    changedFiles: await changesSince(base),
  });
  await runVerificationMain(phases);
};

if (import.meta.main) {
  await runCheckCli(process.argv.slice(2));
}
