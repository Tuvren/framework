import {
  assertClaimCoverage,
  claimAssertions,
  profileConditionalAssertions,
  profileSemanticAssertions,
} from "../../../../../tools/conformance/harness/core/claim-coverage.js";
import {
  controlOutcomes,
  controlRunId,
} from "../../../../../tools/conformance/harness/core/control-link.js";
import type { ControlRunIdentity } from "../../../../../tools/conformance/harness/core/control-link.js";
import {
  readNegativeControlManifestFromAuthority,
  selectProfileControls,
} from "../../../../../tools/conformance/harness/core/control-manifest.js";
import {
  createConformanceEvidenceSummary,
  deriveConformanceRunStatus,
} from "../../../../../tools/conformance/harness/core/evidence.js";
import type {
  ConformanceCheckResult,
  ConformanceEvidence,
} from "../../../../../tools/conformance/harness/core/evidence.js";
import {
  classifyMutantRun,
  countMutantOutcomes,
  recordPostBaseline,
  requiresEveryDesignatedFailure,
} from "../../../../../tools/conformance/harness/core/negative-controls.js";
import type {
  ControlEntry,
  NegativeControlReport,
} from "../../../../../tools/conformance/harness/core/negative-controls.js";
import { readUndetectedRegister } from "../../../../../tools/conformance/harness/core/profile.js";
import type { BackendControlObservations } from "./backend-certification-run.js";
import type { BackendControlRunContext } from "./backend-certification.js";

const evidenceFor = (
  manifest: BackendControlRunContext["manifest"],
  checkResults: readonly ConformanceCheckResult[]
): ConformanceEvidence => {
  const summary = {
    ...createConformanceEvidenceSummary(checkResults),
    applicableChecks: checkResults.length,
    nonApplicableChecks: 0,
  };
  return {
    boundary: manifest.boundary,
    checkResults,
    implementationId: manifest.implementationId,
    language: manifest.language,
    status: deriveConformanceRunStatus(summary),
    suiteId: manifest.suiteId,
    suiteVersion: manifest.suiteVersion,
    summary,
  };
};

const assertionsFor = ({
  authority,
  positiveResults,
}: BackendControlRunContext) => {
  const scheduled = new Set(positiveResults.map(({ checkId }) => checkId));
  return authority.plans.flatMap(({ checks }) =>
    checks.flatMap(({ check }) =>
      scheduled.has(check.checkId)
        ? [{ checkId: check.checkId, assertions: claimAssertions(check) }]
        : []
    )
  );
};

const checksForControl = (
  control: ControlEntry,
  checks: ReturnType<typeof assertionsFor>
): string[] =>
  checks
    .filter(({ assertions }) =>
      assertions.some(({ assertionId, claimIds }) =>
        control.kind === "implementation"
          ? control.designatedAssertions?.includes(assertionId) === true
          : claimIds.some((id) => control.claimIds.includes(id))
      )
    )
    .map(({ checkId }) => checkId);

export const runBackendCertificationControls = async (
  context: BackendControlRunContext
) => {
  const { authority, digests, manifest, positiveResults, profile, runChecks } =
    context;
  const [packet] = manifest.authorityPackets;
  if (packet === undefined || manifest.authorityPackets.length !== 1) {
    throw new Error(
      "backend certification requires one kernel authority packet"
    );
  }
  const { controls, path } = await readNegativeControlManifestFromAuthority(
    packet,
    authority.input
  );
  const selected = selectProfileControls(controls, profile);
  const checks = assertionsFor(context);
  const baseline = evidenceFor(manifest, positiveResults);
  const semanticAssertions = profileSemanticAssertions(
    profile.claimIds,
    authority.plans
  );
  const allDesignated = requiresEveryDesignatedFailure(profile);
  const conditional = profileConditionalAssertions(
    profile.claimIds,
    authority.plans
  );
  const postChecks = new Set(
    checks
      .filter(({ assertions }) =>
        assertions.some(({ assertionId }) => conditional.includes(assertionId))
      )
      .map(({ checkId }) => checkId)
  );
  const report: NegativeControlReport = {
    control: {
      adapter: manifest.adapterId,
      execution: "in-process",
      status: baseline.status,
      summary: baseline.summary,
      conditionalAssertions: baseline.checkResults.flatMap(
        ({ assertionResults }) =>
          assertionResults.filter(({ when }) => when !== undefined)
      ),
    },
    counted: true,
    findings: [],
    manifest: path,
    mode: "enforcing",
    mutantAdapter: manifest.adapterId,
    mutants: [],
    notRun: [],
    packet,
    port: manifest.boundary,
    profile: profile.profileId,
    totals: {
      activated: 0,
      equivalent: 0,
      invalid: 0,
      killed: 0,
      survived: 0,
      unsupported: 0,
    },
  };
  for (const control of selected) {
    const checkIds = checksForControl(control, checks);
    for (const checkId of checkIds) {
      postChecks.add(checkId);
    }
    const observations: BackendControlObservations = {
      activations: [],
      unanswered: [],
    };
    // oxlint-disable-next-line eslint/no-await-in-loop -- Controls use isolated storage and run one process tree at a time.
    const results = await runChecks(checkIds, control.mutantId, observations);
    report.mutants.push(
      classifyMutantRun(
        control,
        { ...observations, evidence: evidenceFor(manifest, results) },
        undefined,
        semanticAssertions,
        profile.claimIds,
        allDesignated
      )
    );
  }
  const postBaseline = evidenceFor(manifest, await runChecks([...postChecks]));
  recordPostBaseline(
    report,
    { activations: [], evidence: postBaseline, unanswered: [] },
    baseline
  );
  countMutantOutcomes(report);
  context.recordControlReport(report);
  if (
    report.control.status === "pass" &&
    report.control.postBaseline?.status === "pass"
  ) {
    const killed = new Map(
      report.mutants
        .filter(({ outcome }) => outcome === "killed")
        .map(({ mutantId, designatedFailures }) => [
          mutantId,
          designatedFailures,
        ])
    );
    assertClaimCoverage(
      profile.profileId,
      profile.claimIds,
      selected,
      await readUndetectedRegister(packet, profile.profileId, authority.input),
      checks,
      killed
    );
  }
  const { implementation, adapterManifest, ...verifierDigests } = digests;
  const reports = [report];
  const identity: ControlRunIdentity = {
    profile: profile.profileId,
    status:
      report.counted && report.totals.killed === selected.length
        ? "pass"
        : "fail",
    verifierDigests,
    adapters: [
      { adapter: manifest.adapterId, adapterManifest, implementation },
    ],
    outcomes: controlOutcomes(reports),
  };
  return {
    controlRun: { ...identity, id: await controlRunId(identity) },
    reports,
  };
};
