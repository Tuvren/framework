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
 * runtime. It also composes plan admission, framed check execution, and
 * certificate assembly over generated authority without a filesystem.
 */

import legacyOperationsJson from "../../../../spec/conformance/kernel/legacy-operations.json";
import operationsJson from "../../../../spec/conformance/kernel/operations.json";
import encodingSchemaJson from "../../../schemas/conformance-observation-encoding.schema.json";
import { loadCertificationAuthorityInput } from "../../certification/schema-validation.js";
import { META_CONFORMANCE_SCHEMA_VALID_SCHEMA } from "../../meta-conformance/schema-valid-fixture.js";
import type { AdapterManifest } from "../core/adapter-manifest.js";
import { evaluateAssertions } from "../core/assertion-evaluation.js";
import {
  compileTimeControlStepInput,
  createControlInputValidationWithCompiler,
  projectedSchema,
} from "../core/control-input.js";
import {
  assembleCertificate,
  captureCertificateBefore,
  computeSourceVerifierDigestsFromAuthority,
  createMemoryAuthoritySource,
  createSerializedInProcessAdapterSession,
  createStepExecution,
  listAuthorityPackets,
  readPlansFromAuthority,
  readProfileAuthority,
  readProfileUndetectedClaims,
  selectChecks,
} from "../core/index.js";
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
  createModuleAuthoritySource,
  createModuleVerifierAuthority,
} from "../module-authority-source.js";
import { createControlInputValidation } from "../precompiled-control-input.js";
import { conformancePlanValidatorForAuthority } from "../precompiled-plan.js";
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

// Exercise the same plan and certificate entry points as the Node driver.
const source = createModuleAuthoritySource();
const canonicalPacket = "spec/kernel/authority-packet.json";
const selection = { capabilities: [], checks: [], packets: [], plans: [] };
const input = await loadCertificationAuthorityInput(source);
const planDependencies = {
  compileValidator: conformancePlanValidatorForAuthority,
  createControlInputValidation,
  findAuthorityPackets: () => listAuthorityPackets(source),
};
const admitted = await readPlansFromAuthority(
  { authorityPackets: [canonicalPacket] },
  selection,
  input,
  planDependencies
);
const profiles = await readProfileAuthority([canonicalPacket], input);
const profile = profiles
  .get("tuvren.kernel.protocol")
  ?.find((entry) => entry.profileId === "kernel.memory");
if (profile === undefined) {
  throw new Error("missing kernel.memory module authority");
}

const probeManifest: AdapterManifest = {
  adapterId: "node-portable-probe",
  authorityPackets: [],
  boundary: "kernel",
  capabilities: ["probe"],
  command: [],
  implementationId: "node-portable-probe",
  language: "typescript",
  protocol: {
    name: "tuvren.conformance-adapter",
    transport: "json-rpc-2.0-stdio",
    version: "0.2.0",
  },
  storage: "none",
  suiteId: "node-portable-probe",
  suiteVersion: "0.1.0",
};
requireLane(admitted.length > 0, "canonical module plans were not admitted");

const probe = {
  planId: "node-loopback",
  packetId: "node.probe",
  planVersion: "0.1.0",
  applicability: { capabilities: ["probe"] },
};
const compileProbe = async (expected: string) => {
  const path = "probe.json";
  const overlay = createMemoryAuthoritySource({
    [path]: JSON.stringify({
      ...probe,
      checks: [
        {
          checkId: "node.loopback",
          operation: "node.probe",
          assertions: [
            { kind: "resultField", field: "$.answer", equals: expected },
          ],
        },
      ],
    }),
  });
  const probeSource = {
    readBytes: (id: string) => (id === path ? overlay : source).readBytes(id),
    readText: (id: string) => (id === path ? overlay : source).readText(id),
  };
  const plans = await readPlansFromAuthority(
    probeManifest,
    { ...selection, plans: [path] },
    { ...input, source: probeSource },
    { ...planDependencies, findAuthorityPackets: async () => [] }
  );
  const selected = selectChecks(plans, probeManifest, selection).applicable[0];
  if (selected === undefined) {
    throw new Error("portable selection omitted the loopback plan check");
  }
  return selected;
};

const stepExecution = createStepExecution({
  controlInputProblem: controlValidation.controlInputProblem,
  operationInputProblem: controlValidation.operationInputProblem,
  readServerClockMs: () =>
    Promise.reject(new Error("unexpected server clock probe")),
  schemaCompiler: precompiledSchemaValidValidator,
  validateObservation: observationValidation.validateObservation,
});
let response: unknown = { answer: "ready" };
const { session, transport } = createSerializedInProcessAdapterSession({
  adapter: {
    initialize: (packetId, planVersion) => ({
      adapterId: probeManifest.adapterId,
      capabilities: probeManifest.capabilities,
      packetId,
      planVersion,
      protocolVersion: "0.2.0",
      storageKinds: ["none"],
    }),
    dispatch: () => ({ kind: "result", value: { result: response } }),
  },
  validateDefinition: (name, value) => {
    const validate = adapterProtocolDefinitionValidators[name];
    if (validate === undefined) {
      throw new Error(`missing standalone protocol definition ${name}`);
    }
    return validate(value) ? [] : [precompiledErrorsText(validate.errors)];
  },
});
const runProbe = async (expected: string) => {
  const { plan, compiledCheck } = await compileProbe(expected);
  return stepExecution.runCheck(
    session,
    probeManifest,
    plan,
    compiledCheck,
    "node-loopback",
    false,
    {}
  );
};
try {
  // Force a real serialized response error before a new check takes its mark.
  const cyclic = { previous: "stale serialization diagnostic", child: {} };
  cyclic.child = cyclic;
  response = cyclic;
  const malformed = await runProbe("ready");
  requireLane(
    malformed.failure?.stderrTail?.includes(
      "adapter response serialization failed"
    ) === true,
    "loopback serialization failure lost its stderr"
  );

  response = { answer: "ready" };
  const positive = await runProbe("ready");
  const negative = await runProbe("wrong");
  requireLane(
    positive.status === "pass" &&
      positive.assertionResults[0]?.status === "pass",
    `framed runCheck positive returned ${JSON.stringify(positive)}`
  );
  requireLane(
    negative.status === "fail" &&
      negative.assertionResults[0]?.status === "fail" &&
      negative.failure?.classification === "implementation" &&
      (negative.failure.frameLog?.length ?? 0) > 0 &&
      negative.failure.operands !== undefined &&
      negative.failure.exit === undefined &&
      negative.failure.stderrTail === undefined,
    `framed runCheck assertion failure lost evidence or reported stale diagnostics: ${JSON.stringify(negative)}`
  );
} finally {
  await session.request("shutdown", {});
  await transport.close();
}

const verifierDigests = await computeSourceVerifierDigestsFromAuthority(
  [canonicalPacket],
  createModuleVerifierAuthority(source)
);
const observations = {
  captureDigests: async () => ({
    harness: "node-harness",
    ...verifierDigests,
    implementation: "node-implementation",
    adapterManifest: "node-manifest",
  }),
  readEnvironment: async () => ({ architecture: "node-portable-probe" }),
  readUndetectedClaims: () =>
    readProfileUndetectedClaims([canonicalPacket], profile, input),
  findControlRun: async () => "node-control-run",
  publishedTestkit: true,
};
const before = await captureCertificateBefore(
  selection,
  true,
  [profile],
  observations.captureDigests
);
const fields = await assembleCertificate(
  observations,
  profile,
  admitted,
  [],
  "pass",
  before
);
requireLane(
  fields.digests?.verifierAuthority === verifierDigests.verifierAuthority &&
    fields.certificate?.profile === profile.profileId &&
    fields.negativeControlRunId === "node-control-run" &&
    fields.controlRunExecution === "in-process",
  `portable certificate did not carry the module provenance: ${JSON.stringify(fields)}`
);
const reads: string[] = [];
const recordedObservations = {
  ...observations,
  captureDigests: async () => {
    reads.push("digests");
    return { ...(await observations.captureDigests()), harness: "changed" };
  },
  readEnvironment: async () => {
    reads.push("environment");
    return await observations.readEnvironment();
  },
  readUndetectedClaims: async () => {
    reads.push("register");
    return await observations.readUndetectedClaims();
  },
  findControlRun: () => {
    throw new Error("control lookup occurred after digest drift");
  },
};
const absentBefore = await assembleCertificate(
  recordedObservations,
  profile,
  admitted,
  [],
  "pass",
  undefined
);
const drifted = await assembleCertificate(
  recordedObservations,
  profile,
  admitted,
  [],
  "pass",
  before
);
requireLane(
  absentBefore.certificate?.complete === false &&
    absentBefore.environment === undefined &&
    drifted.certificate?.complete === false &&
    drifted.digests === undefined &&
    drifted.environment !== undefined &&
    reads.join(",") === "register,register,digests,environment",
  `certificate read order or drift fields changed: ${reads.join(",")}`
);

if (problems.length > 0) {
  throw new Error(`portable no-codegen lane failures:\n${problems.join("\n")}`);
}
console.log(
  `node no-codegen portable validation passed: ${executed} validators executed (${breakdown.join(",")})`
);
