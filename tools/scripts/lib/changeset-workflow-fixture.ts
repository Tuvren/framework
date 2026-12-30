import { expect } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { changesetWorkflowCommands } from "./changeset-workflow.js";

const FULL_SHA = /^[a-f0-9]{40}$/u;
const REPO = path.resolve(import.meta.dirname, "../../..");
const SUITE = "bun test tools/scripts/changeset-check.test.ts";
const COVERAGE = 'bun run changeset:check --base="$CHANGESET_BASE"';
const START = "bun run services:up";

export const exercisePullRequest = (cwd: string, covered: boolean): void => {
  const commands = changesetWorkflowCommands(
    readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf-8")
  );
  const base = execFileSync("git", ["rev-parse", "master"], {
    cwd,
    encoding: "utf-8",
  }).trim();
  expect(base).toMatch(FULL_SHA);
  mkdirSync(path.join(cwd, "tools/scripts/lib"), { recursive: true });
  for (const file of [
    "tools/scripts/changeset-check.ts",
    "tools/scripts/lib/walk-package-manifests.ts",
  ]) {
    copyFileSync(path.join(REPO, file), path.join(cwd, file));
  }
  symlinkSync(path.join(REPO, "node_modules"), path.join(cwd, "node_modules"));
  const manifest = path.join(cwd, "package.json");
  const workspace: unknown = JSON.parse(readFileSync(manifest, "utf-8"));
  if (workspace === null || typeof workspace !== "object") {
    throw new Error("missing fixture workspace");
  }
  const production: unknown = JSON.parse(
    readFileSync(path.join(REPO, "package.json"), "utf-8")
  );
  expect(production).toMatchObject({
    scripts: { "changeset:check": "bun tools/scripts/changeset-check.ts" },
  });
  writeFileSync(
    manifest,
    JSON.stringify({
      ...workspace,
      scripts: { "changeset:check": "bun tools/scripts/changeset-check.ts" },
    })
  );

  const trace: string[] = [];
  for (const command of commands) {
    trace.push(command);
    if (command === SUITE) {
      const result = spawnSync(
        process.execPath,
        [
          ...command.split(" ").slice(1),
          "-t",
          "fails when a changed public package has no changeset",
        ],
        { cwd: REPO, encoding: "utf-8" }
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("1 pass");
    } else if (command === COVERAGE) {
      const result = spawnSync(
        process.execPath,
        ["run", "changeset:check", `--base=${base}`],
        { cwd, encoding: "utf-8" }
      );
      expect(result.status, result.stderr).toBe(covered ? 0 : 1);
      if (result.status !== 0) {
        expect(result.stderr).toContain(
          "publishable package changes lack direct changesets"
        );
        expect(result.stderr).toContain("@tuvren/public-a");
        break;
      }
      expect(result.stdout).toContain(
        "direct changeset coverage for 1 publishable package"
      );
    } else if (command === START) {
      break;
    }
  }
  expect(trace).toEqual([
    "bun install --frozen-lockfile",
    SUITE,
    COVERAGE,
    ...(covered ? [START] : []),
  ]);
  expect(commands.at(-1)).toBe(
    'bun tools/scripts/verify-ci.ts "$VERIFY_GROUP"'
  );
};
