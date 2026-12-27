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

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { markdown } from "bun";

import { createCheckPhases, WORKSPACE_LINT_STEP } from "./check.js";
import { FORMAT_CHECK_STEP } from "./verify.js";
import type { VerificationPhase, VerificationStep } from "./verify.js";

const WORKSPACE_CHECKS = [WORKSPACE_LINT_STEP, FORMAT_CHECK_STEP];
const UNCONDITIONAL = /\b(?:always|unconditional(?:ly)?|every run)\b/iu;
const CONDITIONAL =
  /\b(?:if|when|unless|conditional(?:ly)?|optional(?:ly)?|affected|(?<!\bread-)only)\b/iu;
const READ_ONLY = /\bread-only\b/u;

const workspaceClaims = (source: string): string[] => {
  const claims: string[] = [];
  let inSection = false;
  markdown.render(source, {
    codespan: (command) => `\`${command}\``,
    html: () => null,
    heading: (heading) => {
      inSection =
        heading.includes("`bun run check`") &&
        UNCONDITIONAL.test(heading) &&
        !CONDITIONAL.test(heading);
      return null;
    },
    listItem: (item, { depth }) => {
      if (inSection && depth === 0) {
        claims.push(item);
      }
      return null;
    },
    list: (_, { depth }) => {
      if (depth === 0) {
        inSection = false;
      }
      return null;
    },
  });
  return claims;
};

const checkPlan = async (changedFiles: readonly string[] | undefined) =>
  await createCheckPhases({ base: "master", changedFiles });

const beforeAffected = (phases: readonly VerificationPhase[]) => {
  const affected = phases.findIndex((phase) =>
    phase.steps.some(({ command }) =>
      isDeepStrictEqual(command, [
        "bun",
        "run",
        "nx",
        "affected",
        "-t",
        "typecheck,test,lint",
        "--base=master",
      ])
    )
  );
  if (affected === -1) {
    throw new Error("check plan missing affected typecheck/test/lint phase");
  }
  return phases.slice(0, affected).flatMap((phase) => phase.steps);
};

const commandFor = (step: VerificationStep) => `\`${step.command.join(" ")}\``;

const guidanceProblems = (
  file: string,
  claims: readonly string[],
  phases: readonly VerificationPhase[]
): string[] => {
  const plan = beforeAffected(phases);
  const problems: string[] = [];
  for (const step of WORKSPACE_CHECKS) {
    const claim = claims.find((item) => item.includes(commandFor(step)));
    if (
      claim !== undefined &&
      step === FORMAT_CHECK_STEP &&
      !READ_ONLY.test(claim)
    ) {
      problems.push(`${file}: ${step.id} item must say "read-only"`);
    } else if (claim === undefined || CONDITIONAL.test(claim)) {
      problems.push(
        `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`
      );
    }
    if (
      !plan.some((actual) => isDeepStrictEqual(actual.command, step.command))
    ) {
      problems.push(`${file}: check plan missing or changed ${step.id}`);
    }
  }
  return problems;
};

for (const file of ["README.md", "AGENTS.md"]) {
  const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf-8");
  const claims = workspaceClaims(text);

  test(`${file} matches the unconditional check plan`, async () => {
    const plans = await Promise.all([
      checkPlan([]),
      checkPlan(["tools/tsconfig.json"]),
      checkPlan(["rust-toolchain.toml"]),
      checkPlan(["tools/tsconfig.json", "rust-toolchain.toml"]),
      checkPlan(undefined),
    ]);
    for (const plan of plans) {
      expect(guidanceProblems(file, claims, plan)).toEqual([]);
    }
  });

  const list = claims.map((item) => `- ${item}`).join("\n");
  const section = `### \`bun run check\` always runs both workspace checks\n\n${list}`;

  test(`${file} accepts rewording and ignores earlier mentions outside the list`, async () => {
    const reworded = `For formatting alone, use \`bun run format:check\`.\n\n${section.replace(READ_ONLY, "**read-only**")}`;
    expect(
      guidanceProblems(file, workspaceClaims(reworded), await checkPlan([]))
    ).toEqual([]);
  });

  test(`${file} rejects hidden, unrelated or conditional workspace lists`, async () => {
    const plan = await checkPlan([]);
    for (const changed of [
      `<!--\n${section}\n-->`,
      `### Other commands\n\n${list}`,
      section.replace("always", "sometimes"),
    ]) {
      expect(guidanceProblems(file, workspaceClaims(changed), plan)).toEqual(
        WORKSPACE_CHECKS.map(
          (step) =>
            `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`
        )
      );
    }
  });

  test(`${file} rejects workspace lint limited to Rust changes`, async () => {
    const lint = commandFor(WORKSPACE_LINT_STEP);
    const changed = claims.map((item) =>
      item.includes(lint)
        ? `${lint} — lint the whole workspace only after Rust changes`
        : item
    );
    expect(guidanceProblems(file, changed, await checkPlan([]))).toEqual([
      `${file}: expected unconditional step: ${WORKSPACE_LINT_STEP.id} (${WORKSPACE_LINT_STEP.command.join(" ")})`,
    ]);
  });

  for (const step of WORKSPACE_CHECKS) {
    test(`${file} detects omitted or conditional ${step.id}`, async () => {
      const plan = await checkPlan([]);
      const omitted = claims.filter((item) => !item.includes(commandFor(step)));
      const conditional = claims.map((item) =>
        item.includes(commandFor(step))
          ? `${item} Only for affected projects.`
          : item
      );
      for (const changed of [omitted, conditional]) {
        expect(guidanceProblems(file, changed, plan)).toEqual([
          `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`,
        ]);
      }
    });

    test(`${file} detects missing or replaced ${step.id} in the plan alone`, async () => {
      const plan = await checkPlan([]);
      const command =
        step === FORMAT_CHECK_STEP
          ? ["bun", "run", "format"]
          : ["bun", "run", "nx", "affected", "-t", "lint"];
      for (const replacement of [[], [{ ...step, command }]]) {
        const changed = plan.map((phase) => ({
          ...phase,
          steps: phase.steps.flatMap((actual) =>
            actual.id === step.id ? replacement : [actual]
          ),
        }));
        expect(guidanceProblems(file, claims, changed)).toEqual([
          `${file}: check plan missing or changed ${step.id}`,
        ]);
      }
      expect(guidanceProblems(file, claims, plan)).toEqual([]);
    });
  }

  test(`${file} requires the format:check command and literal read-only term`, async () => {
    const plan = await checkPlan([]);
    const format = commandFor(FORMAT_CHECK_STEP);
    const writer = workspaceClaims(section.replace(format, "`bun run format`"));
    expect(guidanceProblems(file, writer, plan)).toEqual([
      `${file}: expected unconditional step: ${FORMAT_CHECK_STEP.id} (${FORMAT_CHECK_STEP.command.join(" ")})`,
    ]);

    const withDescription = (description: string) =>
      claims.map((item) =>
        item.includes(format) ? `${format} — ${description}` : item
      );
    for (const description of [
      "apply Oxfmt fixes to files without writing backups",
      "rewrites unformatted files in place",
      "read only",
      "without rewriting",
    ]) {
      expect(
        guidanceProblems(file, withDescription(description), plan)
      ).toEqual([`${file}: ${FORMAT_CHECK_STEP.id} item must say "read-only"`]);
    }
    const valid = withDescription(
      "run Oxfmt in read-only mode; it never writes files in place"
    );
    expect(guidanceProblems(file, valid, plan)).toEqual([]);
  });
}
