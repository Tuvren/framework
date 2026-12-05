import {
  createBackendCertification,
  deriveKernelSubstrateProfiles,
} from "@tuvren/backend-testkit";
import type {
  BackendCertificationConfig,
  BackendCertificationEvidence,
} from "@tuvren/backend-testkit";

export const assertCertified = (
  evidence: BackendCertificationEvidence
): void => {
  if (
    evidence.certificate?.complete !== true ||
    evidence.certificate.status !== "certified" ||
    evidence.controlRunExecution !== "in-process" ||
    evidence.negativeControlRunId === undefined ||
    evidence.undetectedClaims === undefined
  ) {
    throw new Error(
      JSON.stringify({
        profile: evidence.inventory.profile,
        status: evidence.status,
        failedChecks: evidence.checkResults.flatMap(
          ({ assertionResults, checkId, status }) =>
            status === "fail"
              ? [
                  {
                    checkId,
                    assertion: assertionResults.find(
                      (entry) => entry.status === "fail"
                    ),
                  },
                ]
              : []
        ),
        controlFailure: evidence.inventory.controls?.failure,
        findings: evidence.inventory.controls?.run?.findings,
        failedControls: evidence.inventory.controls?.run?.mutants.filter(
          ({ outcome }) => outcome !== "killed"
        ),
        referenceMemoryFailure:
          evidence.inventory.controls?.referenceMemoryFailure,
        referenceMemory: evidence.inventory.controls?.referenceMemory?.totals,
      })
    );
  }
};

export const runCertification = async (
  config: BackendCertificationConfig,
  profiles: readonly string[] = deriveKernelSubstrateProfiles(config)
): Promise<void> => {
  const certification = createBackendCertification(config);
  for (const profile of profiles) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each lane owns one active certification storage resource.
    const evidence = await certification.certify({ profile });
    assertCertified(evidence);
    console.info(
      JSON.stringify({
        implementation: evidence.implementationId,
        profile,
        transport: evidence.transport,
        processBoundary: evidence.processBoundary?.kind,
        checks: evidence.summary.passedChecks,
        controls: evidence.inventory.controls?.run?.totals.killed,
        negativeControlRunId: evidence.negativeControlRunId,
        undetectedClaims: evidence.undetectedClaims,
      })
    );
  }
};
