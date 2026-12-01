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
import { linkCertificateControlRun } from "../harness/core/control-link.js";
import type { CertificateControlReport } from "../harness/core/control-link.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { readAdapterManifest } from "../harness/run-plans.js";
import type { CompiledConformancePlan } from "../plan-compiler/index.js";
import {
  readProfileScopedControls,
  readProfileUndetectedClaims,
} from "./profile.js";
import type { CertificationProfile } from "./profile.js";
import { computeCertificateDigests } from "./provenance.js";
import type { CertificateDigests } from "./provenance.js";
import type { CertificationAuthorityInput } from "./schema-validation.js";
import { loadCertificationAuthorityInput } from "./schema-validation.js";

export interface CertificateRunOptions extends CertificateSelection {
  adapter: string;
  controlReport?: string;
  publishedTestkit?: boolean;
}

import {
  backendKindForStorage,
  assembleCertificate,
  captureCertificateBefore,
} from "../harness/core/certificate.js";
import type {
  BundleFields,
  CertificateObservations,
  CertificateSelection,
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
  options: CertificateRunOptions,
  manifest: AdapterManifest,
  profiles: readonly CertificationProfile[]
): Promise<CertificateDigests | undefined> =>
  captureCertificateBefore(
    options,
    options.controlReport !== undefined,
    profiles,
    () => computeCertificateDigests(manifest, options.adapter)
  );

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

const repositoryControlReport = (
  options: CertificateRunOptions,
  authority?: CertificationAuthorityInput
): CertificateControlReport | undefined => {
  const reportPath = options.controlReport;
  if (reportPath === undefined) {
    return undefined;
  }
  return {
    adapter: path.relative(ROOT, path.resolve(ROOT, options.adapter)),
    publishedTestkit: options.publishedTestkit === true,
    readReport: async () => {
      await certificationInput(authority);
      return JSON.parse(
        await readFile(path.resolve(ROOT, reportPath), "utf8")
      ) as unknown;
    },
    readScopedControls: async (profile) => {
      const input = await certificationInput(authority);
      return readProfileScopedControls(
        await readAdapterManifest(options.adapter, input.source),
        profile,
        input
      );
    },
  };
};

export const repositoryCertificateObservations = (
  options: CertificateRunOptions,
  manifest: AdapterManifest,
  authority?: CertificationAuthorityInput
): CertificateObservations => ({
  captureDigests: () => computeCertificateDigests(manifest, options.adapter),
  readEnvironment: (results) => certificationEnvironment(manifest, results),
  readUndetectedClaims: (profile) =>
    readProfileUndetectedClaims(
      options.packets.length > 0 ? options.packets : manifest.authorityPackets,
      profile,
      authority
    ),
  findControlRun: (profile, plans, digests, results) =>
    linkCertificateControlRun(
      repositoryControlReport(options, authority),
      profile,
      plans,
      digests,
      results
    ),
  publishedTestkit: options.publishedTestkit === true,
});

export const finishCertificate = async (
  options: CertificateRunOptions,
  manifest: AdapterManifest,
  profile: CertificationProfile | undefined,
  plans: readonly CompiledConformancePlan[],
  results: readonly ConformanceCheckResult[],
  status: ConformanceRunStatus,
  before: CertificateDigests | undefined,
  snapshotAfter?: CertificateSnapshot,
  authority?: CertificationAuthorityInput
): Promise<BundleFields> =>
  assembleCertificate(
    repositoryCertificateObservations(options, manifest, authority),
    profile,
    plans,
    results,
    status,
    before,
    snapshotAfter
  );

export type {
  BundleFields,
  CertificateSnapshot,
} from "../harness/core/certificate.js";
