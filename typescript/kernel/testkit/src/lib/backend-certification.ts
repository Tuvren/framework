import type { AdapterManifest } from "../../../../../tools/conformance/harness/core/adapter-manifest.js";
import {
  assembleCertificate,
  captureCertificateBefore,
} from "../../../../../tools/conformance/harness/core/certificate.js";
import type {
  BundleFields,
  CertificateObservations,
  CertificateProcessBoundary,
  CertificateTransport,
} from "../../../../../tools/conformance/harness/core/certificate.js";
import type { CertificateDigests } from "../../../../../tools/conformance/harness/core/certification-digests.js";
import {
  assertClaimCoverage,
  claimAssertions,
} from "../../../../../tools/conformance/harness/core/claim-coverage.js";
import { linkCertificateControlRun } from "../../../../../tools/conformance/harness/core/control-link.js";
import {
  readNegativeControlManifestFromAuthority,
  selectProfileControls,
} from "../../../../../tools/conformance/harness/core/control-manifest.js";
import {
  createCheckResult,
  createConformanceEvidenceSummary,
  deriveConformanceRunStatus,
} from "../../../../../tools/conformance/harness/core/evidence.js";
import type {
  ConformanceCheckResult,
  ConformanceEvidence,
} from "../../../../../tools/conformance/harness/core/evidence.js";
import type { NegativeControlReport } from "../../../../../tools/conformance/harness/core/negative-controls.js";
import {
  assertProfileClaimInventory,
  readProfileScopedControls,
  readProfileUndetectedClaims,
  readUndetectedRegister,
} from "../../../../../tools/conformance/harness/core/profile.js";
import type { CertificationProfile } from "../../../../../tools/conformance/harness/core/profile.js";
import { validatePrecompiledAdapterManifest } from "../../../../../tools/conformance/harness/precompiled-adapter-protocol.js";
import {
  backendCertificationSelection,
  digestBackendAdapterManifest,
  loadBackendCertificationAuthority,
} from "./backend-certification-authority.js";
import type { BackendCertificationAuthority } from "./backend-certification-authority.js";
import { runBackendCertificationControls } from "./backend-certification-controls.js";
import {
  applyBackendCheckOutcomes,
  readBackendFaultPointInventory,
  selectBackendCertificationChecks,
} from "./backend-certification-inventory.js";
import type {
  BackendCheckApplicability,
  BackendCertificationInventory,
} from "./backend-certification-inventory.js";
import type { BackendControlObservations } from "./backend-certification-run.js";
import { runBackendCertificationCheck } from "./backend-certification-run.js";
import { createReferenceMemoryConfig } from "./backend-reference-memory.js";
import {
  deriveKernelSubstrateProfiles,
  resolveKernelBindingCapabilities,
} from "./kernel-binding-substrate.js";
import type {
  CreateKernelConformanceRuntime,
  KernelBackendSubstrate,
} from "./kernel-binding-substrate.js";

export interface BackendCertificationConfig {
  readonly substrate: KernelBackendSubstrate;
  readonly createKernel: CreateKernelConformanceRuntime;
  /** Host-declared versions and fingerprint for the certification environment. */
  readonly environment?: BackendCertificationEnvironment;
}

export interface BackendCertificationEnvironment {
  readonly toolchainVersion: string;
  readonly backendVersion: string;
  readonly fingerprint: string;
}

export interface BackendCertificationOptions {
  readonly profile?: string;
  /** Run selected checks for diagnosis. Filtered evidence cannot certify a profile. */
  readonly checks?: readonly string[];
}

export interface BackendCertificationTestRunner {
  readonly describe: (name: string, register: () => void) => unknown;
  readonly test: (name: string, run: () => void | Promise<void>) => unknown;
}

export interface BackendCertificationControlEvidence {
  readonly run?: NegativeControlReport;
  readonly failure?: string;
  readonly referenceMemory?: NegativeControlReport;
  readonly referenceMemoryFailure?: string;
}

export interface BackendCertificationEvidence
  extends ConformanceEvidence, BundleFields {
  readonly adapterManifest: AdapterManifest;
  readonly implementationProvenance: "host-declared";
  readonly inventory: BackendCertificationInventory & {
    readonly controls?: BackendCertificationControlEvidence;
  };
  readonly transport: CertificateTransport;
  readonly processBoundary?: CertificateProcessBoundary;
}

export interface BackendCertification {
  readonly inventory: (
    options?: BackendCertificationOptions
  ) => Promise<BackendCertificationInventory>;
  readonly certify: (
    options?: BackendCertificationOptions
  ) => Promise<BackendCertificationEvidence>;
  readonly register: (
    runner: BackendCertificationTestRunner,
    options?: BackendCertificationOptions
  ) => Promise<void>;
}

/** Internal composition point for the implementation-matched control runner. */
export interface BackendControlRunContext {
  readonly authority: BackendCertificationAuthority;
  readonly recordControlReport: (report: NegativeControlReport) => void;
  readonly digests: CertificateDigests;
  readonly profile: CertificationProfile;
  readonly positiveResults: readonly ConformanceCheckResult[];
  readonly manifest: AdapterManifest;
  readonly runChecks: (
    checkIds: readonly string[],
    mutantId?: string,
    controlObservations?: BackendControlObservations
  ) => Promise<readonly ConformanceCheckResult[]>;
}

type RunBackendControls = (
  context: BackendControlRunContext
) => Promise<unknown>;

const applicabilityFor = (
  profile: CertificationProfile,
  manifest: AdapterManifest
): BackendCheckApplicability => {
  const missing = profile.requiredCapabilities.filter(
    (capability) => !manifest.capabilities.includes(capability)
  );
  if (missing.length > 0) {
    return {
      status: "not_applicable",
      reason: `missing capabilities: ${missing.join(", ")}`,
    };
  }
  if (manifest.profiles?.includes(profile.profileId) !== true) {
    const reasons: Readonly<Record<string, string>> = {
      "kernel.process-crash":
        "requires durable storage and a process boundary that reports forced death",
      "kernel.shared-backend":
        "requires durable storage, an independent process boundary, concurrent attachments, and a server-clock reader",
    };
    return {
      status: "not_applicable",
      reason:
        reasons[profile.profileId] ??
        "requires the corresponding substrate durability and capabilities",
    };
  }
  return { status: "applicable" };
};

const requireDeclaredEnvironment = (
  declaredEnvironment: BackendCertificationEnvironment | undefined
): BackendCertificationEnvironment => {
  const environment = {
    toolchainVersion: declaredEnvironment?.toolchainVersion,
    backendVersion: declaredEnvironment?.backendVersion,
    fingerprint: declaredEnvironment?.fingerprint,
  };
  if (
    typeof environment.toolchainVersion !== "string" ||
    environment.toolchainVersion.trim().length === 0 ||
    typeof environment.backendVersion !== "string" ||
    environment.backendVersion.trim().length === 0 ||
    typeof environment.fingerprint !== "string" ||
    environment.fingerprint.trim().length === 0
  ) {
    throw new Error(
      "certification requires toolchain and backend versions and an environment fingerprint"
    );
  }
  return {
    toolchainVersion: environment.toolchainVersion,
    backendVersion: environment.backendVersion,
    fingerprint: environment.fingerprint,
  };
};

export const createBackendCertificationWithControls = (
  config: BackendCertificationConfig,
  runControls?: RunBackendControls,
  diagnoseControlFailure?: () => Promise<BackendCertificationControlEvidence>,
  loadAuthority = loadBackendCertificationAuthority
): BackendCertification => {
  const declaredBoundary = config.substrate.processBoundary;
  const boundary =
    config.substrate.durability === "durable" &&
    declaredBoundary !== undefined &&
    "start" in declaredBoundary
      ? declaredBoundary
      : undefined;
  const processBoundary =
    boundary === undefined
      ? undefined
      : {
          kind: boundary.kind,
          description: boundary.description,
        };
  const transport = boundary?.transport ?? "in-process";
  const { substrate } = config;
  const { readServerClockMs } = substrate;
  const binding = {
    ...config,
    substrate: {
      implementationId: substrate.implementationId,
      durability: substrate.durability,
      storageKind: substrate.storageKind,
      capabilities: substrate.capabilities,
      concurrentAttachment: substrate.concurrentAttachment,
      processBoundary: boundary,
      provision: async () => await substrate.provision(),
      open: async (storage, options) => await substrate.open(storage, options),
      close: async (instance) => {
        await substrate.close(instance);
      },
      release: async (storage) => {
        await substrate.release(storage);
      },
      ...(readServerClockMs === undefined
        ? {}
        : {
            readServerClockMs: async (storage) =>
              await readServerClockMs.call(substrate, storage),
          }),
    } satisfies KernelBackendSubstrate,
  };

  const prepare = async (options: BackendCertificationOptions = {}) => {
    const authority = await loadAuthority();
    const profileId = options.profile ?? "kernel.memory";
    const profile = authority.profiles.find(
      (candidate) => candidate.profileId === profileId
    );
    if (profile === undefined) {
      throw new Error(`unknown backend certification profile ${profileId}`);
    }
    assertProfileClaimInventory(
      profile,
      authority.plans,
      authority.profilesByPacket
    );
    const [packet] = authority.authorityPackets;
    if (packet === undefined) {
      throw new Error(
        "backend certification requires a kernel authority packet"
      );
    }
    const { controls } = await readNegativeControlManifestFromAuthority(
      packet,
      authority.input
    );
    const reasons = await readUndetectedRegister(
      packet,
      profile.profileId,
      authority.input
    );
    assertClaimCoverage(
      profile.profileId,
      profile.claimIds,
      selectProfileControls(controls, profile),
      reasons,
      authority.plans.flatMap(({ checks }) =>
        checks.map(({ check }) => ({ assertions: claimAssertions(check) }))
      )
    );
    const manifest: AdapterManifest = {
      adapterId: binding.substrate.implementationId,
      implementationId: binding.substrate.implementationId,
      boundary: "kernel",
      language: "typescript",
      protocol: {
        name: "tuvren.conformance-adapter",
        version: "0.2.0",
        transport: transport === "stdio" ? "json-rpc-2.0-stdio" : transport,
      },
      command: transport === "stdio" ? ["node"] : [],
      capabilities: [...resolveKernelBindingCapabilities(binding)].toSorted(),
      authorityPackets: [...authority.authorityPackets],
      profiles: [...deriveKernelSubstrateProfiles(binding)].toSorted(),
      storage: "host",
      suiteId: authority.suiteId,
      suiteVersion: authority.suiteVersion,
      ...(processBoundary === undefined ? {} : { processBoundary }),
    };
    const errors = validatePrecompiledAdapterManifest(manifest);
    if (errors.length > 0) {
      throw new Error(
        `invalid backend certification adapter manifest: ${errors.join(", ")}`
      );
    }
    const applicability = applicabilityFor(profile, manifest);
    const { checks, scheduled, problems } = selectBackendCertificationChecks(
      authority.plans,
      manifest,
      profile,
      applicability,
      options.checks ?? [],
      boundary !== undefined
    );
    return {
      authority,
      applicability,
      checks,
      manifest,
      problems,
      profile,
      scheduled,
      faultPoints: readBackendFaultPointInventory(
        authority.plans,
        manifest.capabilities
      ),
      run: async (
        check: (typeof scheduled)[number],
        mutantId?: string,
        controlObservations?: BackendControlObservations
      ) =>
        await runBackendCertificationCheck(
          authority,
          binding,
          manifest,
          boundary,
          check,
          mutantId,
          controlObservations
        ),
    };
  };

  return {
    inventory: async (options) => {
      const { applicability, checks, faultPoints, profile } =
        await prepare(options);
      return { applicability, checks, faultPoints, profile: profile.profileId };
    },
    certify: async (options) => {
      const environment = requireDeclaredEnvironment(config.environment);
      const prepared = await prepare(options);
      const {
        authority,
        applicability,
        checks,
        faultPoints,
        manifest,
        problems,
        profile,
        scheduled,
      } = prepared;
      const adapterManifest = await digestBackendAdapterManifest(manifest);
      const digests = {
        ...authority.verifier,
        adapterManifest,
        implementation: manifest.implementationId,
      };
      let controlReport: unknown;
      let controlAttempted = false;
      let controlEvidence: BackendCertificationControlEvidence = {};

      const observations: CertificateObservations = {
        captureDigests: async () => await Promise.resolve(digests),
        readEnvironment: async () =>
          await Promise.resolve({
            ...environment,
            durability: binding.substrate.durability,
          }),
        readUndetectedClaims: async (selected) =>
          await readProfileUndetectedClaims(
            manifest.authorityPackets,
            selected,
            authority.input
          ),
        findControlRun: async (selected, plans, currentDigests, results) =>
          await linkCertificateControlRun(
            {
              adapter: manifest.adapterId,
              publishedTestkit: true,
              readReport: async () => await Promise.resolve(controlReport),
              readScopedControls: async (claimed) =>
                await readProfileScopedControls(
                  manifest,
                  claimed,
                  authority.input
                ),
            },
            selected,
            plans,
            currentDigests,
            results
          ),
        publishedTestkit: true,
        transport,
      };
      const before = await captureCertificateBefore(
        backendCertificationSelection,
        runControls !== undefined && problems.length === 0,
        [profile],
        observations.captureDigests
      );
      const runChecks: BackendControlRunContext["runChecks"] = async (
        ids,
        mutantId,
        controlObservations
      ) => {
        const results: ConformanceCheckResult[] = [];
        for (const id of ids) {
          const check = scheduled.find(
            (entry) => entry.compiledCheck.check.checkId === id
          );
          if (check === undefined) {
            throw new Error(`control run requested an unavailable check ${id}`);
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep one storage resource and process tree active per certification invocation.
          const result = await prepared.run(
            check,
            mutantId,
            controlObservations
          );
          results.push(result);
        }
        return results;
      };
      const checkResults = [
        ...(await runChecks(
          scheduled.map(({ compiledCheck }) => compiledCheck.check.checkId)
        )),
      ];
      if (problems.length > 0) {
        const checkId = `profile.${profile.profileId}.inventory`;
        checkResults.push({
          ...createCheckResult(checkId, [
            {
              assertionId: `${checkId}.applicability`,
              status: "fail",
              message: problems.join("; "),
            },
          ]),
          failure: {
            classification: "verification",
            replay: `certify ${manifest.implementationId} ${profile.profileId}`,
          },
        });
      } else if (
        runControls !== undefined &&
        checkResults.every(({ status }) => status !== "fail")
      ) {
        controlAttempted = true;
        try {
          controlReport = await runControls({
            authority,
            digests,
            profile,
            manifest,
            runChecks,
            positiveResults: checkResults,
            recordControlReport: (run) => {
              controlEvidence = { run };
            },
          });
        } catch (error: unknown) {
          controlEvidence = {
            ...controlEvidence,
            failure: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const selection = checks.map((entry) =>
        entry.status === "applicable"
          ? { checkId: entry.checkId, selected: true }
          : { checkId: entry.checkId, selected: false, reason: entry.reason }
      );
      if (problems.length > 0) {
        selection.push({
          checkId: `profile.${profile.profileId}.inventory`,
          selected: true,
        });
      }
      const nonApplicableCheckIds = checks
        .filter(({ status }) => status === "not_applicable")
        .map(({ checkId }) => checkId);
      const summary = {
        ...createConformanceEvidenceSummary(checkResults),
        applicableChecks: checkResults.length,
        nonApplicableChecks: nonApplicableCheckIds.length,
        totalChecks: checkResults.length + nonApplicableCheckIds.length,
      };
      const status = deriveConformanceRunStatus(summary);
      const fields = await assembleCertificate(
        observations,
        profile,
        authority.plans,
        checkResults,
        status,
        before
      );
      if (controlAttempted && fields.negativeControlRunId === undefined) {
        controlEvidence = {
          failure:
            "implementation-matched controls did not qualify for certificate linkage",
          ...controlEvidence,
          ...(await diagnoseControlFailure?.()),
        };
      }
      return {
        ...fields,
        adapterId: manifest.adapterId,
        adapterManifest: manifest,
        boundary: manifest.boundary,
        capabilities: manifest.capabilities,
        checkResults,
        digests,
        environment: {
          ...environment,
          durability: binding.substrate.durability,
        },
        implementationId: manifest.implementationId,
        implementationProvenance: "host-declared",
        inventory: {
          applicability,
          ...(Object.keys(controlEvidence).length === 0
            ? {}
            : { controls: controlEvidence }),
          checks: applyBackendCheckOutcomes(checks, checkResults),
          faultPoints,
          profile: profile.profileId,
        },
        language: manifest.language,
        nonApplicableCheckIds,
        ...(processBoundary === undefined ? {} : { processBoundary }),
        runId: globalThis.crypto.randomUUID(),
        selection,
        status,
        suiteId: manifest.suiteId,
        suiteVersion: manifest.suiteVersion,
        summary,
        transport,
      };
    },
    register: async (runner, options) => {
      const prepared = await prepare(options);
      runner.describe(
        `${prepared.manifest.implementationId} ${prepared.profile.profileId}`,
        () => {
          for (const check of prepared.scheduled) {
            runner.test(check.compiledCheck.check.checkId, async () => {
              const result = await prepared.run(check);
              if (result.status === "fail") {
                const failure = result.assertionResults.find(
                  ({ status }) => status === "fail"
                );
                throw new Error(
                  `${failure?.assertionId ?? result.checkId}: ${failure?.message ?? "certification check failed"}`
                );
              }
            });
          }
          runner.test("certification inventory", () => {
            if (prepared.problems.length > 0) {
              throw new Error(prepared.problems.join("; "));
            }
          });
        }
      );
    },
  };
};

/** Prepare a host backend for portable certification and test-runner registration. */
export const createBackendCertification = (
  config: BackendCertificationConfig
): BackendCertification =>
  createBackendCertificationWithControls(
    config,
    runBackendCertificationControls,
    async () => {
      try {
        const diagnostic = await createBackendCertificationWithControls(
          createReferenceMemoryConfig(),
          runBackendCertificationControls
        ).certify();
        const report = diagnostic.inventory.controls?.run;
        return report === undefined
          ? {
              referenceMemoryFailure:
                diagnostic.inventory.controls?.failure ??
                "reference memory baseline did not pass",
            }
          : { referenceMemory: report };
      } catch (error: unknown) {
        return {
          referenceMemoryFailure:
            error instanceof Error ? error.message : String(error),
        };
      }
    }
  );

/** Run one backend profile and return its evidence. */
export const certify = async (
  config: BackendCertificationConfig,
  options?: BackendCertificationOptions
): Promise<BackendCertificationEvidence> =>
  await createBackendCertification(config).certify(options);
