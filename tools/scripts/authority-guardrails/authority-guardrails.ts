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

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import nodePath from "node:path";

import { collectPlanEvidenceOracleShapeFailures } from "../../conformance/harness/core/plan-oracle-shape.js";
import { parseRegenerateCommandArgv } from "../lib/regenerate-command-argv.js";
import { forEachSequential, isRecord, REPO_ROOT } from "./inputs.js";
import type { AuthorityPacketManifest, GuardrailFailure } from "./inputs.js";
import {
  checkSpecPlacement,
  checkTestPlacement,
  IMPLEMENTATION_DIRECTORIES,
  SOURCE_FILE,
} from "./placement.js";
import {
  checkRunnerSourceText,
  collectAssertionLiteralsFromPlanValue,
  collectCheckIdsFromPlanValue,
  collectOperationNamesFromPlanValue,
} from "./runner-literals.js";

export type { GuardrailFailure } from "./inputs.js";

// biome-ignore lint/performance/noBarrelFile: compatibility re-export of the portable oracle-shape evaluation at the stable guardrails path
export { collectPlanEvidenceOracleShapeFailures } from "../../conformance/harness/core/plan-oracle-shape.js";

const { relative, resolve } = nodePath;

const SPEC_ROOT = resolve(REPO_ROOT, "spec");
const TYPESCRIPT_ROOT = resolve(REPO_ROOT, "typescript");
const RUST_ROOT = resolve(REPO_ROOT, "rust");
const GO_ROOT = resolve(REPO_ROOT, "go");
const PYTHON_ROOT = resolve(REPO_ROOT, "python");
const DART_ROOT = resolve(REPO_ROOT, "dart");
const COMPATIBILITY_EVIDENCE_ROOT = resolve(
  REPO_ROOT,
  "reports/compatibility/evidence"
);
const FIXTURE_ROOT = resolve(
  REPO_ROOT,
  "tools/scripts/authority-guardrails/__fixtures__"
);
const ROOT_TESTS_ROOT = resolve(REPO_ROOT, "tests");
// The framework boundary's TypeScript implementation used to live entirely
// under one contract root (`boundaries/framework/implementations/typescript`)
// so a single subtree scan covered every framework-owned package. Since the
// M3 moves it is scattered across the language root (`typescript/runtime`,
// `typescript/testkit`, `typescript/conformance-adapter`, `typescript/streaming/*`,
// `typescript/telemetry/otel`, `typescript/runners/react`, …), so the
// equivalent live scan root is the whole `typescript/` tree — the patterns
// below are framework-fixture-specific enough that scanning kernel/providers
// packages too does not risk false positives.
// NOTE: the scan root is the ENTIRE typescript/ language tree, not one
// boundary subtree — patterns added to the lists below must stay
// framework-unique or they will false-positive on kernel/providers packages.
const TYPESCRIPT_SCAN_ROOT = "typescript";
const TYPESCRIPT_OWNED_CONFORMANCE_PATTERNS: readonly RegExp[] = [
  /@tuvren\/framework-testkit/u,
  /\bframeworkStreamTestFixtures\b/u,
  /(?:\.\.\/)+testkit/u,
];
const TYPESCRIPT_OWNED_FRAMEWORK_FIXTURE_PATTERNS: readonly RegExp[] = [
  /\bframeworkStreamTestFixtures\b/u,
  /\bFrameworkStreamTestFixtureSet\b/u,
  /framework-conformance-fixtures/u,
];
const FORBIDDEN_VOCABULARY_PATTERNS: readonly RegExp[] = [
  /\bPromise\b/u,
  /\bAsyncIterable\b/u,
  /\bAbortSignal\b/u,
  /\bUint8Array\b/u,
  /\bBuffer\b/u,
  /\bVec<u8>\b/u,
  /\breact_runner_[a-z0-9_]*\b/u,
  /\brust_framework_[a-z0-9_]*\b/u,
  /\btypescript_framework_[a-z0-9_]*\b/u,
];

const findFiles = async (
  directory: string,
  stopAt?: ReadonlySet<string>
): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths: string[] = [];

  await forEachSequential(entries, async (entry) => {
    const entryPath = resolve(directory, entry.name);

    if (entry.isFile() || stopAt?.has(entry.name) === true) {
      paths.push(entryPath);
    } else if (entry.isDirectory() && entry.name !== "node_modules") {
      paths.push(...(await findFiles(entryPath, stopAt)));
    }
  });

  return paths;
};

const isAuthorityPacketManifest = (
  value: unknown
): value is AuthorityPacketManifest =>
  isRecord(value) &&
  typeof value.packetId === "string" &&
  Array.isArray(value.authoritativeSources) &&
  Array.isArray(value.forbiddenAuthoritySources);

const AUTHORITY_VERSIONS = [
  ["packetId", "version"],
  ["catalogId", "catalogVersion"],
  ["planId", "planVersion"],
  ["suiteId", "suiteVersion"],
  ["recipeId", "recipeVersion"],
  ["fixtureSetId", "fixtureVersion"],
] as const;
const STABILIZATION_VERSION = /^0\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

const checkAuthorityVersions = (
  documents: ReadonlyMap<string, unknown>
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];
  for (const [label, document] of documents) {
    if (!isRecord(document)) {
      continue;
    }
    for (const [id, field] of AUTHORITY_VERSIONS) {
      if (typeof document[id] !== "string" || !Object.hasOwn(document, field)) {
        continue;
      }
      const version = document[field];
      if (typeof version !== "string" || !STABILIZATION_VERSION.test(version)) {
        failures.push({
          check: "authority-version",
          message: `${label}: ${field} must remain 0.y.z until the owner explicitly approves 1.0 (OD-27)`,
        });
      }
    }
  }
  return failures;
};

const loadAuthorityPackets = (
  documents: ReadonlyMap<string, unknown>,
  failures: GuardrailFailure[]
): AuthorityPacketManifest[] => {
  const manifests: AuthorityPacketManifest[] = [];
  for (const [label, value] of documents) {
    if (!label.endsWith("/authority-packet.json")) {
      continue;
    }
    if (isAuthorityPacketManifest(value)) {
      manifests.push(value);
    } else {
      failures.push({
        check: "authority-packet",
        message: `${label} is not an authority packet`,
      });
    }
  }
  if (manifests.length === 0) {
    failures.push({
      check: "authority-packet",
      message: `authority guardrails found zero packets under ${SPEC_ROOT} — refusing to report a vacuous pass`,
    });
  }
  return manifests;
};

const checkFreshnessDeclarations = (
  manifests: readonly AuthorityPacketManifest[]
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  for (const manifest of manifests) {
    const freshnessChecks = new Map(
      (manifest.freshnessChecks ?? []).map((check) => [check.artifact, check])
    );

    for (const artifact of manifest.generatedArtifacts ?? []) {
      if (!existsSync(resolve(REPO_ROOT, artifact.path))) {
        failures.push({
          check: "freshness-check",
          message: `${manifest.packetId} generated artifact is missing: ${artifact.path}`,
        });
      }

      const check = freshnessChecks.get(artifact.path);

      if (check === undefined || check.regenerateCommand.trim().length === 0) {
        failures.push({
          check: "freshness-check",
          message: `${manifest.packetId} generated artifact lacks regenerate command: ${artifact.path}`,
        });
        continue;
      }

      try {
        parseRegenerateCommandArgv(check.regenerateCommand);
      } catch (error) {
        failures.push({
          check: "freshness-check",
          message:
            `${manifest.packetId} generated artifact has an invalid regenerate command for ` +
            `${artifact.path}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  return failures;
};

const collectForbiddenAuthorityEvidenceFailures = (
  evidenceText: string,
  evidenceLabel: string,
  manifests: readonly AuthorityPacketManifest[]
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  for (const manifest of manifests) {
    for (const forbiddenSource of manifest.forbiddenAuthoritySources) {
      if (forbiddenSource.length <= 4) {
        continue;
      }

      if (evidenceText.includes(forbiddenSource)) {
        failures.push({
          check: "forbidden-authority-source",
          message: `${evidenceLabel} cites forbidden authority source ${forbiddenSource} for ${manifest.packetId}`,
        });
      }
    }
  }

  return failures;
};

const checkForbiddenAuthorityEvidence = async (
  manifests: readonly AuthorityPacketManifest[]
): Promise<GuardrailFailure[]> => {
  const paths = await findFiles(COMPATIBILITY_EVIDENCE_ROOT);
  const evidencePaths = paths.filter((path) => path.endsWith(".json"));
  const failures: GuardrailFailure[] = [];

  await forEachSequential(evidencePaths, async (evidencePath) => {
    const evidenceText = await readFile(evidencePath, "utf-8");
    failures.push(
      ...collectForbiddenAuthorityEvidenceFailures(
        evidenceText,
        relative(REPO_ROOT, evidencePath),
        manifests
      )
    );
  });

  return failures;
};

const findSourceFiles = async (directory: string): Promise<string[]> => {
  if (!existsSync(directory)) {
    return [];
  }

  let paths: string[];
  if (isTypescriptCertification(directory)) {
    const entries = await readdir(directory, { withFileTypes: true });
    paths = entries
      .filter((entry) => entry.isFile())
      .map((entry) => resolve(directory, entry.name));
  } else {
    paths = await findFiles(directory);
  }
  return paths.filter(
    (path) => SOURCE_FILE.test(path) && !path.endsWith(".d.ts")
  );
};

// Repository structure allows two certification-wrapper naming styles (see
// CLAUDE.md's Structure section): a bare `certification` directory nested
// under `<lang>/` or `<lang>/<area>/` (typescript/kernel/certification), a
// suffixed `certification*` variant for multiple backends nested the same
// way (typescript/kernel/certification-postgres), and a hyphen-prefixed flat
// variant used by Rust/Go/Python crates and modules that cannot nest an
// `<area>/` directory under a single package root (rust/kernel-certification,
// go/kernel-certification, python/kernel-certification). The suffix matches
// are deliberately permissive-toward-scanning: a false positive only adds a
// scan root (stricter, never looser), so an unrelated future directory that
// happens to end in `-certification` costs a harmless extra scan rather than
// an enforcement gap.
const isCertificationDirName = (name: string): boolean =>
  name === "certification" ||
  name.startsWith("certification-") ||
  name.endsWith("-certification");

const isTypescriptCertification = (directory: string): boolean =>
  directory.startsWith(`${TYPESCRIPT_ROOT}/`) &&
  isCertificationDirName(nodePath.basename(directory));

// Same two naming styles apply to conformance-adapter hosts: a bare
// `conformance-adapter` directory nested under `<lang>/` or `<lang>/<area>/`
// (typescript/kernel/conformance-adapter), or a hyphen-prefixed flat variant
// (rust/kernel-conformance-adapter, go/kernel-conformance-adapter,
// python/kernel-conformance-adapter).
const isConformanceAdapterDirName = (name: string): boolean =>
  name === "conformance-adapter" || name.endsWith("-conformance-adapter");

// Resolves a certification/conformance-adapter package directory to its
// language-convention scan roots, or null when the directory matches no
// known package layout (letting the caller keep recursing).
const packageSourceRootsFor = (entryPath: string): string[] | null => {
  const src = resolve(entryPath, "src");
  if (isTypescriptCertification(entryPath)) {
    return existsSync(src) ? [entryPath, src] : [entryPath];
  }
  if (existsSync(src)) {
    return [src];
  }

  if (existsSync(resolve(entryPath, "go.mod"))) {
    // Go adapters/certification wrappers use a flat layout: *.go files
    // live directly at the module root, marked by go.mod, with no
    // `src/` subdirectory.
    return [entryPath];
  }

  if (existsSync(resolve(entryPath, "pubspec.yaml"))) {
    // Dart adapters/certification wrappers keep sources under lib/,
    // bin/, test/, example/, and tool/ (Dart's own package convention),
    // marked by pubspec.yaml. Scan those subdirectories explicitly
    // instead of the package root so the generated .dart_tool/ cache can
    // never leak generated sources into the guardrail scan.
    const sourceRoots = ["lib", "bin", "test", "example", "tool"]
      .map((sourceDir) => resolve(entryPath, sourceDir))
      .filter((sourcePath) => existsSync(sourcePath));

    if (sourceRoots.length === 0) {
      // A pubspec.yaml package with none of the conventional source
      // subdirectories is a broken/unexpected layout, not a signal to
      // silently exclude it from the forbidden-token scan: throw here
      // for the same reason findConformanceSourceRoots throws on a
      // missing language root above.
      throw new Error(
        `authority-guardrails conformance-source scan found a pubspec.yaml package at ${relative(REPO_ROOT, entryPath)} with none of lib/, bin/, test/, example/, or tool/ — a package with no recognized source directory is a broken layout, not a signal to silently narrow the scan`
      );
    }

    return sourceRoots;
  }

  return null;
};

const collectConformanceSourceRoots = async (
  directory: string
): Promise<string[]> => {
  if (!existsSync(directory)) {
    return [];
  }

  const entries = await readdir(directory, { withFileTypes: true });
  const roots: string[] = [];

  await forEachSequential(entries, async (entry) => {
    const entryPath = resolve(directory, entry.name);

    if (!entry.isDirectory() || entry.name === "node_modules") {
      return;
    }

    if (
      isCertificationDirName(entry.name) ||
      isConformanceAdapterDirName(entry.name)
    ) {
      const packageRoots = packageSourceRootsFor(entryPath);

      if (packageRoots !== null) {
        roots.push(...packageRoots);
        return;
      }
    }

    roots.push(...(await collectConformanceSourceRoots(entryPath)));
  });

  return roots;
};

const findConformanceSourceRoots = async (): Promise<string[]> => {
  // Every language root always exists post-cutover; a missing one is a
  // broken checkout and must throw, not silently narrow the scan.
  const fixedLanguageRoots = [
    TYPESCRIPT_ROOT,
    RUST_ROOT,
    GO_ROOT,
    PYTHON_ROOT,
    DART_ROOT,
  ];

  for (const root of fixedLanguageRoots) {
    if (!existsSync(root)) {
      throw new Error(
        `authority-guardrails conformance-source scan expected language root ${relative(REPO_ROOT, root)} to exist — a missing root is a broken checkout, not a signal to silently narrow the scan`
      );
    }
  }

  const collectedRoots = await Promise.all(
    fixedLanguageRoots.map(
      async (root) => await collectConformanceSourceRoots(root)
    )
  );
  const roots = collectedRoots.flat();
  return roots
    .map((root) => relative(REPO_ROOT, root))
    .toSorted((left, right) => left.localeCompare(right));
};

const collectTypescriptOwnedConformanceFailures = (
  source: string,
  sourceLabel: string
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  for (const pattern of TYPESCRIPT_OWNED_CONFORMANCE_PATTERNS) {
    if (pattern.test(source)) {
      failures.push({
        check: "typescript-owned-conformance-source",
        message: `${sourceLabel} cites TypeScript-owned testkit fixtures; promoted runner source must load boundary conformance-plan fixtures`,
      });
    }
  }

  return failures;
};

const collectTypescriptOwnedFrameworkFixtureFailures = (
  source: string,
  sourceLabel: string
): GuardrailFailure[] => {
  const failures: GuardrailFailure[] = [];

  for (const pattern of TYPESCRIPT_OWNED_FRAMEWORK_FIXTURE_PATTERNS) {
    if (pattern.test(source)) {
      failures.push({
        check: "typescript-owned-framework-fixture",
        message: `${sourceLabel} contains a TypeScript-owned framework conformance fixture facade; use boundary conformance-plan fixtures instead`,
      });
    }
  }

  return failures;
};

const checkTypescriptOwnedFrameworkFixtures = async (): Promise<
  GuardrailFailure[]
> => {
  const sourcePaths = await findSourceFiles(
    resolve(REPO_ROOT, TYPESCRIPT_SCAN_ROOT)
  );
  const failures: GuardrailFailure[] = [];

  await forEachSequential(sourcePaths, async (sourcePath) => {
    const source = await readFile(sourcePath, "utf-8");
    failures.push(
      ...collectTypescriptOwnedFrameworkFixtureFailures(
        source,
        relative(REPO_ROOT, sourcePath)
      )
    );
  });

  return failures;
};

const checkPlansAndRunnerSources = async (
  manifests: readonly AuthorityPacketManifest[],
  documents: ReadonlyMap<string, unknown>
): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];
  const planCheckIds = new Set<string>();
  const planOperationNames = new Set<string>();
  const planAssertionLiterals = new Set<string>();

  for (const manifest of manifests) {
    for (const plan of manifest.conformancePlans ?? []) {
      const planValue = documents.get(plan.path);
      if (planValue === undefined) {
        failures.push({
          check: "conformance-plan",
          message: `${plan.path} is missing or invalid`,
        });
        continue;
      }
      failures.push(
        ...collectPlanEvidenceOracleShapeFailures(planValue, plan.path)
      );
      collectCheckIdsFromPlanValue(planValue, planCheckIds);
      collectOperationNamesFromPlanValue(planValue, planOperationNames);
      collectAssertionLiteralsFromPlanValue(planValue, planAssertionLiterals);
    }
  }

  const conformanceSourceRoots = await findConformanceSourceRoots();

  await forEachSequential(conformanceSourceRoots, async (runnerRoot) => {
    const sourcePaths = await findSourceFiles(resolve(REPO_ROOT, runnerRoot));

    await forEachSequential(sourcePaths, async (sourcePath) => {
      const source = await readFile(sourcePath, "utf-8");
      const label = relative(REPO_ROOT, sourcePath);
      failures.push(
        ...collectTypescriptOwnedConformanceFailures(source, label),
        ...checkRunnerSourceText(
          source,
          label,
          planCheckIds,
          planOperationNames,
          planAssertionLiterals
        )
      );
    });
  });

  return failures;
};

const checkForbiddenVocabulary = async (
  manifests: readonly AuthorityPacketManifest[]
): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];

  await forEachSequential(manifests, async (manifest) => {
    await forEachSequential(manifest.authoritativeSources, async (source) => {
      if (
        source.format !== "typespec" &&
        source.format !== "conformance-plan"
      ) {
        return;
      }

      const sourcePath = resolve(REPO_ROOT, source.path);

      if (!existsSync(sourcePath)) {
        return;
      }

      const sourceText = await readFile(sourcePath, "utf-8");

      for (const pattern of FORBIDDEN_VOCABULARY_PATTERNS) {
        if (pattern.test(sourceText)) {
          failures.push({
            check: "forbidden-vocabulary",
            message: `${manifest.packetId} authority source ${source.path} contains implementation vocabulary ${pattern.source}`,
          });
        }
      }
    });
  });

  return failures;
};

const runFixtureSelfTests = async (): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];

  for (const [id, field] of AUTHORITY_VERSIONS) {
    const fixture = (version: string) =>
      new Map([["fixture.json", { [id]: "tuvren.fixture", [field]: version }]]);
    if (
      checkAuthorityVersions(fixture("0.12.3")).length !== 0 ||
      checkAuthorityVersions(fixture("1.0.0")).length !== 1 ||
      checkAuthorityVersions(fixture("2.1.0")).length !== 1
    ) {
      failures.push({
        check: "guardrail-fixture",
        message: `stabilization guard failed for ${field}`,
      });
    }
  }

  const freshnessFixture: unknown = JSON.parse(
    await readFile(
      resolve(FIXTURE_ROOT, "freshness-drift/authority-packet.json"),
      "utf-8"
    )
  );

  if (
    !isAuthorityPacketManifest(freshnessFixture) ||
    checkFreshnessDeclarations([freshnessFixture]).length === 0
  ) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "freshness-drift fixture did not trigger the freshness guardrail",
    });
  }

  const evidenceFixture = await readFile(
    resolve(FIXTURE_ROOT, "forbidden-authority-evidence/evidence.json"),
    "utf-8"
  );
  const evidenceFailures = collectForbiddenAuthorityEvidenceFailures(
    evidenceFixture,
    "fixture evidence",
    [
      {
        authoritativeSources: [],
        forbiddenAuthoritySources: ["typescript/certification"],
        packetId: "tuvren.fixture.forbidden-authority-evidence",
      },
    ]
  );

  if (evidenceFailures.length === 0) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "forbidden-authority-evidence fixture did not trigger the evidence guardrail",
    });
  }

  const runnerFixture = await readFile(
    resolve(FIXTURE_ROOT, "runner-oracle/source.ts"),
    "utf-8"
  );
  const runnerFailures = checkRunnerSourceText(
    runnerFixture,
    "fixture/certification/source.ts",
    new Set(),
    new Set(["runtime.fixture-operation"]),
    new Set()
  );

  if (
    !runnerFailures.some(
      ({ check, message }) =>
        check === "runner-oracle" &&
        message.includes(
          "embeds promoted operation runtime.fixture-operation outside generic routing"
        )
    )
  ) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "runner-oracle fixture did not reject promoted operation runtime.fixture-operation",
    });
  }

  const booleanOraclePlanFailures = collectPlanEvidenceOracleShapeFailures(
    {
      checks: [
        {
          assertions: [
            {
              equals: true,
              field: "$.callables.providerGenerate",
              kind: "evidenceField",
            },
          ],
          checkId: "fixture.boolean-oracle",
          evidence: ["callables.providerGenerate"],
        },
      ],
    },
    "fixture boolean-oracle plan"
  );

  if (booleanOraclePlanFailures.length === 0) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "boolean-oracle fixture did not trigger the plan-shape guardrail",
    });
  }

  const evidenceOnlyPlanFailures = collectPlanEvidenceOracleShapeFailures(
    {
      checks: [
        {
          assertions: [
            {
              equals: "ready",
              field: "$.answer",
              kind: "evidenceField",
            },
          ],
          checkId: "fixture.evidence-only",
          evidence: ["answer"],
          operation: "runtime.assertion",
        },
      ],
    },
    "fixture evidence-only plan"
  );

  if (evidenceOnlyPlanFailures.length === 0) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "evidence-only fixture did not trigger the decisive-assertion guardrail",
    });
  }

  const schemaOverEvidencePlanFailures = collectPlanEvidenceOracleShapeFailures(
    {
      checks: [
        {
          assertions: [
            {
              kind: "schemaValid",
              path: "$.evidence",
              schema: "$.evidence.schema",
            },
          ],
          checkId: "fixture.schema-valid-evidence",
          evidence: ["schema"],
          operation: "runtime.assertion",
        },
        {
          assertions: [
            {
              kind: "schemaValid",
              path: "$.state",
              schema: "$.evidence.schema",
            },
          ],
          checkId: "fixture.schema-valid-state",
          operation: "runtime.assertion",
        },
      ],
    },
    "fixture schemaValid classification plan"
  );

  if (
    !schemaOverEvidencePlanFailures.some((failure) =>
      failure.message.includes("fixture.schema-valid-evidence")
    )
  ) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "schema-valid over evidence fixture did not trigger the decisive-assertion guardrail",
    });
  }

  const stepEvidenceOnlyPlanFailures = collectPlanEvidenceOracleShapeFailures(
    {
      checks: [
        {
          assertions: [
            {
              eventType: "turn.end",
              kind: "terminalEvent",
            },
          ],
          checkId: "fixture.step-evidence-only",
          operation: "runtime.assertion",
          steps: [
            {
              assertions: [
                {
                  equals: "ready",
                  field: "$.answer",
                  kind: "evidenceField",
                },
              ],
              operation: "runtime.assertion",
              stepId: "trace",
            },
          ],
        },
      ],
    },
    "fixture step-evidence-only plan"
  );

  if (
    !stepEvidenceOnlyPlanFailures.some((failure) =>
      failure.message.includes("fixture.step-evidence-only step trace")
    )
  ) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "step evidence-only fixture did not trigger the step decisive-assertion guardrail",
    });
  }

  const selfCertifyingPlanFailures = collectPlanEvidenceOracleShapeFailures(
    {
      checks: [
        {
          assertions: [
            {
              equals: ["turn.start", "turn.end"],
              kind: "eventSequence",
              path: "$.type",
            },
          ],
          checkId: "fixture.self-certifying",
          fixture: "stream-events",
          operation: "event-stream.fixture-events",
        },
        {
          assertions: [
            {
              equals: ["RUN_STARTED", "RUN_FINISHED"],
              field: "$.eventTypes",
              kind: "evidenceField",
            },
          ],
          checkId: "fixture.projection-self-certifying",
          fixture: "stream-events",
          operation: "event-stream.agui-projection",
        },
      ],
    },
    "fixture self-certifying plan"
  );

  if (selfCertifyingPlanFailures.length === 0) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "self-certifying fixture plan did not trigger the plan guardrail",
    });
  }

  const stepOperationNames = new Set<string>();
  collectOperationNamesFromPlanValue(
    {
      checks: [
        {
          assertions: [],
          checkId: "fixture.step-operation",
          operation: "runtime.top-level-operation",
          steps: [
            {
              operation: "runtime.step-operation",
              stepId: "step",
            },
          ],
        },
      ],
    },
    stepOperationNames
  );

  if (!stepOperationNames.has("runtime.step-operation")) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "step operation fixture did not collect trace-step operation names",
    });
  }

  const stepAssertionLiterals = new Set<string>();
  collectAssertionLiteralsFromPlanValue(
    {
      checks: [
        {
          assertions: [],
          checkId: "fixture.step-assertion",
          operation: "runtime.top-level-operation",
          steps: [
            {
              assertions: [
                {
                  equals: "step-owned-literal",
                  field: "$.value",
                  kind: "evidenceField",
                },
              ],
              operation: "runtime.step-operation",
              stepId: "step",
            },
          ],
        },
      ],
    },
    stepAssertionLiterals
  );

  if (!stepAssertionLiterals.has("step-owned-literal")) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "step assertion fixture did not collect trace-step assertion literals",
    });
  }

  const typescriptOwnedFixture = await readFile(
    resolve(FIXTURE_ROOT, "typescript-owned-conformance/source.ts"),
    "utf-8"
  );
  const typescriptOwnedFailures = collectTypescriptOwnedConformanceFailures(
    typescriptOwnedFixture,
    "fixture runner"
  );

  if (typescriptOwnedFailures.length === 0) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "typescript-owned-conformance fixture did not trigger the TypeScript ownership guardrail",
    });
  }

  const frameworkFixtureFailures =
    collectTypescriptOwnedFrameworkFixtureFailures(
      typescriptOwnedFixture,
      "fixture runner"
    );

  if (frameworkFixtureFailures.length === 0) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "typescript-owned-conformance fixture did not trigger the framework fixture guardrail",
    });
  }

  const vocabularyFixture = await readFile(
    resolve(FIXTURE_ROOT, "forbidden-vocabulary/main.tsp"),
    "utf-8"
  );

  if (
    !FORBIDDEN_VOCABULARY_PATTERNS.some((pattern) =>
      pattern.test(vocabularyFixture)
    )
  ) {
    failures.push({
      check: "guardrail-fixture",
      message:
        "forbidden-vocabulary fixture did not trigger the vocabulary guardrail",
    });
  }

  return failures;
};

const main = async (args: readonly string[]): Promise<void> => {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--read-only")) {
    throw new Error(
      "usage: bun tools/scripts/authority-guardrails/authority-guardrails.ts [--read-only]"
    );
  }
  const specPaths = await findFiles(SPEC_ROOT, IMPLEMENTATION_DIRECTORIES);
  const failures: GuardrailFailure[] = [];
  const documents = await checkSpecPlacement(specPaths, failures);
  failures.push(...checkAuthorityVersions(documents));
  const manifests = loadAuthorityPackets(documents, failures);
  if (args.length === 0) {
    const { checkFreshnessDrift } = await import("./freshness.js");
    failures.push(
      ...checkFreshnessDeclarations(manifests),
      ...(await checkFreshnessDrift(manifests))
    );
  }
  failures.push(
    ...checkTestPlacement(
      existsSync(ROOT_TESTS_ROOT) ? await findFiles(ROOT_TESTS_ROOT) : []
    ),
    ...(await checkForbiddenAuthorityEvidence(manifests)),
    ...(await checkTypescriptOwnedFrameworkFixtures()),
    ...(await checkPlansAndRunnerSources(manifests, documents)),
    ...(await checkForbiddenVocabulary(manifests)),
    ...(await runFixtureSelfTests())
  );

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`${failure.check}: ${failure.message}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log("authority guardrails passed");
};

if (import.meta.main) {
  await main(process.argv.slice(2));
}
