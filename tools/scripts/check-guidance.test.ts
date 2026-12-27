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

import { createCheckPhases, WORKSPACE_LINT_STEP } from "./check.js";
import { FORMAT_CHECK_STEP } from "./verify.js";
import type { VerificationStep } from "./verify.js";

const WORKSPACE_CHECKS = [WORKSPACE_LINT_STEP, FORMAT_CHECK_STEP];
const CHECK_LIST =
  /^(?:- )?`bun run check` always runs these workspace checks before affected targets:(?:\r?\n){1,2}(?<checks>(?: *- .+(?:\r?\n|$))+)/mu;

const beforeAffected = async (changedFiles: readonly string[]) => {
  const phases = await createCheckPhases({ base: "master", changedFiles });
  const affected = phases.findIndex((phase) =>
    phase.steps.some(({ command }) => command.includes("affected"))
  );
  return phases.slice(0, Math.max(0, affected)).flatMap((phase) => phase.steps);
};

const statement = (step: VerificationStep): string =>
  `- \`${step.command.join(" ")}\` — ${step.id}`;

const guidanceProblems = (
  file: string,
  text: string,
  plan: readonly VerificationStep[]
): string[] => {
  const list = CHECK_LIST.exec(text)?.groups?.checks ?? "";
  const claims = new Set(list.split("\n").map((line) => line.trim()));
  const problems: string[] = [];
  for (const step of WORKSPACE_CHECKS) {
    if (!claims.has(statement(step))) {
      problems.push(
        `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`
      );
    }
    if (!plan.some((actual) => isDeepStrictEqual(actual, step))) {
      problems.push(`${file}: check plan missing or changed ${step.id}`);
    }
  }
  return problems;
};

for (const file of ["README.md", "AGENTS.md"]) {
  const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf-8");

  test(`${file} matches the unconditional check plan`, async () => {
    const plans = await Promise.all([
      beforeAffected([]),
      beforeAffected(["tools/tsconfig.json"]),
      beforeAffected(["rust-toolchain.toml"]),
      beforeAffected(["tools/tsconfig.json", "rust-toolchain.toml"]),
    ]);
    for (const plan of plans) {
      expect(guidanceProblems(file, text, plan)).toEqual([]);
    }
  });

  for (const step of WORKSPACE_CHECKS) {
    test(`${file} detects omitted or conditional ${step.id}`, async () => {
      const plan = await beforeAffected([]);
      const omitted = text
        .split("\n")
        .filter((line) => line.trim() !== statement(step))
        .join("\n");
      const conditional = text.replace(
        statement(step),
        `${statement(step)} only for affected projects`
      );
      for (const changed of [omitted, conditional]) {
        expect(guidanceProblems(file, changed, plan)).toEqual([
          `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`,
        ]);
      }
    });

    test(`${file} detects missing or replaced ${step.id} in the plan alone`, async () => {
      const plan = await beforeAffected([]);
      const removed = plan.filter(({ id }) => id !== step.id);
      const command =
        step === FORMAT_CHECK_STEP
          ? ["bun", "run", "format"]
          : ["bun", "run", "nx", "affected", "-t", "lint"];
      for (const changed of [removed, [...removed, { ...step, command }]]) {
        expect(guidanceProblems(file, text, changed)).toEqual([
          `${file}: check plan missing or changed ${step.id}`,
        ]);
      }
      expect(guidanceProblems(file, text, plan)).toEqual([]);
    });
  }

  test(`${file} rejects write mode in either the command or its description`, async () => {
    const plan = await beforeAffected([]);
    for (const changed of [
      text.replace("`bun run format:check`", "`bun run format`"),
      text.replace("(read-only)", "(writes files)"),
    ]) {
      expect(guidanceProblems(file, changed, plan)).toEqual([
        `${file}: expected unconditional step: ${FORMAT_CHECK_STEP.id} (${FORMAT_CHECK_STEP.command.join(" ")})`,
      ]);
    }
  });
}
