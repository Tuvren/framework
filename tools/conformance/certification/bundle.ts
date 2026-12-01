import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import path from "node:path";
import process from "node:process";

import { version as bunVersion } from "bun";

import type {
  ConformanceCheckResult,
  ConformanceRunStatus,
} from "../../scripts/lib/conformance-contract.js";
import type { AdapterManifest } from "../harness/adapter-client.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { readAdapterManifest } from "../harness/run-plans.js";
import {
  profileConditionalGroups,
  profileSemanticAssertions,
} from "../meta-conformance/claim-coverage.js";
import type { CompiledConformancePlan } from "../plan-compiler/index.js";
import { matchesControlRun } from "./control-link.js";
import {
  assertUndetectedClaimsMatch,
  readProfileScopedControls,
  readProfileUndetectedClaims,
} from "./profile.js";
import type { CertificationProfile } from "./profile.js";
import { computeCertificateDigests } from "./provenance.js";
import type { CertificateDigests } from "./provenance.js";
import type { CertificationAuthorityInput } from "./schema-validation.js";
import { loadCertificationAuthorityInput } from "./schema-validation.js";

interface RunOptions {
  adapter: string;
  controlReport?: string;
  capabilities: readonly string[];
  checks: readonly string[];
  packets: readonly string[];
  plans: readonly string[];
  shard?: unknown;
  publishedTestkit?: boolean;
}

import {
  backendKindForStorage,
  certificateComplete,
} from "../harness/core/certificate.js";
import type {
  BundleFields,
  CertificateSnapshot,
} from "../harness/core/certificate.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const CARGO_VERSION = /^version = "([^"]+)"/mu;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const repositoryAuthoritySource = createRepositoryAuthoritySource();

/** Resolve the explicit authority input, falling back to the repository only for compatibility callers that never composed one. */
const certificationInput = async (
  input?: CertificationAuthorityInput
): Promise<CertificationAuthorityInput> =>
  input ?? (await loadCertificationAuthorityInput(repositoryAuthoritySource));

export const beginCertificate = async (
  options: RunOptions,
  manifest: AdapterManifest,
  profiles: readonly CertificationProfile[]
): Promise<CertificateDigests | undefined> => {
  const unfiltered =
    options.checks.length === 0 &&
    options.capabilities.length === 0 &&
    options.packets.length === 0 &&
    options.plans.length === 0 &&
    options.shard === undefined;
  return options.controlReport !== undefined &&
    unfiltered &&
    profiles.length > 0
    ? await computeCertificateDigests(manifest, options.adapter)
    : undefined;
};

const certificationEnvironment = async (
  manifest: AdapterManifest,
  results: readonly ConformanceCheckResult[]
) => {
  const backendKind = backendKindForStorage(manifest.storage);
  if (manifest.language === "rust" && backendKind !== "memory") {
    throw new Error(`unsupported Rust certificate backend ${backendKind}`);
  }
  const packageValue: unknown =
    manifest.language === "rust"
      ? undefined
      : JSON.parse(
          await readFile(
            path.join(
              ROOT,
              `typescript/kernel/backends/${backendKind}/package.json`
            ),
            "utf8"
          )
        );
  const typescriptVersion = isRecord(packageValue)
    ? packageValue.version
    : undefined;
  const backendVersion =
    manifest.language === "rust"
      ? (await readFile(path.join(ROOT, "Cargo.toml"), "utf8")).match(
          CARGO_VERSION
        )?.[1]
      : typescriptVersion;
  if (typeof backendVersion !== "string") {
    throw new Error(`cannot determine the ${backendKind} backend version`);
  }
  let implementationToolchain: Record<string, string>;
  if (manifest.language === "rust") {
    const rustc = spawnSync("rustc", ["--version"], { encoding: "utf8" });
    const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
    if (rustc.status !== 0 || cargo.status !== 0) {
      throw new Error("cannot determine the Rust toolchain versions");
    }
    implementationToolchain = {
      cargo: cargo.stdout.trim(),
      rustc: rustc.stdout.trim(),
    };
  } else if (manifest.language === "typescript") {
    const compiler: unknown = JSON.parse(
      await readFile(
        path.join(ROOT, "node_modules/typescript/package.json"),
        "utf8"
      )
    );
    if (!isRecord(compiler) || typeof compiler.version !== "string") {
      throw new Error("cannot determine the TypeScript toolchain version");
    }
    implementationToolchain = { typescript: compiler.version };
  } else {
    throw new Error(
      `unsupported certificate implementation ${manifest.language}`
    );
  }
  const serverVersions = new Set(
    results.flatMap((result) => {
      const storage = result.details?.storageIdentity;
      return isRecord(storage) && typeof storage.serverVersion === "string"
        ? [storage.serverVersion]
        : [];
    })
  );
  const serverVersion = [...serverVersions][0];
  if (backendKind === "postgres" && serverVersions.size > 1) {
    throw new Error(
      "cannot determine a single PostgreSQL server version from provisioned storage"
    );
  }
  if (backendKind === "postgres" && serverVersion === undefined) {
    return undefined;
  }
  const values = {
    architecture: arch(),
    backend: {
      kind: backendKind,
      version: backendVersion,
      ...(backendKind === "postgres" ? { serverVersion } : {}),
    },
    operatingSystem: { platform: platform(), release: release() },
    toolchains: {
      bun: bunVersion,
      bunExecutable: createHash("sha256")
        .update(await readFile(process.execPath))
        .digest("hex"),
      ...implementationToolchain,
    },
  };
  return {
    ...values,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(values))
      .digest("hex"),
  };
};

const controlRun = async (
  options: RunOptions,
  profile: CertificationProfile,
  plans: readonly CompiledConformancePlan[],
  digests: CertificateDigests,
  results: readonly ConformanceCheckResult[],
  authority?: CertificationAuthorityInput
): Promise<string | undefined> => {
  if (options.controlReport === undefined) {
    return undefined;
  }
  try {
    const input = await certificationInput(authority);
    const value: unknown = JSON.parse(
      await readFile(path.resolve(ROOT, options.controlReport), "utf8")
    );
    const applied = new Set(
      results.flatMap((result) =>
        result.assertionResults
          .filter(
            (assertion) =>
              assertion.when === "applied" && assertion.status === "pass"
          )
          .map((assertion) => assertion.assertionId)
      )
    );
    const groups = profileConditionalGroups(profile.claimIds, plans);
    if (groups.some((group) => !group.some((id) => applied.has(id)))) {
      return undefined;
    }
    const { implementation, adapterManifest, ...verifierDigests } = digests;
    // The await must stay inside the try: matchesControlRun digests through
    // WebCrypto, and a rejection escaping the try bypasses the catch that
    // treats an unreadable or unverifiable control report as absent.
    return await matchesControlRun(value, {
      adapter: path.relative(ROOT, path.resolve(ROOT, options.adapter)),
      adapterManifest,
      implementation,
      negativeControls: profile.negativeControls,
      scopedControls: await readProfileScopedControls(
        await readAdapterManifest(options.adapter, input.source),
        profile,
        input
      ),
      conditionalAssertions: groups.flat().filter((id) => applied.has(id)),
      publishedTestkit: options.publishedTestkit === true,
      semanticAssertions: profileSemanticAssertions(profile.claimIds, plans),
      profile: profile.profileId,
      verifierDigests,
    });
  } catch {
    return undefined;
  }
};

export const finishCertificate = async (
  options: RunOptions,
  manifest: AdapterManifest,
  profile: CertificationProfile | undefined,
  plans: readonly CompiledConformancePlan[],
  results: readonly ConformanceCheckResult[],
  status: ConformanceRunStatus,
  before: CertificateDigests | undefined,
  snapshotAfter?: CertificateSnapshot,
  authority?: CertificationAuthorityInput
): Promise<BundleFields> => {
  if (profile === undefined) {
    return {};
  }
  const undetectedClaims = await readProfileUndetectedClaims(
    options.packets.length > 0 ? options.packets : manifest.authorityPackets,
    profile,
    authority
  );
  if (snapshotAfter !== undefined) {
    assertUndetectedClaimsMatch(
      snapshotAfter.undetectedClaims,
      undetectedClaims,
      profile.profileId
    );
  }
  const incomplete = {
    undetectedClaims,
    certificate: {
      complete: false,
      profile: profile.profileId,
      status: "uncertified" as const,
    },
  };
  if (before === undefined) {
    return incomplete;
  }
  const after =
    snapshotAfter?.digests ??
    (await computeCertificateDigests(manifest, options.adapter));
  const environment = await certificationEnvironment(manifest, results);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    return { ...incomplete, environment };
  }
  const negativeControlRunId = await controlRun(
    options,
    profile,
    plans,
    after,
    results,
    authority
  );
  const complete = certificateComplete({
    environment,
    negativeControlRunId,
    plans,
    profile,
    results,
    status,
  });
  return {
    undetectedClaims,
    certificate: {
      complete,
      profile: profile.profileId,
      status: complete ? ("certified" as const) : ("uncertified" as const),
    },
    digests: after,
    environment,
    ...(negativeControlRunId === undefined
      ? {}
      : {
          negativeControlRunId,
          ...(options.publishedTestkit === true
            ? { controlRunExecution: "in-process" as const }
            : {}),
        }),
  };
};

export type {
  BundleFields,
  CertificateSnapshot,
} from "../harness/core/certificate.js";
