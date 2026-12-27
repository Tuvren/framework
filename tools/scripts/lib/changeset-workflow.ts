import { parse } from "yaml";

export const CHANGESET_SUITE = "tools/scripts/changeset-check.test.ts";
const BASE_SHA = /^\$\{\{ github\.event\.pull_request\.base\.sha \}\}$/u;
const CHECK = 'bun run changeset:check --base="$CHANGESET_BASE"';
const TRAILING_SHELL_SPACE = /[ \t\n]+$/u;
const SEQUENCE = [
  ["bun install --frozen-lockfile", `bun test ${CHANGESET_SUITE}`],
  [CHECK],
  ["bun run services:up", "bun run verify"],
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const verifySteps = (source: string): Record<string, unknown>[] => {
  const document: unknown = parse(source);
  if (
    !(isRecord(document) && isRecord(document.on)) ||
    document.on.pull_request !== null ||
    !isRecord(document.jobs)
  ) {
    throw new Error("ci.yml must run on pull_request");
  }
  const { verify } = document.jobs;
  if (
    !(isRecord(verify) && Array.isArray(verify.steps)) ||
    document.defaults !== undefined ||
    verify.defaults !== undefined ||
    verify.if !== undefined ||
    verify["continue-on-error"] !== undefined
  ) {
    throw new Error(
      "ci.yml must have an unconditional verify job with the default shell"
    );
  }
  return verify.steps.filter(isRecord).filter((step) => "run" in step);
};

export const changesetWorkflowCommands = (source: string): string[] => {
  const steps = verifySteps(source);
  if (steps.length !== SEQUENCE.length) {
    throw new Error(
      "ci.yml verify: unsupported step sequence; require install/test, PR changeset:check, then services:up/verify"
    );
  }
  for (const [index, step] of steps.entries()) {
    const commands = SEQUENCE[index] ?? [];
    const run = `devenv shell -- bash -c '\n  set -euo pipefail\n  ${commands.join("\n  ")}\n'`;
    if (
      typeof step.run !== "string" ||
      step.run.replace(TRAILING_SHELL_SPACE, "") !== run
    ) {
      throw new Error(
        `ci.yml verify: unsupported command at step ${index + 1}; expected ${commands.join(" then ")}, PR changeset:check must run before services:up; got ${String(step.run)}`
      );
    }
    const diagnosis = commands[0] === CHECK;
    const allowed = diagnosis ? ["name", "if", "env", "run"] : ["name", "run"];
    for (const key of Object.keys(step)) {
      if (!allowed.includes(key)) {
        throw new Error(
          `ci.yml verify: unsupported ${key} on ${commands.join(" then ")}`
        );
      }
    }
    if (
      diagnosis &&
      (step.if !== "github.event_name == 'pull_request'" ||
        !isRecord(step.env) ||
        Object.keys(step.env).length !== 1 ||
        typeof step.env.CHANGESET_BASE !== "string" ||
        !BASE_SHA.test(step.env.CHANGESET_BASE))
    ) {
      throw new Error(
        "ci.yml changeset:check must use the exact pull-request base SHA"
      );
    }
  }
  return SEQUENCE.flat();
};
