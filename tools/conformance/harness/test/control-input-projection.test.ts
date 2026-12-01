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

/**
 * Regression probes for validator-inventory control-step projection alignment.
 *
 * Compile-time certification rules validate control-step inputs after
 * synthesizing barrier/release arguments and injecting the synthetic runner
 * instance handle for instance-consuming controls. The precompiled validator
 * inventory must project exactly those transformed inputs: projecting raw
 * step arguments compiles validators for schemas the compiler never uses and
 * misses the schemas it does use, so compile-time validation of a divergent
 * control step would fail closed with MissingPrecompiledValidatorError even
 * though the plan is valid.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { createControlInputValidation } from "../../plan-compiler/control-input.ts";
import {
  COMPILE_TIME_CONTROL_INSTANCE,
  compileTimeControlStepInput,
} from "../core/control-input.ts";
import { MissingPrecompiledValidatorError } from "../precompiled-validators.ts";

const root = path.resolve(import.meta.dirname, "../../../..");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (relative: string): unknown =>
  JSON.parse(readFileSync(path.join(root, relative), "utf8"));

const catalogOperations = (): Map<string, Record<string, unknown>> => {
  const operations = new Map<string, Record<string, unknown>>();
  for (const catalogPath of [
    "spec/conformance/kernel/operations.json",
    "spec/conformance/kernel/legacy-operations.json",
  ]) {
    const catalog = readJson(catalogPath);
    if (!(isRecord(catalog) && Array.isArray(catalog.operations))) {
      throw new Error(`${catalogPath} is malformed`);
    }
    for (const operation of catalog.operations.filter(isRecord)) {
      operations.set(String(operation.operationId), operation);
    }
  }
  return operations;
};

test("compileTimeControlStepInput synthesizes barrier arguments instead of raw step arguments", () => {
  const step = {
    operation: "kernel.barrier.arm",
    action: "barrier",
    arguments: {},
    barrierId: "writers",
    seam: "commit",
    participants: ["a", "b"],
  };
  const input = compileTimeControlStepInput(undefined, step as never);
  expect(input).toEqual({
    barrierId: "writers",
    seam: "commit",
    participants: ["a", "b"],
  });
});

test("compileTimeControlStepInput injects the synthetic instance over plan-authored instance refs", () => {
  const consuming = {
    operationId: "test.control",
    kind: "control",
    handles: { consumes: ["instance"] },
    input: {
      type: "object",
      properties: { instance: { type: "string" }, mode: { type: "string" } },
      required: ["instance"],
    },
  };
  const step = {
    operation: "test.control",
    arguments: { instance: { $ref: "capture.instance" }, mode: "throw" },
  };
  const input = compileTimeControlStepInput(consuming as never, step as never);
  // Compile-time validation overwrites any plan-authored instance entry with
  // the synthetic runner handle, so the projected schema keeps the concrete
  // instance property schema instead of widening it to `true` for a $ref.
  expect(input).toEqual({
    instance: COMPILE_TIME_CONTROL_INSTANCE,
    mode: "throw",
  });
});

test("compileTimeControlStepInput leaves non-consuming control arguments untouched", () => {
  const plain = {
    operationId: "test.other",
    kind: "control",
    input: { type: "object" },
  };
  const step = {
    operation: "test.other",
    arguments: { mode: "throw" },
  };
  expect(compileTimeControlStepInput(plain as never, step as never)).toEqual({
    mode: "throw",
  });
});

test("every compile-time validated control input resolves a precompiled projected validator", async () => {
  const operations = catalogOperations();
  const encoding = readJson(
    "tools/schemas/conformance-observation-encoding.schema.json"
  );
  const validation = createControlInputValidation(encoding);

  const planFiles: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith(".json")) {
        planFiles.push(full);
      }
    }
  };
  for (const area of await readdir(path.join(root, "spec/conformance"), {
    withFileTypes: true,
  })) {
    if (!area.isDirectory()) {
      continue;
    }
    const plans = path.join(root, "spec/conformance", area.name, "plans");
    try {
      await walk(plans);
    } catch {
      // Areas without a plans directory contribute no compile-time inputs.
    }
  }
  expect(planFiles.length).toBeGreaterThan(0);

  let validatedControlInputs = 0;
  let validatedStartInputs = 0;
  const misses: string[] = [];
  for (const file of planFiles) {
    const plan = JSON.parse(readFileSync(file, "utf8"));
    if (!(isRecord(plan) && Array.isArray(plan.checks))) {
      continue;
    }
    for (const check of plan.checks.filter(isRecord)) {
      for (const step of (Array.isArray(check.steps) ? check.steps : []).filter(
        isRecord
      )) {
        if (step.arguments === undefined) {
          continue;
        }
        const operation =
          typeof step.operation === "string"
            ? operations.get(step.operation)
            : undefined;
        const attempt = (
          probe: () => string | undefined,
          label: string
        ): void => {
          try {
            probe();
          } catch (error) {
            if (error instanceof MissingPrecompiledValidatorError) {
              misses.push(
                `${path.relative(root, file)}:${String(check.checkId)}:${label} ${error.message}`
              );
              return;
            }
            throw error;
          }
        };
        if (operation?.kind === "control") {
          validatedControlInputs += 1;
          const input = compileTimeControlStepInput(
            operation as never,
            step as never
          );
          attempt(
            () =>
              validation.controlInputProblem(operation as never, input, true),
            `control:${String(step.operation)}`
          );
        }
        if (step.action === "start") {
          validatedStartInputs += 1;
          attempt(
            () =>
              validation.operationInputProblem(
                operation as never,
                step.arguments,
                true
              ),
            `start:${String(step.operation)}`
          );
        }
      }
    }
  }

  // The probe is only meaningful when real plans actually exercise both
  // compile-time validation paths.
  expect(validatedControlInputs).toBeGreaterThan(0);
  expect(validatedStartInputs).toBeGreaterThan(0);
  expect(misses).toEqual([]);
});
