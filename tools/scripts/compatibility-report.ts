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

import { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";

import type { Schema } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import telemetryRegistry from "../../spec/telemetry/artifacts/otel-attributes.json" with { type: "json" };
import {
  CERTIFICATION_MANIFEST_PATH,
  parseCertificationManifest,
} from "../conformance/certification/certification-manifest.js";
import {
  assertCompatibilityCertificates,
  collectCompatibilityCertificates,
} from "../conformance/certification/compatibility-certificates.js";
import type { CompatibilityCertificate } from "../conformance/certification/compatibility-certificates.js";
import {
  findProfileSelectionFailures,
  readClaimedProfiles,
} from "../conformance/certification/profile.js";
import { selectChecks } from "../conformance/harness/core/check-selection.js";
import {
  readAdapterManifest as readValidatedAdapterManifest,
  readPlans,
} from "../conformance/harness/run-plans.js";
import { runCommand, type RunCommandResult } from "./lib/command-runner.js";
import {
  checkStoredVerdicts,
  EvidenceViolations,
  type ExpectedCheck,
  hasKnownHarnessIdentities,
} from "./lib/compatibility-evidence.js";
import {
  assertConformanceEvidence,
  createAssertionResult,
  createCheckResult,
  createConformanceEvidenceSummary,
  toCheckedInCheckResult,
} from "./lib/conformance-contract.js";
import type {
  ConformanceCheckResult,
  ConformanceEvidence,
  ConformanceRunStatus,
  ConformanceSuiteManifest,
} from "./lib/conformance-contract.js";
import { readConformanceSuiteManifest } from "./lib/conformance-suite-manifest.js";
import {
  checkKernelInventory,
  compareKernelSupport,
  type KernelInventory,
  readKernelAuthority,
  renderKernelSupport,
} from "./lib/kernel-support.js";
import {
  createVerificationLogs,
  type VerificationLogs,
} from "./lib/verification-logs.js";

export interface CompatibilityMatrix {
  certificates: CompatibilityCertificate[];
  generatedAtMs: number;
  implementations: CompatibilityImplementation[];
  interop: CompatibilityInteropResult[];
  sourceRevision: string;
  suites: CompatibilitySuite[];
}

interface CompatibilityImplementation {
  implementationId: string;
  language: string;
  results: CompatibilityImplementationResult[];
  version: string;
}

type CompatibilityReportStatus =
  | "capability_subset_pass"
  | "expected_fail"
  | "full_pass"
  | "not_applicable"
  | "unexpected_fail"
  | "unsupported";

type CompatibilityResultStatus = ConformanceRunStatus;

interface CompatibilityImplementationResult {
  checkIds: string[];
  checkSummary: CompatibilityCheckSummary;
  declaredCapabilities?: readonly string[];
  evidencePath: string;
  reportLabel: string;
  reportStatus: CompatibilityReportStatus;
  status: CompatibilityResultStatus;
  suiteId: string;
  suiteVersion: string;
}

interface CompatibilityInteropResult {
  checkIds: string[];
  checkSummary: CompatibilityCheckSummary;
  evidencePath: string;
  pairId: string;
  reportLabel: string;
  reportStatus: CompatibilityReportStatus;
  status: CompatibilityResultStatus;
  suiteId: string;
  suiteVersion: string;
}

interface CompatibilityCheckSummary {
  applicableChecks?: number;
  failedChecks: number;
  nonApplicableChecks?: number;
  passedChecks: number;
  totalChecks: number;
  unsupportedChecks?: number;
}

interface CompatibilityConformanceEvidence {
  adapterId?: string;
  boundary: string;
  capabilities?: readonly string[];
  checkResults: readonly ConformanceCheckResult[];
  command: string[];
  exitCode: number;
  implementationId: string;
  nonApplicableCheckIds?: readonly string[];
  project: string;
  reportLabel: string;
  reportStatus: CompatibilityReportStatus;
  status: CompatibilityResultStatus;
  suiteId: string;
  suiteVersion: string;
  summary: CompatibilityCheckSummary;
}

interface InteropTelemetrySummary {
  observedKeys: string[];
  scenarios: {
    observedKeys: string[];
    scenario: string;
  }[];
  schemaUrl: string;
}

interface RawInteropTelemetry {
  attributes: Record<string, string | string[] | null>;
  observedKeys: string[];
  scenario: string;
  schemaUrl: string;
}

interface InteropScenarioReport {
  reports: {
    checks: Record<string, boolean>;
    scenario: string;
    telemetry: RawInteropTelemetry;
  }[];
  scenarios: string[];
}

interface CompatibilitySuite {
  boundary: string;
  suiteId: string;
  suiteVersion: string;
}

interface ConformanceRunner {
  // Path (relative to repo root) to the adapter manifest this lane drives.
  // The expected "full capability set" is derived from the topology this
  // manifest exposes (its `authorityPackets` → each packet's
  // `conformancePlans` → each plan's plan-level and check-level
  // `capabilities`). Compatibility-report no longer carries a parallel
  // hardcoded list — see KRT-AL003 followup review wave 4.
  adapterManifestPath: string;
  command?: string[];
  expectedFailure?: boolean;
  implementationId: string;
  language: string;
  manifestPath?: string;
  prerequisiteCommands?: string[][];
  project: string;
  reportLabel: string;
}

interface InteropRunner {
  command?: string[];
  manifestPath: string;
  pairId: string;
  project: string;
  reportLabel: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isInteropTelemetryAttribute = (
  value: unknown
): value is string | string[] | null =>
  value === null ||
  typeof value === "string" ||
  (Array.isArray(value) &&
    value.every((entry): entry is string => typeof entry === "string"));

const isInteropTelemetryAttributes = (
  value: unknown
): value is Record<string, string | string[] | null> =>
  isRecord(value) &&
  !Array.isArray(value) &&
  Object.values(value).every(isInteropTelemetryAttribute);

const readStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((entry): entry is string => typeof entry === "string");
};

const forEachSequential = async <T>(
  values: readonly T[],
  operation: (value: T, index: number) => Promise<void>,
  index = 0
): Promise<void> => {
  const value = values[index];
  if (value === undefined) {
    return;
  }

  await operation(value, index);
  await forEachSequential(values, operation, index + 1);
};

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const REPORT_DIRECTORY = path.join(REPO_ROOT, "reports/compatibility");
const MATRIX_FILE = "compatibility-matrix.json";
const COMPATIBILITY_MATRIX_PATH = path.join(REPORT_DIRECTORY, MATRIX_FILE);
const COMPATIBILITY_SCHEMA_PATH = path.join(
  REPORT_DIRECTORY,
  "compatibility-matrix.schema.json"
);
const EVIDENCE_DIRECTORY = path.join(REPORT_DIRECTORY, "evidence");
const PENDING = `${EVIDENCE_DIRECTORY}.bak-pending`;
const HERMETIC_BUILD_OUTPUT_DIRECTORIES = [
  "typescript/kernel/conformance-adapter/dist",
  "typescript/kernel/backends/memory/dist",
  "typescript/kernel/backends/sqlite/dist",
  "typescript/kernel/runtime/dist",
] as const;
const ajv = new Ajv2020({ allErrors: true, strict: false });
const TRANSITION_IMPLEMENTATION_VERSION = "unreleased-workspace";
const PREFIXED_OUTPUT_PATTERN = /^[A-Za-z0-9_.-]+: /u;
const COMPATIBILITY_METADATA = {
  generatedAtMs: 0,
  sourceRevision: "checked-in-workspace",
} as const;
// Evidence refresh can intentionally record known red lanes, but the default
// compatibility codegen path remains a pass/fail gate for verification.
const ALLOW_FAILING_EVIDENCE_FLAG = "--allow-failing-evidence";
const CHECK_FLAG = "--check";
const RECOVER_FLAG = "--recover";

export const CONFORMANCE_RUNNERS: readonly ConformanceRunner[] = [
  {
    adapterManifestPath: "typescript/conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "typescript/conformance-adapter/adapter.json",
    ],
    implementationId: "typescript-framework",
    language: "typescript",
    prerequisiteCommands: [
      [
        "bun",
        "run",
        "nx",
        "run",
        "kernel-interop-grpc:codegen",
        "--skipNxCache",
      ],
      ["bun", "run", "nx", "run", "host-repl:build", "--skipNxCache"],
    ],
    project: "framework-typescript-certification",
    reportLabel: "TypeScript framework runtime baseline",
  },
  {
    adapterManifestPath:
      "typescript/conformance-adapter/adapter-batteries-included.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "typescript/conformance-adapter/adapter-batteries-included.json",
    ],
    implementationId: "typescript-framework",
    language: "typescript",
    prerequisiteCommands: [
      [
        "bun",
        "run",
        "nx",
        "run",
        "framework-typescript-conformance-adapter:build-batteries-included",
        "--skipNxCache",
      ],
    ],
    project: "framework-batteries-included-certification",
    reportLabel: "TypeScript framework batteries-included runtime",
  },
  {
    adapterManifestPath: "typescript/kernel/conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "typescript/kernel/conformance-adapter/adapter.json",
      "--concurrency",
      "4",
    ],
    implementationId: "typescript-kernel-memory",
    language: "typescript",
    prerequisiteCommands: [
      [
        "bun",
        "run",
        "nx",
        "run-many",
        "-t",
        "build",
        "-p",
        "backend-memory,kernel-runtime,kernel-typescript-conformance-adapter",
        "--skipNxCache",
      ],
    ],
    project: "kernel-typescript-certification",
    reportLabel: "TypeScript process-local kernel baseline",
  },
  {
    adapterManifestPath:
      "typescript/kernel/conformance-adapter/adapter-sqlite.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "typescript/kernel/conformance-adapter/adapter-sqlite.json",
      "--concurrency",
      "4",
    ],
    implementationId: "typescript-kernel-sqlite",
    language: "typescript",
    prerequisiteCommands: [
      [
        "bun",
        "run",
        "nx",
        "run-many",
        "-t",
        "build",
        "-p",
        "backend-sqlite,kernel-runtime,kernel-typescript-conformance-adapter",
        "--skipNxCache",
      ],
    ],
    project: "kernel-typescript-sqlite-certification",
    reportLabel: "TypeScript SQLite durable kernel",
  },
  {
    // The Postgres-backed kernel is the third measured kernel persistence
    // tier and is already part of the canonical `bun run conformance` set, so
    // the compatibility matrix needs to record it alongside the memory and
    // SQLite tiers — otherwise the PR's "memory + SQLite + PostgreSQL"
    // platform-gate claim is not actually proved in checked-in evidence.
    // This lane runs through Nx so it shares the canonical Postgres runner
    // target. The caller is responsible for starting the direnv-provisioned
    // Postgres service before refreshing measured evidence.
    adapterManifestPath:
      "typescript/kernel/conformance-adapter/adapter-postgres.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "typescript/kernel/conformance-adapter/adapter-postgres.json",
      "--concurrency",
      "4",
    ],
    implementationId: "typescript-kernel-postgres",
    language: "typescript",
    prerequisiteCommands: [
      [
        "bun",
        "run",
        "nx",
        "run-many",
        "-t",
        "build",
        "-p",
        "backend-postgres,kernel-runtime,kernel-typescript-conformance-adapter",
        "--skipNxCache",
      ],
    ],
    project: "kernel-typescript-postgres-certification",
    reportLabel: "TypeScript PostgreSQL durable kernel",
  },
  {
    adapterManifestPath:
      "typescript/providers/conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "typescript/providers/conformance-adapter/adapter.json",
    ],
    implementationId: "typescript-providers",
    language: "typescript",
    project: "providers-typescript-certification",
    reportLabel: "TypeScript AI SDK provider bridge",
  },
  {
    adapterManifestPath: "rust/kernel-conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "rust/kernel-conformance-adapter/adapter.json",
    ],
    implementationId: "rust-kernel",
    language: "rust",
    prerequisiteCommands: [
      [
        "cargo",
        "build",
        "-p",
        "tuvren-kernel-rust-certification",
        "-p",
        "tuvren-kernel-rust-conformance-adapter",
      ],
    ],
    project: "kernel-rust-certification",
    reportLabel: "Rust process-local kernel positive conformance",
  },
  {
    adapterManifestPath: "go/kernel-conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "go/kernel-conformance-adapter/adapter.json",
    ],
    implementationId: "go-kernel",
    language: "go",
    project: "kernel-go-certification",
    reportLabel: "Go process-local kernel baseline",
  },
  {
    adapterManifestPath: "python/kernel-conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "python/kernel-conformance-adapter/adapter.json",
    ],
    implementationId: "python-kernel",
    language: "python",
    project: "kernel-python-certification",
    reportLabel: "Python process-local kernel baseline",
  },
  {
    adapterManifestPath: "dart/kernel-conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "dart/kernel-conformance-adapter/adapter.json",
    ],
    implementationId: "dart-kernel",
    language: "dart",
    project: "kernel-dart-certification",
    reportLabel: "Dart process-local kernel baseline",
  },
  {
    adapterManifestPath: "rust/conformance-adapter/adapter.json",
    command: [
      "bun",
      "tools/conformance/harness/run.ts",
      "--adapter",
      "rust/conformance-adapter/adapter.json",
    ],
    implementationId: "rust-framework",
    language: "rust",
    project: "framework-rust-certification",
    reportLabel: "Rust framework unsupported stub",
  },
];

const INTEROP_RUNNERS: readonly InteropRunner[] = [
  {
    command: ["bun", "tools/scripts/repl-host-interop-smoke.ts"],
    manifestPath:
      "spec/conformance/interop/rust-kernel/scenarios/suite-manifest.json",
    pairId: "typescript-framework__rust-kernel",
    project: "host-repl:interop-smoke",
    reportLabel: "TypeScript framework to Rust kernel interop",
  },
] as const;

const formatEvidenceJson = (evidence: object): string => {
  const entries = Object.entries(evidence);
  const summaryIndex = entries.findIndex(([key]) => key === "summary");
  const suiteIdIndex = entries.findIndex(([key]) => key === "suiteId");

  if (summaryIndex === -1 || suiteIdIndex === -1) {
    throw new TypeError("compatibility evidence is missing summary or suiteId");
  }

  const [summaryEntry] = entries.splice(summaryIndex, 1);

  if (summaryEntry === undefined) {
    throw new TypeError("compatibility evidence summary entry is missing");
  }

  const insertionIndex = entries.findIndex(([key]) => key === "suiteId");
  entries.splice(insertionIndex, 0, summaryEntry);

  return `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`;
};

/**
 * Fleet parity: CONFORMANCE_RUNNERS above is a hand-maintained projection of
 * the certification manifest (tools/conformance/certification/
 * certified-projects.json — itself machine-diffed against tag-based
 * discovery). Nothing else links the two, so a ninth certification project
 * could be gate-forced into the manifest yet silently never appear in
 * compatibility evidence. Hard-fail on any divergence, in both codegen and
 * --check modes. INTEROP_RUNNERS is deliberately outside this check: interop
 * pairs are not certification-fleet members.
 */
const assertConformanceRunnerParity = async (): Promise<void> => {
  const manifest = parseCertificationManifest(
    JSON.parse(
      await readFile(
        path.resolve(REPO_ROOT, CERTIFICATION_MANIFEST_PATH),
        "utf-8"
      )
    )
  );

  const manifestProjects = new Set(manifest.projects);
  const runnerProjects = new Set(
    CONFORMANCE_RUNNERS.map((runner) => runner.project)
  );
  const missingHere = [...manifestProjects].filter(
    (name) => !runnerProjects.has(name)
  );
  const missingInManifest = [...runnerProjects].filter(
    (name) => !manifestProjects.has(name)
  );
  const adapterMismatches = CONFORMANCE_RUNNERS.filter((runner) => {
    const entry = manifest.inventory.find(
      (candidate) => candidate.project === runner.project
    );
    return entry !== undefined && entry.adapter !== runner.adapterManifestPath;
  });
  if (
    missingHere.length > 0 ||
    missingInManifest.length > 0 ||
    adapterMismatches.length > 0
  ) {
    const problems = [
      ...adapterMismatches.map(
        (runner) =>
          `CONFORMANCE_RUNNERS entry ${runner.project} drives ${runner.adapterManifestPath}, which differs from its certification inventory adapter`
      ),
      ...missingHere.map(
        (name) =>
          `inventory project ${name} is in the certification manifest but has no CONFORMANCE_RUNNERS entry — it would never appear in compatibility evidence`
      ),
      ...missingInManifest.map(
        (name) =>
          `CONFORMANCE_RUNNERS entry ${name} is not in the certification manifest — retire it or register the project`
      ),
    ];
    console.error("compatibility-report: FAIL (fleet parity)");
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    process.exit(1);
  }
};

const assertCompatibilityReportStatus: (
  value: string
) => asserts value is CompatibilityReportStatus = (value) => {
  if (
    value !== "full_pass" &&
    value !== "capability_subset_pass" &&
    value !== "unsupported" &&
    value !== "not_applicable" &&
    value !== "expected_fail" &&
    value !== "unexpected_fail"
  ) {
    throw new Error(`unknown compatibility report status: ${value}`);
  }
};

const assertCompatibilityCheckSummary = (
  value: CompatibilityCheckSummary
): void => {
  const unsupportedChecks = value.unsupportedChecks ?? 0;
  const applicableChecks =
    value.applicableChecks ??
    value.failedChecks + value.passedChecks + unsupportedChecks;
  const nonApplicableChecks = value.nonApplicableChecks ?? 0;

  if (
    !(
      Number.isSafeInteger(applicableChecks) &&
      Number.isSafeInteger(value.failedChecks) &&
      Number.isSafeInteger(value.passedChecks) &&
      Number.isSafeInteger(value.totalChecks) &&
      Number.isSafeInteger(nonApplicableChecks) &&
      Number.isSafeInteger(unsupportedChecks)
    ) ||
    applicableChecks < 0 ||
    value.failedChecks < 0 ||
    value.passedChecks < 0 ||
    nonApplicableChecks < 0 ||
    unsupportedChecks < 0 ||
    value.totalChecks <= 0 ||
    applicableChecks !==
      value.failedChecks + value.passedChecks + unsupportedChecks ||
    applicableChecks + nonApplicableChecks !== value.totalChecks
  ) {
    throw new Error(
      `compatibility matrix check summaries must be internally consistent: ${JSON.stringify(value)}`
    );
  }
};

const assertCompatibilityResultCheckIds = (
  checkIds: readonly string[],
  summary: CompatibilityCheckSummary,
  label: string
): void => {
  if (checkIds.length > 0) {
    return;
  }

  if (
    summary.totalChecks === (summary.nonApplicableChecks ?? 0) &&
    (summary.applicableChecks ?? 0) === 0
  ) {
    return;
  }

  throw new Error(`${label} must contain check ids for applicable checks`);
};

const assertCompatibilitySuites = (
  suites: readonly CompatibilitySuite[]
): void => {
  for (const suite of suites) {
    if (
      suite.boundary.length === 0 ||
      suite.suiteId.length === 0 ||
      suite.suiteVersion.length === 0
    ) {
      throw new Error(
        "compatibility matrix suites must contain non-empty fields"
      );
    }
  }
};

const assertCompatibilityImplementations = (
  implementations: readonly CompatibilityImplementation[]
): void => {
  for (const implementation of implementations) {
    if (
      implementation.implementationId.length === 0 ||
      implementation.language.length === 0 ||
      implementation.version.length === 0
    ) {
      throw new Error(
        "compatibility matrix implementations must contain non-empty fields"
      );
    }

    for (const result of implementation.results) {
      if (
        result.evidencePath.length === 0 ||
        result.reportLabel.length === 0 ||
        result.suiteId.length === 0 ||
        result.suiteVersion.length === 0
      ) {
        throw new Error(
          "compatibility matrix implementation results must contain non-empty fields"
        );
      }

      assertCompatibilityReportStatus(result.reportStatus);
      assertCompatibilityCheckSummary(result.checkSummary);
      assertCompatibilityResultCheckIds(
        result.checkIds,
        result.checkSummary,
        "compatibility matrix implementation results"
      );
    }
  }
};

const assertCompatibilityInterop = (
  interop: readonly CompatibilityInteropResult[]
): void => {
  for (const interopResult of interop) {
    if (
      interopResult.evidencePath.length === 0 ||
      interopResult.pairId.length === 0 ||
      interopResult.reportLabel.length === 0 ||
      interopResult.suiteId.length === 0 ||
      interopResult.suiteVersion.length === 0
    ) {
      throw new Error(
        "compatibility matrix interop results must contain non-empty fields"
      );
    }

    assertCompatibilityReportStatus(interopResult.reportStatus);
    assertCompatibilityCheckSummary(interopResult.checkSummary);
    assertCompatibilityResultCheckIds(
      interopResult.checkIds,
      interopResult.checkSummary,
      "compatibility matrix interop results"
    );
  }
};

const assertCompatibilityMatrix: (
  value: CompatibilityMatrix
) => asserts value is CompatibilityMatrix = (value) => {
  if (
    !Number.isSafeInteger(value.generatedAtMs) ||
    value.generatedAtMs < 0 ||
    value.sourceRevision.length === 0
  ) {
    throw new Error(
      "compatibility matrix must contain a generatedAtMs timestamp and sourceRevision"
    );
  }

  assertCompatibilitySuites(value.suites);
  assertCompatibilityImplementations(value.implementations);
  assertCompatibilityInterop(value.interop);
};

const readJsonSchema = (value: unknown): Schema => {
  if (
    typeof value === "boolean" ||
    (isRecord(value) && (value.$async === undefined || value.$async === false))
  ) {
    return value;
  }

  throw new Error("compatibility matrix schema must be an object or boolean");
};

const readMatrixValidator = async () => {
  const schemaText = await readFile(COMPATIBILITY_SCHEMA_PATH, "utf-8");
  const parsedSchema = readJsonSchema(JSON.parse(schemaText));
  return ajv.compile<CompatibilityMatrix>(parsedSchema);
};

const assertCompatibilityMatrixSchema = (
  value: unknown,
  validate: Awaited<ReturnType<typeof readMatrixValidator>>
): CompatibilityMatrix => {
  // The checked-in schema is the machine contract for compatibility evidence,
  // so codegen validates against it directly instead of relying only on the
  // narrower TypeScript assertions above.
  if (validate(value)) {
    return value;
  }

  throw new Error(
    `compatibility matrix failed JSON Schema validation: ${ajv.errorsText(validate.errors)}`
  );
};

const readAdapterManifest = async (
  adapterManifestPath: string
): Promise<Record<string, unknown>> => {
  const manifest: unknown = JSON.parse(
    await readFile(path.resolve(REPO_ROOT, adapterManifestPath), "utf-8")
  );

  if (!isRecord(manifest)) {
    throw new Error(`${adapterManifestPath} must contain a JSON object`);
  }

  return manifest;
};

const readAdapterSuite = (
  manifest: Record<string, unknown>,
  adapterManifestPath: string
): CompatibilitySuite => {
  if (
    typeof manifest.boundary !== "string" ||
    typeof manifest.suiteId !== "string" ||
    typeof manifest.suiteVersion !== "string"
  ) {
    throw new TypeError(
      `${adapterManifestPath} must declare boundary, suiteId, and suiteVersion`
    );
  }

  return {
    boundary: manifest.boundary,
    suiteId: manifest.suiteId,
    suiteVersion: manifest.suiteVersion,
  };
};

const createSuiteKey = (
  boundary: string,
  suiteId: string,
  suiteVersion: string
): string => `${boundary}:${suiteId}@${suiteVersion}`;

const readSuiteManifest = async (
  manifestPath: string
): Promise<ConformanceSuiteManifest> =>
  await readConformanceSuiteManifest(path.resolve(REPO_ROOT, manifestPath));

const readLiveCompatibilitySuites = async (): Promise<CompatibilitySuite[]> => {
  const suitesByKey = new Map<string, CompatibilitySuite>();

  await forEachSequential(CONFORMANCE_RUNNERS, async (runner) => {
    const manifest = await readAdapterManifest(runner.adapterManifestPath);
    const suite = readAdapterSuite(manifest, runner.adapterManifestPath);
    suitesByKey.set(
      createSuiteKey(suite.boundary, suite.suiteId, suite.suiteVersion),
      suite
    );
  });

  await forEachSequential(INTEROP_RUNNERS, async (runner) => {
    const suiteManifest = await readSuiteManifest(runner.manifestPath);
    const suite = {
      boundary: suiteManifest.boundary,
      suiteId: suiteManifest.suiteId,
      suiteVersion: suiteManifest.suiteVersion,
    };
    suitesByKey.set(
      createSuiteKey(suite.boundary, suite.suiteId, suite.suiteVersion),
      suite
    );
  });

  return [...suitesByKey.values()];
};

const checkLiveSuiteTopology = (
  matrixSuites: readonly CompatibilitySuite[],
  liveSuites: readonly CompatibilitySuite[],
  failures: EvidenceViolations
): void => {
  const liveSuiteKeys = new Set(
    liveSuites.map((suite) =>
      createSuiteKey(suite.boundary, suite.suiteId, suite.suiteVersion)
    )
  );
  const matrixSuiteKeys = new Set(
    matrixSuites.map((suite) =>
      createSuiteKey(suite.boundary, suite.suiteId, suite.suiteVersion)
    )
  );

  if (matrixSuiteKeys.size !== matrixSuites.length) {
    failures.integrity(
      `${MATRIX_FILE} suites expected ${matrixSuiteKeys.size} distinct entries, found ${matrixSuites.length}`
    );
  }
  for (const liveSuite of liveSuites) {
    if (
      !matrixSuiteKeys.has(
        createSuiteKey(
          liveSuite.boundary,
          liveSuite.suiteId,
          liveSuite.suiteVersion
        )
      )
    ) {
      failures.integrity(
        `compatibility matrix is missing live suite ${liveSuite.suiteId}@${liveSuite.suiteVersion}`
      );
    }
  }

  for (const matrixSuite of matrixSuites) {
    if (
      !liveSuiteKeys.has(
        createSuiteKey(
          matrixSuite.boundary,
          matrixSuite.suiteId,
          matrixSuite.suiteVersion
        )
      )
    ) {
      failures.integrity(
        `compatibility matrix suite ${matrixSuite.suiteId}@${matrixSuite.suiteVersion} is not present in live runner topology`
      );
    }
  }
};

export const readLiveConformanceTopology = async (
  adapterManifestPath: string
): Promise<LiveConformanceRunner> => {
  const manifest = await readValidatedAdapterManifest(adapterManifestPath);
  const { boundary, suiteId, suiteVersion, capabilities } = manifest;
  const plans = await readPlans(manifest, { packets: [], plans: [] });
  const { applicable, selection } = selectChecks(plans, manifest, {
    capabilities: [],
    checks: [],
  });
  const checks = new Map<string, ExpectedCheck>();
  for (const scheduled of applicable) {
    const { checkId } = scheduled.compiledCheck.check;
    if (checks.has(checkId)) {
      throw new Error(
        `${adapterManifestPath} selects duplicate check ${checkId}`
      );
    }
    checks.set(checkId, { ...scheduled, adapterId: manifest.adapterId });
  }
  if (manifest.profiles?.length) {
    const profiles = await readClaimedProfiles(
      manifest,
      manifest.authorityPackets
    );
    const addDiagnostic = (profileId: string, finding: string) => {
      const checkId = `profile.${profileId}.${finding}`;
      const existing = checks.get(checkId);
      if (existing !== undefined) {
        const origin =
          existing !== "profile" && "compiledCheck" in existing
            ? `plan ${existing.plan.plan.planId}`
            : "another profile diagnostic";
        throw new Error(
          `${adapterManifestPath} selects duplicate check ${checkId}: profile ${profileId} diagnostic conflicts with ${origin}`
        );
      }
      checks.set(checkId, "profile");
    };
    for (const { profileId, requiredCheckId } of findProfileSelectionFailures(
      profiles,
      plans,
      selection
    )) {
      addDiagnostic(profileId, `required.${requiredCheckId}`);
    }
    for (const { profileId, requiredCapabilities } of profiles) {
      for (const capability of requiredCapabilities) {
        if (!capabilities.includes(capability)) {
          addDiagnostic(profileId, `capability.${capability}`);
        }
      }
    }
  }

  return {
    adapterId: manifest.adapterId,
    applicableCheckIds: [...checks.keys()],
    capabilities,
    checks,
    nonApplicableCheckIds: selection
      .filter(({ selected }) => !selected)
      .map(({ checkId }) => checkId),
    suite: { boundary, suiteId, suiteVersion },
  };
};

const readLiveConformanceRunner = async (
  runner: ConformanceRunner
): Promise<LiveConformanceRunner> =>
  await readLiveConformanceTopology(
    path.resolve(REPO_ROOT, runner.adapterManifestPath)
  );

const compareEvidenceField = (
  evidencePath: string,
  fieldName: string,
  actual: unknown,
  expected: unknown,
  failures: EvidenceViolations
): void => {
  if (!isDeepStrictEqual(actual, expected)) {
    failures.integrity(
      `${evidencePath} ${fieldName} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`
    );
  }
};

const hasSameStringSet = (
  actualValues: readonly string[],
  expectedValues: readonly string[]
): boolean => {
  if (actualValues.length !== expectedValues.length) {
    return false;
  }

  const actual = new Set(actualValues);

  return expectedValues.every((expectedValue) => actual.has(expectedValue));
};

const compareLiveConformanceResult = (
  implementationId: string,
  liveRunner: LiveConformanceRunner,
  result: CompatibilityImplementationResult,
  failures: EvidenceViolations
): void => {
  compareEvidenceField(
    `compatibility matrix ${implementationId}`,
    "suiteId",
    result.suiteId,
    liveRunner.suite.suiteId,
    failures
  );
  compareEvidenceField(
    `compatibility matrix ${implementationId}`,
    "suiteVersion",
    result.suiteVersion,
    liveRunner.suite.suiteVersion,
    failures
  );

  if (!hasSameStringSet(result.checkIds, liveRunner.applicableCheckIds)) {
    failures.integrity(
      `compatibility matrix ${implementationId} checkIds do not match live conformance plan topology`
    );
  }
};

const compareCheckIds = (
  evidencePath: string,
  checkResults: unknown,
  expectedCheckIds: readonly string[],
  failures: EvidenceViolations
): void => {
  if (!Array.isArray(checkResults)) {
    failures.integrity(`${evidencePath} checkResults must be an array`);
    return;
  }

  const actualCheckIds = checkResults.map((checkResult) =>
    isRecord(checkResult) ? checkResult.checkId : undefined
  );

  if (JSON.stringify(actualCheckIds) !== JSON.stringify(expectedCheckIds)) {
    failures.integrity(
      `${evidencePath} checkResults do not match matrix checkIds`
    );
  }
};

const compareCheckSummary = (
  evidencePath: string,
  summary: unknown,
  expectedSummary: CompatibilityCheckSummary,
  failures: EvidenceViolations
): void => {
  if (!isRecord(summary)) {
    failures.integrity(`${evidencePath} summary must be an object`);
    return;
  }

  for (const fieldName of [
    "applicableChecks",
    "failedChecks",
    "nonApplicableChecks",
    "passedChecks",
    "totalChecks",
    "unsupportedChecks",
  ] as const) {
    if (summary[fieldName] !== expectedSummary[fieldName]) {
      failures.integrity(
        `${evidencePath} summary.${fieldName} is ${JSON.stringify(summary[fieldName])}, expected ${JSON.stringify(expectedSummary[fieldName])}`
      );
    }
  }
};

const compareNonApplicableCheckIds = (
  evidencePath: string,
  actualValue: unknown,
  expectedCheckIds: readonly string[],
  failures: EvidenceViolations
): void => {
  const actualCheckIds =
    actualValue === undefined ? [] : readStringArray(actualValue);

  if (!hasSameStringSet(actualCheckIds, expectedCheckIds)) {
    failures.integrity(
      `${evidencePath} nonApplicableCheckIds do not match live suite topology`
    );
  }
};

const compareStringSet = (
  evidencePath: string,
  fieldName: string,
  actualValue: unknown,
  expectedValues: readonly string[],
  failures: EvidenceViolations
): void => {
  const actualValues = readStringArray(actualValue);

  if (!hasSameStringSet(actualValues, expectedValues)) {
    failures.integrity(
      `${evidencePath} ${fieldName} does not match expected values`
    );
  }
};

const checkRunFailure = (
  label: string,
  { status, reportStatus }: { status?: unknown; reportStatus?: unknown },
  failures: EvidenceViolations
): void => {
  const message = `${label} records ${String(reportStatus ?? status)}`;
  if (status === "fail") {
    failures.recordedFailure(message);
  } else if (reportStatus === "unexpected_fail") {
    failures.integrity(message);
  }
};

type GenerationSource =
  | string
  | { matrix: unknown; evidence: ReadonlyMap<string, unknown> };

const readStoredEvidence = async (
  directory: GenerationSource,
  evidencePath: string,
  failures: EvidenceViolations
) => {
  const relative = path.relative(
    REPORT_DIRECTORY,
    path.resolve(REPO_ROOT, evidencePath)
  );
  const evidence: unknown =
    typeof directory === "string"
      ? JSON.parse(await readFile(path.resolve(directory, relative), "utf-8"))
      : directory.evidence.get(evidencePath);
  if (!isRecord(evidence)) {
    failures.integrity(`${evidencePath} must contain a JSON object`);
    return undefined;
  }
  checkRunFailure(evidencePath, evidence, failures);
  return evidence;
};

const runnerCommand = (runner: ConformanceRunner | InteropRunner) =>
  runner.command ?? [
    "bun",
    "run",
    "nx",
    "run",
    "pairId" in runner ? runner.project : `${runner.project}:conformance`,
    "--skipNxCache",
  ];

const harnessPath = (runner: ConformanceRunner) =>
  path.relative(
    REPO_ROOT,
    path.join(
      EVIDENCE_DIRECTORY,
      `certification-harness.${runner.project}.json`
    )
  );

const compareRunnerEnvelope = (
  result: CompatibilityImplementationResult | CompatibilityInteropResult,
  evidence: Record<string, unknown>,
  runner: ConformanceRunner | InteropRunner,
  reportStatus: CompatibilityReportStatus,
  failures: EvidenceViolations
) => {
  const { evidencePath } = result;
  const label = `${MATRIX_FILE} ${runner.project}`;
  failures.onlyFields(evidencePath, evidence, [
    "boundary",
    "checkResults",
    "command",
    "exitCode",
    "project",
    "reportLabel",
    "reportStatus",
    "status",
    "suiteId",
    "suiteVersion",
    "summary",
    ...("pairId" in runner
      ? ["pairId", "telemetry"]
      : [
          "adapterId",
          "implementationId",
          "capabilities",
          "nonApplicableCheckIds",
        ]),
  ]);
  failures.onlyFields(
    `${evidencePath} summary`,
    evidence.summary,
    Object.keys(result.checkSummary)
  );
  compareEvidenceField(
    label,
    "reportLabel",
    result.reportLabel,
    runner.reportLabel,
    failures
  );
  compareEvidenceField(
    label,
    "reportStatus",
    result.reportStatus,
    reportStatus,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "project",
    evidence.project,
    runner.project,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "reportLabel",
    evidence.reportLabel,
    runner.reportLabel,
    failures
  );
  const command = runnerCommand(runner);
  compareEvidenceField(
    evidencePath,
    "command",
    evidence.command,
    "pairId" in runner ? command : sanitizeEvidenceCommand(command),
    failures
  );
  if (!Number.isSafeInteger(evidence.exitCode)) {
    failures.integrity(
      `${evidencePath} exitCode is ${String(evidence.exitCode)}, expected an integer`
    );
  }
};

const checkImplementationEvidenceFile = async (
  directory: GenerationSource,
  implementation: CompatibilityImplementation,
  result: CompatibilityImplementationResult,
  {
    runner,
    liveRunner,
    expectedCapabilities,
  }: Awaited<ReturnType<typeof readLiveConformanceRunners>>[number],
  failures: EvidenceViolations
): Promise<void> => {
  const { evidencePath } = result;
  const label = `${MATRIX_FILE} ${implementation.implementationId}`;
  compareEvidenceField(
    label,
    "language",
    implementation.language,
    runner.language,
    failures
  );
  compareEvidenceField(
    label,
    "version",
    implementation.version,
    TRANSITION_IMPLEMENTATION_VERSION,
    failures
  );
  if (evidencePath !== harnessPath(runner)) {
    compareEvidenceField(
      label,
      "evidencePath",
      evidencePath,
      harnessPath(runner),
      failures
    );
    return;
  }
  const evidence = await readStoredEvidence(directory, evidencePath, failures);
  if (!evidence) {
    return;
  }

  compareRunnerEnvelope(
    result,
    evidence,
    runner,
    classifyConformanceReportStatus(
      runner,
      { capabilities: liveRunner.capabilities, summary: result.checkSummary },
      result.status,
      expectedCapabilities
    ),
    failures
  );
  compareEvidenceField(
    evidencePath,
    "implementationId",
    evidence.implementationId,
    implementation.implementationId,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "adapterId",
    evidence.adapterId,
    liveRunner.adapterId,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "boundary",
    evidence.boundary,
    liveRunner.suite.boundary,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "suiteId",
    evidence.suiteId,
    result.suiteId,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "suiteVersion",
    evidence.suiteVersion,
    result.suiteVersion,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "status",
    evidence.status,
    result.status,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "reportStatus",
    evidence.reportStatus,
    result.reportStatus,
    failures
  );
  compareCheckIds(
    evidencePath,
    evidence.checkResults,
    result.checkIds,
    failures
  );
  checkStoredVerdicts(
    evidencePath,
    evidence,
    liveRunner.checks,
    "harness",
    failures,
    replayCommand(runnerCommand(runner))
  );
  compareCheckSummary(
    evidencePath,
    evidence.summary,
    result.checkSummary,
    failures
  );
  for (const field of ["nonApplicableCheckIds", "capabilities"]) {
    if (!isStringArray(evidence[field])) {
      failures.integrity(
        `${evidencePath} ${field} is ${JSON.stringify(evidence[field])}, expected a string array`
      );
    }
  }
  if (!result.declaredCapabilities) {
    compareEvidenceField(
      label,
      "declaredCapabilities",
      result.declaredCapabilities,
      liveRunner.capabilities,
      failures
    );
  }
  compareNonApplicableCheckIds(
    evidencePath,
    evidence.nonApplicableCheckIds,
    liveRunner.nonApplicableCheckIds,
    failures
  );
  compareStringSet(
    evidencePath,
    "capabilities",
    evidence.capabilities,
    result.declaredCapabilities ?? [],
    failures
  );
  compareStringSet(
    `compatibility matrix ${implementation.implementationId}`,
    "declaredCapabilities",
    result.declaredCapabilities ?? [],
    liveRunner.capabilities,
    failures
  );
};

const readLiveConformanceRunners = () =>
  Promise.all(
    CONFORMANCE_RUNNERS.map(async (runner) => ({
      liveRunner: await readLiveConformanceRunner(runner),
      expectedCapabilities: await computeExpectedCapabilitiesFromTopology(
        runner.adapterManifestPath
      ),
      runner,
    }))
  );

const checkImplementationEvidence = async (
  directory: GenerationSource,
  implementations: readonly CompatibilityImplementation[],
  liveEntries: Awaited<ReturnType<typeof readLiveConformanceRunners>>,
  matrixEvidencePaths: Set<string>,
  failures: EvidenceViolations
): Promise<void> => {
  checkConformanceRunnerInventory(implementations, liveEntries, failures);
  await forEachSequential(implementations, async (implementation) => {
    await forEachSequential(implementation.results, async (result) => {
      const candidates = liveEntries.filter(
        (entry) =>
          entry.runner.implementationId === implementation.implementationId &&
          entry.liveRunner.suite.suiteId === result.suiteId &&
          entry.liveRunner.suite.suiteVersion === result.suiteVersion
      );

      const liveEntry =
        candidates.find(
          ({ runner }) => harnessPath(runner) === result.evidencePath
        ) ?? candidates[0];
      if (liveEntry === undefined) {
        failures.integrity(
          `compatibility matrix implementation ${implementation.implementationId} ${result.suiteId}@${result.suiteVersion} is not present in live runner topology`
        );
        return;
      }

      if (matrixEvidencePaths.has(result.evidencePath)) {
        failures.integrity(
          `${MATRIX_FILE} ${implementation.implementationId} evidencePath expected a unique file, found duplicate ${result.evidencePath}`
        );
      }
      matrixEvidencePaths.add(result.evidencePath);
      compareLiveConformanceResult(
        implementation.implementationId,
        liveEntry.liveRunner,
        result,
        failures
      );

      checkRunFailure(
        `${implementation.implementationId} ${result.suiteId}`,
        result,
        failures
      );
      await checkImplementationEvidenceFile(
        directory,
        implementation,
        result,
        liveEntry,
        failures
      );
    });
  });
};

const createCompatibilityRunnerKey = (
  implementationId: string,
  suiteId: string,
  suiteVersion: string
): string => `${implementationId}:${suiteId}@${suiteVersion}`;

const checkConformanceRunnerInventory = (
  implementations: readonly CompatibilityImplementation[],
  liveEntries: readonly {
    runner: ConformanceRunner;
    liveRunner: LiveConformanceRunner;
  }[],
  failures: EvidenceViolations
): void => {
  const implementationsSeen = new Set<string>();
  for (const { implementationId, results } of implementations) {
    if (implementationsSeen.has(implementationId) || results.length === 0) {
      failures.integrity(
        `${MATRIX_FILE} implementationId ${implementationId} expected a unique implementation with results, found ${results.length ? "duplicate" : "empty results"}`
      );
    }
    implementationsSeen.add(implementationId);
  }
  const matrixRunnerKeys = new Set(
    implementations.flatMap((implementation) =>
      implementation.results.map((result) =>
        createCompatibilityRunnerKey(
          implementation.implementationId,
          result.suiteId,
          result.suiteVersion
        )
      )
    )
  );

  for (const { runner, liveRunner } of liveEntries) {
    const runnerKey = createCompatibilityRunnerKey(
      runner.implementationId,
      liveRunner.suite.suiteId,
      liveRunner.suite.suiteVersion
    );

    if (!matrixRunnerKeys.has(runnerKey)) {
      failures.integrity(
        `compatibility matrix is missing live implementation ${runner.implementationId} for ${liveRunner.suite.suiteId}@${liveRunner.suite.suiteVersion}`
      );
    }
  }
};

const checkInteropRunnerInventory = (
  interopResults: readonly CompatibilityInteropResult[],
  failures: EvidenceViolations
): void => {
  const matrixPairIds = new Set(interopResults.map((result) => result.pairId));
  if (matrixPairIds.size !== interopResults.length) {
    failures.integrity(
      `${MATRIX_FILE} interop expected ${matrixPairIds.size} distinct pairIds, found ${interopResults.length}`
    );
  }

  for (const runner of INTEROP_RUNNERS) {
    if (!matrixPairIds.has(runner.pairId)) {
      failures.integrity(
        `compatibility matrix is missing live interop pair ${runner.pairId}`
      );
    }
  }
};

const readLiveInteropRunner = async (
  runner: InteropRunner
): Promise<LiveInteropRunner> => {
  const suiteManifest = await readSuiteManifest(runner.manifestPath);
  const checks = new Map(
    suiteManifest.checks
      .filter((check) => check.interopPairs?.includes(runner.pairId) === true)
      .map((check) => [check.checkId, check] as const)
  );

  return {
    checkIds: [...checks.keys()],
    checks,
    manifest: suiteManifest,
    suite: {
      boundary: suiteManifest.boundary,
      suiteId: suiteManifest.suiteId,
      suiteVersion: suiteManifest.suiteVersion,
    },
  };
};

const readLiveInteropRunners = async (): Promise<
  { liveRunner: LiveInteropRunner; runner: InteropRunner }[]
> =>
  await Promise.all(
    INTEROP_RUNNERS.map(async (runner) => ({
      liveRunner: await readLiveInteropRunner(runner),
      runner,
    }))
  );

const compareLiveInteropResult = (
  liveRunner: LiveInteropRunner,
  result: CompatibilityInteropResult,
  failures: EvidenceViolations
): void => {
  compareEvidenceField(
    `compatibility matrix ${result.pairId}`,
    "suiteId",
    result.suiteId,
    liveRunner.suite.suiteId,
    failures
  );
  compareEvidenceField(
    `compatibility matrix ${result.pairId}`,
    "suiteVersion",
    result.suiteVersion,
    liveRunner.suite.suiteVersion,
    failures
  );

  if (!hasSameStringSet(result.checkIds, liveRunner.checkIds)) {
    failures.integrity(
      `compatibility matrix ${result.pairId} checkIds do not match live interop suite topology`
    );
  }
};

const checkStoredTelemetry = (
  file: string,
  telemetry: unknown,
  manifest: ConformanceSuiteManifest,
  failures: EvidenceViolations
) => {
  const scenarios = new Map<string, string[]>();
  if (!(isRecord(telemetry) && Array.isArray(telemetry.scenarios))) {
    failures.integrity(
      `${file} telemetry.scenarios is ${JSON.stringify(telemetry)}, expected a scenario array`
    );
    return scenarios;
  }
  compareEvidenceField(
    file,
    "telemetry.schemaUrl",
    telemetry.schemaUrl,
    telemetryRegistry.schemaUrl,
    failures
  );
  failures.onlyFields(`${file} telemetry`, telemetry, [
    "schemaUrl",
    "scenarios",
    "observedKeys",
  ]);
  const ids = manifest.scenarios?.map(({ id }) => id) ?? [];
  for (const [index, row] of telemetry.scenarios.entries()) {
    const label = `${file} telemetry.scenarios[${index}]`;
    failures.onlyFields(label, row, ["scenario", "observedKeys"]);
    if (
      !isRecord(row) ||
      typeof row.scenario !== "string" ||
      !ids.includes(row.scenario) ||
      scenarios.has(row.scenario)
    ) {
      failures.integrity(
        `${label}.scenario expected a distinct member of ${JSON.stringify(ids)}, found ${JSON.stringify(row?.scenario)}`
      );
      continue;
    }
    const keys = row.observedKeys;
    if (!(isStringArray(keys) && validTelemetryKeys(keys))) {
      failures.integrity(
        `${label} ${row.scenario} observedKeys expected distinct registered keys, found ${JSON.stringify(keys)}`
      );
      continue;
    }
    scenarios.set(row.scenario, keys);
  }
  if (scenarios.size !== ids.length) {
    compareEvidenceField(
      file,
      "telemetry.scenarios",
      [...scenarios.keys()],
      ids,
      failures
    );
  }
  compareEvidenceField(
    file,
    "telemetry.observedKeys",
    telemetry.observedKeys,
    [...new Set([...scenarios.values()].flat())].toSorted(),
    failures
  );
  return scenarios;
};

const checkStoredInterop = (
  file: string,
  evidence: Record<string, unknown>,
  { manifest, checks }: LiveInteropRunner,
  runner: InteropRunner,
  failures: EvidenceViolations
) => {
  const { telemetry, checkResults } = evidence;
  const fallback = evidence.status === "fail" && telemetry === undefined;
  const scenarios = fallback
    ? undefined
    : checkStoredTelemetry(file, telemetry, manifest, failures);
  if (!Array.isArray(checkResults)) {
    return;
  }
  for (const row of checkResults) {
    if (!isRecord(row) || typeof row.checkId !== "string") {
      continue;
    }
    const check = checks.get(row.checkId);
    if (!(check && Array.isArray(row.assertionResults))) {
      continue;
    }
    const label = `${file} ${row.checkId}`;
    failures.onlyFields(label, row, [
      "checkId",
      "details",
      "assertionResults",
      "status",
      "failure",
    ]);
    const ids = check.scenarioIds ?? [];
    const expected = fallback
      ? { expectedEvidence: check.expectedEvidence }
      : {
          missingScenarioIds: [],
          scenario: ids,
          telemetry: ids.map((scenario) => ({
            scenario,
            observedKeys: scenarios?.get(scenario),
            schemaUrl: telemetryRegistry.schemaUrl,
          })),
        };
    compareEvidenceField(label, "details", row.details, expected, failures);
    compareEvidenceField(
      label,
      "failure",
      row.failure,
      fallback
        ? {
            classification: "verification",
            replay: runnerCommand(runner).join(" "),
          }
        : undefined,
      failures
    );
    const actual = row.assertionResults;
    const assertions = check.assertions.map((assertionId, index) => {
      const failed = fallback || actual[index]?.status === "fail";
      if (!failed) {
        return { assertionId, status: "pass" };
      }
      return {
        assertionId,
        status: "fail",
        message: fallback
          ? captureFailureMessage(evidence.exitCode)
          : interopFailureMessage,
      };
    });
    compareEvidenceField(
      label,
      "assertionResults",
      row.assertionResults,
      assertions,
      failures
    );
  }
};

const checkInteropEvidenceFile = async (
  directory: GenerationSource,
  result: CompatibilityInteropResult,
  {
    liveRunner,
    runner,
  }: { liveRunner: LiveInteropRunner; runner: InteropRunner },
  failures: EvidenceViolations
): Promise<void> => {
  const { evidencePath } = result;
  const expectedPath = path.relative(
    REPO_ROOT,
    path.join(
      EVIDENCE_DIRECTORY,
      `${liveRunner.suite.suiteId}.${runner.pairId}.json`
    )
  );
  if (evidencePath !== expectedPath) {
    compareEvidenceField(
      `${MATRIX_FILE} ${runner.pairId}`,
      "evidencePath",
      evidencePath,
      expectedPath,
      failures
    );
    return;
  }
  const evidence = await readStoredEvidence(directory, evidencePath, failures);
  if (!evidence) {
    return;
  }

  compareRunnerEnvelope(
    result,
    evidence,
    runner,
    result.status === "pass" ? "full_pass" : "unexpected_fail",
    failures
  );
  compareEvidenceField(
    evidencePath,
    "pairId",
    evidence.pairId,
    result.pairId,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "boundary",
    evidence.boundary,
    liveRunner.suite.boundary,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "suiteId",
    evidence.suiteId,
    result.suiteId,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "suiteVersion",
    evidence.suiteVersion,
    result.suiteVersion,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "status",
    evidence.status,
    result.status,
    failures
  );
  compareEvidenceField(
    evidencePath,
    "reportStatus",
    evidence.reportStatus,
    result.reportStatus,
    failures
  );
  compareCheckIds(
    evidencePath,
    evidence.checkResults,
    result.checkIds,
    failures
  );
  checkStoredVerdicts(
    evidencePath,
    evidence,
    liveRunner.checks,
    "interop",
    failures
  );
  checkStoredInterop(evidencePath, evidence, liveRunner, runner, failures);
  compareCheckSummary(
    evidencePath,
    evidence.summary,
    result.checkSummary,
    failures
  );
  compareNonApplicableCheckIds(
    evidencePath,
    evidence.nonApplicableCheckIds,
    [],
    failures
  );
};

interface CheckedGeneration {
  kernel: KernelInventory;
  violations: EvidenceViolations;
}

const once = <T>(read: () => Promise<T>) => {
  let snapshot: Promise<T> | undefined;
  return () => (snapshot ??= read());
};

export const generationAuthority = () => ({
  validator: once(readMatrixValidator),
  suites: once(readLiveCompatibilitySuites),
  runners: once(readLiveConformanceRunners),
  interop: once(readLiveInteropRunners),
  kernel: once(readKernelAuthority),
});

export const checkCompatibilityEvidence = async (
  directory: GenerationSource,
  authority = generationAuthority()
): Promise<CheckedGeneration> => {
  const parsedMatrix: unknown =
    typeof directory === "string"
      ? JSON.parse(await readFile(path.join(directory, MATRIX_FILE), "utf-8"))
      : directory.matrix;
  const matrix = assertCompatibilityMatrixSchema(
    parsedMatrix,
    await authority.validator()
  );
  assertCompatibilityMatrix(matrix);
  await assertCompatibilityCertificates(matrix.certificates);

  const matrixEvidencePaths = new Set<string>();
  const failures = new EvidenceViolations();

  for (const [key, value] of Object.entries(COMPATIBILITY_METADATA)) {
    compareEvidenceField(
      MATRIX_FILE,
      key,
      Reflect.get(matrix, key),
      value,
      failures
    );
  }
  checkLiveSuiteTopology(matrix.suites, await authority.suites(), failures);
  await checkImplementationEvidence(
    directory,
    matrix.implementations,
    await authority.runners(),
    matrixEvidencePaths,
    failures
  );
  checkInteropRunnerInventory(matrix.interop, failures);

  const liveInteropEntries = await authority.interop();

  await forEachSequential(matrix.interop, async (result) => {
    const liveEntry = liveInteropEntries.find(
      (entry) => entry.runner.pairId === result.pairId
    );

    if (liveEntry === undefined) {
      failures.integrity(
        `compatibility matrix interop pair ${result.pairId} is not present in live runner topology`
      );
      return;
    }

    matrixEvidencePaths.add(result.evidencePath);
    compareLiveInteropResult(liveEntry.liveRunner, result, failures);

    checkRunFailure(`${result.pairId} ${result.suiteId}`, result, failures);
    await checkInteropEvidenceFile(directory, result, liveEntry, failures);
  });

  const evidenceEntries =
    typeof directory === "string"
      ? await readdir(path.join(directory, "evidence"))
      : [...directory.evidence.keys()].map((file) => path.basename(file));

  for (const entry of evidenceEntries) {
    if (!entry.endsWith(".json")) {
      continue;
    }

    const evidencePath = path.relative(
      REPO_ROOT,
      path.resolve(EVIDENCE_DIRECTORY, entry)
    );

    if (!matrixEvidencePaths.has(evidencePath)) {
      failures.integrity(
        `${evidencePath} is not referenced by the compatibility matrix`
      );
    }
  }

  const kernel = await checkKernelInventory(
    matrix,
    CONFORMANCE_RUNNERS,
    failures,
    authority.kernel()
  );
  return { kernel, violations: failures };
};

const evidenceCheckError = (failures: EvidenceViolations): Error =>
  new Error(
    [
      "compatibility evidence check failed:",
      ...failures.messages.map((failure) => `- ${failure}`),
    ].join("\n")
  );

const resetHermeticBuildBoundary = async (): Promise<void> => {
  await Promise.all(
    HERMETIC_BUILD_OUTPUT_DIRECTORIES.map(async (directoryPath) => {
      await rm(path.resolve(REPO_ROOT, directoryPath), {
        force: true,
        recursive: true,
      });
    })
  );
};

const createConformanceRunnerKey = (runner: ConformanceRunner): string =>
  `${runner.project}:${runner.implementationId}`;

const collectPlanCapabilities = (planJson: string, sink: Set<string>): void => {
  const plan: unknown = JSON.parse(planJson);
  if (!isRecord(plan)) {
    throw new Error("conformance plan must contain a JSON object");
  }

  const applicability = isRecord(plan.applicability)
    ? plan.applicability
    : undefined;
  const checks = Array.isArray(plan.checks) ? plan.checks.filter(isRecord) : [];

  for (const capability of readStringArray(applicability?.capabilities)) {
    sink.add(capability);
  }

  for (const check of checks) {
    for (const capability of readStringArray(check.capabilities)) {
      sink.add(capability);
    }
  }
};

const computeExpectedCapabilitiesFromTopology = async (
  adapterManifestPathRelative: string
): Promise<ReadonlySet<string>> => {
  const adapterManifestPath = path.resolve(
    REPO_ROOT,
    adapterManifestPathRelative
  );
  const adapterManifest: unknown = JSON.parse(
    await readFile(adapterManifestPath, "utf-8")
  );

  if (!isRecord(adapterManifest)) {
    throw new Error(
      `${adapterManifestPathRelative} must contain a JSON object`
    );
  }

  const packetPaths = readStringArray(adapterManifest.authorityPackets);
  const capabilities = new Set<string>();

  // The expected set is derived exclusively from the discovered plan
  // topology — any capability that is not exercised by at least one plan
  // check is NOT part of the lane's "full coverage" surface. Wave 5
  // experimented with also unioning adapter-advertised capabilities here so
  // adapter-only surfaces (like an unmeasured `trace.lifecycle` claim)
  // would still count toward `full_pass`; wave 6 reverted that because it
  // weakened the meaning of `full_pass` — a lane could be reported as
  // fully covered while a chunk of its claimed surface had zero asserting
  // checks. Adapter-advertised capabilities without plan coverage are now
  // caught structurally by `portability-gate.ts`'s
  // `adapter-capability-covered-by-plan` rule, which forces either the
  // capability to be removed from the adapter manifest or a plan check to
  // exercise it.
  await forEachSequential(packetPaths, async (packetPath) => {
    const packetManifest: unknown = JSON.parse(
      await readFile(path.resolve(REPO_ROOT, packetPath), "utf-8")
    );

    if (!isRecord(packetManifest)) {
      throw new Error(`${packetPath} must contain a JSON object`);
    }

    const conformancePlans = Array.isArray(packetManifest.conformancePlans)
      ? packetManifest.conformancePlans.filter(isRecord)
      : [];

    await forEachSequential(conformancePlans, async (plan) => {
      if (typeof plan.path !== "string") {
        return;
      }

      collectPlanCapabilities(
        await readFile(path.resolve(REPO_ROOT, plan.path), "utf-8"),
        capabilities
      );
    });
  });

  return capabilities;
};

const physicalDirectory = (directory: string): string => {
  let ancestor = directory;
  while (!existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor);
  }
  return path.resolve(
    realpathSync(ancestor),
    path.relative(ancestor, directory)
  );
};

const compatibilityLogDirectory = async (): Promise<string> => {
  const fallback = path.resolve(REPO_ROOT, ".cache/verification");
  const configured = process.env.VERIFY_LOG_DIR;
  const publication = physicalDirectory(
    path.dirname(COMPATIBILITY_MATRIX_PATH)
  );
  const safeDestination = async (
    directory: string
  ): Promise<string | undefined> => {
    const destination = physicalDirectory(directory);
    if (
      destination === REPO_ROOT ||
      destination === publication ||
      destination.startsWith(`${publication}${path.sep}`)
    ) {
      return undefined;
    }
    if (
      destination === fallback ||
      !destination.startsWith(`${REPO_ROOT}${path.sep}`)
    ) {
      return destination;
    }
    const ignored = await runCommand(
      ["git", "check-ignore", "--quiet", "--", `${destination}${path.sep}`],
      { cwd: REPO_ROOT, captureOutput: true }
    );
    return ignored.code === 0 ? destination : undefined;
  };
  const destination = configured?.trim()
    ? await safeDestination(path.resolve(REPO_ROOT, configured))
    : undefined;
  const logDirectory = destination ?? (await safeDestination(fallback));
  if (!logDirectory) {
    throw new Error("No isolated compatibility log directory available");
  }
  return logDirectory;
};

const runnerOutput = (diagnostic: string, result: RunCommandResult): string =>
  `${diagnostic}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`;

const retainRunnerOutput = async (
  diagnostic: string,
  result: RunCommandResult
): Promise<void> => {
  const logs = await createVerificationLogs();
  try {
    const file = await logs.create(runnerOutput(diagnostic, result));
    console.error(`${diagnostic}; log: ${file}`);
  } finally {
    await logs.finish(false);
  }
};

const captureFailureMessage = (code: unknown) =>
  `runner exited ${String(code)} without usable compatibility evidence`;
const interopFailureMessage =
  "interop scenario report did not mark this assertion as passing";

const recordCaptureFailure = async (
  runner: ConformanceRunner | InteropRunner,
  command: readonly string[],
  result: RunCommandResult,
  suiteManifest: ConformanceSuiteManifest | undefined
): Promise<CompatibilitySuite & { checkResults: ConformanceCheckResult[] }> => {
  const failure = {
    classification: "verification" as const,
    replay: command.join(" "),
  };
  const message = captureFailureMessage(result.code);
  const diagnostic = `${runner.project}: ${failure.classification} failure: ${message}; replay: ${failure.replay}`;
  await retainRunnerOutput(diagnostic, result);

  if (suiteManifest === undefined) {
    throw new Error(
      `${runner.project}: cannot report a capture failure without a suite manifest`
    );
  }
  const checks = suiteManifest.checks.filter((check) =>
    "pairId" in runner
      ? check.interopPairs?.includes(runner.pairId)
      : check.implementations?.includes(runner.implementationId)
  );
  if (checks.length === 0) {
    throw new Error(
      `${runner.project}: cannot report a capture failure without applicable suite checks`
    );
  }
  const checkResults = checks.map((check) => ({
    ...createCheckResult(
      check.checkId,
      check.assertions.map((id) => createAssertionResult(id, false, message)),
      { expectedEvidence: check.expectedEvidence }
    ),
    failure,
  }));
  const { boundary, suiteId, suiteVersion } = suiteManifest;
  return { boundary, checkResults, suiteId, suiteVersion };
};

const extractTrailingJsonObject = (stdout: string): string => {
  const prefixedJsonLines = stdout
    .split("\n")
    .filter((line) => PREFIXED_OUTPUT_PATTERN.test(line))
    .map((line) => line.replace(PREFIXED_OUTPUT_PATTERN, ""));

  if (prefixedJsonLines.length > 0) {
    const jsonStart = prefixedJsonLines.findIndex((line) =>
      line.trimStart().startsWith("{")
    );

    if (jsonStart !== -1) {
      return prefixedJsonLines.slice(jsonStart).join("\n").trim();
    }
  }

  // Locate the last top-level JSON object in the stdout by scanning lines for
  // a column-zero `{` followed by a column-zero `}` after a balanced run of
  // nested braces. This avoids treating an inner brace as the top-level start
  // and avoids returning trailing Nx framing (e.g. " NX  Successfully ran...")
  // that would otherwise break JSON.parse on otherwise-clean runner output.
  const lines = stdout.split("\n");
  let openIndex = -1;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];

    if (line?.startsWith("}")) {
      // Walk backward looking for the matching column-zero `{` that opened
      // this trailing object. Use indentation as a proxy for nesting depth
      // since the runners emit pretty-printed JSON.
      for (let inner = index - 1; inner >= 0; inner -= 1) {
        const innerLine = lines[inner];

        if (innerLine?.startsWith("{")) {
          openIndex = inner;
          break;
        }
      }

      if (openIndex !== -1) {
        return lines
          .slice(openIndex, index + 1)
          .join("\n")
          .trim();
      }

      break;
    }
  }

  const trimmed = stdout.trim();
  const objectStart = trimmed.lastIndexOf("\n{");

  if (objectStart === -1) {
    return trimmed;
  }

  return trimmed.slice(objectStart + 1);
};

const readConformanceEvidence = (
  stdout: string
): ConformanceEvidence | undefined => {
  const trimmed = stdout.trim();

  if (trimmed.length === 0) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(extractTrailingJsonObject(stdout));
    assertConformanceEvidence(parsed, "runner evidence");
    return parsed;
  } catch {
    return undefined;
  }
};

const REPLAY_CHECK_ID = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,255}$/u;

const replayCommand = (command: readonly string[]) => (checkId: string) =>
  REPLAY_CHECK_ID.test(checkId) && !checkId.startsWith("profile.")
    ? [...command, "--check", checkId].join(" ")
    : command.join(" ");

const compactHarnessCapture = (
  evidence: ConformanceEvidence,
  command: readonly string[],
  live: LiveConformanceRunner,
  omissions: Map<string, number>
): ConformanceEvidence | undefined => {
  if (
    evidence.adapterId !== live.adapterId ||
    evidence.boundary !== live.suite.boundary ||
    evidence.suiteId !== live.suite.suiteId ||
    evidence.suiteVersion !== live.suite.suiteVersion ||
    !hasSameStringSet(evidence.capabilities ?? [], live.capabilities) ||
    !hasSameStringSet(
      evidence.nonApplicableCheckIds ?? [],
      live.nonApplicableCheckIds
    ) ||
    !hasSameStringSet(
      evidence.checkResults.map((check) => check.checkId),
      live.applicableCheckIds
    ) ||
    !evidence.checkResults.every((check) =>
      hasKnownHarnessIdentities(check, live.checks.get(check.checkId))
    )
  ) {
    return undefined;
  }
  const replayFor = replayCommand(command);
  const recordOmission = (checkId: string) => {
    omissions.set(checkId, (omissions.get(checkId) ?? 0) + 1);
  };
  try {
    const checkResults = evidence.checkResults.map((check) =>
      toCheckedInCheckResult(check, replayFor, recordOmission)
    );
    return { ...evidence, checkResults };
  } catch {
    return undefined;
  }
};

const captureConformanceEvidence = async (
  runner: ConformanceRunner,
  command: readonly string[],
  result: RunCommandResult,
  suiteManifest: ConformanceSuiteManifest | undefined,
  live: LiveConformanceRunner,
  pendingLogs: VerificationLogs
): Promise<ConformanceEvidence> => {
  const { stdout, stderr } = result;
  const parsed =
    readConformanceEvidence(stdout) ??
    readConformanceEvidence(stderr) ??
    readConformanceEvidence(`${stdout}\n${stderr}`) ??
    readConformanceEvidence(`${stderr}\n${stdout}`);
  if (parsed) {
    for (const field of ["implementationId", "language", "project"] as const) {
      if (field === "project" && !(field in parsed)) {
        continue;
      }
      const actual = Reflect.get(parsed, field);
      if (actual !== runner[field]) {
        const message = `${harnessPath(runner)} captured ${field} is ${JSON.stringify(actual)}, expected ${JSON.stringify(runner[field])}`;
        await retainRunnerOutput(message, result);
        throw new Error(message);
      }
    }
  }
  const omissions = new Map<string, number>();
  const evidence =
    parsed && compactHarnessCapture(parsed, command, live, omissions);
  if (
    evidence !== undefined &&
    evidence.summary.totalChecks > 0 &&
    (result.code === 0 || evidence.status === "fail")
  ) {
    const diagnostics = Array.from(
      omissions,
      ([checkId, count]) =>
        `${checkId}: omitted ${count} diagnostic value${count === 1 ? "" : "s"}`
    );
    if (evidence.status === "fail") {
      diagnostics.unshift("conformance checks failed");
    }
    if (diagnostics.length > 0) {
      await retainRunnerOutput(
        `${runner.project}: ${diagnostics.join("; ")}`,
        result
      );
    } else {
      await pendingLogs.create(runnerOutput(runner.project, result));
    }
    return evidence;
  }

  const fallback = await recordCaptureFailure(
    runner,
    command,
    result,
    suiteManifest
  );
  return {
    ...fallback,
    implementationId: runner.implementationId,
    language: runner.language,
    status: "fail",
    summary: {
      ...createConformanceEvidenceSummary(fallback.checkResults),
      applicableChecks: fallback.checkResults.length,
      nonApplicableChecks: 0,
    },
  };
};

export const classifyConformanceReportStatus = (
  runner: ConformanceRunner,
  evidence: Pick<ConformanceEvidence, "capabilities" | "summary">,
  rawStatus: CompatibilityResultStatus,
  expectedCapabilities: ReadonlySet<string>
): CompatibilityReportStatus => {
  if (rawStatus === "fail") {
    return runner.expectedFailure === true
      ? "expected_fail"
      : "unexpected_fail";
  }

  if (rawStatus === "unsupported" || rawStatus === "not_applicable") {
    return rawStatus;
  }

  const applicableChecks =
    evidence.summary.failedChecks + evidence.summary.passedChecks;
  const nonApplicableChecks = evidence.summary.nonApplicableChecks ?? 0;

  if (applicableChecks === 0) {
    return nonApplicableChecks + (evidence.summary.unsupportedChecks ?? 0) > 0
      ? "unsupported"
      : "not_applicable";
  }

  // The expected set is derived from the topology rooted at this lane's
  // adapter manifest, so adding or removing a plan/capability anywhere
  // under that topology automatically reshapes what `full_pass` means
  // without a parallel manual list in this file. See
  // `computeExpectedCapabilitiesFromTopology` for the derivation.
  const declaredCapabilities = new Set(evidence.capabilities);
  const hasFullCapabilitySet = [...expectedCapabilities].every((capability) =>
    declaredCapabilities.has(capability)
  );

  return hasFullCapabilitySet ? "full_pass" : "capability_subset_pass";
};

const sanitizeEvidenceCommand = (command: readonly string[]): string[] =>
  command.map((part, index) =>
    index > 0 && command[index - 1] === "--adapter"
      ? "[adapter-manifest]"
      : part
  );

const runConformanceTarget = async (
  evidenceWriteDirectory: string,
  pendingLogs: VerificationLogs,
  runner: ConformanceRunner,
  suiteManifest: ConformanceSuiteManifest | undefined,
  expectedCapabilities: ReadonlySet<string>
): Promise<{
  matrixResult: CompatibilityImplementationResult;
  suite: CompatibilitySuite;
}> => {
  // The compatibility matrix is meant to be measured evidence, not replayed
  // cached console output, so each conformance lane is forced to execute.
  await forEachSequential(
    runner.prerequisiteCommands ?? [],
    async (prerequisiteCommand) => {
      const prerequisiteResult = await runCommand(prerequisiteCommand, {
        captureOutput: true,
        cwd: REPO_ROOT,
      });

      if (prerequisiteResult.code !== 0) {
        throw new Error(
          `compatibility prerequisite failed for ${runner.implementationId}: ${prerequisiteCommand.join(" ")}`
        );
      }
    }
  );

  const command = [...runnerCommand(runner)];
  const live = await readLiveConformanceRunner(runner);
  const commandResult = await runCommand(command, {
    captureOutput: true,
    cwd: REPO_ROOT,
  });
  const evidenceFileName = `certification-harness.${runner.project}.json`;
  const evidenceFilePath = path.resolve(
    evidenceWriteDirectory,
    evidenceFileName
  );
  const relativeEvidencePath = path.relative(
    REPO_ROOT,
    path.resolve(EVIDENCE_DIRECTORY, evidenceFileName)
  );
  const evidencePayload = await captureConformanceEvidence(
    runner,
    command,
    commandResult,
    suiteManifest,
    live,
    pendingLogs
  );
  const { status } = evidencePayload;
  const reportStatus = classifyConformanceReportStatus(
    runner,
    evidencePayload,
    status,
    expectedCapabilities
  );
  const evidence: CompatibilityConformanceEvidence = {
    adapterId: evidencePayload.adapterId,
    boundary: evidencePayload.boundary,
    capabilities: evidencePayload.capabilities,
    checkResults: evidencePayload.checkResults,
    command: sanitizeEvidenceCommand(command),
    exitCode: commandResult.code,
    implementationId: runner.implementationId,
    nonApplicableCheckIds: evidencePayload.nonApplicableCheckIds,
    project: runner.project,
    reportLabel: runner.reportLabel,
    reportStatus,
    status,
    suiteId: evidencePayload.suiteId,
    suiteVersion: evidencePayload.suiteVersion,
    summary: evidencePayload.summary,
  };

  await writeFile(evidenceFilePath, formatEvidenceJson(evidence));

  return {
    matrixResult: {
      checkIds: evidencePayload.checkResults.map((result) => result.checkId),
      checkSummary: evidencePayload.summary,
      declaredCapabilities: evidencePayload.capabilities,
      evidencePath: relativeEvidencePath,
      reportLabel: runner.reportLabel,
      reportStatus,
      status,
      suiteId: evidencePayload.suiteId,
      suiteVersion: evidencePayload.suiteVersion,
    },
    suite: {
      boundary: evidencePayload.boundary,
      suiteId: evidencePayload.suiteId,
      suiteVersion: evidencePayload.suiteVersion,
    },
  };
};

const upsertCompatibilityImplementation = (
  implementations: CompatibilityImplementation[],
  runner: ConformanceRunner,
  result: CompatibilityImplementationResult
): void => {
  const existingImplementation = implementations.find(
    (implementation) =>
      implementation.implementationId === runner.implementationId &&
      implementation.language === runner.language &&
      implementation.version === TRANSITION_IMPLEMENTATION_VERSION
  );

  if (existingImplementation === undefined) {
    // The current workspace implementations are unreleased, so the matrix
    // records that explicitly instead of echoing private package placeholders.
    implementations.push({
      implementationId: runner.implementationId,
      language: runner.language,
      results: [result],
      version: TRANSITION_IMPLEMENTATION_VERSION,
    });
    return;
  }

  existingImplementation.results.push(result);
};

const advanceJsonStringState = (input: {
  character: string;
  escaped: boolean;
  inString: boolean;
}): { escaped: boolean; handled: boolean; inString: boolean } => {
  if (input.escaped) {
    return {
      escaped: false,
      handled: true,
      inString: input.inString,
    };
  }

  if (input.character === "\\") {
    return {
      escaped: true,
      handled: true,
      inString: input.inString,
    };
  }

  if (input.character === '"') {
    return {
      escaped: false,
      handled: true,
      inString: !input.inString,
    };
  }

  if (input.inString) {
    return {
      escaped: false,
      handled: true,
      inString: true,
    };
  }

  return {
    escaped: false,
    handled: false,
    inString: false,
  };
};

const advanceJsonBraceState = (input: {
  candidates: string[];
  character: string;
  depth: number;
  index: number;
  startIndex: number;
  stdout: string;
}): { depth: number; startIndex: number } => {
  if (input.character === "{") {
    if (input.depth === 0) {
      return {
        depth: 1,
        startIndex: input.index,
      };
    }

    return {
      depth: input.depth + 1,
      startIndex: input.startIndex,
    };
  }

  if (input.character !== "}" || input.depth === 0) {
    return {
      depth: input.depth,
      startIndex: input.startIndex,
    };
  }

  const nextDepth = input.depth - 1;

  if (nextDepth === 0 && input.startIndex !== -1) {
    input.candidates.push(
      input.stdout.slice(input.startIndex, input.index + 1)
    );
    return {
      depth: 0,
      startIndex: -1,
    };
  }

  return {
    depth: nextDepth,
    startIndex: input.startIndex,
  };
};

const extractJsonObjectCandidates = (stdout: string): string[] => {
  const candidates: string[] = [];
  let depth = 0;
  let startIndex = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < stdout.length; index += 1) {
    const character = stdout[index];

    if (character === undefined) {
      continue;
    }

    const stringState = advanceJsonStringState({
      character,
      escaped,
      inString,
    });
    ({ escaped, inString } = stringState);

    if (stringState.handled) {
      continue;
    }

    const braceState = advanceJsonBraceState({
      candidates,
      character,
      depth,
      index,
      startIndex,
      stdout,
    });
    ({ depth, startIndex } = braceState);
  }

  return candidates;
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isInteropChecks = (value: unknown): value is Record<string, boolean> =>
  isRecord(value) &&
  !Array.isArray(value) &&
  Object.values(value).every((item) => typeof item === "boolean");

const readInteropScenarioEntry = (
  value: unknown
): InteropScenarioReport["reports"][number] | undefined => {
  if (
    !isRecord(value) ||
    typeof value.scenario !== "string" ||
    !isInteropChecks(value.checks) ||
    !isRecord(value.telemetry) ||
    !isStringArray(value.telemetry.observedKeys) ||
    !isInteropTelemetryAttributes(value.telemetry.attributes) ||
    typeof value.telemetry.schemaUrl !== "string"
  ) {
    return undefined;
  }

  return {
    checks: value.checks,
    scenario: value.scenario,
    telemetry: {
      attributes: value.telemetry.attributes,
      observedKeys: value.telemetry.observedKeys,
      scenario: value.scenario,
      schemaUrl: value.telemetry.schemaUrl,
    },
  };
};

const parseInteropScenarioReportCandidate = (
  candidate: string
): InteropScenarioReport | undefined => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }

  if (!(
    isRecord(parsed) &&
    Array.isArray(parsed.reports) &&
    isStringArray(parsed.scenarios) &&
    parsed.scenarios.length > 0 &&
    parsed.scenarios.length === parsed.reports.length
  )) {
    return undefined;
  }

  const reports = parsed.reports
    .map((report) => readInteropScenarioEntry(report))
    .filter(
      (report): report is InteropScenarioReport["reports"][number] =>
        report !== undefined
    );

  if (reports.length !== parsed.scenarios.length) {
    return undefined;
  }

  return {
    reports,
    scenarios: parsed.scenarios,
  };
};

const readInteropScenarioReport = (
  stdout: string
): InteropScenarioReport | undefined => {
  for (const candidate of extractJsonObjectCandidates(stdout).toReversed()) {
    const report = parseInteropScenarioReportCandidate(candidate);

    if (report !== undefined) {
      return report;
    }
  }

  return undefined;
};

const telemetryKeys = new Set(
  telemetryRegistry.attributes.map(({ key }) => key)
);

const validTelemetryKeys = (keys: string[]) =>
  keys.length <= telemetryKeys.size &&
  new Set(keys).size === keys.length &&
  keys.every((key) => telemetryKeys.has(key));

const readInteropTelemetrySummary = (
  parsed: InteropScenarioReport,
  manifest: ConformanceSuiteManifest
): InteropTelemetrySummary | undefined => {
  const expected = manifest.scenarios?.map(({ id }) => id) ?? [];
  if (!(
    hasSameStringSet(parsed.scenarios, expected) &&
    hasSameStringSet(
      parsed.reports.map(({ scenario }) => scenario),
      expected
    )
  )) {
    return undefined;
  }
  const scenarios: InteropTelemetrySummary["scenarios"] = [];
  const observedKeys = new Set<string>();
  for (const { scenario, telemetry } of parsed.reports) {
    const keys = telemetry.observedKeys;
    if (
      telemetry.schemaUrl !== telemetryRegistry.schemaUrl ||
      !validTelemetryKeys(keys)
    ) {
      return undefined;
    }
    for (const key of keys) {
      observedKeys.add(key);
    }
    scenarios.push({ observedKeys: keys, scenario });
  }
  return {
    observedKeys: [...observedKeys].toSorted(),
    scenarios,
    schemaUrl: telemetryRegistry.schemaUrl,
  };
};

const createInteropCheckResults = (
  suiteManifest: ConformanceSuiteManifest,
  pairId: string,
  report: InteropScenarioReport
): ConformanceCheckResult[] | undefined => {
  const reportByScenario = new Map(
    report.reports.map((entry) => [entry.scenario, entry] as const)
  );

  const results: ConformanceCheckResult[] = [];
  for (const check of suiteManifest.checks) {
    if (!check.interopPairs?.includes(pairId)) {
      continue;
    }
    const scenarios: InteropScenarioReport["reports"] = [];
    for (const id of check.scenarioIds ?? []) {
      const scenario = reportByScenario.get(id);
      if (
        !scenario ||
        check.assertions.some((key) => !Object.hasOwn(scenario.checks, key))
      ) {
        return undefined;
      }
      scenarios.push(scenario);
    }
    if (scenarios.length === 0) {
      return undefined;
    }
    const assertions = check.assertions.map((id) => {
      const passed = scenarios.every(({ checks }) => checks[id]);
      return createAssertionResult(
        id,
        passed,
        passed ? undefined : interopFailureMessage
      );
    });
    results.push(
      createCheckResult(check.checkId, assertions, {
        missingScenarioIds: [],
        scenario: check.scenarioIds,
        telemetry: scenarios.map(({ scenario, telemetry }) => ({
          observedKeys: telemetry.observedKeys,
          scenario,
          schemaUrl: telemetry.schemaUrl,
        })),
      })
    );
  }
  return results.length > 0 ? results : undefined;
};

const readInteropEvidence = (
  result: RunCommandResult,
  suiteManifest: ConformanceSuiteManifest,
  pairId: string
):
  | {
      checkResults: ConformanceCheckResult[];
      telemetry: InteropTelemetrySummary;
    }
  | undefined => {
  const report = readInteropScenarioReport(result.stdout);
  if (report === undefined) {
    return undefined;
  }
  const telemetry = readInteropTelemetrySummary(report, suiteManifest);
  const checkResults = createInteropCheckResults(suiteManifest, pairId, report);
  if (
    telemetry === undefined ||
    checkResults === undefined ||
    (result.code !== 0 &&
      !checkResults.some((check) => check.status === "fail"))
  ) {
    return undefined;
  }
  return { checkResults, telemetry };
};

const runInteropTarget = async (
  evidenceWriteDirectory: string,
  pendingLogs: VerificationLogs,
  runner: InteropRunner,
  suiteManifest: ConformanceSuiteManifest
): Promise<{
  matrixResult: CompatibilityInteropResult;
}> => {
  // Interop evidence must measure the authoritative smoke implementation
  // directly. Using a mutable Nx wrapper here would let unrelated task-graph
  // fan-out change the compatibility result without any Rust-kernel regression.
  const command = runnerCommand(runner);
  const commandResult = await runCommand(command, {
    captureOutput: true,
    cwd: REPO_ROOT,
  });
  const evidenceFileName = `${suiteManifest.suiteId}.${runner.pairId}.json`;
  const evidenceFilePath = path.resolve(
    evidenceWriteDirectory,
    evidenceFileName
  );
  const relativeEvidencePath = path.relative(
    REPO_ROOT,
    path.resolve(EVIDENCE_DIRECTORY, evidenceFileName)
  );
  const measured = readInteropEvidence(
    commandResult,
    suiteManifest,
    runner.pairId
  );
  const { checkResults } =
    measured ??
    (await recordCaptureFailure(runner, command, commandResult, suiteManifest));
  const summary = createConformanceEvidenceSummary(checkResults);
  const status = summary.failedChecks > 0 ? "fail" : "pass";
  const reportStatus = status === "pass" ? "full_pass" : "unexpected_fail";
  if (measured && status === "fail") {
    await retainRunnerOutput(
      `${runner.project}: interop checks failed`,
      commandResult
    );
  } else if (measured) {
    await pendingLogs.create(runnerOutput(runner.project, commandResult));
  }
  const evidence = {
    boundary: suiteManifest.boundary,
    checkResults,
    command,
    exitCode: commandResult.code,
    pairId: runner.pairId,
    project: runner.project,
    reportLabel: runner.reportLabel,
    reportStatus,
    status,
    suiteId: suiteManifest.suiteId,
    suiteVersion: suiteManifest.suiteVersion,
    summary,
    telemetry: measured?.telemetry,
  };

  await writeFile(evidenceFilePath, formatEvidenceJson(evidence));

  return {
    matrixResult: {
      checkIds: evidence.checkResults.map((result) => result.checkId),
      checkSummary: evidence.summary,
      evidencePath: relativeEvidencePath,
      pairId: runner.pairId,
      reportLabel: runner.reportLabel,
      reportStatus,
      status,
      suiteId: suiteManifest.suiteId,
      suiteVersion: suiteManifest.suiteVersion,
    },
  };
};

const runAllRunners = async (
  evidenceWriteDirectory: string,
  pendingLogs: VerificationLogs,
  expectedCapabilitiesByRunner: ReadonlyMap<string, ReadonlySet<string>>
): Promise<RunnerResults> => {
  const seenSuiteKeys = new Set<string>();
  const suites: CompatibilitySuite[] = [];
  const implementations: CompatibilityImplementation[] = [];
  const interop: CompatibilityInteropResult[] = [];
  let hasFailure = false;

  await forEachSequential(CONFORMANCE_RUNNERS, async (runner) => {
    const suiteManifest =
      runner.manifestPath === undefined
        ? undefined
        : await readSuiteManifest(runner.manifestPath);
    const expectedCapabilities = expectedCapabilitiesByRunner.get(
      createConformanceRunnerKey(runner)
    );

    if (expectedCapabilities === undefined) {
      throw new Error(
        `internal: expected capabilities not pre-computed for ${runner.implementationId}`
      );
    }

    const result = await runConformanceTarget(
      evidenceWriteDirectory,
      pendingLogs,
      runner,
      suiteManifest,
      expectedCapabilities
    );

    const suiteKey = createSuiteKey(
      result.suite.boundary,
      result.suite.suiteId,
      result.suite.suiteVersion
    );

    if (!seenSuiteKeys.has(suiteKey)) {
      suites.push({
        boundary: result.suite.boundary,
        suiteId: result.suite.suiteId,
        suiteVersion: result.suite.suiteVersion,
      });
      seenSuiteKeys.add(suiteKey);
    }
    upsertCompatibilityImplementation(
      implementations,
      runner,
      result.matrixResult
    );

    if (result.matrixResult.status === "fail") {
      hasFailure = true;
    }
  });

  await forEachSequential(INTEROP_RUNNERS, async (runner) => {
    const suiteManifest = await readSuiteManifest(runner.manifestPath);
    const suiteKey = createSuiteKey(
      suiteManifest.boundary,
      suiteManifest.suiteId,
      suiteManifest.suiteVersion
    );

    if (!seenSuiteKeys.has(suiteKey)) {
      suites.push({
        boundary: suiteManifest.boundary,
        suiteId: suiteManifest.suiteId,
        suiteVersion: suiteManifest.suiteVersion,
      });
      seenSuiteKeys.add(suiteKey);
    }

    const result = await runInteropTarget(
      evidenceWriteDirectory,
      pendingLogs,
      runner,
      suiteManifest
    );
    interop.push(result.matrixResult);

    if (result.matrixResult.status === "fail") {
      hasFailure = true;
    }
  });

  return { hasFailure, implementations, interop, suites };
};

const pendingMatrix = path.join(PENDING, MATRIX_FILE);
const pendingEvidence = path.join(PENDING, "evidence");
const previousMatrix = path.join(PENDING, "previous-matrix");
const previousEvidence = path.join(PENDING, "previous-evidence");

const promotionMoves = (existing: string[]) => {
  const moves: [string, string][] = [];
  if (existing.includes(MATRIX_FILE)) {
    moves.push([COMPATIBILITY_MATRIX_PATH, previousMatrix]);
  }
  if (existing.includes("evidence")) {
    moves.push([EVIDENCE_DIRECTORY, previousEvidence]);
  }
  moves.push([pendingEvidence, EVIDENCE_DIRECTORY]);
  moves.push([pendingMatrix, COMPATIBILITY_MATRIX_PATH]);
  return moves;
};

const matrixEntry = { [MATRIX_FILE]: "file" };
const evidenceEntry = { evidence: "directory" };
const completeGeneration = { ...matrixEntry, ...evidenceEntry };

const recoverableLayouts = () => {
  // The four commit snapshots also cover every subset of backups left by cleanup.
  const starts: Record<string, string>[] = [
    {},
    matrixEntry,
    evidenceEntry,
    completeGeneration,
  ];
  return starts.flatMap((start) => {
    const final = new Map(Object.entries(start));
    const pending = new Map(Object.entries(completeGeneration));
    const snapshot = () => ({
      layout: {
        final: Object.fromEntries(final),
        pending: Object.fromEntries(pending),
      },
      result: pending.has(MATRIX_FILE) ? start : completeGeneration,
    });
    const layouts = [snapshot()];
    for (const [from, to] of promotionMoves(Object.keys(start))) {
      const [source, target] =
        path.dirname(from) === PENDING ? [pending, final] : [final, pending];
      const name = path.basename(from);
      const kind = source.get(name);
      if (!kind) {
        throw new Error(`invalid promotion sequence: missing ${from}`);
      }
      target.set(path.basename(to), kind);
      source.delete(name);
      layouts.push(snapshot());
    }
    // Rollback retraces the renames, then removes the staged matrix first.
    layouts.push(
      { layout: { final: start, pending: evidenceEntry }, result: start },
      { layout: { final: start, pending: {} }, result: start }
    );
    return layouts;
  });
};

const publicationEntries = async (directory: string) => {
  const entries = await readdir(directory, { withFileTypes: true });
  return Object.fromEntries(
    entries.map((entry): [string, string] => {
      if (entry.isFile()) {
        return [entry.name, "file"];
      }
      if (entry.isDirectory()) {
        return [entry.name, "directory"];
      }
      if (entry.isSymbolicLink()) {
        return [entry.name, "symlink"];
      }
      if (entry.isFIFO()) {
        return [entry.name, "FIFO"];
      }
      if (entry.isSocket()) {
        return [entry.name, "socket"];
      }
      if (entry.isBlockDevice()) {
        return [entry.name, "block device"];
      }
      return [
        entry.name,
        entry.isCharacterDevice() ? "character device" : "special entry",
      ];
    })
  );
};

const finalEntries = (entries: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(entries).filter(([name]) =>
      Object.hasOwn(completeGeneration, name)
    )
  );

const presentGeneration = (entries: Record<string, string>) => {
  for (const [name, expected] of Object.entries(completeGeneration)) {
    const kind = entries[name];
    if (kind && kind !== expected) {
      throw new Error(
        `compatibility generation unavailable: ${name} is a ${kind}; expected a ${expected}; inspect manually`
      );
    }
  }
  return Object.keys(finalEntries(entries));
};

const promotionSnapshot = async (entries: Record<string, string>) => {
  const kind = entries[path.basename(PENDING)];
  if (!kind) {
    return;
  }
  const pending =
    kind === "directory" ? await publicationEntries(PENDING) : kind;
  return { final: finalEntries(entries), pending };
};

const readPromotion = async (readerEntries?: Record<string, string>) => {
  const found = await promotionSnapshot(
    readerEntries ?? (await publicationEntries(REPORT_DIRECTORY))
  );
  if (!found) {
    return;
  }
  const promotion = recoverableLayouts().find(({ layout }) =>
    isDeepStrictEqual(layout, found)
  );
  if (!promotion) {
    if (readerEntries) {
      const current = await promotionSnapshot(
        await publicationEntries(REPORT_DIRECTORY)
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
      });
      if (!isDeepStrictEqual(found, current)) {
        throw new Error(
          "compatibility publication or recovery is in progress; retry the check"
        );
      }
    }
    throw new Error(
      `${PENDING}: not a layout left by an interrupted publication; inspect manually; found ${JSON.stringify(found)}`
    );
  }
  return promotion;
};

// The matrix is withdrawn first and installed last. Until that final rename,
// the staged matrix marks an uncommitted promotion. Each inverse rename also
// removes its own rollback obligation, so recovery can itself be interrupted.
const recoverPromotion = async (): Promise<boolean> => {
  const promotion = await readPromotion();
  if (!promotion) {
    return false;
  }
  const entries = Object.keys(promotion.layout.pending);
  if (entries.includes(MATRIX_FILE)) {
    if (!entries.includes("evidence")) {
      await rename(EVIDENCE_DIRECTORY, pendingEvidence);
    }
    if (entries.includes("previous-evidence")) {
      await rename(previousEvidence, EVIDENCE_DIRECTORY);
    }
    if (entries.includes("previous-matrix")) {
      await rename(previousMatrix, COMPATIBILITY_MATRIX_PATH);
    }
    await rm(pendingMatrix);
  }
  await rm(PENDING, { recursive: true });
  const restored = finalEntries(await publicationEntries(REPORT_DIRECTORY));
  if (!isDeepStrictEqual(restored, promotion.result)) {
    throw new Error(
      `compatibility recovery expected ${JSON.stringify(promotion.result)}; found ${JSON.stringify(restored)}; inspect manually`
    );
  }
  return true;
};

const publicationLockBusy = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "SQLITE_BUSY";

const withPublicationLock = async (
  operation: () => Promise<void>
): Promise<boolean> => {
  const cache = path.join(REPO_ROOT, ".cache");
  const lockPath = path.join(cache, "compatibility-report.lock");
  if (!existsSync(lockPath)) {
    // Refuse damaged material before creating lock storage. Recheck under lock.
    await readPromotion();
  }
  await mkdir(cache, { recursive: true });
  const lock = new Database(lockPath);
  try {
    try {
      lock.exec("PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE");
    } catch (error) {
      if (publicationLockBusy(error)) {
        throw new Error(
          "another compatibility report invocation is publishing or recovering; retry when it finishes"
        );
      }
      throw error;
    }
    // A peer may have stopped mid-promotion while we prepared our stage.
    const recovered = await recoverPromotion();
    await operation();
    return recovered;
  } finally {
    lock.close();
  }
};

const stageOwner = /^evidence\.tmp-(\d+)-/u;
const abandonedStage = (name: string): boolean => {
  const owner = stageOwner.exec(name);
  if (!owner) {
    // Older, untagged stages were prepared under the same exclusive lock.
    return true;
  }
  try {
    process.kill(Number(owner[1]), 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
};

const recover = async (): Promise<boolean> => {
  const entries = await publicationEntries(REPORT_DIRECTORY);
  const hasPending = Object.hasOwn(entries, path.basename(PENDING));
  if (!hasPending) {
    presentGeneration(entries);
  }
  const stages = Object.keys(entries).filter(
    (name) => entries[name] === "directory" && name.startsWith("evidence.tmp-")
  );
  if (!hasPending && stages.length === 0) {
    return false;
  }
  return withPublicationLock(async () => {
    for (const name of stages) {
      if (abandonedStage(name)) {
        await rm(path.join(REPORT_DIRECTORY, name), {
          force: true,
          recursive: true,
        });
      }
    }
  });
};

const publishGeneration = async (stage: string): Promise<void> => {
  const existing = presentGeneration(
    await publicationEntries(REPORT_DIRECTORY)
  );
  await rename(stage, PENDING);
  try {
    await forEachSequential(promotionMoves(existing), ([from, to]) =>
      rename(from, to)
    );
  } catch (error) {
    try {
      await recoverPromotion();
    } catch (rollbackError) {
      const entries = await publicationEntries(REPORT_DIRECTORY);
      if (!Object.hasOwn(entries, path.basename(PENDING))) {
        throw rollbackError;
      }
      throw new Error(
        `compatibility rollback incomplete; recovery pending at ${PENDING}`,
        {
          cause: new AggregateError(
            [error, rollbackError],
            "promotion and rollback failed"
          ),
        }
      );
    }
    throw error;
  }
  try {
    await rm(PENDING, { recursive: true });
  } catch (error) {
    console.warn("compatibility generation committed; cleanup pending", error);
  }
};

const readGeneration = async (matrix: string, evidence: string) => {
  const files = [
    matrix,
    ...(await readdir(evidence))
      .toSorted()
      .map((name) => path.join(evidence, name)),
  ];
  return Promise.all(
    files.map(async (file) => ({
      file,
      value: JSON.parse(await readFile(file, "utf8")) as unknown,
    }))
  );
};

const formatGeneratedOutputs = async (
  matrix: string,
  evidence: string
): Promise<void> => {
  const before = await readGeneration(matrix, evidence);
  const result = await runCommand(
    [
      "bunx",
      "--bun",
      "oxfmt",
      "--write",
      // Directory traversal still skips gitignored stages. Name each file.
      `--ignore-path=${devNull}`,
      ...before.map(({ file }) => file),
    ],
    {
      captureOutput: true,
      cwd: REPO_ROOT,
    }
  );

  if (result.code !== 0) {
    throw new Error(
      result.stderr ||
        result.stdout ||
        "formatting generated compatibility outputs failed"
    );
  }
  if (!isDeepStrictEqual(before, await readGeneration(matrix, evidence))) {
    throw new Error("formatting changed generated compatibility data");
  }
};

const prepareGeneration = async (
  stage: string,
  pendingLogs: VerificationLogs
): Promise<boolean> => {
  const evidence = path.join(stage, "evidence");
  const matrixPath = path.join(stage, MATRIX_FILE);
  await mkdir(evidence);

  // Derive the expected "full capability set" for each runner from the
  // adapter manifest topology (its `authorityPackets` → packets' plans →
  // plan-level + check-level `capabilities`). Computing this once up front
  // means classifying each lane's pass/subset status remains a pure lookup
  // in the inner loop while the source of truth stays on disk in the
  // packets and plans.
  const expectedCapabilitiesByRunner = new Map<string, ReadonlySet<string>>();

  await forEachSequential(CONFORMANCE_RUNNERS, async (runner) => {
    expectedCapabilitiesByRunner.set(
      createConformanceRunnerKey(runner),
      await computeExpectedCapabilitiesFromTopology(runner.adapterManifestPath)
    );
  });

  const { hasFailure, implementations, interop, suites } = await runAllRunners(
    evidence,
    pendingLogs,
    expectedCapabilitiesByRunner
  );

  const matrix: CompatibilityMatrix = {
    // The compatibility ledger is checked in as deterministic evidence. Git
    // history already records when and from which revision that evidence was
    // committed, so the JSON payload keeps stable sentinel metadata instead of
    // embedding wall-clock or HEAD-derived values that would churn on reruns.
    generatedAtMs: COMPATIBILITY_METADATA.generatedAtMs,
    certificates: await collectCompatibilityCertificates(),
    implementations,
    interop,
    sourceRevision: COMPATIBILITY_METADATA.sourceRevision,
    suites,
  };

  await writeFile(matrixPath, `${JSON.stringify(matrix, null, 2)}\n`);
  await formatGeneratedOutputs(matrixPath, evidence);
  return hasFailure;
};

const reportPublishedSupport = async ({
  kernel,
  violations,
}: CheckedGeneration) => {
  if (violations.entries.length) {
    const mismatches = violations.entries.filter(
      (entry) =>
        entry.kind === "recordedOutcome" && entry.reason === "inventoryMismatch"
    );
    if (mismatches.length) {
      console.error(
        `Compatibility generation published. --check will fail until the implementation or the certification inventory changes.\n${mismatches.map(({ message }) => `- ${message}`).join("\n")}`
      );
    }
    return;
  }
  const support = renderKernelSupport(kernel);
  let issue: Awaited<ReturnType<typeof compareKernelSupport>>;
  try {
    issue = await compareKernelSupport(support);
  } catch (error) {
    console.error(
      `Compatibility generation published. Could not compare the README.md kernel support block. Run --check for details: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }
  if (issue?.tableMismatch) {
    console.error(
      `Compatibility generation published. The README.md kernel support block no longer matches it. Replace the marked block with the table below. --check will fail until then.\n${issue.diagnostic}`
    );
  }
};

const refresh = async (): Promise<void> => {
  process.env.VERIFY_LOG_DIR = await compatibilityLogDirectory();
  await resetHermeticBuildBoundary();
  const stage = await mkdtemp(`${EVIDENCE_DIRECTORY}.tmp-${process.pid}-`);
  let hasFailure: boolean;
  let generation: CheckedGeneration;
  try {
    const pendingLogs = await createVerificationLogs();
    let retain = false;
    try {
      hasFailure = await prepareGeneration(stage, pendingLogs);
      retain = true;
      generation = await checkCompatibilityEvidence(stage);
      const { violations } = generation;
      if (!violations.entries.every(({ kind }) => kind === "recordedOutcome")) {
        throw evidenceCheckError(violations);
      }
      retain = false;
    } finally {
      await pendingLogs.finish(!retain);
      if (retain) {
        console.error(
          `Compatibility runner logs retained at ${pendingLogs.directory}`
        );
      }
    }
    await withPublicationLock(() => publishGeneration(stage));
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
  await reportPublishedSupport(generation);
  if (hasFailure && !process.argv.includes(ALLOW_FAILING_EVIDENCE_FLAG)) {
    throw new Error("one or more conformance targets failed");
  }
};

const publishedGeneration = async () => {
  const entries = await publicationEntries(REPORT_DIRECTORY);
  const promotion = await readPromotion(entries);
  const present = presentGeneration(entries);
  const problems = Object.keys(completeGeneration)
    .filter((name) => !present.includes(name))
    .map((name) => `missing ${name}`);
  if (promotion) {
    problems.unshift(`unfinished promotion at ${PENDING}`);
  }
  if (problems.length) {
    throw new Error(
      `compatibility generation unavailable: ${problems.join("; ")}; run bun tools/scripts/compatibility-report.ts ${RECOVER_FLAG} for pending changes, or bun run compatibility:evidence if no backup remains`
    );
  }
  return Promise.all(
    [COMPATIBILITY_MATRIX_PATH, EVIDENCE_DIRECTORY].map(async (file) => {
      const { dev, ino, ctimeNs } = await stat(file, { bigint: true });
      return { dev, ino, ctimeNs };
    })
  );
};

const main = async (): Promise<void> => {
  const recoverOnly = process.argv.includes(RECOVER_FLAG);
  if (process.argv.includes(CHECK_FLAG)) {
    if (recoverOnly) {
      throw new Error("--check and --recover are mutually exclusive");
    }
    const before = await publishedGeneration();
    await assertConformanceRunnerParity();
    const { kernel, violations } =
      await checkCompatibilityEvidence(REPORT_DIRECTORY);
    if (violations.entries.length) {
      throw evidenceCheckError(violations);
    }
    const issue = await compareKernelSupport(renderKernelSupport(kernel));
    if (issue) {
      throw new Error(issue.diagnostic);
    }
    if (!isDeepStrictEqual(before, await publishedGeneration())) {
      throw new Error(
        "compatibility generation changed during --check; retry the check"
      );
    }
    console.log("compatibility evidence check passed");
    return;
  }
  const recovered = await recover();
  if (recoverOnly) {
    if (!recovered) {
      await publishedGeneration();
    }
    return;
  }
  await assertConformanceRunnerParity();
  await refresh();
};

if (import.meta.main) {
  await main();
}

interface RunnerResults {
  hasFailure: boolean;
  implementations: CompatibilityImplementation[];
  interop: CompatibilityInteropResult[];
  suites: CompatibilitySuite[];
}

interface LiveConformanceRunner {
  adapterId: string;
  checks: ReadonlyMap<string, ExpectedCheck>;
  applicableCheckIds: readonly string[];
  capabilities: readonly string[];
  nonApplicableCheckIds: readonly string[];
  suite: CompatibilitySuite;
}

interface LiveInteropRunner {
  manifest: ConformanceSuiteManifest;
  checks: ReadonlyMap<string, ConformanceSuiteManifest["checks"][number]>;
  checkIds: readonly string[];
  suite: CompatibilitySuite;
}
