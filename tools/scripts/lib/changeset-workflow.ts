import { parse } from "yaml";

const BASE_SHA = /^\$\{\{ github\.event\.pull_request\.base\.sha \}\}$/u;
const CHECK = 'bun run changeset:check --base="$CHANGESET_BASE"';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const verifySteps = (source: string): unknown[] => {
  const document: unknown = parse(source);
  const verify =
    isRecord(document) && isRecord(document.jobs)
      ? document.jobs.verify
      : undefined;
  if (
    !(isRecord(verify) && Array.isArray(verify.steps)) ||
    verify.if !== undefined ||
    verify["continue-on-error"] !== undefined
  ) {
    throw new Error("ci.yml must have an unconditional verify job");
  }
  return verify.steps;
};

export const changesetWorkflowCommands = (source: string): string[] => {
  const commands: string[] = [];
  for (const step of verifySteps(source)) {
    if (!isRecord(step) || typeof step.run !== "string") {
      continue;
    }
    const lines = step.run
      .trim()
      .split("\n")
      .map((line) => line.trim());
    if (
      lines.shift() !== "devenv shell -- bash -c '" ||
      lines.shift() !== "set -euo pipefail" ||
      lines.pop() !== "'" ||
      step["continue-on-error"] !== undefined
    ) {
      throw new Error(
        `ci.yml verify: expected blocking devenv command: ${step.run}`
      );
    }
    if (lines.includes(CHECK)) {
      if (
        lines.length !== 1 ||
        step.if !== "github.event_name == 'pull_request'" ||
        !isRecord(step.env) ||
        typeof step.env.CHANGESET_BASE !== "string" ||
        !BASE_SHA.test(step.env.CHANGESET_BASE)
      ) {
        throw new Error(
          "ci.yml changeset:check must use the exact pull-request base SHA"
        );
      }
    } else if (step.if !== undefined) {
      throw new Error(`ci.yml verify: conditional route: ${step.run}`);
    }
    commands.push(...lines);
  }
  const check = commands.indexOf(CHECK);
  if (check === -1 || check >= commands.indexOf("bun run services:up")) {
    throw new Error(
      "ci.yml verify: PR changeset:check must run before services:up"
    );
  }
  return commands;
};
