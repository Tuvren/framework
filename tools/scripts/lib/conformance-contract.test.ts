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
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import { file as bunFile, spawn } from "bun";

import telemetryRegistry from "../../../spec/telemetry/artifacts/otel-attributes.json" with { type: "json" };
import {
  CERTIFICATION_MANIFEST_PATH,
  readCertificationManifest,
} from "../../conformance/certification/certification-manifest.ts";
import { createMemoryAuthoritySource } from "../../conformance/harness/core/authority-source.ts";
import { planAttribution } from "../../conformance/harness/core/evidence.ts";
import { readAdapterManifest } from "../../conformance/harness/run-plans.ts";
import { failureProbeAdapterScript } from "../../conformance/harness/test/run-adapters-fixture.ts";
import { loadConformancePlan } from "../../conformance/plan-compiler/index.ts";
import {
  checkCompatibilityEvidence,
  generationAuthority,
  classifyConformanceReportStatus,
  type CompatibilityMatrix,
  CONFORMANCE_RUNNERS,
  readLiveConformanceTopology,
} from "../compatibility-report.ts";
import { PINNED_CERTIFICATION_EVIDENCE } from "../conformance/certification-schema-examples.ts";
import { runInteropMatrices } from "../repl-host-interop-smoke.ts";
import { runCommand, type RunCommandResult } from "./command-runner.ts";
import {
  checkStoredVerdicts,
  EvidenceViolations,
} from "./compatibility-evidence.ts";
import type {
  ConformanceAssertionResult,
  ConformanceCheckResult,
} from "./conformance-contract.ts";
import {
  assertConformanceEvidence,
  createAssertionResult,
  createCheckResult,
  createConformanceEvidenceSummary,
  deriveConformanceRunStatus,
  findCheckedInFailureViolations,
  readConformanceEvidenceValidation,
  toCheckedInCheckResult,
} from "./conformance-contract.ts";
import { readConformanceSuiteManifest } from "./conformance-suite-manifest.ts";
import historicalGo from "./fixtures/go-legacy-attribution.json" with { type: "json" };

const SCHEMA_VIOLATION = /certification-evidence\.schema\.json/u;
const CERTIFICATE_COMPLETE_VIOLATION = /certificate\/complete/u;

const checkedIn = (check: ConformanceCheckResult) =>
  toCheckedInCheckResult(
    check,
    (id) =>
      `bun tools/conformance/harness/run.ts --adapter adapter.json --check ${id}`
  );

const sampleIdentity = {
  adapterId: "sample",
  packetId: "sample",
  planId: "sample",
  planVersion: "0.1.0",
};

const runnerEvidence = () => ({
  adapterId: "sample",
  boundary: "kernel",
  capabilities: ["kernel.store"],
  checkResults: [
    createCheckResult(
      "sample.check",
      [
        createAssertionResult("sample.check.1.resultField", true),
        createAssertionResult(
          "sample.check.requiredEvidence.result.status",
          true
        ),
      ],
      sampleIdentity
    ),
  ],
  implementationId: "rust-framework",
  language: "rust",
  nonApplicableCheckIds: [],
  status: "pass",
  suiteId: "tuvren.sample",
  suiteVersion: "0.1.0",
  summary: {
    applicableChecks: 1,
    failedChecks: 0,
    nonApplicableChecks: 0,
    passedChecks: 1,
    totalChecks: 1,
  },
});

test("in-memory certification evidence schema validation matches the Node driver", async () => {
  const schemaPath = "tools/schemas/certification-evidence.schema.json";
  const memory = createMemoryAuthoritySource({
    [schemaPath]: await readFile(schemaPath, "utf-8"),
  });
  const validation = await readConformanceEvidenceValidation(memory);
  const evidence = PINNED_CERTIFICATION_EVIDENCE;
  const outcome = (check: () => void): string => {
    try {
      check();
      return "pass";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  expect(
    outcome(() => assertConformanceEvidence(evidence, "pinned", validation))
  ).toBe(outcome(() => assertConformanceEvidence(evidence, "pinned")));
  const invalid = { ...evidence, status: "fail" };
  expect(
    outcome(() => assertConformanceEvidence(invalid, "invalid", validation))
  ).toBe(outcome(() => assertConformanceEvidence(invalid, "invalid")));
});

const root = path.resolve(import.meta.dirname, "../../..");
const kernelAdapter = "typescript/kernel/conformance-adapter/adapter.json";
const scratchDirectory = async () => {
  const cache = path.join(root, ".cache");
  await mkdir(cache, { recursive: true });
  return mkdtemp(path.join(cache, "compatibility-check-"));
};
const scratch = async (run: (directory: string) => Promise<void>) => {
  const directory = await scratchDirectory();
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("topology excludes handle checks for protocol 0.1 while retaining compatible checks", async () => {
  await scratch(async (directory) => {
    const adapter = await readAdapterManifest(kernelAdapter);
    const adapterPath = path.join(directory, "adapter.json");
    adapter.protocol.version = "0.1.0";
    await writeFile(adapterPath, JSON.stringify(adapter));
    const previous = await readLiveConformanceTopology(adapterPath);
    const current = await readLiveConformanceTopology(kernelAdapter);
    const handle = "kernel.syscall.concurrent_writer.a_first";
    expect(previous.nonApplicableCheckIds).toContain(handle);
    expect(previous.applicableCheckIds).toContain(
      "kernel.syscall.protocol.deterministic_hashing"
    );
    expect(current.applicableCheckIds).toContain(handle);
    const diagnostic = `profile.kernel.memory.required.${handle}`;
    expect(previous.checks.get(diagnostic)).toBe("profile");
    const failures = new EvidenceViolations();
    checkStoredVerdicts(
      "copy",
      {
        ...runnerEvidence(),
        checkResults: [
          createCheckResult(diagnostic, [
            createAssertionResult(`${diagnostic}.applicability`, true),
          ]),
        ],
      },
      new Map([[diagnostic, "profile"]]),
      "harness",
      failures
    );
    expect(failures.messages).toEqual([
      `copy ${diagnostic} profile selection diagnostic ${diagnostic}.applicability must fail`,
    ]);
  });
});

test.each([
  "required.kernel.syscall.concurrent_writer.a_first",
  "capability.kernel.codec",
])(
  "topology rejects a scheduled check colliding with profile.kernel.memory.%s",
  async (finding) => {
    await scratch(async (directory) => {
      const checkId = `profile.kernel.memory.${finding}`;
      const adapter = await readAdapterManifest(kernelAdapter);
      if (finding.startsWith("required.")) {
        adapter.protocol.version = "0.1.0";
      } else {
        adapter.capabilities = adapter.capabilities.filter(
          (capability) => capability !== "kernel.codec"
        );
      }
      const source =
        "spec/conformance/kernel/plans/kernel-protocol-core-syscall.json";
      const plan: { checks: { checkId: string }[] } = JSON.parse(
        await readFile(source, "utf8")
      );
      const check = plan.checks.find(
        (entry) =>
          entry.checkId === "kernel.syscall.protocol.deterministic_hashing"
      );
      if (!check) {
        throw new Error(`missing deterministic hashing check in ${source}`);
      }
      check.checkId = checkId;
      const copy = path.join(directory, "plans", path.basename(source));
      await mkdir(path.dirname(copy));
      await symlink(
        path.join(root, "spec/conformance/kernel/fixtures"),
        path.join(directory, "fixtures")
      );
      await writeFile(copy, JSON.stringify(plan));
      const packet = await readFile(adapter.authorityPackets[0], "utf8");
      const packetPath = path.join(directory, "authority-packet.json");
      await writeFile(
        packetPath,
        packet.replaceAll(source, path.relative(root, copy))
      );
      adapter.authorityPackets = [packetPath];
      const adapterPath = path.join(directory, "adapter.json");
      await writeFile(adapterPath, JSON.stringify(adapter));
      await expect(readLiveConformanceTopology(adapterPath)).rejects.toThrow(
        `duplicate check ${checkId}: profile kernel.memory diagnostic conflicts with plan tuvren.kernel.protocol.core.syscall`
      );
    });
  }
);

const harnessFile =
  "certification-harness.kernel-typescript-certification.json";
const interopFile =
  "tuvren.framework.kernel-interop-smoke.typescript-framework__rust-kernel.json";
const codecCheck = "kernel.codec.all-ones-bytes.opaque";
const streamingCheck = "framework.interop.streaming_observability";

interface StoredCheckCopy {
  assertionResults: ConformanceAssertionResult[];
  checkId: string;
  details: Record<string, unknown>;
  status: string;
}

const cli = "tools/scripts/compatibility-report.ts";
const supportModule = "tools/scripts/lib/kernel-support.ts";
const certification = "tools/conformance/certification";
const reports = "reports/compatibility";
const matrixFile = "compatibility-matrix.json";
const retainedLog = /; log: (.+)/u;
const retainedGeneration = /Compatibility runner logs retained at (.+)/u;
const harnessLog = /conformance failure artifacts retained at (.+)/u;
const harnessTarget = "certification-harness.framework-rust-certification.json";
const interopManifest =
  "spec/conformance/interop/rust-kernel/scenarios/suite-manifest.json";

const restoreFleet = async (directory: string) => {
  for (const name of [
    "README.md",
    CERTIFICATION_MANIFEST_PATH,
    ...CONFORMANCE_RUNNERS.map((runner) => runner.adapterManifestPath),
  ]) {
    await copyFile(path.join(root, name), path.join(directory, name));
  }
};

const writeSupportReadme = async (
  directory: string,
  fixture: "sample" | "corpus",
  unsupportedProject?: string
) => {
  const matrix: CompatibilityMatrix = JSON.parse(
    await readFile(path.join(root, reports, matrixFile), "utf8")
  );
  matrix.certificates = [];
  const sample = runnerEvidence();
  for (const implementation of matrix.implementations) {
    for (const result of implementation.results) {
      if (fixture === "sample") {
        result.suiteId = sample.suiteId;
        result.suiteVersion = sample.suiteVersion;
        result.status = "pass";
        result.checkIds = [sample.checkResults[0].checkId];
        result.checkSummary = sample.summary;
      } else if (
        unsupportedProject &&
        result.evidencePath.endsWith(`.${unsupportedProject}.json`)
      ) {
        result.checkSummary.passedChecks -= 1;
        result.checkSummary.unsupportedChecks = 1;
      }
    }
  }
  const support: typeof import("./kernel-support.js") = await import(
    path.join(directory, supportModule)
  );
  const violations = new EvidenceViolations();
  const kernel = await support.checkKernelInventory(
    matrix,
    CONFORMANCE_RUNNERS,
    violations
  );
  expect(violations.messages).toEqual([]);
  const { expected } = support.renderKernelSupport(kernel);
  const readme = path.join(directory, "README.md");
  expect(await readFile(readme)).toEqual(
    await readFile(path.join(root, "README.md"))
  );
  await writeFile(
    readme,
    `[Kernel support](#kernel-support)\n\n### Kernel support\n\n${expected}\n`
  );
};

const prepareReportCli = async (directory: string) => {
  const at = (name: string) => path.join(directory, name);
  const harness = "tools/conformance/harness";
  for (const name of ["tools/scripts/lib", certification, harness]) {
    await mkdir(at(name), { recursive: true });
  }
  // These modules resolve the README, inventory and adapters relative to their own files.
  for (const name of [
    "README.md",
    cli,
    supportModule,
    `${certification}/certification-manifest.ts`,
    `${harness}/node-authority-source.ts`,
    `${harness}/run-plans.ts`,
  ]) {
    await copyFile(path.join(root, name), at(name));
  }
  for (const name of [
    "tools/scripts/lib/compatibility-evidence.ts",
    "tools/scripts/lib/conformance-contract.ts",
    "tools/scripts/lib/conformance-suite-manifest.ts",
    "tools/scripts/lib/verification-logs.ts",
    "tools/schemas",
    "tools/conformance/adapter-protocol",
    "tools/conformance/plan-compiler",
    `${harness}/core`,
    `${harness}/generated`,
    `${harness}/precompiled-control-input.ts`,
    `${harness}/precompiled-plan.ts`,
    `${harness}/precompiled-validators.ts`,
    `${certification}/profile.ts`,
    `${certification}/schema-validation.ts`,
    "spec",
  ]) {
    await symlink(path.join(root, name), at(name));
  }
};

const prepareRefresh = async (
  directory: string,
  fixture: "sample" | "corpus" = "sample",
  controlledAdapter = "rust/conformance-adapter/adapter.json"
) => {
  const at = (name: string) => path.join(directory, name);
  await prepareReportCli(directory);
  await mkdir(at(reports), { recursive: true });
  const schema = `${reports}/compatibility-matrix.schema.json`;
  await symlink(path.join(root, schema), at(schema));
  for (const { adapterManifestPath } of CONFORMANCE_RUNNERS) {
    await mkdir(path.dirname(at(adapterManifestPath)), { recursive: true });
  }
  if (fixture === "sample") {
    await selectSampleCheck(directory);
    await writeSupportReadme(directory, "sample");
  } else {
    await restoreFleet(directory);
  }
  await writeFile(
    at(`${certification}/compatibility-certificates.ts`),
    `
    export const collectCompatibilityCertificates = async () => {
      if (process.env.PUBLICATION === "abandon") process.exit(85);
      if (process.env.PUBLICATION === "certificates") throw new Error("certificate collection failed");
      return process.env.PUBLICATION === "validation" ? [{}] : [];
    };
    export const assertCompatibilityCertificates = async rows => {
      if (rows.length) {
        const certificates = await import(${JSON.stringify(path.join(root, certification, "compatibility-certificates.ts"))});
        await certificates.assertCompatibilityCertificates(rows);
      }
    };
  `
  );
  await writeFile(
    at("tools/scripts/lib/command-runner.ts"),
    `
    import { runCommand as run } from ${JSON.stringify(path.join(root, "tools/scripts/lib/command-runner.ts"))};
    export const runCommand = async (args, options) => {
      if (args[0] === "git") return run(args, options);
      const fault = process.env.PUBLICATION;
      if (args[2] === "oxfmt") {
        if (fault === "clean" || fault === "corpus") return run([...args, "-c", "oxfmt.config.mjs"], options);
        if (fault === "format" || fault === "changed") {
          await Bun.write(args.find(file => file.endsWith("/${matrixFile}")), "{}");
          await Bun.write(args.find(file => file.endsWith("/${harnessTarget}")), "{}");
          return {code: fault === "format" ? 2 : 0, stderr: "formatter failed", stdout: ""};
        }
      }
      const target = args[1] === "tools/scripts/repl-host-interop-smoke.ts" ? "interop"
        : args[1] === "tools/conformance/harness/run.ts" ? "harness" : undefined;
      if (!target) return {code: 0, stdout: "", stderr: ""};
      if (fault) {
        const input = await Bun.file(target === "harness" ? args[3] + ".report" : target + ".json").text();
        const red = target === "interop" && fault === "red";
        return {code: red ? 1 : 0, stdout: red ? input.replace('"completed":true', '"completed":false') : input, stderr: fault === "corpus" || fault.includes(":") ? "MARK-CORPUS-STDERR" : ""};
      }
      const selected = target === "interop" || args.includes(${JSON.stringify(controlledAdapter)});
      return run([process.execPath, "controlled.ts", target, String(selected), args[3] ?? ""], options);
    };
  `
  );
  await writeFile(
    at("controlled.ts"),
    `
    const [target, selected, adapter] = process.argv.slice(2);
    const control = JSON.parse(process.env.CONTROL);
    if (selected === "true" && control.target === target) {
      process.stdout.write(control.stdout);
      process.stderr.write(control.stderr);
      process.exitCode = control.code;
    } else {
      process.stdout.write(await Bun.file(target === "harness" ? adapter + ".report" : target + ".json").text());
    }
  `
  );
  const manifest = await readConformanceSuiteManifest(
    path.join(root, interopManifest)
  );
  const scenarios = manifest.scenarios?.map(({ id }) => id) ?? [];
  const scenarioReports = scenarios.map((scenario) => ({
    scenario,
    checks: Object.fromEntries(
      manifest.checks
        .filter((check) => check.scenarioIds?.includes(scenario))
        .flatMap((check) => check.assertions.map((id) => [id, true]))
    ),
    telemetry: {
      attributes: {},
      observedKeys: ["tuvren.runtime.run.id"],
      schemaUrl: telemetryRegistry.schemaUrl,
    },
  }));
  await writeFile(
    at("interop.json"),
    JSON.stringify({ scenarios, reports: scenarioReports })
  );
};

const refresh = (
  directory: string,
  allow = false,
  control?: RunCommandResult & { target: string },
  logDirectory?: string
) =>
  runCommand(
    [process.execPath, cli, ...(allow ? ["--allow-failing-evidence"] : [])],
    {
      cwd: directory,
      captureOutput: true,
      env: {
        PUBLICATION: undefined,
        CONTROL: JSON.stringify(control ?? {}),
        VERIFY_LOG_DIR: logDirectory,
      },
    }
  );

const expectOnlyRecordedFailures = async (
  directory: string,
  artifacts: Map<string, string>
) => {
  const expected: string[] = [];
  for (const [file, contents] of artifacts) {
    if (!file.startsWith("evidence/")) {
      continue;
    }
    const evidence = JSON.parse(contents);
    if (evidence.status !== "fail") {
      continue;
    }
    const label = `${reports}/${file}`;
    expected.push(
      `${evidence.implementationId ?? evidence.pairId} ${evidence.suiteId} records unexpected_fail`,
      `${label} records unexpected_fail`
    );
    if (evidence.exitCode !== 0) {
      expected.push(`${label} records nonzero exitCode ${evidence.exitCode}`);
    }
    for (const row of evidence.checkResults as ConformanceCheckResult[]) {
      if (row.status === "fail") {
        const ids = row.assertionResults
          .filter(({ status }) => status === "fail")
          .map(({ assertionId }) => assertionId);
        expected.push(`${label} ${row.checkId} failed: ${ids.join(", ")}`);
      }
    }
  }
  const gate = await publication(directory, "check", "--check");
  expect(gate.code, gate.stderr).toBe(expected.length ? 1 : 0);
  if (expected.length === 0) {
    expect(gate.stdout).toContain("compatibility evidence check passed");
  } else {
    expect(gate.stderr, gate.stderr).toContain(
      `compatibility evidence check failed:\n- ${expected.join("\n- ")}`
    );
    expect(
      gate.stderr.split("\n").filter((line) => line.startsWith("- "))
    ).toHaveLength(expected.length);
  }
};

const readArtifacts = async (directory: string) => {
  const base = path.join(directory, reports);
  const files = await readdir(base, { recursive: true, withFileTypes: true });
  const artifacts = new Map<string, string>();
  for (const entry of files) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      artifacts.set(path.relative(base, file), await readFile(file, "utf8"));
    }
  }
  expect(artifacts.size).toBe(CONFORMANCE_RUNNERS.length + 2);
  expect(artifacts.has(matrixFile)).toBe(true);
  await expectOnlyRecordedFailures(directory, artifacts);
  return artifacts;
};

const publication = (
  directory: string,
  fault: string,
  flag = "--allow-failing-evidence"
) =>
  runCommand([process.execPath, cli, ...(flag ? [flag] : [])], {
    cwd: directory,
    captureOutput: true,
    env: { PUBLICATION: fault },
  });

const preparePublication = async (
  directory: string,
  fixture: "sample" | "corpus" = "sample"
) => {
  await prepareRefresh(directory, fixture);
  await copyFile(
    path.join(root, ".gitignore"),
    path.join(directory, ".gitignore")
  );
  await writeFile(
    path.join(directory, "oxfmt.config.mjs"),
    `
    import config from ${JSON.stringify(path.join(root, "oxfmt.config.ts"))};
    export default { ...config, ignorePatterns: config.ignorePatterns.filter(pattern => pattern !== "**/.cache") };
  `
  );
  const base = path.join(directory, reports);
  await copyFile(
    path.join(root, reports, matrixFile),
    path.join(base, matrixFile)
  );
  await cp(path.join(root, reports, "evidence"), path.join(base, "evidence"), {
    dereference: true,
    recursive: true,
  });
  const copy = path.join(directory, cli);
  const source = await readFile(copy, "utf8");
  await writeFile(
    copy,
    source.replace('from "node:fs/promises";', 'from "./publication-fs.ts";')
  );
  await writeFile(
    path.join(directory, "tools/scripts/publication-fs.ts"),
    `
    export * from "node:fs/promises";
    import * as fs from "node:fs/promises";
    import path from "node:path";
    const fault = process.env.PUBLICATION;
    const matrix = path.resolve("${reports}/${matrixFile}");
    const pause = async () => {
      console.log("paused");
      await Bun.stdin.text();
    };
    let listed = false;
    export const readdir = async (directory, options) => {
      const entries = await fs.readdir(directory, options);
      if (fault === "split read" && directory === path.dirname(matrix) && !listed) {
        listed = true;
        await pause();
      }
      return entries;
    };
    export const writeFile = async (file, bytes) => {
      if (fault === "write" && path.basename(file) === "${matrixFile}") {
        await fs.writeFile(file, bytes.slice(0, 8));
        throw new Error("matrix write failed");
      }
      if (fault?.startsWith("stage:") && path.basename(file) === "${matrixFile}") {
        const [,field,value] = fault.split(":");
        const matrix = JSON.parse(bytes);
        if (field === "language") {
          matrix.implementations.find(row => row.implementationId === "go-kernel").language = value;
          bytes = JSON.stringify(matrix);
        } else {
          const evidence = path.join(path.dirname(file), "evidence/certification-harness.kernel-go-certification.json");
          const input = await Bun.file(evidence).json();
          await fs.writeFile(evidence, JSON.stringify({...input,[field]:value}));
        }
      }
      return fs.writeFile(file, bytes);
    };
    export const rm = async (file, options) => {
      await fs.rm(file, options);
      if (fault === "staged matrix removed" && path.basename(file) === "${matrixFile}") process.exit(86);
      if (path.basename(file) === "${pending}") {
        if (fault === "missing matrix" || fault === "rollback missing matrix") await fs.rm(matrix);
        if (fault === "extra matrix") await fs.writeFile(matrix, "{}");
      }
    };
    export const rename = async (from, to) => {
      if (to === matrix && path.basename(from) === "${matrixFile}") {
        if (fault === "interrupt") process.exit(86);
        if (["promote", "rollback", "rollback missing matrix", "staged matrix removed"].includes(fault)) throw new Error("matrix promotion failed");
      }
      if (fault === "rollback" && path.basename(from) === "previous-evidence") throw new Error("restore failed");
      await fs.rename(from, to);
      if (fault === "split write") {
        if (path.basename(to) === "${pending}") await pause();
        if (path.basename(to) === "previous-matrix") process.exit(86);
      }
      if (fault === "committed" && to === matrix) process.exit(87);
      if (fault === path.basename(to)) process.exit(86);
    };
  `
  );
  return base;
};

const generationBytes = async (
  base: string,
  matrix = matrixFile,
  evidence = "evidence"
) => {
  const bytes = new Map([
    [matrixFile, await readFile(path.join(base, matrix))],
  ]);
  const folder = path.join(base, evidence);
  for (const entry of await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) {
      continue;
    }
    const file = path.join(entry.parentPath, entry.name);
    bytes.set(
      path.join("evidence", path.relative(folder, file)),
      await readFile(file)
    );
  }
  expect(bytes.size).toBeGreaterThan(CONFORMANCE_RUNNERS.length);
  return bytes;
};

for (const [fault, reason] of [
  ["certificates", "certificate collection failed"],
  ["validation", "compatibility matrix failed JSON Schema validation"],
  ["write", "matrix write failed"],
  ["format", "formatter failed"],
  ["changed", "formatting changed generated compatibility data"],
  ["promote", "matrix promotion failed"],
] as const) {
  test(`compatibility refresh preserves the entire generation on ${fault} failure`, async () => {
    await scratch(async (directory) => {
      const base = await preparePublication(directory);
      const nested = path.join(base, "evidence", "nested");
      await mkdir(nested);
      await writeFile(
        path.join(nested, "previous.bin"),
        new Uint8Array([0, 255, 128])
      );
      const before = await generationBytes(base);
      const result = await publication(directory, fault);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(await generationBytes(base)).toEqual(before);
      expect(
        (await readdir(base)).filter((name) => name.startsWith("evidence."))
      ).toEqual([]);
    });
  });
}

for (const fault of ["interrupt", "rollback"]) {
  test(`compatibility refresh recovers the previous bytes after ${fault}`, async () => {
    await scratch(async (directory) => {
      const base = await preparePublication(directory);
      const before = await generationBytes(base);
      const original = await inventory(base);
      const result = await publication(directory, fault);
      expect(result.code, result.stderr).toBe(fault === "interrupt" ? 86 : 1);
      expect(await readdir(base)).not.toContain(matrixFile);
      const backup = path.join(base, "evidence.bak-pending");
      const previous = () =>
        generationBytes(backup, "previous-matrix", "previous-evidence");
      expect(await previous()).toEqual(before);
      if (fault === "rollback") {
        expect(result.stderr).toContain(
          `compatibility rollback incomplete; recovery pending at ${backup}`
        );
        const blocked = await publication(directory, fault, "--check");
        expect(blocked.code).toBe(1);
        expect(blocked.stderr).toContain("--recover");
        const failed = await publication(directory, fault, "--recover");
        expect(failed.code).toBe(1);
        expect(failed.stderr).toContain("restore failed");
        expect(await previous()).toEqual(before);
        const retry = await publication(directory, "certificates");
        expect(retry.code).toBe(1);
        expect(retry.stderr).toContain("certificate collection failed");
      } else {
        expect(
          JSON.parse(
            await readFile(path.join(base, "evidence", harnessTarget), "utf8")
          )
        ).toMatchObject({ suiteId: "tuvren.sample" });
        const recovered = await publication(
          directory,
          "certificates",
          "--recover"
        );
        expect(recovered.code, recovered.stderr).toBe(0);
        await restoreFleet(directory);
        const check = await publication(directory, "check", "--check");
        expect(check.code, check.stderr).toBe(0);
        expect(check.stdout).toContain("compatibility evidence check passed");
      }
      expect(await inventory(base)).toEqual(original);
      expect(await readdir(base)).not.toContain("evidence.bak-pending");
    });
  });
}

const pending = "evidence.bak-pending";
const recoveryCommand = `bun ${cli} --recover`;

const inventory = async (directory: string, exclude?: string) => {
  const entries = new Map<string, { mode: number; data?: Buffer | string }>();
  const visit = async (relative: string) => {
    const file = path.join(directory, relative);
    const { mode } = await lstat(file);
    entries.set(relative, { mode });
    for (const entry of await readdir(file, { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (name === exclude) {
        continue;
      }
      if (entry.isDirectory()) {
        await visit(name);
      } else {
        const target = path.join(directory, name);
        entries.set(name, {
          mode: (await lstat(target)).mode,
          data: entry.isSymbolicLink()
            ? await readlink(target)
            : await readFile(target),
        });
      }
    }
  };
  await visit("");
  return entries;
};

const interrupted = async (
  directory: string,
  cut: string,
  start = [matrixFile, "evidence"]
) => {
  const base = await preparePublication(directory);
  const nested = path.join(base, "evidence/nested");
  await mkdir(nested, { mode: 0o750 });
  await writeFile(path.join(nested, "old.bin"), new Uint8Array([0, 255]), {
    mode: 0o640,
  });
  await symlink("old.bin", path.join(nested, "link"));
  await chmod(path.join(base, matrixFile), 0o600);
  for (const name of [matrixFile, "evidence"]) {
    if (!start.includes(name)) {
      await rm(path.join(base, name), { recursive: true });
    }
  }
  const before = await inventory(base);
  const committed = cut === "committed" || cut === "partial cleanup";
  const fault = cut === "pending emptied" ? "staged matrix removed" : cut;
  const result = await publication(directory, committed ? "committed" : fault);
  expect(result.code, result.stderr).toBe(committed ? 87 : 86);
  if (!committed) {
    await restoreFleet(directory);
  }
  if (cut === "partial cleanup") {
    await rm(path.join(base, pending, "previous-matrix"));
  }
  if (cut === "pending emptied") {
    await rm(path.join(base, pending, "evidence"), { recursive: true });
  }
  return {
    base,
    committed,
    expected: committed ? await inventory(base, pending) : before,
  };
};

for (const cut of [
  pending,
  "previous-matrix",
  "previous-evidence",
  "interrupt",
  "committed",
  "partial cleanup",
]) {
  test(`publication boundary: --check refuses ${cut} without writes`, async () => {
    await scratch(async (directory) => {
      await interrupted(directory, cut);
      const before = await inventory(directory);
      const result = await publication(directory, "check", "--check");
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain(pending);
      expect(result.stderr).toContain(recoveryCommand);
      expect(await inventory(directory)).toEqual(before);
    });
  });
}

for (const start of [
  [],
  [matrixFile],
  ["evidence"],
  [matrixFile, "evidence"],
]) {
  const label = start.join(" + ") || "empty";
  for (const cut of [
    pending,
    ...(start.includes(matrixFile) ? ["previous-matrix"] : []),
    ...(start.includes("evidence") ? ["previous-evidence"] : []),
    "interrupt",
    "staged matrix removed",
    "pending emptied",
    "committed",
    ...(start.length === 2 ? ["partial cleanup"] : []),
  ]) {
    test(`publication boundary: --recover from ${label} start at ${cut}`, async () => {
      await scratch(async (directory) => {
        const { base, committed, expected } = await interrupted(
          directory,
          cut,
          start
        );
        const result = await publication(
          directory,
          "certificates",
          "--recover"
        );
        expect(result.code, result.stderr).toBe(0);
        const pair = [matrixFile, "evidence"];
        const names = await readdir(base);
        expect(pair.filter((name) => names.includes(name))).toEqual(
          committed ? pair : start
        );
        expect(await inventory(base)).toEqual(expected);
        if (
          cut === "pending emptied" &&
          start.length === 1 &&
          start[0] === "evidence"
        ) {
          const again = await publication(directory, "sample", "--recover");
          expect(again.code, again.stderr).toBe(1);
          expect(again.stderr).toContain(`missing ${matrixFile}`);
          expect(await inventory(base)).toEqual(expected);
        }
      });
    });
  }
}

for (const [cut, start, fault] of [
  ["committed", [], "missing matrix"],
  ["interrupt", [matrixFile, "evidence"], "missing matrix"],
  ["pending emptied", ["evidence"], "extra matrix"],
] as const) {
  test(`publication boundary: --recover detects ${fault} after cleanup at ${cut}`, async () => {
    await scratch(async (directory) => {
      await interrupted(directory, cut, [...start]);
      const result = await publication(directory, fault, "--recover");
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("compatibility recovery expected");
      expect(result.stderr).toContain(matrixFile);
    });
  });
}

test("publication boundary: rollback reports a missing matrix after pending removal", async () => {
  await scratch(async (directory) => {
    const base = await preparePublication(directory);
    const result = await publication(directory, "rollback missing matrix");
    expect(result.code, result.stderr).toBe(1);
    const names = await readdir(base);
    expect(names).not.toContain(pending);
    expect(names).not.toContain(matrixFile);
    expect(result.stderr).toContain(
      `compatibility recovery expected {"${matrixFile}":"file","evidence":"directory"}; found {"evidence":"directory"}; inspect manually`
    );
    expect(result.stderr).not.toContain("recovery pending at");
  });
});

for (const appears of [true, false]) {
  test(`publication boundary: --recover when pending ${appears ? "appears" : "disappears"} while waiting for the lock`, async () => {
    await scratch(async (directory) => {
      const base = await preparePublication(directory);
      const backup = path.join(base, pending);
      const stage = appears
        ? path.join(base, `evidence.tmp-${process.pid}-live`)
        : backup;
      await mkdir(stage);
      for (const name of [matrixFile, "evidence"]) {
        await rename(path.join(base, name), path.join(stage, name));
      }
      const empty = await inventory(base, path.basename(stage));
      const copy = path.join(directory, cli);
      const source = await readFile(copy, "utf8");
      await writeFile(
        copy,
        source.replace("new Database(lockPath);", '$& console.log("opened");')
      );
      const cache = path.join(directory, ".cache");
      await mkdir(cache, { recursive: true });
      const lock = new Database(path.join(cache, "compatibility-report.lock"));
      lock.exec("BEGIN EXCLUSIVE");
      const child = spawn([process.execPath, cli, "--recover"], {
        cwd: directory,
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const opened = await child.stdout.getReader().read();
        expect(new TextDecoder().decode(opened.value)).toContain("opened");
        if (appears) {
          await rename(stage, backup);
        } else {
          await rm(backup, { recursive: true });
        }
      } finally {
        lock.close();
      }
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited, stderr).toBe(appears ? 0 : 1);
      if (!appears) {
        expect(stderr).toContain(`missing ${matrixFile}; missing evidence`);
      }
      expect(await inventory(base)).toEqual(empty);
    });
  });
}

for (const missing of [matrixFile, "evidence"]) {
  test(`publication boundary: --check diagnoses missing ${missing} without writes`, async () => {
    await scratch(async (directory) => {
      const base = await preparePublication(directory);
      await rm(path.join(base, missing), { recursive: true });
      const before = await inventory(directory);
      const result = await publication(directory, "check", "--check");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`missing ${missing}`);
      expect(result.stderr).toContain(recoveryCommand);
      expect(await inventory(directory)).toEqual(before);
    });
  });
}

test("publication boundary: --recover on a complete pair does nothing", async () => {
  await scratch(async (directory) => {
    await preparePublication(directory);
    const before = await inventory(directory);
    const result = await publication(directory, "certificates", "--recover");
    expect(result.code, result.stderr).toBe(0);
    expect(await inventory(directory)).toEqual(before);
  });
});

test("publication boundary: recovery removes an abandoned stage but not a live stage", async () => {
  await scratch(async (directory) => {
    const base = await preparePublication(directory);
    const exited = await publication(directory, "abandon");
    expect(exited.code, exited.stderr).toBe(85);
    const stages = async () =>
      (await readdir(base)).filter((name) => name.startsWith("evidence.tmp-"));
    expect(await stages()).toHaveLength(1);
    await restoreFleet(directory);
    const before = await inventory(directory);
    const check = await publication(directory, "check", "--check");
    expect(check.code, check.stderr).toBe(0);
    expect(await inventory(directory)).toEqual(before);
    const live = await mkdtemp(path.join(base, `evidence.tmp-${process.pid}-`));
    const result = await publication(directory, "certificates", "--recover");
    expect(result.code, result.stderr).toBe(0);
    expect(await stages()).toEqual([path.basename(live)]);
  });
});

const validPublication = async (directory: string) => {
  const base = await preparePublication(directory);
  const result = await publication(directory, "sample");
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).not.toContain("kernel support");
  await rm(path.join(directory, ".cache"), { recursive: true, force: true });
  return base;
};

for (const name of [matrixFile, "evidence"]) {
  for (const [fault, flag] of [
    ["sample", "--check"],
    ["sample", "--recover"],
    ["sample", ""],
    ["promote", ""],
  ] as const) {
    test(`publication boundary: ${flag || `refresh (${fault})`} refuses symlinked ${name} before withdrawal`, async () => {
      await scratch(async (directory) => {
        const base = await validPublication(directory);
        const check = await publication(directory, "sample", "--check");
        expect(check.code, check.stderr).toBe(0);
        const entry = path.join(base, name);
        const target = path.join(base, `original-${name}`);
        await rename(entry, target);
        await symlink(target, entry, name === matrixFile ? "file" : "dir");
        const before = await inventory(base);
        const result = await publication(directory, fault, flag);
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain(`${name} is a symlink`);
        expect(await inventory(base)).toEqual(before);
      });
    });
  }
}

for (const [location, target] of [
  ["abandoned stage", `${reports}/evidence.tmp-original`],
  ["build output", "typescript/kernel/conformance-adapter/dist"],
]) {
  test(`publication boundary: --recover and refresh preserve symlinked evidence in ${location}`, async () => {
    await scratch(async (directory) => {
      const base = await validPublication(directory);
      const entry = path.join(base, "evidence");
      const original = path.join(directory, target);
      await rename(entry, original);
      await symlink(original, entry, "dir");
      const before = await inventory(directory);
      for (const flag of ["--recover", ""]) {
        const result = await publication(directory, "sample", flag);
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain("evidence is a symlink");
        expect(await readdir(path.dirname(original))).toContain(
          path.basename(original)
        );
        expect(await inventory(directory)).toEqual(before);
      }
    });
  });
}

for (const layout of [
  "staged matrix",
  "staged evidence with matrix backup",
  "matrix backup",
]) {
  for (const flag of ["--check", "--recover", ""]) {
    test(`publication boundary: ${flag || "refresh"} refuses contradictory ${layout} without writes`, async () => {
      await scratch(async (directory) => {
        const base = await validPublication(directory);
        if (!flag) {
          // Leave the publication lock in place for the refresh path.
          const published = await publication(directory, "sample");
          expect(published.code, published.stderr).toBe(0);
        }
        const backup = path.join(base, pending);
        await mkdir(backup, { mode: 0o750 });
        const matrix = path.join(base, matrixFile);
        const evidence = path.join(base, "evidence");
        if (layout === "staged matrix") {
          await copyFile(matrix, path.join(backup, matrixFile));
        } else {
          await rename(matrix, path.join(backup, "previous-matrix"));
          if (layout === "staged evidence with matrix backup") {
            await rename(evidence, path.join(backup, "evidence"));
          } else {
            await rm(evidence, { recursive: true });
          }
        }
        const found = await readdir(backup);
        const before = await inventory(directory);
        const result = await publication(directory, "sample", flag);
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain(
          "not a layout left by an interrupted publication"
        );
        expect(result.stderr).toContain(pending);
        expect(result.stderr).toContain("inspect manually");
        expect(result.stderr).not.toContain(recoveryCommand);
        expect(result.stderr).toContain('"pending":{');
        for (const name of found) {
          expect(result.stderr).toContain(`"${name}":`);
        }
        expect(result.stderr).toContain(
          layout === "staged matrix" ? `"${matrixFile}":"file"` : '"final":{}'
        );
        expect(await inventory(directory)).toEqual(before);
      });
    });
  }
}

test("publication boundary: --check advises retry when withdrawal splits the two listings", async () => {
  await scratch(async (directory) => {
    const base = await validPublication(directory);
    const start = (fault: string, ...args: string[]) =>
      spawn([process.execPath, cli, ...args], {
        cwd: directory,
        env: { ...process.env, PUBLICATION: fault },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    const paused = async (child: ReturnType<typeof start>) => {
      const notification = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(notification.value)).toContain("paused");
    };
    const publisher = start("split write");
    try {
      await paused(publisher);
      const checker = start("split read", "--check");
      try {
        await paused(checker);
        publisher.stdin.end();
        expect(await publisher.exited).toBe(86);
        expect(await readdir(path.join(base, pending))).toContain(
          "previous-matrix"
        );
        const before = await inventory(directory);
        checker.stdin.end();
        const stderr = await new Response(checker.stderr).text();
        expect(await checker.exited, stderr).toBe(1);
        expect(stderr).toContain("publication or recovery is in progress");
        expect(stderr).toContain("retry the check");
        expect(stderr).not.toContain("inspect manually");
        expect(await inventory(directory)).toEqual(before);
        const stable = await publication(directory, "check", "--check");
        expect(stable.code).toBe(1);
        expect(stable.stderr).toContain(recoveryCommand);
      } finally {
        checker.kill();
      }
    } finally {
      publisher.kill();
    }
  });
});

test("publication boundary: five simultaneous readers need no lock", async () => {
  await scratch(async (directory) => {
    await validPublication(directory);
    const before = await inventory(directory);
    const checks = await Promise.all(
      Array.from({ length: 5 }, () =>
        publication(directory, "check", "--check")
      )
    );
    for (const result of checks) {
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("compatibility evidence check passed");
    }
    expect(await inventory(directory)).toEqual(before);
  });
});

test("publication boundary: --check rejects a changed kernel support cell without writes", async () => {
  await scratch(async (directory) => {
    const base = await validPublication(directory);
    const before = await inventory(base);
    const clean = await publication(directory, "check", "--check");
    expect(clean.code, clean.stderr).toBe(0);
    expect(await inventory(base)).toEqual(before);

    const readme = path.join(directory, "README.md");
    const original = await readFile(readme, "utf8");
    const changed = original.replace(
      "| 1 passed, 0 N/A |",
      "| 2 passed, 0 N/A |"
    );
    expect(changed).not.toBe(original);
    await writeFile(readme, changed);
    const stale = await publication(directory, "check", "--check");
    expect(stale.code, stale.stderr).toBe(1);
    expect(stale.stderr).toContain(
      "README.md kernel support is stale: generated table differs at line"
    );
    expect(await inventory(base)).toEqual(before);
    expect(await readFile(readme, "utf8")).toBe(changed);
  });
});

const supportBlock =
  /<!-- BEGIN generated kernel support -->[\s\S]*?<!-- END generated kernel support -->/u;

test("publication boundary: refresh publishes a changed kernel support projection before README repair", async () => {
  await scratch(async (directory) => {
    const base = await preparePublication(directory, "corpus");
    const readme = path.join(directory, "README.md");
    const original = await readFile(readme, "utf8");
    const previous = await publication(directory, "check", "--check");
    expect(previous.code, previous.stderr).toBe(0);

    await selectSampleCheck(directory);
    const published = await publication(directory, "sample", "");
    expect(published.code, published.stderr).toBe(0);
    expect(await readFile(readme, "utf8")).toBe(original);
    expect(await readFile(path.join(base, matrixFile), "utf8")).toContain(
      '"sample.check"'
    );
    expect(published.stderr).toContain(
      "Compatibility generation published. The README.md kernel support block no longer matches it. Replace the marked block with the table below. --check will fail until then."
    );
    const replacement = published.stderr.match(supportBlock)?.[0] ?? "";
    expect(replacement).toContain("| 1 passed, 0 N/A |");
    expect(original).not.toContain(replacement);

    const before = await inventory(directory);
    const stale = await publication(directory, "check", "--check");
    expect(stale.code, stale.stderr).toBe(1);
    expect(stale.stderr).toContain(
      "README.md kernel support is stale: generated table differs at line"
    );
    expect(stale.stderr).toContain(replacement);
    expect(await inventory(directory)).toEqual(before);

    await writeFile(readme, original.replace(supportBlock, replacement));
    const repaired = await publication(directory, "check", "--check");
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(repaired.stdout).toContain("compatibility evidence check passed");
  });
});

test("publication boundary: --check accepts a valid generation with unwritable cache", async () => {
  await scratch(async (directory) => {
    await validPublication(directory);
    await mkdir(path.join(directory, ".cache"), { mode: 0o555 });
    const result = await publication(directory, "check", "--check");
    expect(result.code, result.stderr).toBe(0);
  });
});

const cacheableCheck = async (directory: string) => {
  const base = await validPublication(directory);
  await mkdir(path.join(directory, "node_modules"));
  await symlink(
    path.join(root, "node_modules/nx"),
    path.join(directory, "node_modules/nx")
  );
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "report-fixture", private: true })
  );
  for (const name of ["nx.json", `${reports}/project.json`]) {
    await copyFile(path.join(root, name), path.join(directory, name));
  }
  const run = () =>
    runCommand(
      [
        process.execPath,
        path.join(root, "node_modules/nx/dist/bin/nx.js"),
        "run",
        "compatibility-reporting:codegen",
        "--excludeTaskDependencies",
        "--output-style=static",
      ],
      {
        cwd: directory,
        captureOutput: true,
        env: {
          NX_DAEMON: "false",
          NX_CACHE_DIRECTORY: path.join(directory, ".nx/cache"),
          NX_WORKSPACE_DATA_DIRECTORY: path.join(
            directory,
            ".nx/workspace-data"
          ),
          NX_TASKS_RUNNER_DYNAMIC_OUTPUT: "false",
        },
      }
    );
  const withdraw = async () => {
    const backup = path.join(base, pending);
    await mkdir(path.join(backup, "evidence"), { recursive: true });
    await copyFile(path.join(base, matrixFile), path.join(backup, matrixFile));
    await rename(
      path.join(base, matrixFile),
      path.join(backup, "previous-matrix")
    );
  };
  return { base, run, withdraw };
};

for (const repeat of [false, true]) {
  test(`publication boundary: cached codegen rejects a withdrawn matrix then ${repeat ? "another interruption" : "a missing matrix"}`, async () => {
    await scratch(async (directory) => {
      const { base, run, withdraw } = await cacheableCheck(directory);
      const matrix = await readFile(path.join(base, matrixFile));
      await withdraw();
      const before = await inventory(base);
      const first = await run();
      const after = await inventory(base);
      await rm(path.join(base, pending), { recursive: true, force: true });
      await writeFile(path.join(base, matrixFile), matrix);
      if (repeat) {
        await withdraw();
      } else {
        await rm(path.join(base, matrixFile));
      }
      const secondInput = await inventory(base);
      const second = await run();
      for (const result of [second, first]) {
        const output = result.stdout + result.stderr;
        expect(result.code, output).toBe(1);
        expect(output).toContain(recoveryCommand);
      }
      expect(after).toEqual(before);
      expect(await inventory(base)).toEqual(secondInput);
    });
  });
}

for (const name of [matrixFile, "evidence"]) {
  test(`publication boundary: cached codegen rejects same-byte symlinked ${name}`, async () => {
    await scratch(async (directory) => {
      const { base, run } = await cacheableCheck(directory);
      const project = JSON.parse(
        await readFile(path.join(base, "project.json"), "utf8")
      );
      const { runtime } = project.targets.codegen.inputs.find(
        (input: string | object) =>
          typeof input === "object" && "runtime" in input
      );
      const runtimeKey = async () => {
        const result = await runCommand(["sh", "-c", runtime], {
          cwd: directory,
          captureOutput: true,
        });
        expect(result.code, result.stderr).toBe(0);
        return result.stdout;
      };
      const clean = await run();
      expect(clean.code, clean.stdout + clean.stderr).toBe(0);
      const hit = await run();
      expect(hit.code, hit.stdout + hit.stderr).toBe(0);
      expect(hit.stdout + hit.stderr).toContain("1/1 hit");
      const originalKey = await runtimeKey();
      const entry = path.join(base, name);
      const target = path.join(directory, `original-${name}`);
      await rename(entry, target);
      await symlink(target, entry, name === matrixFile ? "file" : "dir");
      const direct = await publication(directory, "check", "--check");
      expect(direct.code, direct.stderr).toBe(1);
      expect(direct.stderr).toContain(`${name} is a symlink`);
      const blocked = await run();
      expect(blocked.code, blocked.stdout + blocked.stderr).toBe(1);
      expect(blocked.stdout + blocked.stderr).toContain(`${name} is a symlink`);
      expect(await runtimeKey()).not.toBe(originalKey);
    });
  });
}

test("publication boundary: cached codegen cannot replay a clean hit with pending backups", async () => {
  await scratch(async (directory) => {
    const { base, run } = await cacheableCheck(directory);
    const clean = await run();
    expect(clean.code, clean.stdout + clean.stderr).toBe(0);
    const hit = await run();
    expect(hit.stdout + hit.stderr).toContain("1/1 hit");
    await mkdir(path.join(base, pending));
    await copyFile(
      path.join(base, matrixFile),
      path.join(base, pending, "previous-matrix")
    );
    const blocked = await run();
    expect(blocked.code, blocked.stdout + blocked.stderr).toBe(1);
    expect(blocked.stdout + blocked.stderr).toContain(recoveryCommand);
  });
});

const selectSampleCheck = async (directory: string) => {
  const packet = path.join(directory, "packet.json");
  const plan = path.join(directory, "plan.json");
  const identity = { planId: "sample", planVersion: "0.1.0" };
  const sample = runnerEvidence();
  const { boundary, capabilities, suiteId, suiteVersion } = sample;
  const fleet = await readCertificationManifest(CERTIFICATION_MANIFEST_PATH);
  await writeFile(
    path.join(directory, CERTIFICATION_MANIFEST_PATH),
    JSON.stringify({
      projects: fleet.projects,
      inventory: fleet.inventory.map((entry) => ({
        ...entry,
        state: sample.status,
      })),
      certified: [],
    })
  );
  await writeFile(
    packet,
    JSON.stringify({
      packetId: "sample",
      conformancePlans: [{ ...identity, path: plan }],
    })
  );
  await writeFile(
    plan,
    JSON.stringify({
      ...identity,
      packetId: "sample",
      applicability: { capabilities },
      checks: [
        {
          checkId: "sample.check",
          operation: "provision",
          input: {},
          assertions: [
            { kind: "resultField", field: "$.status", equals: "observed" },
          ],
        },
      ],
    })
  );
  for (const {
    adapterManifestPath,
    implementationId,
    language,
  } of CONFORMANCE_RUNNERS) {
    await writeFile(
      path.join(directory, `${adapterManifestPath}.report`),
      JSON.stringify({ ...sample, implementationId, language })
    );
    await writeFile(
      path.join(directory, adapterManifestPath),
      JSON.stringify({
        ...(await readAdapterManifest(adapterManifestPath)),
        adapterId: sample.adapterId,
        authorityPackets: [packet],
        profiles: undefined,
        boundary,
        capabilities,
        suiteId,
        suiteVersion,
      })
    );
  }
};

for (const mode of ["clean", "red", "committed"]) {
  test(`compatibility refresh publishes both outputs: ${mode}`, async () => {
    await scratch(async (directory) => {
      const base = await preparePublication(directory);
      const before = await generationBytes(base);
      const dist = path.join(
        directory,
        "typescript/kernel/conformance-adapter/dist"
      );
      await mkdir(dist);
      const result = await publication(
        directory,
        mode,
        mode === "red" ? "--allow-failing-evidence" : ""
      );
      expect(result.code, result.stderr).toBe(mode === "committed" ? 87 : 0);
      expect(await readdir(path.dirname(dist))).not.toContain("dist");
      const after = await generationBytes(base);
      for (const [name, bytes] of before) {
        expect(after.has(name), name).toBe(true);
        expect(after.get(name)?.equals(bytes), name).toBe(false);
      }
      if (mode === "committed") {
        const retry = await publication(directory, "certificates");
        expect(retry.code).toBe(1);
        expect(retry.stderr).toContain("certificate collection failed");
        expect(await generationBytes(base)).toEqual(after);
      }
      const artifacts = await readArtifacts(directory);
      const status = mode === "red" ? "fail" : "pass";
      const matrix = JSON.parse(artifacts.get(matrixFile) ?? "");
      expect(matrix.interop).toMatchObject([
        { status, evidencePath: `${reports}/evidence/${interopFile}` },
      ]);
      expect(
        JSON.parse(artifacts.get(`evidence/${interopFile}`) ?? "")
      ).toMatchObject({ status, summary: matrix.interop[0].checkSummary });
      if (mode === "clean") {
        expect(artifacts.get(matrixFile)).toContain(
          '"checkIds": ["sample.check"]'
        );
        expect(artifacts.get(`evidence/${harnessTarget}`)).toContain(
          '"capabilities": ["kernel.store"]'
        );
      }
      if (mode === "red") {
        const gate = await publication(directory, mode, "");
        expect(gate.code).toBe(1);
        expect(gate.stderr).toContain("one or more conformance targets failed");
        expect(await generationBytes(base)).toEqual(after);
      }
    });
  });
}

const writeCorpusCaptures = async (directory: string, base: string) => {
  const before = await generationBytes(base);
  for (const {
    adapterManifestPath,
    language,
    project,
  } of CONFORMANCE_RUNNERS) {
    const file = `evidence/certification-harness.${project}.json`;
    const evidence = JSON.parse(before.get(file)?.toString() ?? "");
    await writeFile(
      path.join(directory, `${adapterManifestPath}.report`),
      JSON.stringify({ ...evidence, language })
    );
  }
  return before;
};

const malformedCapture = (target: string, marker: string) => {
  if (target === "harness") {
    return JSON.stringify({
      ...runnerEvidence(),
      suiteId: marker,
      checkResults: [],
      status: "not_applicable",
      summary: {
        applicableChecks: 0,
        failedChecks: 0,
        passedChecks: 0,
        nonApplicableChecks: 0,
        totalChecks: 0,
      },
    });
  }
  return JSON.stringify({
    scenarios: ["streaming"],
    reports: [
      {
        scenario: "streaming",
        checks: {},
        telemetry: { attributes: {}, schemaUrl: marker, observedKeys: [] },
      },
    ],
  });
};

for (const target of ["harness", "interop"]) {
  for (const code of [7, 0]) {
    test(`compatibility refresh isolates ${target} capture failure (exit ${code})`, async () => {
      await scratch(async (directory) => {
        await prepareRefresh(directory);
        const green = await refresh(directory);
        expect(green.code, green.stderr).toBe(0);
        const baseline = await readArtifacts(directory);
        for (const name of [harnessTarget, interopFile]) {
          expect(
            JSON.parse(baseline.get(`evidence/${name}`) ?? "")
          ).toMatchObject({ status: "pass", exitCode: 0 });
        }
        const stdout = `MARK-${target}-${code}-STDOUT`;
        const stderr = `MARK-${target}-${code}-STDERR`;
        const control = {
          target,
          code,
          stderr,
          stdout: code === 0 ? malformedCapture(target, stdout) : stdout,
        };
        for (const allow of [false, true]) {
          const result = await refresh(directory, allow, control);
          expect(result.code, result.stderr).toBe(
            allow && target === "interop" ? 0 : 1
          );
          expect(result.stderr).toContain(
            `verification failure: runner exited ${code}`
          );
          expect(result.stderr).not.toContain(stdout);
          expect(result.stderr).not.toContain(stderr);
          const log = result.stderr.match(retainedLog)?.[1] ?? "";
          expect(
            log.startsWith(path.join(directory, ".cache/verification/run-"))
          ).toBe(true);
          const retained = await readFile(log, "utf8");
          expect(retained).toContain(control.stdout);
          expect(retained).toContain(stderr);
          const artifacts = await readArtifacts(directory);
          for (const [name, text] of artifacts) {
            expect(text, name).not.toContain(stdout);
            expect(text, name).not.toContain(stderr);
          }
          if (target === "harness") {
            expect(result.stderr).toContain(
              "cannot report a capture failure without a suite manifest"
            );
            expect(artifacts).toEqual(baseline);
            continue;
          }
          if (!allow) {
            expect(result.stderr).toContain(
              "one or more conformance targets failed"
            );
          }
          const evidence: { checkResults: ConformanceCheckResult[] } =
            JSON.parse(artifacts.get(`evidence/${interopFile}`) ?? "");
          expect(evidence).toMatchObject({
            exitCode: code,
            status: "fail",
            reportStatus: "unexpected_fail",
          });
          expect(evidence.checkResults.length).toBeGreaterThan(0);
          for (const check of evidence.checkResults) {
            expect(check.status).toBe("fail");
            expect(check.failure).toEqual({
              classification: "verification",
              replay: "bun tools/scripts/repl-host-interop-smoke.ts",
            });
          }
          expect(JSON.parse(artifacts.get(matrixFile) ?? "")).toMatchObject({
            interop: [
              {
                status: "fail",
                reportStatus: "unexpected_fail",
                checkSummary: { failedChecks: evidence.checkResults.length },
              },
            ],
          });
        }
      });
    });
  }
}

test("interop smoke gates host-only scenarios separately from the compatibility suite", async () => {
  await scratch(async (directory) => {
    await prepareRefresh(directory);
    const input = JSON.parse(
      await readFile(path.join(directory, "interop.json"), "utf8")
    );
    const hostOnly = ["extension", "orchestration"];
    const outputs: unknown[] = [];
    const run = (fail: boolean) =>
      runInteropMatrices(
        {
          DEFAULT_REPL_SCENARIOS: [
            ...input.scenarios.slice(0, -1),
            ...hostOnly,
          ],
          runReplScenarioMatrix: ({ scenarios }) => {
            const extra = scenarios.includes("extension");
            expect(scenarios).toEqual(extra ? hostOnly : input.scenarios);
            return Promise.resolve({
              scenarios,
              reports: extra ? [] : input.reports,
              summary: {
                allChecksPassed: !(extra && fail),
                failedScenarios: extra && fail ? ["extension"] : [],
              },
            });
          },
        },
        "http://localhost",
        (output) => {
          outputs.push(output);
        }
      );
    await run(false);
    expect(outputs).toMatchObject([
      input,
      { hostSmoke: { scenarios: hostOnly } },
    ]);
    const result = await refresh(directory, false, {
      target: "interop",
      code: 0,
      stdout: outputs.map((output) => JSON.stringify(output)).join("\n"),
      stderr: "",
    });
    expect(result.code, result.stderr).toBe(0);
    const evidence = JSON.parse(
      (await readArtifacts(directory)).get(`evidence/${interopFile}`) ?? ""
    );
    expect(
      evidence.telemetry.scenarios.map(
        (entry: { scenario: string }) => entry.scenario
      )
    ).toEqual(input.scenarios);
    await expect(run(true)).rejects.toThrow("failed for scenarios: extension");
  });
});

const marker = "UNDECLARED".padEnd(2048, "x");

for (const [carrier, code] of [
  ["oversized key", 0],
  ["oversized key", 1],
  ["extra scenario", 0],
  ["extra scenario", 1],
  ["missing scenario", 0],
  ["duplicate scenario", 0],
  ["unknown key", 0],
  ["duplicate key", 1],
  ["schema URL", 1],
] as const) {
  test(`capture boundary rejects interop ${carrier} on exit ${code}`, async () => {
    await scratch(async (directory) => {
      await prepareRefresh(directory);
      const input: {
        scenarios: string[];
        reports: {
          scenario: string;
          checks: Record<string, boolean>;
          telemetry: {
            attributes: object;
            observedKeys: string[];
            schemaUrl: string;
          };
        }[];
      } = JSON.parse(
        await readFile(path.join(directory, "interop.json"), "utf8")
      );
      const first = input.reports[0];
      first.checks.completed = code === 0;
      switch (carrier) {
        case "extra scenario":
          input.scenarios.push(marker);
          input.reports.push({ ...first, scenario: marker, checks: {} });
          break;
        case "missing scenario":
          input.scenarios.pop();
          input.reports.pop();
          break;
        case "duplicate scenario":
          input.scenarios.push(first.scenario);
          input.reports.push(first);
          break;
        case "schema URL":
          for (const { telemetry } of input.reports) {
            telemetry.schemaUrl = "https://example.com/unreviewed";
          }
          break;
        case "oversized key":
          first.telemetry.observedKeys.push(marker);
          break;
        case "unknown key":
          first.telemetry.observedKeys.push("tuvren.runtime.unreviewed");
          break;
        case "duplicate key":
          first.telemetry.observedKeys.push(...first.telemetry.observedKeys);
          break;
        default:
          throw new Error("unknown carrier");
      }
      const stdout = JSON.stringify(input);
      const stderr = "MARK-INTEROP-STDERR";
      const result = await refresh(directory, true, {
        target: "interop",
        code,
        stdout,
        stderr,
      });
      expect(result.code, result.stderr).toBe(0);
      const artifacts = await readArtifacts(directory);
      const stored = JSON.parse(artifacts.get(`evidence/${interopFile}`) ?? "");
      expect(stored.summary.failedChecks).toBe(9);
      expect(stored).not.toHaveProperty("telemetry");
      for (const check of stored.checkResults) {
        expect(check.failure.classification).toBe("verification");
      }
      for (const text of artifacts.values()) {
        expect(text.includes(marker)).toBe(false);
      }
      const retained = await readFile(
        result.stderr.match(retainedLog)?.[1] ?? "",
        "utf8"
      );
      expect(retained).toContain(stdout);
      expect(retained).toContain(stderr);
    });
  });
}

const attribution = ({
  adapterId,
  packetId,
  planId,
  planVersion,
}: Record<string, unknown>) => ({ adapterId, packetId, planId, planVersion });

test("historical Go row and plan match the reviewed revision", async () => {
  const checkId = "kernel-protocol-af.branch-set-head-rejects-lateral-lineage";
  expect(historicalGo).toMatchObject({
    revision: "625e95f973f9e03e1a6e89b14bb4e9a75ddfa05d",
    evidencePath:
      "reports/compatibility/evidence/certification-harness.kernel-go-certification.json",
    planPath: "spec/conformance/kernel/plans/kernel-protocol-extended.json",
    suiteId: "tuvren.kernel.protocol",
    suiteVersion: "0.1.0",
    adapterId: "go-kernel",
    checkResults: [{ checkId }],
    plan: {
      checks: [{ checkId }],
      packetId: "tuvren.kernel.legacy",
      planId: "tuvren.kernel.protocol.extended",
      planVersion: "0.3.0",
    },
  });
  const fixture = await readFile(
    path.join(import.meta.dirname, "fixtures/go-legacy-attribution.json"),
    "utf8"
  );
  // Raw checkResults and plan bytes vs. git show: verbatim row, reindented plan slice without the check's trailing comma.
  const slice = fixture.slice(
    fixture.indexOf('  "checkResults":'),
    fixture.lastIndexOf("\n}")
  );
  expect(createHash("sha256").update(slice).digest("hex")).toBe(
    "67defd43b1ec280a0921c36167e56ef5b0e3f370da0175ecac34792791dfd7dc"
  );
});

test(`Go selection at ${historicalGo.revision} resolves against the selected plan, not its suite`, async () => {
  await scratch(async (directory) => {
    const {
      adapterId,
      checkResults: [original],
      evidencePath,
      suiteId,
      suiteVersion,
    } = historicalGo;
    const file = path.join(directory, path.basename(historicalGo.planPath));
    await writeFile(file, JSON.stringify(historicalGo.plan));
    const plan = await loadConformancePlan(file);
    const [compiledCheck] = plan.checks;
    const { checkId } = compiledCheck.check;
    expect(original.checkId).toBe(checkId);
    const selection = new Map([
      [checkId, { adapterId, compiledCheck, plan, index: 0 }],
    ]);
    const verify = (details: object) => {
      const failures = new EvidenceViolations();
      checkStoredVerdicts(
        evidencePath,
        {
          ...runnerEvidence(),
          adapterId,
          suiteId,
          suiteVersion,
          checkResults: [{ ...original, details }],
        },
        selection,
        "harness",
        failures
      );
      return failures.messages;
    };
    const details = {
      ...original.details,
      packetId: "tuvren.kernel.legacy",
      planVersion: "0.3.0",
    };
    expect(verify(details)).toEqual([]);
    for (const [field, value] of Object.entries({
      packetId: suiteId,
      planVersion: suiteVersion,
    })) {
      expect(verify({ ...details, [field]: value })).toEqual([
        `${evidencePath} ${checkId} invalid attribution: details.${field}`,
      ]);
    }
  });
});

const decoder = "kernel.codec.decode.indefinite-length-text-string";
const conditional = "kernel.syscall.controls.before_commit";
const oversized = "x".repeat(257);
const nativeError = (check: StoredCheckCopy, step = "decode") => {
  const errors = check.details.adapterErrors as Record<
    string,
    Record<string, unknown>
  >;
  return errors[step];
};

interface CaptureCase {
  adapter?: string;
  checkId?: string;
  change?: (check: StoredCheckCopy) => void;
  reject?: boolean;
  integrity?: string;
  recordedFailure?: "normal" | "allowed";
  omissions?: number;
  projected?: (check: StoredCheckCopy) => void;
}

const decoderChange = (fields: object): CaptureCase => ({
  change(check) {
    Object.assign(nativeError(check), fields);
  },
});

const wrongConditional = (message?: string): CaptureCase => ({
  checkId: conditional,
  reject: true,
  change(check) {
    const branch = check.assertionResults.find(
      ({ when }) => when === "not_applied"
    );
    if (!branch) {
      throw new Error("missing conditional");
    }
    branch.message = message;
  },
});

const unsupportedCapture = (check: StoredCheckCopy) => {
  check.status = "unsupported";
  check.assertionResults = [
    ...check.assertionResults.slice(0, 2),
    {
      assertionId: `${conditional}.faultSupport`,
      status: "unsupported",
      message: "No fault available!",
    },
  ];
  check.details = {
    ...attribution(check.details),
    unsupported: {
      code: "kernel_fault_point_unsupported",
      message: "No fault available!",
    },
  };
};

const goProject = "kernel-go-certification";
const goAdapter = "go/kernel-conformance-adapter/adapter.json";
type GoState = "pass" | "unsupported";

const declareGoState = async (directory: string, state: GoState) => {
  const file = path.join(directory, CERTIFICATION_MANIFEST_PATH);
  const fleet = await readCertificationManifest(file);
  const entry = fleet.inventory.find(({ project }) => project === goProject);
  if (!entry) {
    throw new Error(`missing ${goProject}`);
  }
  entry.state = state;
  await writeFile(file, JSON.stringify(fleet));
};

const attributeSelectedChecks = async (
  adapterPath: string,
  rows: StoredCheckCopy[]
) => {
  const { checks } = await readLiveConformanceTopology(adapterPath);
  for (const row of rows) {
    const selected = checks.get(row.checkId);
    if (!selected) {
      throw new Error(`${adapterPath} did not select ${row.checkId}`);
    }
    if (selected !== "profile" && "compiledCheck" in selected) {
      row.details = {
        ...row.details,
        ...planAttribution(selected.adapterId, selected.plan),
      };
    }
  }
};

const selectGoFaultCheck = async (directory: string) => {
  const packet = await bunFile(
    path.join(root, "spec/kernel/authority-packet.json")
  ).json();
  const core = packet.conformancePlans.find(
    ({ planId }: { planId: string }) =>
      planId === "tuvren.kernel.protocol.core.syscall"
  );
  const plan = await bunFile(path.join(root, core.path)).json();
  const checks = plan.checks.filter(
    ({ checkId }: { checkId: string }) => checkId === conditional
  );
  expect(checks).toHaveLength(1);
  const planPath = path.join(directory, "fault-plan.json");
  const packetPath = path.join(directory, "fault-packet.json");
  await writeFile(
    planPath,
    JSON.stringify({ ...plan, fixtures: undefined, checks })
  );
  await writeFile(
    packetPath,
    JSON.stringify({
      ...packet,
      conformancePlans: [{ ...core, path: planPath }],
    })
  );
  const adapter = {
    ...(await readAdapterManifest(goAdapter)),
    authorityPackets: [packetPath],
    capabilities: [
      ...plan.applicability.capabilities,
      ...checks[0].capabilities,
    ],
  };
  await writeFile(path.join(directory, goAdapter), JSON.stringify(adapter));
  const source = await bunFile(
    path.join(root, reports, "evidence", harnessFile)
  ).json();
  const passing = source.checkResults.find(
    (row: StoredCheckCopy) => row.checkId === conditional
  );
  await attributeSelectedChecks(path.join(directory, goAdapter), [passing]);
  return async (status: GoState) => {
    const check = structuredClone(passing);
    if (status === "unsupported") {
      unsupportedCapture(check);
    }
    await writeFile(
      path.join(directory, `${goAdapter}.report`),
      JSON.stringify({
        adapterId: adapter.adapterId,
        boundary: adapter.boundary,
        capabilities: adapter.capabilities,
        implementationId: adapter.implementationId,
        language: adapter.language,
        suiteId: adapter.suiteId,
        suiteVersion: adapter.suiteVersion,
        checkResults: [check],
        nonApplicableCheckIds: [],
        status,
        summary: {
          ...createConformanceEvidenceSummary([check]),
          applicableChecks: 1,
          nonApplicableChecks: 0,
        },
      })
    );
  };
};

const installSupportBlock = async (directory: string, diagnostic: string) => {
  const replacement = diagnostic.match(supportBlock)?.[0] ?? "";
  expect(replacement, diagnostic).toContain("[go-kernel]");
  const readme = path.join(directory, "README.md");
  const original = await readFile(readme, "utf8");
  await writeFile(readme, original.replace(supportBlock, replacement));
  const repaired = await publication(directory, "check", "--check");
  expect(repaired.code, repaired.stderr).toBe(0);
};

for (const flag of ["", "--allow-failing-evidence"]) {
  const mode = flag || "normal";
  for (const [where, field, value] of [
    ["capture", "implementationId", "rust-kernel"],
    ["capture", "language", "rust"],
    ["capture", "project", "kernel-unlisted-certification"],
    ["stage", "project", "kernel-unlisted-certification"],
    ["stage", "adapterId", "rust-kernel"],
    ["stage", "language", "rust"],
  ] as const) {
    test(`generation identity: ${where} ${field} (${mode})`, async () => {
      await scratch(async (directory) => {
        const base = await preparePublication(directory);
        await declareGoState(directory, "unsupported");
        const report = path.join(directory, `${goAdapter}.report`);
        const input = await bunFile(report).json();
        if (where === "capture") {
          await writeFile(report, JSON.stringify({ ...input, [field]: value }));
        }
        const before = await inventory(base);
        const result = await publication(
          directory,
          `${where}:${field}:${value}`,
          flag
        );
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain(field);
        expect(result.stderr).toContain(value);
        expect(result.stderr).not.toContain("generation published");
        expect(await inventory(base)).toEqual(before);
        const logs = result.stderr.match(retainedGeneration)?.[1];
        const files = logs
          ? (await readdir(logs))
              .filter((name) => name.endsWith(".log"))
              .map((name) => path.join(logs, name))
          : [result.stderr.match(retainedLog)?.[1] ?? ""];
        expect(files).toHaveLength(
          where === "capture" ? 1 : CONFORMANCE_RUNNERS.length + 1
        );
        const streams = await Promise.all(
          files.map((file) => readFile(file, "utf8"))
        );
        expect(
          streams.some((text) =>
            text.includes(
              `--- stdout ---\n${JSON.stringify(where === "capture" ? { ...input, [field]: value } : input)}\n--- stderr ---\nMARK-CORPUS-STDERR`
            )
          )
        ).toBe(true);
      });
    });
  }
  for (const declared of ["pass", "unsupported"] as const) {
    const measured = declared === "pass" ? "unsupported" : "pass";
    describe(`kernel inventory: ${declared} to ${measured} (${mode})`, () => {
      let directory: string;
      beforeAll(async () => {
        directory = await scratchDirectory();
        await preparePublication(directory);
        const capture = await selectGoFaultCheck(directory);
        await declareGoState(directory, declared);
        await capture(declared);
        const initial = await publication(directory, "corpus", flag);
        expect(initial.code, initial.stderr).toBe(0);
        await installSupportBlock(directory, initial.stderr);
        await capture(measured);
      });
      afterAll(async () => {
        await rm(directory, { recursive: true, force: true });
      });
      test("publishes the measured status and identifies the declared state until repaired", async () => {
        const result = await publication(directory, "corpus", flag);
        expect(result.code, result.stderr).toBe(0);
        const matrix: CompatibilityMatrix = await bunFile(
          path.join(directory, reports, matrixFile)
        ).json();
        expect(
          matrix.implementations.find(
            (row) => row.implementationId === "go-kernel"
          )?.results
        ).toMatchObject([{ checkIds: [conditional], status: measured }]);
        const diagnostic = `${goProject}: expected ${declared} for go-kernel tuvren.kernel.protocol@0.1.0, found ${measured}`;
        expect(result.stderr).toContain("Compatibility generation published.");
        expect(result.stderr).toContain(diagnostic);
        expect(result.stderr).not.toContain("Could not compare the README.md");
        expect(result.stderr).toContain(
          "--check will fail until the implementation or the certification inventory changes"
        );
        const rejected = await publication(directory, "check", "--check");
        expect(rejected.code).toBe(1);
        expect(rejected.stderr).toContain(
          `compatibility evidence check failed:\n- ${diagnostic}`
        );
        expect(rejected.stderr).not.toContain(
          "README.md kernel support is stale"
        );
        await declareGoState(directory, measured);
        const stale = await publication(directory, "check", "--check");
        expect(stale.code).toBe(1);
        expect(stale.stderr).toContain("README.md kernel support is stale");
        await installSupportBlock(directory, stale.stderr);
      });
    });
  }

  describe(`kernel inventory: refuses a mismatched runner before promotion (${mode})`, () => {
    let directory: string;
    let base: string;
    beforeAll(async () => {
      directory = await scratchDirectory();
      base = await preparePublication(directory, "corpus");
      for (const { adapterManifestPath, project } of CONFORMANCE_RUNNERS) {
        const file = path.join(
          base,
          "evidence",
          `certification-harness.${project}.json`
        );
        const evidence = await bunFile(file).json();
        await attributeSelectedChecks(
          path.join(directory, adapterManifestPath),
          evidence.checkResults
        );
        await writeFile(file, JSON.stringify(evidence));
      }
      await writeCorpusCaptures(directory, base);
      const initial = await publication(directory, "check", "--check");
      expect(initial.code, initial.stderr).toBe(0);
    });
    afterAll(async () => {
      await rm(directory, { recursive: true, force: true });
    });
    test("preserves the generation and retains runner output on identity mismatch", async () => {
      const before = await inventory(base);
      const adapter = await readAdapterManifest(goAdapter);
      adapter.implementationId = "other-kernel";
      await writeFile(path.join(directory, goAdapter), JSON.stringify(adapter));
      const result = await publication(directory, "corpus", flag);
      expect(result.code, result.stderr).toBe(1);
      const diagnostic = `${goProject}: ${goAdapter} declares other-kernel (go), but the report runner declares go-kernel (go)`;
      expect(result.stderr).toContain(
        `compatibility evidence check failed:\n- ${diagnostic}`
      );
      expect(await inventory(base)).toEqual(before);
      const logs = result.stderr.match(retainedGeneration)?.[1] ?? "";
      const retained = await Promise.all(
        (await readdir(logs))
          .filter((file) => file.endsWith(".log"))
          .map((file) => readFile(path.join(logs, file), "utf8"))
      );
      expect(retained).toHaveLength(CONFORMANCE_RUNNERS.length + 1);
      const stdout = await readFile(
        path.join(directory, `${goAdapter}.report`),
        "utf8"
      );
      expect(retained).toContain(
        `${goProject}\n--- stdout ---\n${stdout}\n--- stderr ---\nMARK-CORPUS-STDERR`
      );
      const rejected = await publication(directory, "check", "--check");
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain(diagnostic);
    });
  });
}

const leafClasses = {
  bound: [
    "matrix.generatedAtMs",
    "matrix.sourceRevision",
    ...[
      "backend",
      "implementationId",
      "profile",
      "status",
      "undetectedClaims",
      "undetectedClaims[].claimId",
      "undetectedClaims[].reason",
      ...[
        "adapterManifest",
        "packet",
        "plans",
        "catalogs",
        "fixtures",
        "profiles",
        "controls",
        "verifierAuthority",
      ].map((field) => `digests.${field}`),
    ].map((field) => `matrix.certificates[].${field}`),
    ...["boundary", "suiteId", "suiteVersion"].map(
      (field) => `matrix.suites[].${field}`
    ),
    ...["implementationId", "language", "version"].map(
      (field) => `matrix.implementations[].${field}`
    ),
    "matrix.implementations[].results[].declaredCapabilities",
    "matrix.implementations[].results[].declaredCapabilities[]",
    "matrix.implementations[].results[].checkIds",
    "matrix.interop[].pairId",
    ...["matrix.implementations[].results[]", "matrix.interop[]"].flatMap(
      (prefix) =>
        [
          "suiteId",
          "suiteVersion",
          "checkIds[]",
          "evidencePath",
          "reportLabel",
        ].map((field) => `${prefix}.${field}`)
    ),
    ...["harness", "interop"].flatMap((prefix) =>
      [
        "boundary",
        "command[]",
        "project",
        "reportLabel",
        "suiteId",
        "suiteVersion",
        "checkResults[].checkId",
        "checkResults[].assertionResults[].assertionId",
        "checkResults[].assertionResults[].status",
      ].map((field) => `${prefix}.${field}`)
    ),
    ...[
      "adapterId",
      "capabilities",
      "capabilities[]",
      "checkResults",
      "implementationId",
      "nonApplicableCheckIds",
      "nonApplicableCheckIds[]",
      "checkResults[].assertionResults[].when",
      "checkResults[].failure.classification",
      "checkResults[].failure.replay",
    ].map((field) => `harness.${field}`),
    ...[
      "adapterId",
      "packetId",
      "planId",
      "planVersion",
      "traceStepIds[]",
      "unsupported.code",
      "adapterErrors.*.code",
      "fault.armed[].epoch",
      "fault.armed[].process",
      "fault.armed[].outcomeCode",
      "fault.armed[].point",
      "fault.armed[].occurrence",
      "fault.armed[].mode",
      "fault.armed[].selector.operation",
      "fault.armed[].selector.branchId",
      "processes[].name",
    ].map((field) => `harness.checkResults[].details.${field}`),
    ...[
      "pairId",
      "telemetry.schemaUrl",
      "telemetry.scenarios[].scenario",
      "checkResults[].details.scenario[]",
      "checkResults[].details.telemetry[].scenario",
      "checkResults[].details.telemetry[].schemaUrl",
    ].map((field) => `interop.${field}`),
  ],
  derived: [
    ...[
      "matrix.implementations[].results[]",
      "matrix.interop[]",
      "harness",
      "interop",
    ].flatMap((prefix) => {
      const counts = prefix.startsWith("matrix") ? "checkSummary" : "summary";
      return [
        "status",
        "reportStatus",
        ...[
          "failedChecks",
          "passedChecks",
          "totalChecks",
          ...(prefix.includes("interop")
            ? []
            : ["applicableChecks", "nonApplicableChecks", "unsupportedChecks"]),
        ].map((field) => `${counts}.${field}`),
      ].map((field) => `${prefix}.${field}`);
    }),
    ...["harness", "interop"].flatMap((prefix) =>
      ["exitCode", "checkResults[].status"].map((field) => `${prefix}.${field}`)
    ),
    "harness.checkResults[].assertionResults[].message",
    ...[
      "fault.activations[]",
      "fault.armed[].token",
      "fault.receipts",
      "fault.receipts[].token",
      "fault.receipts[].phase",
      "fault.receipts[].processEpoch",
      "fault.receipts[].process",
      "adapterErrors.faultedCheckpoint.details.point",
      "adapterErrors.faultedCheckpoint.details.token",
      "processes[].exit.code",
      "processes[].exit.signal",
      ...["process", "processes[]"].flatMap((prefix) =>
        ["epoch", "executableDigest", "signal", "exit.code", "exit.signal"].map(
          (field) => `${prefix}.epochs[].${field}`
        )
      ),
    ].map((field) => `harness.checkResults[].details.${field}`),
    ...[
      "telemetry.observedKeys[]",
      "telemetry.scenarios[].observedKeys[]",
      "checkResults[].details.missingScenarioIds",
      "checkResults[].details.telemetry[].observedKeys[]",
    ].map((field) => `interop.${field}`),
  ],
  recordedOnFailure: [
    "harness.checkResults[].assertionResults[].status",
    "harness.exitCode",
  ],
  free: {
    "harness.checkResults[].details.adapterErrors.*.message":
      "Native error wording is not specified by the operation catalog.",
    "harness.checkResults[].details.adapterErrors.decode.details.canonicalHex":
      "Decoder diagnostic, not a selected assertion operand.",
    "harness.checkResults[].details.adapterErrors.decode.details.receivedHex":
      "No contract requires a decoder to echo bytes in its diagnostics.",
    "harness.checkResults[].details.adapterErrors.decode.details.decodedType":
      "Implementation-specific decoder type name.",
    "harness.checkResults[].details.adapterErrors.decode.details.value":
      "Implementation-specific rendering of an invalid value.",
    "harness.checkResults[].details.adapterErrors.decode.details.cause":
      "Native decoder explanation.",
    "harness.checkResults[].details.adapterErrors.reject.details.path":
      "Native rejection context, not a required observation.",
    "harness.checkResults[].details.unsupported.message":
      "Native explanation of a catalogued unsupported operation.",
    "harness.checkResults[].assertionResults[unsupported].message":
      "Native fault-support explanation, not a conditional marker.",
  },
};

const sweepFields = new Map([
  ...leafClasses.bound.map((field) => [field, "bound"] as const),
  ...leafClasses.derived.map((field) => [field, "derived"] as const),
  ...Object.keys(leafClasses.free).map((field) => [field, "free"] as const),
]);

interface Leaf {
  field: string;
  value: unknown;
  path: string[];
}
const leaves = (value: unknown, field: string, path: string[] = []): Leaf[] => {
  if (
    value === null ||
    typeof value !== "object" ||
    !Object.keys(value).length
  ) {
    return [
      {
        field: field.replace(nativeErrorField, "adapterErrors.*.$1"),
        value,
        path,
      },
    ];
  }
  return Object.entries(value).flatMap(([key, child]) => {
    const parent =
      key === "message" && "status" in value && value.status === "unsupported"
        ? `${field.slice(0, -2)}[unsupported]`
        : field;
    return leaves(
      child,
      Array.isArray(value) ? `${field}[]` : `${parent}.${key}`,
      [...path, key]
    );
  });
};
const remove = Symbol("delete leaf");
const perturb = (
  source: unknown,
  [key, ...rest]: string[],
  replacement: unknown
): unknown => {
  const copy = Array.isArray(source) ? [...source] : { ...(source as object) };
  if (!rest.length && replacement === remove) {
    if (Array.isArray(copy)) {
      copy.splice(Number(key), 1);
    } else {
      Reflect.deleteProperty(copy, key);
    }
  } else {
    Reflect.set(
      copy,
      key,
      rest.length
        ? perturb(Reflect.get(copy, key), rest, replacement)
        : replacement
    );
  }
  return copy;
};

const digestValue = /^[0-9a-f]{64}$/u;
const validationFailure =
  /compatibility matrix|certificate|undetected|check ids/u;
const nativeErrorField = /adapterErrors\.\w+\.(code|message)$/u;

const alternatives = (
  { value, field }: Leaf,
  pool: Map<string, Set<string>>
) => {
  if (typeof value === "number") {
    return [remove, value + 1];
  }
  if (typeof value === "boolean") {
    return [remove, !value];
  }
  if (Array.isArray(value)) {
    return [remove, ["unlisted"]];
  }
  if (typeof value !== "string") {
    return [remove, "not-null"];
  }
  const changed = digestValue.test(value)
    ? `${value[0] === "0" ? "1" : "0"}${value.slice(1)}`
    : `${value}x`;
  const sibling = [...(pool.get(field) ?? [])].find(
    (candidate) => candidate !== value
  );
  return [remove, changed, ...(sibling ? [sibling] : [])];
};

const sweepCorpus = async () => {
  const matrix: CompatibilityMatrix = await bunFile(
    path.join(reports, matrixFile)
  ).json();
  const evidence = new Map<string, Record<string, unknown>>();
  for (const file of await readdir(path.join(reports, "evidence"))) {
    const name = `${reports}/evidence/${file}`;
    evidence.set(name, await bunFile(name).json());
  }
  return { matrix, evidence };
};

const withOutcomes = (source: Awaited<ReturnType<typeof sweepCorpus>>) => {
  const file = `${reports}/evidence/${harnessFile}`;
  const matrix = structuredClone(source.matrix);
  const evidence = new Map(source.evidence);
  const input = structuredClone(evidence.get(file));
  const result = matrix.implementations
    .flatMap((row) => row.results)
    .find((row) => row.evidencePath === file);
  if (!(input && result)) {
    throw new Error(file);
  }
  const rows = input.checkResults as StoredCheckCopy[];
  const unsupported = rows.find((row) => row.checkId === conditional);
  const failed = rows.find((row) => row.checkId === decoder);
  if (!(unsupported && failed)) {
    throw new Error("missing selected rows");
  }
  unsupportedCapture(unsupported);
  failed.assertionResults[0].status = "fail";
  failed.status = "fail";
  failed.details = attribution(failed.details);
  Object.assign(failed, {
    failure: {
      classification: "implementation",
      replay: `bun tools/conformance/harness/run.ts --adapter ${kernelAdapter} --concurrency 4 --check ${decoder}`,
    },
  });
  result.status = "fail";
  result.reportStatus = "unexpected_fail";
  result.checkSummary.passedChecks -= 2;
  result.checkSummary.failedChecks = 1;
  result.checkSummary.unsupportedChecks = 1;
  Object.assign(input, {
    status: result.status,
    reportStatus: result.reportStatus,
    summary: result.checkSummary,
  });
  evidence.set(file, input);
  return { matrix, evidence };
};

// The sweep changes one immutable branch at a time. Reuse only validations whose inputs are unchanged.
const cacheSweepInputs = async () => {
  const provenance =
    await import("../../conformance/certification/provenance.ts");
  const certificates =
    await import("../../conformance/certification/compatibility-certificates.ts");
  const stored = await import("./compatibility-evidence.ts");
  const compute = provenance.computeSourceCertificateDigests;
  const digests = new Map<string, ReturnType<typeof compute>>();
  const digest = spyOn(
    provenance,
    "computeSourceCertificateDigests"
  ).mockImplementation((adapter, file) => {
    const value = digests.get(file) ?? compute(adapter, file);
    digests.set(file, value);
    return value;
  });
  const validate = certificates.assertCompatibilityCertificates;
  const checked = new WeakSet<object>();
  const cert = spyOn(
    certificates,
    "assertCompatibilityCertificates"
  ).mockImplementation(async (rows) => {
    if (!checked.has(rows)) {
      await validate(rows);
      checked.add(rows);
    }
  });
  const check = stored.checkStoredVerdicts;
  const clean = new WeakSet<object>();
  const verdict = spyOn(stored, "checkStoredVerdicts").mockImplementation(
    (file, evidence, checks, format, failures, replay) => {
      if (clean.has(evidence)) {
        return;
      }
      const before = failures.entries.length;
      check(file, evidence, checks, format, failures, replay);
      if (failures.entries.length === before) {
        clean.add(evidence);
      }
    }
  );
  return () => {
    verdict.mockRestore();
    cert.mockRestore();
    digest.mockRestore();
  };
};

describe("stored generation sweep", () => {
  const authority = generationAuthority();
  let source: Awaited<ReturnType<typeof sweepCorpus>>;
  let restore: () => void;
  const probe = async (
    changed: Parameters<typeof checkCompatibilityEvidence>[0],
    baseline: EvidenceViolations,
    leaf: Leaf
  ) => {
    const free = sweepFields.get(leaf.field) === "free";
    try {
      const { violations } = await checkCompatibilityEvidence(
        changed,
        authority
      );
      if (free) {
        return (
          JSON.stringify(violations.entries) ===
          JSON.stringify(baseline.entries)
        );
      }
      if (violations.entries.some((entry) => entry.kind === "integrity")) {
        return true;
      }
      return (
        leafClasses.recordedOnFailure.includes(leaf.field) &&
        violations.entries.some(
          (entry) =>
            entry.kind === "recordedOutcome" &&
            entry.reason === "failure" &&
            !baseline.messages.includes(entry.message)
        )
      );
    } catch (error) {
      if (!(error instanceof Error && validationFailure.test(error.message))) {
        throw error;
      }
      return !free;
    }
  };
  beforeAll(async () => {
    source = await sweepCorpus();
    restore = await cacheSweepInputs();
    const baseline = await checkCompatibilityEvidence(source, authority);
    expect(baseline.violations.messages).toEqual([]);
  });
  afterAll(() => restore?.());
  test("every field in the corpus and the constructed outcomes has exactly one class", () => {
    const fields = new Set<string>();
    const collect = (input: unknown, format: string) => {
      for (const leaf of leaves(input, format)) {
        fields.add(leaf.field);
      }
    };
    const synthetic = withOutcomes(source);
    collect(source.matrix, "matrix");
    collect(synthetic.matrix, "matrix");
    for (const input of synthetic.evidence.values()) {
      collect(input, "pairId" in input ? "interop" : "harness");
    }
    collect(
      source.evidence.get(`${reports}/evidence/${harnessFile}`),
      "harness"
    );
    expect([...fields].toSorted()).toEqual(
      [
        ...leafClasses.bound,
        ...leafClasses.derived,
        ...Object.keys(leafClasses.free),
      ].toSorted()
    );
    console.log(
      "leaf classes",
      leafClasses.bound.length,
      leafClasses.derived.length,
      Object.keys(leafClasses.free).length
    );
  });
  test("agreeing copies cannot forge the coverage classification", async () => {
    const matrix = structuredClone(source.matrix);
    const result = matrix.implementations[0].results[0];
    const evidence = new Map(source.evidence);
    result.reportStatus =
      result.reportStatus === "full_pass"
        ? "capability_subset_pass"
        : "full_pass";
    evidence.set(result.evidencePath, {
      ...evidence.get(result.evidencePath),
      reportStatus: result.reportStatus,
    });
    const { violations } = await checkCompatibilityEvidence(
      { matrix, evidence },
      authority
    );
    expect(violations.entries).toMatchObject([
      { kind: "integrity", message: expect.stringContaining("reportStatus") },
    ]);
  });
  const sampleFile = async (file: string) => {
    const synthetic = file === "constructed outcomes";
    const generation = synthetic ? withOutcomes(source) : source;
    const name = `${reports}/evidence/${synthetic ? harnessFile : file}`;
    const isMatrix = file === matrixFile;
    const input = isMatrix ? generation.matrix : generation.evidence.get(name);
    const format = file === interopFile ? "interop" : "harness";
    const all = leaves(input, isMatrix ? "matrix" : format);
    const pool = new Map<string, Set<string>>();
    const sample = new Set<string>();
    const shapes = new Set<string>();
    const rows = generation.evidence.get(name)?.checkResults as
      | StoredCheckCopy[]
      | undefined;
    for (const leaf of all) {
      if (!sweepFields.has(leaf.field)) {
        throw new Error(`unclassified ${leaf.field}`);
      }
      if (typeof leaf.value === "string") {
        const values = pool.get(leaf.field) ?? new Set<string>();
        values.add(leaf.value);
        pool.set(leaf.field, values);
      }
      const [key, index] = leaf.path;
      if (key === "checkResults" && index !== undefined && rows) {
        const row = rows[Number(index)];
        const shape = `${row.status}:${leaf.field}`;
        if (!shapes.has(shape)) {
          sample.add(index);
        }
        shapes.add(shape);
      }
    }
    const selected = all.filter(
      ({ path: [key, index] }) =>
        key !== "checkResults" ||
        index === undefined ||
        (sample.has(index) &&
          (!synthetic || rows?.[Number(index)].status !== "pass"))
    );
    const baseline = (await checkCompatibilityEvidence(generation, authority))
      .violations;
    expect(
      baseline.entries.filter((entry) => entry.kind === "integrity")
    ).toEqual([]);
    const change = (leaf: Leaf, replacement: unknown) => {
      const copy = perturb(input, leaf.path, replacement);
      return isMatrix
        ? { ...generation, matrix: copy }
        : {
            ...generation,
            evidence: new Map<string, unknown>(generation.evidence).set(
              name,
              copy
            ),
          };
    };
    return { selected, pool, change, baseline };
  };
  for (const [file, batches] of [
    [matrixFile, 6],
    ["certification-harness.kernel-typescript-postgres-certification.json", 4],
    ["certification-harness.framework-typescript-certification.json", 1],
    [harnessTarget, 2],
    [interopFile, 1],
    ["constructed outcomes", 2],
  ] as const) {
    describe(file, () => {
      let sample: Awaited<ReturnType<typeof sampleFile>>;
      let probes = 0;
      beforeAll(async () => {
        sample = await sampleFile(file);
      });
      afterAll(() => console.log(file, sample.selected.length, probes));
      for (let batch = 0; batch < batches; batch++) {
        test(`all leaf mutations ${batch + 1}/${batches}`, async () => {
          const missed: string[] = [];
          for (let i = batch; i < sample.selected.length; i += batches) {
            const leaf = sample.selected[i];
            for (const replacement of alternatives(leaf, sample.pool)) {
              probes++;
              if (
                !(await probe(
                  sample.change(leaf, replacement),
                  sample.baseline,
                  leaf
                ))
              ) {
                missed.push(`${leaf.path.join(".")} => ${String(replacement)}`);
              }
            }
          }
          expect(missed).toEqual([]);
        });
      }
    });
  }
});

const missingWhen: CaptureCase = {
  checkId: conditional,
  integrity: `${conditional}.consumed.1.resultField requires a when marker`,
  change(check) {
    expect(check.assertionResults[0].when).toBe("not_applied");
    check.assertionResults[0].when = undefined;
  },
};

const unsupportedOverflow: CaptureCase = {
  checkId: conditional,
  change(check) {
    unsupportedCapture(check);
    check.details = {
      ...check.details,
      "[omitted]": "literal",
      note: oversized,
      more: Array.from({ length: 251 }, () => 1),
    };
  },
  omissions: 2,
  projected(check) {
    check.details.note = "[omitted]";
    check.details.unsupported = {
      code: "kernel_fault_point_unsupported",
      "[omitted]": true,
    };
  },
};

const captureCases: Record<string, CaptureCase> = {
  "reprojects every tracked harness file byte for byte": {},
  "missing when marker": missingWhen,
  "recorded failure in normal refresh": {
    checkId: conditional,
    recordedFailure: "normal",
  },
  "recorded failure in permitted refresh": {
    checkId: conditional,
    recordedFailure: "allowed",
  },
  "recorded failure beside a malformed passing row": {
    ...missingWhen,
    recordedFailure: "allowed",
  },
  "missing decoder assertion": {
    integrity: `missing assertion ${decoder}.requiredEvidence.result.trace.decode.outcome.kind`,
    change(check) {
      check.assertionResults.pop();
    },
  },
  "passing setup assertion": {
    integrity: `unexpected assertion ${decoder}.setup`,
    change(check) {
      check.assertionResults.push(
        createAssertionResult(`${decoder}.setup`, true, "MARK-SETUP")
      );
    },
  },
  "missing unsupported prefix": {
    checkId: conditional,
    integrity: "does not match a catalogued unsupported fault point",
    change(check) {
      unsupportedCapture(check);
      check.assertionResults.shift();
    },
  },
  "root overflow preserves identities": {
    change(check) {
      check.details = {
        ...attribution(check.details),
        ...Object.fromEntries(
          Array.from({ length: 256 }, (_, i) => [`key-${i}`, i])
        ),
      };
    },
    omissions: 1,
    projected(check) {
      check.details = { ...attribution(check.details), "[omitted]": true };
    },
  },
  "unsupported subtree overflow with literal placeholder and identities":
    unsupportedOverflow,
  "unsupported without attribution": {
    checkId: conditional,
    reject: true,
    change(check) {
      unsupportedCapture(check);
      check.details = { unsupported: check.details.unsupported };
    },
  },
  "alternate cause": decoderChange({
    details: { cause: "Indefinite text is not supported" },
  }),
  "decoder fallback": decoderChange({
    details: { cause: "unknown CBOR decode failure" },
  }),
  "decoded type": decoderChange({
    details: { decodedType: "[object Tagged_Value]" },
  }),
  "nested cause": decoderChange({
    cause: { code: "decoder", message: "Invalid CBOR data" },
  }),
  "Rust duplicate path": {
    adapter: "rust",
    checkId:
      "kernel.syscall.kernel-protocol-af.schema-register-rejects-duplicate-path",
    change(check) {
      nativeError(check, "reject").details = {
        "duplicate path": ["/root/a", ""],
      };
    },
  },
  "SQLite lease owner": {
    adapter: "typescript-sqlite",
    checkId: "kernel.syscall.run-liveness.lease_renewal",
    change(check) {
      nativeError(check, "wrongOwner").details = {
        text: "wrong owner:\nexpected worker #2",
      };
    },
  },
  "Go lineage": {
    adapter: "go",
    checkId: "kernel.lineage.cross_thread_rejection",
    change(check) {
      check.details.context = { "": "拒否 → different thread" };
    },
  },
  "oversized detail key": {
    change(check) {
      nativeError(check).details = { [oversized]: true };
    },
    omissions: 1,
    projected(check) {
      nativeError(check).details = { "[omitted]": true };
    },
  },
  "oversized native message": {
    change(check) {
      nativeError(check).message = oversized;
    },
    omissions: 1,
    projected(check) {
      nativeError(check).message = "[omitted]";
    },
  },
  "detail tree over budget": {
    change(check) {
      check.details.diagnostics = Array.from({ length: 512 }, () => ({
        name: "primary",
      }));
    },
    omissions: 1,
    projected(check) {
      check.details.diagnostics = "[omitted]";
    },
  },
  "multiple oversized diagnostics alongside a literal placeholder": {
    ...decoderChange({ details: { [oversized]: oversized, "[omitted]": 1 } }),
    omissions: 2,
    projected(check) {
      nativeError(check).details = {
        "[omitted:2]": "[omitted]",
        "[omitted]": 1,
      };
    },
  },
  "unsupported native diagnostics": {
    checkId: conditional,
    change: unsupportedCapture,
  },
  "unsupported over budget": {
    checkId: conditional,
    change(check) {
      unsupportedCapture(check);
      check.details.diagnostics = Array.from({ length: 512 }, () => 1);
    },
    omissions: 1,
    projected(check) {
      check.details.diagnostics = "[omitted]";
    },
  },
  "uncatalogued unsupported code": {
    checkId: conditional,
    reject: true,
    change(check) {
      unsupportedCapture(check);
      check.details.unsupported = { code: "unlisted" };
    },
  },
  "wrong conditional message": wrongConditional("incorrect"),
  "oversized conditional message": wrongConditional(marker),
  "missing conditional message": wrongConditional(),
  "wrong detail adapter": {
    reject: true,
    change(check) {
      check.details.adapterId = "unlisted";
    },
  },
  "wrong detail plan": {
    reject: true,
    change(check) {
      check.details.planId = "unlisted";
    },
  },
  "oversized native step key": {
    reject: true,
    change(check) {
      check.details.adapterErrors = { [marker]: nativeError(check) };
    },
  },
  "oversized trace step": {
    reject: true,
    change(check) {
      check.details.traceStepIds = [marker];
    },
  },
  "unknown trace step": {
    reject: true,
    change(check) {
      check.details.traceStepIds = ["unlisted"];
    },
  },
  "uncatalogued native code": {
    reject: true,
    change(check) {
      nativeError(check).code = "unlisted";
    },
  },
};

const refreshCorpus = async (directory: string, scenario: CaptureCase) => {
  const base = await preparePublication(directory, "corpus");
  const original = await writeCorpusCaptures(directory, base);
  const before = await inventory(base);
  const project = `kernel-${scenario.adapter ?? "typescript"}-certification`;
  const runner = CONFORMANCE_RUNNERS.find((lane) => lane.project === project);
  if (!runner) {
    throw new Error(`missing ${project}`);
  }
  const report = path.join(directory, `${runner.adapterManifestPath}.report`);
  const input = JSON.parse(await readFile(report, "utf8"));
  const checkId = scenario.checkId ?? decoder;
  const selected = (evidence: { checkResults: StoredCheckCopy[] }) => {
    const check = evidence.checkResults.find(
      (entry) => entry.checkId === checkId
    );
    if (!check) {
      throw new Error(`missing ${checkId}`);
    }
    return check;
  };
  const check = selected(input);
  scenario.change?.(check);
  if (check.status === "unsupported") {
    input.summary.passedChecks -= 1;
    input.summary.unsupportedChecks = 1;
  }
  if (scenario.recordedFailure) {
    const failure = input.checkResults.find(
      (row: StoredCheckCopy) => row.checkId === decoder
    );
    failure.assertionResults[0].status = "fail";
    failure.status = "fail";
    failure.failure = {
      classification: "implementation",
      replay: "bun sample.ts",
    };
    input.summary.passedChecks -= 1;
    input.summary.failedChecks = 1;
    input.status = "fail";
  }
  await writeSupportReadme(
    directory,
    "corpus",
    check.status === "unsupported" ? project : undefined
  );
  const stdout = JSON.stringify(input);
  await writeFile(report, stdout);
  const result = await publication(
    directory,
    "corpus",
    scenario.recordedFailure === "allowed" ? "--allow-failing-evidence" : ""
  );
  return {
    base,
    before,
    original,
    check,
    checkId,
    project,
    result,
    selected,
    stdout,
  };
};

for (const [name, scenario] of Object.entries(captureCases)) {
  describe(`capture boundary corpus: ${name}`, () => {
    let directory: string;
    let capture: Awaited<ReturnType<typeof refreshCorpus>>;
    beforeAll(async () => {
      directory = await scratchDirectory();
      capture = await refreshCorpus(directory, scenario);
    });
    afterAll(async () => {
      await rm(directory, { recursive: true, force: true });
    });
    test("publishes nothing or passes the generation check except for recorded outcomes", async () => {
      const {
        base,
        before,
        original,
        check,
        checkId,
        project,
        result,
        selected,
        stdout,
      } = capture;
      const rejected = scenario.reject || scenario.integrity;
      expect(result.code, result.stderr).toBe(
        rejected || scenario.recordedFailure === "normal" ? 1 : 0
      );
      if (scenario.integrity) {
        expect(result.stderr).toContain(
          `${reports}/evidence/${harnessFile} ${checkId} ${scenario.integrity}`
        );
        const logs = result.stderr.match(retainedGeneration)?.[1] ?? "";
        expect(
          logs.startsWith(path.join(directory, ".cache/verification/run-"))
        ).toBe(true);
        const retained = await Promise.all(
          (await readdir(logs))
            .filter((file) => file.endsWith(".log"))
            .map((file) => readFile(path.join(logs, file), "utf8"))
        );
        expect(retained).toHaveLength(
          CONFORMANCE_RUNNERS.length + (scenario.recordedFailure ? 0 : 1)
        );
        if (!scenario.recordedFailure) {
          expect(retained).toContain(
            `${project}\n--- stdout ---\n${stdout}\n--- stderr ---\nMARK-CORPUS-STDERR`
          );
        }
        expect(retained).toContain(
          `host-repl:interop-smoke\n--- stdout ---\n${await readFile(path.join(directory, "interop.json"), "utf8")}\n--- stderr ---\nMARK-CORPUS-STDERR`
        );
      }
      if (scenario.reject || scenario.omissions || scenario.recordedFailure) {
        const log = result.stderr.match(retainedLog)?.[1] ?? "";
        expect(
          log.startsWith(path.join(directory, ".cache/verification/run-"))
        ).toBe(true);
        const retained = await readFile(log, "utf8");
        expect(retained).toContain(stdout);
        expect(retained).toContain("MARK-CORPUS-STDERR");
      } else {
        expect(result.stderr).not.toMatch(retainedLog);
      }
      if (scenario.reject) {
        expect(result.stderr).toContain(
          "cannot report a capture failure without a suite manifest"
        );
      }
      if (rejected) {
        expect(await inventory(base)).toEqual(before);
        return;
      }
      if (scenario.omissions) {
        expect(result.stderr).toContain(
          `${checkId}: omitted ${scenario.omissions} diagnostic`
        );
      }
      const artifacts = await readArtifacts(directory);
      const stored = JSON.parse(
        artifacts.get(`evidence/certification-harness.${project}.json`) ?? ""
      );
      if (scenario.recordedFailure) {
        expect(result.stderr).not.toContain("kernel support");
        expect(stored.status).toBe("fail");
        expect(stored.summary.failedChecks).toBe(1);
        expect(
          stored.checkResults.find(
            (row: StoredCheckCopy) => row.checkId === decoder
          ).status
        ).toBe("fail");
      }
      if (!(scenario.change || scenario.recordedFailure)) {
        const after = await generationBytes(base);
        for (const runner of CONFORMANCE_RUNNERS) {
          const file = `evidence/certification-harness.${runner.project}.json`;
          expect(
            after.get(file)?.equals(original.get(file) ?? new Uint8Array()),
            file
          ).toBe(true);
        }
      }
      scenario.projected?.(check);
      expect(selected(stored)).toEqual(check);
    });
  });
}

const sampleCheck = runnerEvidence().checkResults[0];
const withDetails = (details: Record<string, unknown>) => ({
  checkResults: [
    { ...sampleCheck, details: { ...sampleIdentity, ...details } },
  ],
});
const bareFailure = {
  checkResults: [
    createCheckResult(
      "sample.check",
      [
        createAssertionResult(
          "sample.check.1.resultField",
          false,
          "raw failure"
        ),
      ],
      sampleIdentity
    ),
  ],
  status: "fail",
  summary: { ...runnerEvidence().summary, failedChecks: 1, passedChecks: 0 },
};
for (const [carrier, change] of Object.entries({
  "bare failure": bareFailure,
  "wrong packet": withDetails({ packetId: "tuvren.sample" }),
  "wrong version": withDetails({ planVersion: "0.0.1" }),
  "missing adapter": withDetails({ adapterId: undefined }),
  "missing plan": withDetails({ planId: undefined }),
  "missing packet": withDetails({ packetId: undefined }),
  "missing version": withDetails({ planVersion: undefined }),
  adapterId: { adapterId: marker },
  boundary: { boundary: marker },
  suiteId: { suiteId: marker },
  suiteVersion: { suiteVersion: marker },
  capabilities: { capabilities: [marker] },
  nonApplicableCheckIds: {
    nonApplicableCheckIds: [marker],
    summary: {
      ...runnerEvidence().summary,
      nonApplicableChecks: 1,
      totalChecks: 2,
    },
  },
  checkId: { checkResults: [{ ...sampleCheck, checkId: marker }] },
  assertionId: {
    checkResults: [
      createCheckResult(
        "sample.check",
        [createAssertionResult(marker, true)],
        sampleIdentity
      ),
    ],
  },
  "when message": {
    checkResults: [
      createCheckResult(
        "sample.check",
        [
          {
            ...createAssertionResult(
              "sample.check.1.resultField",
              true,
              "unreviewed message"
            ),
            when: "not_applied",
          },
        ],
        sampleIdentity
      ),
    ],
  },
  "unknown assertion suffix": {
    checkResults: [
      createCheckResult(
        "sample.check",
        [createAssertionResult("sample.check.unlisted", true)],
        sampleIdentity
      ),
    ],
  },
  "uncatalogued message": withDetails({
    adapterErrors: { step: { code: "unknown", message: "unreviewed message" } },
  }),
})) {
  test(`capture boundary rejects harness ${carrier}`, async () => {
    await scratch(async (directory) => {
      const base = await preparePublication(directory);
      const before = await generationBytes(base);
      const stdout = JSON.stringify({ ...runnerEvidence(), ...change });
      const stderr = "MARK-HARNESS-STDERR";
      const result = await refresh(directory, true, {
        target: "harness",
        code: change === bareFailure ? 1 : 0,
        stdout,
        stderr,
      });
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        "cannot report a capture failure without a suite manifest"
      );
      expect(await generationBytes(base)).toEqual(before);
      const retained = await readFile(
        result.stderr.match(retainedLog)?.[1] ?? "",
        "utf8"
      );
      expect(retained).toContain(stdout);
      expect(retained).toContain(stderr);
    });
  });
}

for (const failing of [true, false]) {
  test(`compatibility refresh with complete ${failing ? "failing" : "green"} interop report and exit 1`, async () => {
    await scratch(async (directory) => {
      await prepareRefresh(directory);
      const green = await readFile(
        path.join(directory, "interop.json"),
        "utf8"
      );
      const stdout = failing
        ? green.replace('"completed":true', '"completed":false')
        : green;
      const stderr = "MARK-INTEROP-AFTER-REPORT";
      for (const allow of [true, false]) {
        const result = await refresh(directory, allow, {
          target: "interop",
          code: 1,
          stdout,
          stderr,
        });
        expect(result.code, result.stderr).toBe(allow ? 0 : 1);
        const artifacts = await readArtifacts(directory);
        const evidence: {
          checkResults: ConformanceCheckResult[];
          summary: unknown;
          telemetry?: { schemaUrl: string };
        } = JSON.parse(artifacts.get(`evidence/${interopFile}`) ?? "");
        const summary = {
          passedChecks: failing ? 8 : 0,
          failedChecks: failing ? 1 : 9,
          totalChecks: 9,
        };
        expect(evidence).toMatchObject({
          exitCode: 1,
          status: "fail",
          reportStatus: "unexpected_fail",
        });
        expect(evidence.summary).toEqual(summary);
        expect(JSON.parse(artifacts.get(matrixFile) ?? "")).toMatchObject({
          interop: [{ status: "fail", checkSummary: summary }],
        });
        expect(evidence).not.toHaveProperty("stdout");
        expect(evidence).not.toHaveProperty("stderr");
        if (failing) {
          expect(evidence.telemetry?.schemaUrl).toBe(
            telemetryRegistry.schemaUrl
          );
          expect(evidence.checkResults[0]?.assertionResults[0]).toMatchObject({
            assertionId: "completed",
            status: "fail",
          });
          expect(evidence.checkResults[0]).not.toHaveProperty("failure");
        } else {
          for (const check of evidence.checkResults) {
            expect(check.failure?.classification).toBe("verification");
          }
        }
        const log = await readFile(
          result.stderr.match(retainedLog)?.[1] ?? "",
          "utf8"
        );
        expect(log).toContain(stdout);
        expect(log).toContain(stderr);
      }
    });
  });
}

for (const destination of [
  "",
  `${reports}/evidence/.cache/verification`,
  ".cache/custom",
]) {
  test(`compatibility refresh keeps diagnostics isolated for VERIFY_LOG_DIR=${JSON.stringify(destination)}`, async () => {
    await scratch(async (directory) => {
      await prepareRefresh(directory);
      const result = await refresh(
        directory,
        true,
        {
          target: "interop",
          code: 1,
          stdout: "MARK-OUT",
          stderr: "MARK-ERR",
        },
        destination
      );
      expect(result.code, result.stderr).toBe(0);
      const log = result.stderr.match(retainedLog)?.[1] ?? "";
      const expected =
        destination === ".cache/custom" ? destination : ".cache/verification";
      expect(log.startsWith(path.join(directory, expected, "run-")), log).toBe(
        true
      );
      const retained = await readFile(log, "utf8");
      expect(retained).toContain("MARK-OUT");
      expect(retained).toContain("MARK-ERR");
      expect(
        (await readdir(directory)).some((name) => name.startsWith("run-"))
      ).toBe(false);
      await readArtifacts(directory);
    });
  });
}

describe("selected plan attribution through the compatibility CLI", () => {
  let directory: string;
  let stored: string;
  const relative = `${reports}/evidence/${harnessFile}`;
  const identity = (checkId: string) => ({
    packetId: "tuvren.kernel.protocol",
    planId: `probe.${checkId}`,
    planVersion: "0.4.0",
  });
  const statuses = ["fail", "pass", "unsupported"];
  let capture: RunCommandResult;

  beforeAll(async () => {
    directory = await scratchDirectory();
    await prepareRefresh(directory, "sample", kernelAdapter);
    const adapter = await readAdapterManifest(kernelAdapter);
    const adapterPath = path.join(directory, kernelAdapter);
    const packet = path.join(directory, "probe-packet.json");
    await writeFile(
      adapterPath,
      JSON.stringify({
        ...adapter,
        profiles: undefined,
        authorityPackets: [packet],
      })
    );
    const operation = "kernel.codec.hashOpaque";
    const digest = createHash("sha256").digest("hex");
    const checks = [
      ...["pass", "fail"].map((checkId) => ({
        checkId,
        operation,
        steps: [
          {
            stepId: "hash",
            operation,
            arguments: { bytes: { $bytes: "" } },
          },
        ],
        assertions: [
          {
            kind: "resultField",
            field: "$.trace.hash.result",
            equals: checkId === "pass" ? digest : "wrong",
          },
        ],
      })),
      {
        checkId: "unsupported",
        operation: "kernel.fault.arm",
        steps: [
          {
            stepId: "arm",
            operation: "kernel.fault.arm",
            action: "armFault",
            arguments: {
              point: "commit-outcome-unknown",
              selector: {},
              occurrence: 1,
              mode: "throw",
            },
          },
        ],
        assertions: [
          {
            kind: "resultField",
            field: "$.trace.arm.result.token",
            equals: "unused",
          },
        ],
      },
    ];
    const conformancePlans = await Promise.all(
      checks.map(async (check) => {
        const { packetId, ...reference } = identity(check.checkId);
        const file = path.join(directory, `${reference.planId}.json`);
        const capability =
          check.operation === operation
            ? "kernel.codec"
            : "kernel.fault-injection";
        await writeFile(
          file,
          JSON.stringify({
            packetId,
            ...reference,
            applicability: { capabilities: [capability] },
            checks: [check],
          })
        );
        return { ...reference, path: file };
      })
    );
    await writeFile(
      packet,
      JSON.stringify({
        packetId: "tuvren.kernel.protocol",
        operationCatalog: "spec/conformance/kernel/operations.json",
        conformancePlans,
      })
    );
    capture = await runCommand(
      [
        process.execPath,
        "tools/conformance/harness/run.ts",
        "--adapter",
        adapterPath,
      ],
      {
        cwd: root,
        captureOutput: true,
        env: { VERIFY_LOG_DIR: path.join(directory, ".cache/harness") },
      }
    );
    expect(capture.code, capture.stderr).toBe(1);
    const result = await refresh(directory, true, {
      ...capture,
      target: "harness",
    });
    expect(result.code, result.stderr).toBe(0);
    stored =
      (await readArtifacts(directory)).get(`evidence/${harnessFile}`) ?? "";
    const expected = (checkId: string) => ({
      ...identity(checkId),
      adapterId: adapter.adapterId,
    });
    for (const text of [capture.stdout, stored]) {
      const rows: StoredCheckCopy[] = JSON.parse(text).checkResults;
      expect(rows.map((row) => row.status)).toEqual(statuses);
      for (const row of rows) {
        expect(row.details).toMatchObject(expected(row.checkId));
      }
    }
    expect(JSON.parse(stored).checkResults[0].details).toEqual(
      expected("fail")
    );
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  for (const field of ["packetId", "planVersion"]) {
    for (const value of ["wrong", undefined]) {
      test.each(statuses)(
        `rejects ${value ?? "missing"} ${field} on %s`,
        async (checkId) => {
          const copy: { checkResults: StoredCheckCopy[] } = JSON.parse(stored);
          const row = copy.checkResults.find(
            (entry) => entry.checkId === checkId
          );
          if (!row) {
            throw new Error(`missing ${checkId}`);
          }
          row.details[field] = value;
          await writeFile(path.join(directory, relative), JSON.stringify(copy));
          const result = await publication(directory, "check", "--check");
          expect(result.code).toBe(1);
          expect(result.stderr).toContain(
            `${relative} ${checkId} invalid attribution: details.${field}`
          );
          expect(result.stderr.includes(`${relative} fail failed:`)).toBe(
            checkId !== "fail"
          );
        }
      );
    }
  }

  test("a changed selected version after capture blocks promotion even for permitted failures", async () => {
    await writeFile(path.join(directory, relative), stored);
    const before = await generationBytes(path.join(directory, reports));
    await writeFile(
      path.join(directory, certification, "compatibility-certificates.ts"),
      `
      export const collectCompatibilityCertificates = async () => {
        const plan = await Bun.file("probe.fail.json").json();
        await Bun.write("probe.fail.json", JSON.stringify({...plan, planVersion: "0.5.0"}));
        return [];
      };
      export const assertCompatibilityCertificates = async () => {};
    `
    );
    const file = path.join(directory, "probe.fail.json");
    const original = await readFile(file);
    const result = await refresh(directory, true, {
      ...capture,
      target: "harness",
    });
    await writeFile(file, original);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `${relative} fail invalid attribution: details.planVersion`
    );
    expect(await generationBytes(path.join(directory, reports))).toEqual(
      before
    );
  });
});

const expectPrivateFailure = async (
  directory: string,
  capture: RunCommandResult,
  marker: string
) => {
  const result = await refresh(directory, true, {
    ...capture,
    target: "harness",
  });
  expect(result.code, result.stderr).toBe(0);
  const artifacts = await readArtifacts(directory);
  for (const [name, text] of artifacts) {
    expect(text.includes(marker), name).toBe(false);
  }
  const log = await readFile(
    result.stderr.match(retainedLog)?.[1] ?? "",
    "utf8"
  );
  expect(log).toContain(marker);
  const stored: { checkResults: [ConformanceCheckResult]; status: string } =
    JSON.parse(artifacts.get(`evidence/${harnessTarget}`) ?? "");
  expect(stored.status).toBe("fail");
  return stored.checkResults[0];
};

test("compatibility refresh keeps real provisioning adapter stderr in the run and logs only", async () => {
  await scratch(async (directory) => {
    await prepareRefresh(directory);
    const marker = "MARK-PROVISION-STDERR";
    const adapter = path.join(directory, "adapter.json");
    const packet = path.join(directory, "failure-packet.json");
    const plan = path.join(directory, "failure-plan.json");
    const bundle = path.join(directory, "run.json");
    await writeFile(
      packet,
      JSON.stringify({
        packetId: "failure",
        conformancePlans: [
          { planId: "failure", planVersion: "0.1.0", path: plan },
        ],
      })
    );
    await writeFile(
      adapter,
      JSON.stringify({
        adapterId: "failure-probe",
        authorityPackets: [packet],
        boundary: "framework",
        capabilities: ["failure"],
        command: [
          "bun",
          "--eval",
          failureProbeAdapterScript.replace(
            "storage provisioning failed",
            `${marker} storage provisioning failed`
          ),
        ],
        implementationId: "rust-framework",
        language: "rust",
        protocol: {
          name: "tuvren.conformance-adapter",
          transport: "json-rpc-2.0-stdio",
          version: "0.1.0",
        },
        suiteId: "failure",
        suiteVersion: "0.1.0",
      })
    );
    await writeFile(
      plan,
      JSON.stringify({
        applicability: { capabilities: ["failure"] },
        checks: [
          {
            assertions: [
              { equals: "observed", field: "$.status", kind: "resultField" },
            ],
            checkId: "failure.provisioning",
            input: { request: "provision" },
            operation: "provision",
          },
        ],
        packetId: "failure",
        planId: "failure",
        planVersion: "0.1.0",
      })
    );
    const capture = await runCommand(
      [
        process.execPath,
        "tools/conformance/harness/run.ts",
        "--adapter",
        adapter,
        "--plan",
        plan,
        "--evidence-out",
        bundle,
      ],
      {
        cwd: root,
        captureOutput: true,
        env: { VERIFY_LOG_DIR: path.join(directory, ".cache/harness") },
      }
    );
    expect(capture.code, capture.stderr).toBe(1);
    const run: unknown = JSON.parse(await readFile(bundle, "utf8"));
    assertConformanceEvidence(run, "provisioning failure");
    expect(run.checkResults[0]?.failure?.stderrTail).toContain(marker);
    const retained = capture.stderr.match(harnessLog)?.[1];
    expect(await readFile(retained ?? "", "utf8")).toContain(marker);
    await copyFile(
      adapter,
      path.join(directory, "rust/conformance-adapter/adapter.json")
    );
    const check = await expectPrivateFailure(directory, capture, marker);
    expect(check.failure?.classification).toBe("environment");
    expect(check.failure?.replay).toBe(
      "bun tools/conformance/harness/run.ts --adapter rust/conformance-adapter/adapter.json --check failure.provisioning"
    );
  });
});

for (const field of [
  "process.stderrTail",
  "cleanupError",
  "failure.replay",
  "assertion.message",
]) {
  test(`compatibility refresh isolates structured ${field}`, async () => {
    await scratch(async (directory) => {
      await prepareRefresh(directory);
      const marker = "MARK-PRIVATE-DIAGNOSTIC";
      const message =
        field === "assertion.message" ? marker.padEnd(65_586, "x") : undefined;
      const check = {
        ...createCheckResult(
          "sample.check",
          [createAssertionResult("sample.check.1.resultField", false, message)],
          {
            ...sampleIdentity,
            ...(field === "process.stderrTail"
              ? { process: { stderrTail: marker } }
              : {}),
            ...(field === "cleanupError" ? { cleanupError: marker } : {}),
          }
        ),
        failure: {
          classification: "implementation",
          replay:
            field === "failure.replay"
              ? `bun sample.ts ${marker}`
              : "bun sample.ts",
        },
      };
      const evidence = {
        ...runnerEvidence(),
        checkResults: [check],
        status: "fail",
        summary: {
          ...runnerEvidence().summary,
          failedChecks: 1,
          passedChecks: 0,
        },
      };
      const stored = await expectPrivateFailure(
        directory,
        { code: 1, stdout: JSON.stringify(evidence), stderr: "" },
        marker
      );
      expect(stored.assertionResults[0]?.message).toBeUndefined();
      expect(stored.failure).toEqual({
        classification: "implementation",
        replay:
          "bun tools/conformance/harness/run.ts --adapter rust/conformance-adapter/adapter.json --check sample.check",
      });
    });
  });
}

test("compatibility refresh publishes compact structured failures only as red results", async () => {
  await scratch(async (directory) => {
    await prepareRefresh(directory);
    const failure = {
      classification: "implementation",
      replay:
        "bun tools/conformance/harness/run.ts --adapter rust/conformance-adapter/adapter.json --check sample.check",
    };
    const evidence = {
      ...runnerEvidence(),
      checkResults: [
        {
          ...createCheckResult(
            "sample.check",
            [createAssertionResult("sample.check.1.resultField", false)],
            sampleIdentity
          ),
          failure: { ...failure, stderrTail: "local only" },
        },
      ],
      status: "fail",
      summary: {
        ...runnerEvidence().summary,
        failedChecks: 1,
        passedChecks: 0,
      },
    };
    for (const allow of [false, true]) {
      const result = await refresh(directory, allow, {
        target: "harness",
        code: 1,
        stdout: JSON.stringify(evidence),
        stderr: "",
      });
      expect(result.code, result.stderr).toBe(allow ? 0 : 1);
      if (!allow) {
        expect(result.stderr).toContain(
          "one or more conformance targets failed"
        );
      }
      const artifacts = await readArtifacts(directory);
      const stored = artifacts.get(`evidence/${harnessTarget}`) ?? "";
      expect(stored).not.toContain("local only");
      expect(JSON.parse(stored)).toMatchObject({
        status: "fail",
        reportStatus: "unexpected_fail",
        checkResults: [{ failure }],
      });
    }
  });
});

const checkCopy = async (
  mutate?: (directory: string) => Promise<void>,
  expected: string[] = [],
  source = path.join(root, reports)
) => {
  await scratch(async (directory) => {
    await prepareReportCli(directory);
    for (const name of [
      "tools/scripts/lib/command-runner.ts",
      `${certification}/compatibility-certificates.ts`,
      CERTIFICATION_MANIFEST_PATH,
      "typescript",
      "rust",
      "go",
      "python",
      "dart",
    ]) {
      await symlink(path.join(root, name), path.join(directory, name));
    }
    await cp(source, path.join(directory, reports), {
      dereference: true,
      recursive: true,
    });
    await mutate?.(directory);
    const result = await runCommand(["bun", cli, "--check"], {
      cwd: directory,
      captureOutput: true,
    });
    if (mutate === undefined) {
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("compatibility evidence check passed");
    } else {
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("compatibility evidence check failed");
      expect(
        result.stderr
          .split("\n")
          .some((line) => expected.every((part) => line.includes(part))),
        result.stderr
      ).toBe(true);
    }
  });
};

test("stored checkCopy isolates mutations from a symlinked source evidence directory", async () => {
  await scratch(async (directory) => {
    const source = path.join(directory, reports);
    const target = path.join(directory, "original");
    await cp(path.join(root, reports), source, {
      dereference: true,
      recursive: true,
    });
    await rename(path.join(source, "evidence"), target);
    await symlink(target, path.join(source, "evidence"), "dir");
    const before = await inventory(target);
    const extra = `${reports}/evidence/extra.json`;
    await checkCopy(
      (copy) => writeFile(path.join(copy, extra), "{}"),
      [extra, "is not referenced"],
      source
    );
    expect(await readdir(target)).not.toContain("extra.json");
    expect(await inventory(target)).toEqual(before);
  });
});

const rejectCopy = (
  file: string,
  checkId: string,
  reason: string,
  change: (check: StoredCheckCopy, first: ConformanceAssertionResult) => void
) => {
  test(`stored ${checkId}: ${reason}`, async () => {
    const relative = `reports/compatibility/evidence/${file}`;
    await checkCopy(
      async (directory) => {
        const target = path.join(directory, relative);
        const copy: { checkResults: StoredCheckCopy[] } = JSON.parse(
          await readFile(target, "utf8")
        );
        const check = copy.checkResults.find(
          (item) => item.checkId === checkId
        );
        const first = check?.assertionResults[0];
        if (!(check && first)) {
          throw new Error(`missing ${checkId} assertions in ${relative}`);
        }
        change(check, first);
        await writeFile(target, JSON.stringify(copy));
      },
      [relative, checkId, reason]
    );
  });
};

test("stored compatibility CLI accepts the unmodified corpus including non-applied and unsupported rows", () =>
  checkCopy());

for (const [file, checkId, assertionId] of [
  [harnessFile, codecCheck, `${codecCheck}.1.resultField`],
  [interopFile, streamingCheck, "completed"],
] as const) {
  rejectCopy(file, checkId, "status must be fail", (_, first) => {
    first.status = "fail";
  });
  rejectCopy(file, checkId, "status must be pass", (check) => {
    check.status = "fail";
  });
  rejectCopy(file, checkId, `missing assertion ${assertionId}`, (check) => {
    check.assertionResults = check.assertionResults.filter(
      (item) => item.assertionId !== assertionId
    );
  });
  rejectCopy(file, checkId, "is unconditional", (_, first) => {
    first.when = "not_applied";
  });
  test(`stored ${file} rejects a summary forged in both the matrix and the evidence`, async () => {
    const relative = `reports/compatibility/evidence/${file}`;
    await checkCopy(
      async (directory) => {
        const target = path.join(directory, relative);
        const matrixPath = path.join(
          directory,
          "reports/compatibility/compatibility-matrix.json"
        );
        const copy: {
          summary: { passedChecks: number; unsupportedChecks?: number };
        } = JSON.parse(await readFile(target, "utf8"));
        copy.summary.passedChecks -= 1;
        copy.summary.unsupportedChecks = 1;
        const matrix: unknown = JSON.parse(await readFile(matrixPath, "utf8"));
        await writeFile(target, JSON.stringify(copy));
        await writeFile(
          matrixPath,
          JSON.stringify(matrix, (_, value: unknown) =>
            typeof value === "object" &&
            value !== null &&
            "evidencePath" in value &&
            value.evidencePath === relative
              ? { ...value, checkSummary: copy.summary }
              : value
          )
        );
      },
      [relative, "summary.passedChecks must equal"]
    );
  });
}

for (const id of [
  "hash.1.resultField",
  "requiredEvidence.result.trace.hash.result",
]) {
  rejectCopy(
    harnessFile,
    codecCheck,
    `missing assertion ${codecCheck}.${id}`,
    (check) => {
      check.assertionResults = check.assertionResults.filter(
        (item) => item.assertionId !== `${codecCheck}.${id}`
      );
    }
  );
}

for (const field of ["scenario", "telemetry"]) {
  rejectCopy(
    interopFile,
    streamingCheck,
    `missing required interop evidence details.${field}`,
    (check) => {
      Reflect.deleteProperty(check.details, field);
    }
  );
}

const decode = "kernel.codec.decode.non-minimal-uint-head";
const envelope = `${decode}.2.errorEnvelope`;
const state = `${decode}.3.stateField`;
for (const [skipped, first, second] of [
  [envelope, "not_applied", "applied"],
  [state, "applied", "not_applied"],
] as const) {
  rejectCopy(
    harnessFile,
    decode,
    `${envelope}=${first}, ${state}=${second}`,
    (check) => {
      const branch = check.assertionResults.find(
        ({ assertionId }) => assertionId === skipped
      );
      if (branch?.when !== "applied") {
        throw new Error(`expected ${skipped} to be applied`);
      }
      branch.when = "not_applied";
    }
  );
}

const afterCommit = "kernel.syscall.controls.after_commit_before_ack";
for (const when of ["applied", "not_applied"] as const) {
  rejectCopy(
    harnessFile,
    afterCommit,
    `${afterCommit}.consumed.1.resultField=${when}, ${afterCommit}.consumed.2.resultField=${when}`,
    (check) => {
      const branches = check.assertionResults.filter(({ assertionId }) =>
        assertionId.startsWith(`${afterCommit}.consumed.`)
      );
      expect(branches).toHaveLength(2);
      for (const branch of branches) {
        branch.when = when;
      }
    }
  );
}

const faultCheck = "kernel.syscall.controls.before_commit";
rejectCopy(harnessFile, faultCheck, "requires a when marker", (_, first) => {
  Reflect.deleteProperty(first, "when");
});

const unsupportedFaultCase = async () => {
  const topology = await readLiveConformanceTopology(kernelAdapter);
  const selected = topology.checks.get(faultCheck);
  if (!selected || selected === "profile" || !("compiledCheck" in selected)) {
    throw new Error(`missing ${faultCheck}`);
  }
  const check = (result: ConformanceCheckResult) => {
    const failures = new EvidenceViolations();
    checkStoredVerdicts(
      "copy",
      {
        checkResults: [result],
        status: result.status,
        summary: {
          ...createConformanceEvidenceSummary([result]),
          applicableChecks: 1,
          nonApplicableChecks: 0,
        },
      },
      new Map([[faultCheck, selected]]),
      "harness",
      failures
    );
    return failures.messages;
  };
  const support: ConformanceAssertionResult = {
    assertionId: `${faultCheck}.faultSupport`,
    status: "unsupported",
  };
  const identity = planAttribution(topology.adapterId, selected.plan);
  const details = {
    ...identity,
    unsupported: { code: "kernel_fault_point_unsupported" },
  };
  const prefix: ConformanceAssertionResult[] = [
    {
      assertionId: `${faultCheck}.consumed.1.resultField`,
      status: "pass",
      when: "not_applied",
    },
    {
      assertionId: `${faultCheck}.consumed.2.resultField`,
      status: "pass",
      when: "applied",
    },
  ];
  const assertions = selected.compiledCheck.check.steps?.find(
    ({ stepId }) => stepId === "consumed"
  )?.assertions;
  if (!assertions) {
    throw new Error("missing consumed assertions");
  }
  const verdict = (branches: ConformanceAssertionResult[]) =>
    check(createCheckResult(faultCheck, [...branches, support], details));
  return { assertions, check, identity, prefix, verdict };
};

test("stored verdict helper checks three boolean branches in the executed prefix (changing the plan invalidates the CLI certificate digest)", async () => {
  const { assertions, prefix, verdict } = await unsupportedFaultCase();
  const first = assertions[0];
  if (!first?.when) {
    throw new Error("missing consumed branch");
  }
  assertions.push({ ...first, when: { ...first.when, equals: "other" } });
  const third = `${faultCheck}.consumed.3.resultField`;
  const branches: ConformanceAssertionResult[] = [
    ...prefix,
    { assertionId: third, status: "pass", when: "not_applied" },
  ];
  expect(verdict(branches)).toEqual([]);
  for (const branch of branches) {
    branch.when = branch.assertionId === third ? "applied" : "not_applied";
  }
  expect(verdict(branches)).toEqual([
    `copy ${faultCheck} inconsistent when markers on $.capture.sharedLeaseClock: ${faultCheck}.consumed.1.resultField=not_applied, ${faultCheck}.consumed.2.resultField=not_applied, ${third}=applied`,
  ]);
});

test("stored verdicts allow a value outside the listed literals on a non-boolean path", async () => {
  const { assertions, prefix, verdict } = await unsupportedFaultCase();
  for (const assertion of assertions) {
    assertion.when = {
      path: "$.result.stagedResult.timestamp",
      equals: assertion.equals,
    };
  }
  expect(verdict(prefix)).toEqual([]);
  expect(
    verdict(prefix.map((entry) => ({ ...entry, when: "not_applied" })))
  ).toEqual([]);
  expect(
    verdict(prefix.map((entry) => ({ ...entry, when: "applied" })))
  ).toEqual([
    `copy ${faultCheck} inconsistent when markers on $.result.stagedResult.timestamp: ${faultCheck}.consumed.1.resultField=applied, ${faultCheck}.consumed.2.resultField=applied`,
  ]);
});

test("unsupported faults retain prior step verdicts; setup and earlier assertion failures remain red", async () => {
  const { check, identity, prefix, verdict } = await unsupportedFaultCase();
  expect(verdict(prefix)).toEqual([]);
  const skipped = prefix.map((entry) => ({
    ...entry,
    when: "not_applied" as const,
  }));
  expect(verdict(skipped)).toEqual([
    `copy ${faultCheck} inconsistent when markers on $.capture.sharedLeaseClock: ${faultCheck}.consumed.1.resultField=not_applied, ${faultCheck}.consumed.2.resultField=not_applied`,
  ]);
  expect(verdict([])).toEqual([
    `copy ${faultCheck} does not match a catalogued unsupported fault point`,
  ]);
  const failed = createAssertionResult(
    `${faultCheck}.consumed.2.resultField`,
    false
  );
  expect(verdict([...prefix.slice(0, 1), failed])).toEqual([
    `copy ${faultCheck} failed: ${failed.assertionId}`,
  ]);
  const setup = createAssertionResult(`${faultCheck}.setup`, false);
  expect(check(createCheckResult(faultCheck, [setup], identity))).toEqual([
    `copy ${faultCheck} failed: ${setup.assertionId}`,
  ]);
});

describe("conformance evidence contract", () => {
  test("accepts runner evidence built by the contract helpers", () => {
    expect(() => {
      assertConformanceEvidence(runnerEvidence(), "runner evidence");
    }).not.toThrow();
  });

  test("accepts the pinned certification bundle", () => {
    expect(() => {
      assertConformanceEvidence(PINNED_CERTIFICATION_EVIDENCE, "bundle");
    }).not.toThrow();
  });

  test("rejects fields outside certification-evidence.schema.json", () => {
    expect(() => {
      assertConformanceEvidence(
        { ...runnerEvidence(), verdict: "pass" },
        "runner evidence"
      );
    }).toThrow(SCHEMA_VIOLATION);
    expect(() => {
      assertConformanceEvidence(
        {
          ...PINNED_CERTIFICATION_EVIDENCE,
          certificate: {
            complete: "yes",
            profile: "kernel.memory",
            status: "certified",
          },
        },
        "bundle"
      );
    }).toThrow(CERTIFICATE_COMPLETE_VIOLATION);
  });

  test("rejects a certified bundle without its certification fields", () => {
    const {
      digests: _digests,
      negativeControlRunId: _negativeControlRunId,
      ...withoutDigests
    } = PINNED_CERTIFICATION_EVIDENCE;

    expect(() => {
      assertConformanceEvidence(withoutDigests, "bundle");
    }).toThrow(SCHEMA_VIOLATION);
  });

  test("rejects a failure artifact on a passing check", () => {
    const evidence = runnerEvidence();
    const [checkResult] = evidence.checkResults;

    expect(() => {
      assertConformanceEvidence(
        {
          ...evidence,
          checkResults: [
            {
              ...checkResult,
              failure: { classification: "implementation", replay: "bun run" },
            },
          ],
        },
        "runner evidence"
      );
    }).toThrow(SCHEMA_VIOLATION);
  });

  test("checked-in check results keep only the failure classification and replay", () => {
    const failed = {
      ...createCheckResult("sample.check", [
        createAssertionResult("sample.check.1.resultField", false),
      ]),
      failure: {
        arguments: [{ input: { token: "sk-live-raw" }, operation: "open" }],
        classification: "implementation" as const,
        exit: { code: 1, signal: null },
        frameLog: [{ atMs: 0, direction: "receive", frame: "{}" }],
        observation: [{ outcome: { kind: "result", value: "sk-live-raw" } }],
        operands: [
          {
            actual: "sk-live-raw",
            expected: "redacted",
            expectedSource: "equals: plan literal",
            path: "$.result.token",
          },
        ],
        replay:
          "bun tools/conformance/harness/run.ts --adapter adapter.json --check sample.check",
        stderrTail: "sk-live-raw",
      },
    };
    const passed = createCheckResult("sample.pass", [
      createAssertionResult("sample.pass.1.resultField", true),
    ]);
    const evidence = {
      ...runnerEvidence(),
      checkResults: [failed, passed],
      status: "fail",
      summary: {
        applicableChecks: 2,
        failedChecks: 1,
        nonApplicableChecks: 0,
        passedChecks: 1,
        totalChecks: 2,
      },
    };

    expect(() => {
      assertConformanceEvidence(evidence, "runner evidence");
    }).not.toThrow();
    const compact = {
      ...evidence,
      checkResults: evidence.checkResults.map(checkedIn),
    };
    expect(compact.checkResults[0]?.failure).toEqual({
      classification: "implementation",
      replay: failed.failure.replay,
    });
    expect(compact.checkResults[1]).toEqual(passed);
    expect(JSON.stringify(compact)).not.toContain("sk-live-raw");
    expect(() => {
      assertConformanceEvidence(compact, "checked-in evidence");
    }).not.toThrow();
    expect(findCheckedInFailureViolations(compact.checkResults)).toEqual([]);
    expect(findCheckedInFailureViolations(evidence.checkResults)).toEqual([
      "checkResults[0].failure must keep only classification and replay; found arguments, exit, frameLog, observation, operands, stderrTail",
    ]);
  });

  test("checked-in attribution is neither bounded nor replaced by a fault token alias", () => {
    const identity = {
      ...sampleIdentity,
      packetId: oversized,
      planVersion: oversized,
    };
    const result = checkedIn({
      ...sampleCheck,
      details: { ...identity, fault: { armed: [{ token: oversized }] } },
    });
    expect(result.details).toEqual({
      ...identity,
      fault: { armed: [{ token: "fault-token-1" }] },
    });
  });

  test("checked-in fault tokens are stable while preserving their correlations", () => {
    const check = (first: string, second: string) => ({
      ...createCheckResult("sample.fault", [
        createAssertionResult("sample.fault.1.faultActivated", true),
      ]),
      details: {
        fault: {
          armed: [{ token: first }, { token: second }],
          activations: [second, first],
        },
        adapterErrors: { step: { details: { token: first } } },
        other: "unchanged",
      },
    });
    const original = check("random-first", "random-second");
    const compact = checkedIn(original);
    expect(compact).toEqual(checkedIn(check("other-first", "other-second")));
    expect(compact.details).toEqual({
      fault: {
        armed: [{ token: "fault-token-1" }, { token: "fault-token-2" }],
        activations: ["fault-token-2", "fault-token-1"],
      },
      adapterErrors: { step: { details: { token: "fault-token-1" } } },
      other: "unchanged",
    });
    expect(original.details.fault.armed[0]?.token).toBe("random-first");
  });

  test("checked-in passing checks bound text and isolate process streams even without epochs", () => {
    const oversized = "x".repeat(257);
    const check = createCheckResult(
      "sample.check",
      [
        {
          ...createAssertionResult("condition", true, oversized),
          when: "not_applied",
        },
      ],
      {
        process: { pid: 123, exit: { code: 0 }, stderrTail: "local only" },
        adapterErrors: { step: { message: oversized } },
      }
    );
    const compact = checkedIn(check);
    expect(compact.details?.process).toEqual({ exit: { code: 0 } });
    expect(compact.assertionResults[0]?.when).toBe("not_applied");
    expect(JSON.stringify(compact)).not.toContain(oversized);
  });

  test("checked-in process-crash evidence retains epoch exits without transient process IDs", () => {
    const check = (pid: number) => ({
      ...createCheckResult("sample.crash", [
        createAssertionResult("sample.crash.1.processExit", true),
      ]),
      details: {
        process: {
          epochs: [
            {
              epoch: 1,
              pid,
              executableDigest: "sha256:fixed",
              signal: "SIGKILL",
              exit: { code: null, signal: "SIGKILL" },
            },
            {
              epoch: 2,
              pid: pid + 1,
              executableDigest: "sha256:fixed",
              exit: { code: 0, signal: null },
            },
          ],
        },
      },
    });
    const compact = checkedIn(check(200));
    expect(compact).toEqual(checkedIn(check(300)));
    expect(compact.details?.process).toEqual({
      epochs: [
        {
          epoch: 1,
          executableDigest: "sha256:fixed",
          signal: "SIGKILL",
          exit: { code: null, signal: "SIGKILL" },
        },
        {
          epoch: 2,
          executableDigest: "sha256:fixed",
          exit: { code: 0, signal: null },
        },
      ],
    });
  });

  test("checked-in multi-process evidence omits process-local diagnostics", () => {
    const check = (pid: number) => ({
      ...createCheckResult("sample.race", [
        createAssertionResult("sample.race.1.resultField", true),
      ]),
      details: {
        processes: [
          {
            name: "primary",
            pid,
            stderrTail: `process ${pid}`,
            exit: { code: 0, signal: null },
            epochs: [
              {
                epoch: 1,
                pid,
                executableDigest: "fixed",
                exit: { code: 0, signal: null },
              },
            ],
          },
          {
            name: "second",
            pid: pid + 1,
            stderrTail: `process ${pid + 1}`,
            exit: { code: 0, signal: null },
            epochs: [
              {
                epoch: 1,
                pid: pid + 1,
                executableDigest: "fixed",
                exit: { code: 0, signal: null },
              },
            ],
          },
        ],
      },
    });
    const original = check(100);
    const compact = checkedIn(original);
    expect(compact).toEqual(checkedIn(check(200)));
    expect(compact.details).toEqual({
      processes: [
        {
          name: "primary",
          exit: { code: 0, signal: null },
          epochs: [
            {
              epoch: 1,
              executableDigest: "fixed",
              exit: { code: 0, signal: null },
            },
          ],
        },
        {
          name: "second",
          exit: { code: 0, signal: null },
          epochs: [
            {
              epoch: 1,
              executableDigest: "fixed",
              exit: { code: 0, signal: null },
            },
          ],
        },
      ],
    });
    expect(original.details.processes[0]?.pid).toBe(100);
  });

  test("checked-in failure checks accept evidence that predates failure artifacts", () => {
    expect(
      findCheckedInFailureViolations(runnerEvidence().checkResults)
    ).toEqual([]);
    expect(
      findCheckedInFailureViolations([
        {
          ...createCheckResult("sample.pass", [
            createAssertionResult("sample.pass.1.resultField", true),
          ]),
          failure: { classification: "specification_gap", replay: "" },
        },
      ])
    ).toEqual([
      "checkResults[0].failure.classification is not a known classification",
      "checkResults[0].failure.replay must be a non-empty string",
      "checkResults[0].failure is only allowed on a failed check",
    ]);
  });
});

test("compatibility summaries accept a catalogued unsupported check", async () => {
  const schema: unknown = JSON.parse(
    await readFile(
      new URL(
        "../../../reports/compatibility/compatibility-matrix.schema.json",
        import.meta.url
      ),
      "utf-8"
    )
  );
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new TypeError("invalid compatibility schema");
  }
  const ajv = new Ajv2020({ strict: false });
  ajv.addSchema(schema, "compatibility");
  for (const pointer of [
    "/properties/implementations/items/properties/results/items/properties/checkSummary",
    "/properties/interop/items/properties/checkSummary",
  ]) {
    const validate = ajv.compile({ $ref: `compatibility#${pointer}` });
    expect(
      validate({
        applicableChecks: 1,
        failedChecks: 0,
        nonApplicableChecks: 0,
        passedChecks: 0,
        totalChecks: 1,
        unsupportedChecks: 1,
      }),
      JSON.stringify(validate.errors)
    ).toBe(true);
  }
});

for (const [passedChecks, failedChecks, unsupportedChecks, expected] of [
  [1, 0, 1, "pass"],
  [0, 1, 1, "fail"],
  [0, 0, 1, "unsupported"],
] as const) {
  test(`run status ${expected} counts unsupported checks without demoting applicable checks`, () => {
    const checkResults = [
      ...Array.from({ length: passedChecks }, (_, index) =>
        createCheckResult(`pass-${index}`, [
          createAssertionResult("pass", true),
        ])
      ),
      ...Array.from({ length: failedChecks }, (_, index) =>
        createCheckResult(`fail-${index}`, [
          createAssertionResult("fail", false),
        ])
      ),
      ...Array.from({ length: unsupportedChecks }, (_, index) => ({
        assertionResults: [
          { assertionId: "unsupported", status: "unsupported" as const },
        ],
        checkId: `unsupported-${index}`,
        status: "unsupported" as const,
      })),
    ];
    const summary = {
      ...createConformanceEvidenceSummary(checkResults),
      applicableChecks: checkResults.length,
      nonApplicableChecks: 0,
    };
    expect(summary).toMatchObject({
      failedChecks,
      passedChecks,
      unsupportedChecks,
    });
    expect(deriveConformanceRunStatus(summary)).toBe(expected);
    expect(() => {
      assertConformanceEvidence(
        { ...runnerEvidence(), checkResults, status: expected, summary },
        "mixed evidence"
      );
    }).not.toThrow();
  });
}

test("compatibility classification keeps passing lanes with unsupported checks", () => {
  const runner = {
    adapterManifestPath: "adapter.json",
    implementationId: "sample",
    language: "typescript",
    project: "sample",
    reportLabel: "sample",
  };
  const evidence = {
    ...runnerEvidence(),
    status: "pass" as const,
    summary: {
      applicableChecks: 2,
      failedChecks: 0,
      nonApplicableChecks: 0,
      passedChecks: 1,
      totalChecks: 2,
      unsupportedChecks: 1,
    },
  };
  expect(
    classifyConformanceReportStatus(
      runner,
      evidence,
      "pass",
      new Set(["kernel.store"])
    )
  ).toBe("full_pass");
  expect(
    classifyConformanceReportStatus(
      runner,
      evidence,
      "pass",
      new Set(["kernel.tree"])
    )
  ).toBe("capability_subset_pass");
  expect(
    classifyConformanceReportStatus(
      runner,
      { ...evidence, summary: { ...evidence.summary, passedChecks: 0 } },
      "pass",
      new Set()
    )
  ).toBe("unsupported");
});
