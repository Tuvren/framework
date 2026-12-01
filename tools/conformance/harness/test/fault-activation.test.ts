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
import path from "node:path";

import {
  controlConsumesInstance,
  controlInputProblem,
} from "../../plan-compiler/control-input.ts";
import { createFaultActivationTracker } from "../fault-activation.ts";
import { MissingPrecompiledValidatorError } from "../precompiled-validators.ts";

const root = path.resolve(import.meta.dirname, "../../../..");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Read one real catalogued operation from checked-in authority. Synthetic
 * control operations have no precompiled validator: production control-input
 * validation is intentionally fail-closed over the generated inventory, so
 * these tests exercise the exact schemas the runner validates.
 */
const readCatalogOperation = (operationId: string): unknown => {
  const catalog: unknown = JSON.parse(
    readFileSync(
      path.join(root, "spec/conformance/kernel/operations.json"),
      "utf8"
    )
  );
  if (!(isRecord(catalog) && Array.isArray(catalog.operations))) {
    throw new Error("kernel operations catalog is malformed");
  }
  const operation = catalog.operations.find(
    (entry) => isRecord(entry) && entry.operationId === operationId
  );
  if (operation === undefined) {
    throw new Error(`catalog no longer catalogues ${operationId}`);
  }
  return operation;
};

test("shared controls and fault activation use catalog metadata across ports", () => {
  // kernel.fault.arm is the real catalogued arming control whose token outcome
  // the fault tracker below matches; its input schema is in the precompiled
  // catalog-input inventory.
  const operation = readCatalogOperation("kernel.fault.arm") as Parameters<
    typeof controlInputProblem
  >[0] & { kind: string };
  expect(operation?.kind).toBe("control");
  expect(controlConsumesInstance(operation)).toBe(true);
  const validInput = {
    instance: "owned-instance",
    mode: "throw",
    occurrence: 1,
    point: "before-commit",
    selector: {},
  };
  expect(controlInputProblem(operation, validInput)).toBeUndefined();
  expect(controlInputProblem(operation, {})).toContain("instance");
  expect(controlConsumesInstance({ ...operation, kind: "syscall" })).toBe(
    false
  );
  // Fail-closed production behavior is meaningful: a schema outside the
  // checked-in precompiled inventory must throw rather than silently compile.
  const synthetic = {
    ...operation,
    input: {
      additionalProperties: false,
      properties: { instance: { type: "string" } },
      required: ["instance"],
      type: "object",
    },
  };
  expect(() =>
    controlInputProblem(synthetic, { instance: "owned-instance" })
  ).toThrow(MissingPrecompiledValidatorError);
  const faults = createFaultActivationTracker();
  const token = "arming-1";
  const point = "storage-boundary";
  faults.arm(
    { mode: "throw", occurrence: 1, point, selector: {} },
    { kind: "result", value: { result: { token } } },
    "storage_interrupted"
  );
  expect(faults.isFaultOutcome("storage_interrupted")).toBe(true);
  expect(
    faults.observe({
      error: {
        code: "another_error",
        details: { point, token },
        message: "other",
      },
      kind: "error",
    })
  ).toBe(false);
  expect(faults.missing()).toEqual([token]);
  expect(
    faults.observe({
      error: {
        code: "storage_interrupted",
        details: { point, token },
        message: "injected",
      },
      kind: "error",
    })
  ).toBe(true);
  expect(faults.missing()).toEqual([]);
});

test("a blocked fault activates only after a matching receipt and forced death in the same epoch", () => {
  const faults = createFaultActivationTracker();
  faults.arm(
    { mode: "block", occurrence: 1, point: "before-commit", selector: {} },
    { kind: "result", value: { result: { token: "armed" } } },
    "storage_interrupted",
    "primary",
    3
  );
  expect(faults.missing()).toEqual(["armed"]);
  expect(
    faults.receipt(
      { token: "other", phase: "before-commit", processEpoch: 3 },
      3
    )
  ).toBe(false);
  expect(
    faults.receipt({ token: "armed", phase: "wrong", processEpoch: 3 }, 3)
  ).toBe(false);
  expect(
    faults.receipt(
      { token: "armed", phase: "before-commit", processEpoch: 2 },
      3
    )
  ).toBe(false);
  expect(
    faults.receipt(
      { token: "armed", phase: "before-commit", processEpoch: 3 },
      3
    )
  ).toBe(true);
  expect(faults.missing()).toEqual(["armed"]);
  faults.death(2, { code: null, signal: "SIGKILL" });
  faults.death(3, { code: 0, signal: null });
  expect(faults.missing()).toEqual(["armed"]);
  faults.death(3, { code: null, signal: "SIGKILL" });
  expect(faults.missing()).toEqual([]);
});

test("fault receipts and process death do not alias across processes with the same token and epoch", () => {
  const faults = createFaultActivationTracker();
  const input = {
    mode: "block",
    occurrence: 1,
    point: "before-commit",
    selector: {},
  };
  const outcome = {
    kind: "result" as const,
    value: { result: { token: "fault-1" } },
  };
  faults.arm(input, outcome, "storage_interrupted", "primary");
  faults.arm(input, outcome, "storage_interrupted", "second");
  const receipt = { token: "fault-1", phase: "before-commit", processEpoch: 1 };
  expect(faults.receipt(receipt, 1, "primary")).toBe(true);
  expect(faults.receipt(receipt, 1, "second")).toBe(true);
  faults.death(1, { code: null, signal: "SIGKILL" }, "primary");
  expect(faults.missing()).toEqual(["second:fault-1"]);
  faults.death(1, { code: null, signal: "SIGKILL" }, "second");
  expect(faults.missing()).toEqual([]);
});

test("fault tokens can recur after respawn without confusing process epochs", () => {
  const faults = createFaultActivationTracker();
  const input = {
    mode: "block",
    occurrence: 1,
    point: "before-commit",
    selector: {},
  };
  const outcome = {
    kind: "result" as const,
    value: { result: { token: "fault-1" } },
  };
  faults.arm(input, outcome, "storage_interrupted", "second", 1);
  faults.arm(input, outcome, "storage_interrupted", "second", 2);
  expect(
    faults.receipt(
      { token: "fault-1", phase: "before-commit", processEpoch: 1 },
      1,
      "second"
    )
  ).toBe(true);
  expect(
    faults.receipt(
      { token: "fault-1", phase: "before-commit", processEpoch: 2 },
      2,
      "second"
    )
  ).toBe(true);
  faults.death(1, { code: null, signal: "SIGKILL" }, "second");
  expect(faults.missing()).toEqual(["second:2:fault-1"]);
  faults.death(2, { code: null, signal: "SIGKILL" }, "second");
  expect(faults.missing()).toEqual([]);
});
