import { loadCertificationAuthorityInput } from "../../../../../tools/conformance/certification/schema-validation.js";
import { getCompiledSchemaValidator } from "../../../../../tools/conformance/harness/assertion-engine/schema.js";
import type { AdapterManifest } from "../../../../../tools/conformance/harness/core/adapter-manifest.js";
import { sha256HexDigest } from "../../../../../tools/conformance/harness/core/digest.js";
import { createKernelIdentity } from "../../../../../tools/conformance/harness/core/kernel-integrity.js";
import { readProfileAuthority } from "../../../../../tools/conformance/harness/core/profile.js";
import {
  listAuthorityPackets,
  readPlansFromAuthority,
} from "../../../../../tools/conformance/harness/core/run-plans.js";
import { createStepExecution } from "../../../../../tools/conformance/harness/core/step-execution.js";
import { computeSourceVerifierDigestsFromAuthority } from "../../../../../tools/conformance/harness/core/verifier-authority.js";
import { generatedAuthorityInventory } from "../../../../../tools/conformance/harness/generated/authority/index.js";
import {
  createModuleAuthoritySource,
  createModuleVerifierAuthority,
} from "../../../../../tools/conformance/harness/module-authority-source.js";
import { createControlInputValidation } from "../../../../../tools/conformance/harness/precompiled-control-input.js";
import { readObservationEncodingValidation } from "../../../../../tools/conformance/harness/precompiled-observation.js";
import { conformancePlanValidatorForAuthority } from "../../../../../tools/conformance/harness/precompiled-plan.js";

const inventory = generatedAuthorityInventory;
const authorityPackets = [inventory.kernelAuthorityPacket];
export const backendCertificationSelection = {
  capabilities: [],
  checks: [],
  packets: [],
  plans: [],
};

const loadAuthority = async () => {
  const source = createModuleAuthoritySource();
  const input = await loadCertificationAuthorityInput(source);
  const [plans, profilesByPacket, observations, encoding, recipes, verifier] =
    await Promise.all([
      readPlansFromAuthority(
        { authorityPackets },
        backendCertificationSelection,
        input,
        {
          compileValidator: conformancePlanValidatorForAuthority,
          createControlInputValidation,
          findAuthorityPackets: async () => await listAuthorityPackets(source),
        }
      ),
      readProfileAuthority(authorityPackets, input),
      readObservationEncodingValidation(source),
      source.readText(inventory.encodingSchema),
      source.readText(inventory.identityRecipes),
      computeSourceVerifierDigestsFromAuthority(
        authorityPackets,
        createModuleVerifierAuthority(source)
      ),
    ]);
  const [firstPlan] = plans;
  if (firstPlan === undefined) {
    throw new Error("kernel authority has no certification plans");
  }
  const controls = createControlInputValidation(encoding.parseJson());
  return {
    authorityPackets,
    input,
    plans,
    profilesByPacket,
    profiles: [...profilesByPacket.values()].flat(),
    suiteId: firstPlan.plan.packetId,
    suiteVersion: firstPlan.plan.planVersion,
    verifier: { ...verifier, harness: inventory.portableHarnessDigest },
    assertionDependencies: {
      kernelIdentity: createKernelIdentity(recipes.parseJson()),
    },
    createStepExecution: (
      readServerClockMs: (storageRef: string) => Promise<number>
    ) =>
      createStepExecution({
        controlInputProblem: (...args) => controls.controlInputProblem(...args),
        operationInputProblem: (...args) =>
          controls.operationInputProblem(...args),
        readServerClockMs,
        schemaCompiler: getCompiledSchemaValidator,
        validateObservation: (...args) => {
          observations.validateObservation(...args);
        },
      }),
  };
};

let authority: ReturnType<typeof loadAuthority> | undefined;
export const loadBackendCertificationAuthority = async () => {
  authority ??= loadAuthority();
  return await authority;
};

export type BackendCertificationAuthority = Awaited<
  ReturnType<typeof loadAuthority>
>;

/** Canonical serialization of the manifest generated for this binding. */
export const digestBackendAdapterManifest = async (
  manifest: AdapterManifest
): Promise<string> =>
  await sha256HexDigest(new TextEncoder().encode(JSON.stringify(manifest)));
