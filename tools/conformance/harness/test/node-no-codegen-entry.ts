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
 * Portable-core validation lane bundled to plain ESM and executed under
 * `node --disallow-code-generation-from-strings`.
 *
 * The lane proves the portable conformance core and every precompiled
 * standalone validator execute without eval/new Function code generation:
 *
 * - every exported precompiled validator across every generated family is
 *   invoked so a validator that secretly required runtime codegen would
 *   throw here even if no bun-lane test happened to call it;
 * - representative portable logic runs end to end: control-input validation
 *   and schema projection against the real catalogued kernel.fault.arm
 *   authority, observation-encoding validation through the injected compiler
 *   seam, lossless adapter-frame rejection, assertion evaluation, observation
 *   normalization/integrity helpers, negative-control classification helpers,
 *   and the barrier/control argument transformation certification rules use.
 *
 * Authority JSON is imported as data and inlined at bundle time, so the lane
 * always exercises current checked-in authority without filesystem access at
 * runtime. What this lane cannot prove remains covered elsewhere: full
 * certificate/plan assessment composition (requires authority sources and
 * filesystem reads) is exercised by validate-plans and the harness suites,
 * runtime Ajv equality of every verdict is proven by
 * precompiled-validator-equality.test.ts, and browser-target neutrality of
 * the portable core entry point is proven by kernel-integrity.test.ts.
 */

import legacyOperationsJson from "../../../../spec/conformance/kernel/legacy-operations.json";
import operationsJson from "../../../../spec/conformance/kernel/operations.json";
import encodingSchemaJson from "../../../schemas/conformance-observation-encoding.schema.json";
import { META_CONFORMANCE_SCHEMA_VALID_SCHEMA } from "../../meta-conformance/schema-valid-fixture.js";
import { evaluateAssertions } from "../core/assertion-evaluation.js";
import {
  compileTimeControlStepInput,
  createControlInputValidationWithCompiler,
  projectedSchema,
} from "../core/control-input.js";
import { observationBytes } from "../core/kernel-integrity.js";
import { assertLosslessFrame } from "../core/lossless-frame.js";
import {
  failingAssertions,
  locateDesignated,
} from "../core/negative-controls.js";
import { normalizeObservation } from "../core/observation-comparison.js";
import { createObservationEncodingValidationWithCompiler } from "../core/observation-encoding.js";
import { barrierControlArguments } from "../core/plan-barrier-rules.js";
import { assertUndetectedClaimsMatch } from "../core/profile.js";
import { canonicalSchemaKey } from "../core/schema-key.js";
import {
  adapterManifestValidator,
  adapterProtocolDefinitionValidators,
  certificationEvidenceContractValidator,
  certificationRegistryValidators,
  conformancePlanValidator,
  controlInputValidatorEntries,
  fixtureManifestValidators,
  generatedValidatorInventory,
  type GeneratedValidator,
  observationValidatorEntries,
  schemaValidValidatorEntries,
} from "../generated/validators/index.js";
import {
  precompiledControlInputValidator,
  precompiledErrorsText,
  precompiledObservationValidator,
  precompiledSchemaValidValidator,
} from "../precompiled-validators.js";

const problems: string[] = [];
const requireLane = (condition: boolean, label: string): void => {
  if (!condition) {
    problems.push(label);
  }
};
const expectThrow = (probe: () => void, label: string): void => {
  try {
    probe();
  } catch {
    return;
  }
  problems.push(`${label} did not throw`);
};

// --- 1. Every precompiled validator across every family executes in this lane.
const families: Record<
  string,
  readonly (readonly [string, GeneratedValidator])[]
> = {
  adapterProtocol: Object.entries(adapterProtocolDefinitionValidators),
  certificationRegistry: Object.entries(certificationRegistryValidators),
  controlInput: controlInputValidatorEntries,
  fixtureManifest: Object.entries(fixtureManifestValidators),
  observation: observationValidatorEntries,
  schemaValid: schemaValidValidatorEntries,
};
const singletons: readonly (readonly [string, GeneratedValidator])[] = [
  ["adapterManifest", adapterManifestValidator],
  ["certificationEvidenceContract", certificationEvidenceContractValidator],
  ["conformancePlan", conformancePlanValidator],
];
const probes: readonly unknown[] = [
  undefined,
  null,
  {},
  [],
  "",
  0,
  "probe",
  { $bytes: "0a0b" },
];
let executed = 0;
let acceptedSomewhere = 0;
const breakdown: string[] = [];
for (const [family, entries] of [
  ...Object.entries(families),
  ["singletons", singletons] as const,
]) {
  let familyCount = 0;
  for (const [key, validator] of entries) {
    familyCount += 1;
    executed += 1;
    let accepted = false;
    for (const probe of probes) {
      let verdict: boolean;
      try {
        verdict = validator(probe) === true;
      } catch (error) {
        problems.push(
          `${family} validator ${key.slice(0, 80)} threw on probe: ${String(error)}`
        );
        continue;
      }
      if (verdict) {
        accepted = true;
      }
    }
    if (accepted) {
      acceptedSomewhere += 1;
    }
  }
  breakdown.push(`${family}=${familyCount}`);
}
requireLane(
  executed === generatedValidatorInventory.validatorCount,
  `expected ${generatedValidatorInventory.validatorCount} precompiled validators, executed ${executed} (${breakdown.join(",")})`
);
requireLane(
  acceptedSomewhere >= 10,
  `suspiciously few validators accept any probe value: ${acceptedSomewhere}/${executed}`
);

// --- 2. Control-input validation against real catalogued authority.
const encoding: unknown = encodingSchemaJson;
const operations = (operationsJson as { operations: Record<string, unknown>[] })
  .operations;
const faultArm = operations.find(
  (operation) => operation.operationId === "kernel.fault.arm"
);
requireLane(faultArm !== undefined, "kernel.fault.arm missing from catalog");
const controlValidation = createControlInputValidationWithCompiler(encoding, {
  compile: (schema) => precompiledControlInputValidator(schema),
  errorsText: (errors) =>
    precompiledErrorsText(
      errors as readonly { instancePath?: string; message?: string }[] | null
    ),
});
const validArmInput = {
  instance: "runner-instance",
  mode: "throw",
  occurrence: 1,
  point: "before-commit",
  selector: {},
};
requireLane(
  controlValidation.controlInputProblem(
    faultArm as never,
    validArmInput,
    false
  ) === undefined,
  "valid kernel.fault.arm input rejected in node lane"
);
requireLane(
  controlValidation.controlInputProblem(
    faultArm as never,
    { instance: "x" },
    false
  ) !== undefined,
  "invalid kernel.fault.arm input accepted in node lane"
);
// Projected validation with plain values must resolve the same precompiled
// schema; projection itself is exercised over the real input shape.
requireLane(
  controlValidation.controlInputProblem(
    faultArm as never,
    validArmInput,
    true
  ) === undefined,
  "projected kernel.fault.arm input rejected in node lane"
);
requireLane(
  (projectedSchema as (schema: unknown, value: unknown) => unknown)(
    (faultArm as { input: unknown }).input,
    validArmInput
  ) !== undefined,
  "projectedSchema did not execute"
);

// --- 3. Observation-encoding validation through the injected compiler seam,
// against the real permissive legacy catalog operation whose result/events/state
// schemas accept any well-formed encoding so schema rejection cannot mask the
// encoding-level verdicts probed here.
const legacyOperations = (
  legacyOperationsJson as { operations: Record<string, unknown>[] }
).operations;
const branchList = legacyOperations.find(
  (operation) => operation.operationId === "kernel.logical.branch-list"
);
requireLane(
  branchList !== undefined,
  "kernel.logical.branch-list missing from legacy catalog"
);
const observationValidation = createObservationEncodingValidationWithCompiler(
  encoding,
  {
    compile: (schema) => precompiledObservationValidator(schema),
    errorsText: (errors) =>
      precompiledErrorsText(
        errors as readonly { instancePath?: string; message?: string }[] | null
      ),
  }
);
try {
  observationValidation.validateObservation(
    branchList as never,
    {
      events: [],
      result: { payload: { $bytes: "0a0b" } },
      state: null,
    },
    true
  );
} catch (error) {
  problems.push(
    `valid $bytes observation rejected in node lane: ${String(error)}`
  );
}
expectThrow(
  () =>
    observationValidation.validateObservation(
      branchList as never,
      { events: [], result: { payload: 1.5 }, state: null },
      true
    ),
  "fractional observation encoding"
);
expectThrow(
  () =>
    observationValidation.validateObservation(
      branchList as never,
      {
        events: [],
        result: {
          payload: {
            $map: [
              ["key", 1],
              ["key", 2],
            ],
          },
        },
        state: null,
      },
      true
    ),
  "duplicate $map key observation encoding"
);

// --- 4. Lossless adapter-frame rejection.
try {
  assertLosslessFrame('{"result":{"payload":{"$bytes":"0a"}}}');
} catch (error) {
  problems.push(`canonical frame rejected in node lane: ${String(error)}`);
}
expectThrow(
  () => assertLosslessFrame('{"result":1,"result":2}'),
  "duplicate-key frame"
);
expectThrow(() => assertLosslessFrame('{"result":1.5}'), "fractional frame");

// --- 5. Representative assertion evaluation.
const schema = META_CONFORMANCE_SCHEMA_VALID_SCHEMA;
const check = {
  assertions: [{ kind: "schemaValid" as const, schema: "$.fixture.schema" }],
  checkId: "node.no-codegen",
  operation: "node.probe",
};
const dependencies = { schemaCompiler: precompiledSchemaValidValidator };
const passing = evaluateAssertions(
  check,
  { fixture: { schema }, result: { answer: "ready" } },
  dependencies
);
const failing = evaluateAssertions(
  check,
  { fixture: { schema }, result: null },
  dependencies
);
requireLane(
  passing[0]?.status === "pass" && failing[0]?.status === "fail",
  `representative assertion evaluation failed: ${passing[0]?.status}/${failing[0]?.status}`
);

// --- 6. Observation normalization and integrity helpers.
const normalized = normalizeObservation({
  payload: { $bytes: "0a0b" },
  entries: { $map: [["key", 1]] },
}) as Record<string, unknown>;
requireLane(
  normalized !== null && typeof normalized === "object",
  "normalizeObservation did not execute"
);
requireLane(
  observationBytes({ $bytes: "0a0b" }).length === 2,
  "observationBytes did not decode $bytes payload"
);

// --- 7. Negative-control classification helpers.
const syntheticEvidence = {
  checkResults: [
    {
      assertionResults: [
        { assertionId: "check.one.assertion", status: "fail" },
        { assertionId: "check.one.other", status: "pass" },
      ],
      checkId: "check.one",
      status: "fail",
    },
  ],
};
requireLane(
  (failingAssertions as (evidence: unknown) => readonly unknown[])(
    syntheticEvidence
  ).length === 1,
  "failingAssertions did not classify the synthetic failure"
);
const locate = locateDesignated as (
  evidence: unknown,
  assertionId: string
) => string;
requireLane(
  locate(syntheticEvidence, "check.one.assertion") === "applicable" &&
    locate(syntheticEvidence, "check.absent.assertion") === "missing",
  "locateDesignated misclassified designated assertions"
);

// --- 8. Barrier/control argument transformation used by certification rules.
const barrierStep = {
  action: "barrier",
  arguments: {},
  barrierId: "writers",
  operation: "kernel.barrier.arm",
  participants: ["a", "b"],
  seam: "commit",
};
const barrierArguments = barrierControlArguments(
  barrierStep as never
) as Record<string, unknown>;
requireLane(
  barrierArguments.barrierId === "writers" &&
    barrierArguments.seam === "commit" &&
    JSON.stringify(barrierArguments.participants) ===
      JSON.stringify(["a", "b"]) &&
    Object.keys(barrierArguments).length === 3,
  "barrierControlArguments did not synthesize barrier arguments"
);
const consumingControl = {
  handles: { consumes: ["instance"] },
  input: {
    properties: { instance: { type: "string" } },
    required: ["instance"],
  },
  kind: "control",
};
const transformed = compileTimeControlStepInput(
  consumingControl as never,
  { arguments: { instance: { $ref: "capture.x" } } } as never
) as Record<string, unknown>;
requireLane(
  transformed.instance === "runner-instance",
  "compileTimeControlStepInput did not inject the synthetic instance"
);
requireLane(
  canonicalSchemaKey({ minLength: 1, type: "string" }) ===
    canonicalSchemaKey({ type: "string", minLength: 1 }),
  "canonicalSchemaKey does not normalize key order in node lane"
);

// --- 9. Profile undetected-claims register matching.
try {
  assertUndetectedClaimsMatch(
    [{ claimId: "claim.one", reason: "not portable" }],
    [{ claimId: "claim.one", reason: "not portable" }],
    "probe"
  );
} catch (error) {
  problems.push(
    `matching undetected claims rejected in node lane: ${String(error)}`
  );
}
expectThrow(
  () =>
    assertUndetectedClaimsMatch(
      [{ claimId: "claim.one", reason: "wrong reason" }],
      [{ claimId: "claim.one", reason: "not portable" }],
      "probe"
    ),
  "mismatched undetected claims"
);

if (problems.length > 0) {
  throw new Error(`portable no-codegen lane failures:\n${problems.join("\n")}`);
}
console.log(
  `node no-codegen portable validation passed: ${executed} validators executed (${breakdown.join(",")})`
);
