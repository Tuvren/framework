import { parse } from "yaml";

export const CHANGESET_SUITE = "tools/scripts/changeset-check.test.ts";
const BASE_SHA = /^\$\{\{ github\.event\.pull_request\.base\.sha \}\}$/u;
const CHECK = 'bun run changeset:check --base="$CHANGESET_BASE"';
const TRAILING_SHELL_SPACE = /[ \t\n]+$/u;
// The packages job exercises the whole sequence. Each other runner must
// still check the PR base before starting services or its verification group.
const SEQUENCE: readonly { command: string; condition?: string }[] = [
  { command: "bun install --frozen-lockfile" },
  {
    command: `bun test ${CHANGESET_SUITE}`,
    condition: "matrix.group == 'packages'",
  },
  { command: CHECK, condition: "github.event_name == 'pull_request'" },
  {
    command: "bun run services:up",
    condition: "matrix.group != 'quality' && matrix.group != 'tools'",
  },
  { command: 'bun tools/scripts/verify-ci.ts "$VERIFY_GROUP"' },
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
  const { checks } = document.jobs;
  if (
    !(isRecord(checks) && Array.isArray(checks.steps)) ||
    document.defaults !== undefined ||
    checks.defaults !== undefined ||
    checks.if !== undefined ||
    checks["continue-on-error"] !== undefined
  ) {
    throw new Error(
      "ci.yml must have an unconditional checks job with the default shell"
    );
  }
  const matrix = isRecord(checks.strategy) && checks.strategy.matrix;
  if (
    !isRecord(matrix) ||
    Object.keys(matrix).length !== 1 ||
    !Array.isArray(matrix.group) ||
    !matrix.group.includes("packages")
  ) {
    throw new Error(
      "ci.yml must run the packages group in its verification matrix"
    );
  }
  return checks.steps.filter(isRecord).filter((step) => "run" in step);
};

export const changesetWorkflowCommands = (source: string): string[] => {
  const steps = verifySteps(source);
  if (steps.length !== SEQUENCE.length) {
    throw new Error("ci.yml checks has an unsupported step sequence");
  }
  for (const [index, { command, condition }] of SEQUENCE.entries()) {
    const step = steps[index];
    const run = `devenv shell -- bash -c '\n  set -euo pipefail\n  ${command}\n'`;
    if (
      !step ||
      typeof step.run !== "string" ||
      step.run.replace(TRAILING_SHELL_SPACE, "") !== run
    ) {
      throw new Error(
        `ci.yml checks has an unsupported command at step ${index + 1}. Expected ${command}. PR changeset:check must run before services:up.`
      );
    }
    if (step.if !== condition) {
      throw new Error(
        `ci.yml checks has an unsupported condition on ${command}`
      );
    }
    const allowed = ["name", "if", "run"];
    if (command === CHECK) {
      allowed.push("env");
    }
    for (const key of Object.keys(step)) {
      if (!allowed.includes(key)) {
        throw new Error(
          `ci.yml checks has an unsupported ${key} on ${command}`
        );
      }
    }
    if (
      command === CHECK &&
      (!isRecord(step.env) ||
        Object.keys(step.env).length !== 1 ||
        typeof step.env.CHANGESET_BASE !== "string" ||
        !BASE_SHA.test(step.env.CHANGESET_BASE))
    ) {
      throw new Error(
        "ci.yml changeset:check must use the exact pull-request base SHA"
      );
    }
  }
  return SEQUENCE.map(({ command }) => command);
};
