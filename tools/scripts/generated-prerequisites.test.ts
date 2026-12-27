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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCheckPhases } from "./check.js";
import { createCodegenPhases } from "./codegen.js";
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

const isUnknownRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const requireObject = (
  value: unknown,
  label: string
): Record<string, unknown> => {
  if (!isUnknownRecord(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
};

afterEach(() => {
  for (const directory of scratchDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("generated prerequisite phase", () => {
  test("uses the cache by default and bypasses it for a fresh lane", () => {
    expect(GENERATED_PREREQUISITE_PROJECT).toBe("kernel-interop-grpc");
    expect(createGeneratedPrerequisitePhase({ fresh: false }).steps).toEqual([
      {
        command: ["bun", "run", "nx", "run", "kernel-interop-grpc:codegen"],
        id: "kernel interop generated prerequisite",
      },
    ]);
    expect(createGeneratedPrerequisitePhase({ fresh: true }).steps).toEqual([
      {
        command: [
          "bun",
          "run",
          "nx",
          "run",
          "kernel-interop-grpc:codegen",
          "--skipNxCache",
        ],
        id: "kernel interop generated prerequisite",
      },
    ]);
  });

  test("places generation before authority validation", () => {
    const authorityPhase: VerificationPhase = {
      id: "authority validation",
      steps: [],
    };

    const phases = prependGeneratedPrerequisitePhase([authorityPhase], {
      fresh: false,
    });

    expect(phases.map((phase) => phase.id)).toEqual([
      "generated prerequisites",
      "authority validation",
    ]);
  });

  test("every executable lane factory prepends the shared cached prerequisite", () => {
    const expected = createGeneratedPrerequisitePhase({ fresh: false });
    const plans: readonly [string, readonly VerificationPhase[]][] = [
      [
        "check",
        createCheckPhases({
          base: "generated-prerequisite-test",
          includeRust: false,
        }),
      ],
      ["codegen", createCodegenPhases()],
      ["verify-kernel", createKernelVerificationPhases({ fresh: false })],
      ["verify", createVerificationPhases()],
    ];

    for (const [lane, phases] of plans) {
      expect(phases[0], lane).toEqual(expected);
    }
  });

  for (const fresh of [false, true]) {
    test(`${fresh ? "fresh" : "cached"} kernel durability tests require a successful private adapter build`, async () => {
      const phases = createKernelVerificationPhases({ fresh });
      expect(phases[0]).toEqual(createGeneratedPrerequisitePhase({ fresh }));

      const target = "kernel-typescript-conformance-adapter:build";
      const buildsAdapter = (step: VerificationStep): boolean =>
        step.command.includes(target);
      const steps = phases.flatMap((phase) => phase.steps);
      const builds = steps.filter(buildsAdapter);
      expect(builds.map((step) => step.command)).toEqual([
        [
          "bun",
          "run",
          "nx",
          "run",
          target,
          ...(fresh ? ["--skipNxCache"] : []),
        ],
      ]);
      const buildPhase = phases.find((phase) =>
        phase.steps.some(buildsAdapter)
      );
      expect(buildPhase?.concurrency).toBe(1);

      const executed: VerificationStep[] = [];
      const results = await runVerificationPhases(phases, {
        executeStep: (step) => {
          executed.push(step);
          return buildsAdapter(step) ? 23 : 0;
        },
      });
      expect(results.at(-1)?.code).toBe(23);
      expect(executed.at(-1)).toBe(builds[0]);
      const certification = executed.find((step) =>
        step.command.includes("conformance")
      );
      const projects = certification?.command.flatMap((arg) => arg.split(","));
      for (const project of [
        "kernel-typescript-certification",
        "kernel-typescript-sqlite-certification",
        "kernel-typescript-postgres-certification",
      ]) {
        expect(projects).toContain(project);
      }
      for (const suite of [
        "tools/conformance/harness/test/durable-barrier.test.ts",
        "tools/conformance/harness/test/durable-crash.test.ts",
      ]) {
        const reader = steps.find((step) => step.command.includes(suite));
        expect(reader?.command.slice(0, 2), suite).toEqual(["bun", "test"]);
        expect(executed, suite).not.toContain(reader);
      }
    });
  }

  test("artifact-writing freshness guardrails run in isolated phases", () => {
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
    const scratch = createScratchDirectory();
    const generatedDirectory = path.join(
      scratch,
      "generated",
      "kernel-interop"
    );
    const phases = createCheckPhases({
      base: "generated-prerequisite-test",
      includeRust: false,
    }).slice(0, 2);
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
    const phases = createCheckPhases({
      base: "generated-prerequisite-test",
      includeRust: false,
    }).slice(0, 2);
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
    const projectPath = path.join(REPO_ROOT, "spec/interop/project.json");
    const parsed: unknown = JSON.parse(readFileSync(projectPath, "utf-8"));
    const project = requireObject(parsed, projectPath);
    const targets = requireObject(project.targets, `${projectPath}#targets`);
    const codegen = requireObject(targets.codegen, `${projectPath}#codegen`);

    expect(codegen.outputs).toEqual([
      "{workspaceRoot}/typescript/kernel/grpc-client/src/lib/generated/kernel-interop",
    ]);
  });
});
