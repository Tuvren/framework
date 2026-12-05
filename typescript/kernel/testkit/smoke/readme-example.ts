import { certify, createBackendCertification } from "@tuvren/backend-testkit";
import type {
  BackendCertificationConfig,
  BackendCertificationTestRunner,
} from "@tuvren/backend-testkit";

export const checkBackend = async (
  config: BackendCertificationConfig,
  profile = "kernel.memory"
) => {
  const evidence = await certify(config, { profile });
  const { controls } = evidence.inventory;
  return {
    certificate: evidence.certificate,
    inventory: evidence.inventory,
    undetectedClaims: evidence.undetectedClaims,
    controlIdentity: {
      implementationId: evidence.implementationId,
      adapterManifest: evidence.digests?.adapterManifest,
      verifierAuthority: evidence.digests?.verifierAuthority,
      runId: evidence.negativeControlRunId,
      execution: evidence.controlRunExecution,
    },
    invalidControls: controls?.run?.mutants.filter(
      ({ outcome }) => outcome === "invalid" || outcome === "survived"
    ),
    controlFailure: controls?.failure,
    referenceMemoryDiagnostic:
      controls?.referenceMemory ?? controls?.referenceMemoryFailure,
    failures: evidence.checkResults.flatMap(({ checkId, failure }) =>
      failure === undefined ? [] : [{ checkId, ...failure }]
    ),
  };
};

export const diagnoseCheck = async (
  config: BackendCertificationConfig,
  profile: string,
  checkId: string
) => await certify(config, { profile, checks: [checkId] });

export const registerChecks = async (
  config: BackendCertificationConfig,
  runner: BackendCertificationTestRunner,
  profile: string
) => {
  await createBackendCertification(config).register(runner, { profile });
};
