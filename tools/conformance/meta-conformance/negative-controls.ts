#!/usr/bin/env bun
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

import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import {
  accessSync,
  type BigIntStats,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import process from "node:process";

import { which } from "bun";

import { assertConformanceEvidence } from "../../scripts/lib/conformance-contract.ts";
import type { ConformanceEvidence } from "../../scripts/lib/conformance-contract.ts";
import { createVerificationLogs } from "../../scripts/lib/verification-logs.ts";
import type { VerificationLogs } from "../../scripts/lib/verification-logs.ts";
import {
  CERTIFICATION_MANIFEST_PATH,
  findCertifiedEntriesForAdapter,
  readCertificationManifest,
} from "../certification/certification-manifest.ts";
import type { CertificationManifest } from "../certification/certification-manifest.ts";
import {
  controlOutcomes,
  controlRunId,
} from "../certification/control-link.ts";
import {
  assertProfileClaimInventory,
  readProfileAuthority,
  readUndetectedRegister,
} from "../certification/profile.ts";
import {
  computeImplementationDigest,
  computeVerifierDigests,
  digestAdapterManifest,
  digestRustControlSources,
} from "../certification/provenance.ts";
import type { CertificationAuthorityInput } from "../certification/schema-validation.ts";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.ts";
import {
  readNegativeControlManifestFromAuthority,
  selectProfileControls,
} from "../harness/core/control-manifest.js";
import {
  classifyMutantRun,
  requiresEveryDesignatedFailure,
  countMutantOutcomes,
  describeControl,
  recordPostBaseline,
  parseControlActivation,
} from "../harness/core/negative-controls.js";
import type {
  Activation,
  ControlEntry,
  HarnessRun,
  MutantReport,
  NegativeControlReport,
} from "../harness/core/negative-controls.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.ts";
import {
  readAdapterManifest as readValidatedAdapterManifest,
  readPlans,
} from "../harness/run-plans.ts";
import {
  assertClaimCoverage,
  assertConditionalBranchCoverage,
  assertNegativeControlGate,
  claimAssertions,
  profileConditionalAssertions,
  profileSemanticAssertions,
} from "./claim-coverage.ts";
import { runControlBatches } from "./control-batches.ts";
import {
  CONTROL_INVOCATION,
  exchangeControlReports,
} from "./control-invocation.ts";
import { NEGATIVE_CONTROL_PORTS } from "./negative-control-config.ts";
import type { NegativeControlPortConfig } from "./negative-control-config.ts";

export interface NegativeControlRunOptions {
  /** Explicit authority input; omitted only by the Node filesystem compatibility driver. */
  authority?: CertificationAuthorityInput;
  concurrency?: number;
  /** Verification log root for retained artifacts; defaults to VERIFY_LOG_DIR. */
  logDirectory?: string;
  mutants?: readonly string[];
  timeoutMs?: number;
}

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const HARNESS = "tools/conformance/harness/run.ts";
const PROBE = nodePath.join(import.meta.dirname, "activation-probe.ts");
const DEFAULT_TIMEOUT_MS = 600_000;
const STDERR_TAIL_CHARS = 2000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fromRoot = (path: string): string => nodePath.resolve(REPO_ROOT, path);

const display = (path: string): string => {
  const relative = nodePath.relative(REPO_ROOT, fromRoot(path));
  return relative.startsWith("..") ? fromRoot(path) : relative;
};

const readStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

const repositoryAuthoritySource = createRepositoryAuthoritySource();

const certificationInput = async (
  input?: CertificationAuthorityInput
): Promise<CertificationAuthorityInput> =>
  input ?? (await loadCertificationAuthorityInput(repositoryAuthoritySource));

const readJson = async (
  input: CertificationAuthorityInput,
  path: string
): Promise<unknown> => {
  const source = await input.source.readText(path);
  return source.parseJson();
};

const readControlManifest = async (
  packetPath: string,
  authority?: CertificationAuthorityInput
) =>
  await readNegativeControlManifestFromAuthority(
    packetPath,
    await certificationInput(authority)
  );

// biome-ignore lint/performance/noBarrelFile: preserve the compatibility entry point for existing callers.
export { readNegativeControlManifestFromAuthority } from "../harness/core/control-manifest.js";

const readProfileObligations = async (
  config: NegativeControlPortConfig,
  controls: readonly ControlEntry[],
  authority?: CertificationAuthorityInput
): Promise<
  | {
      negativeControls: string[];
      conditionalAssertions: string[];
      branchChecks: string[];
      semanticAssertions: string[];
      everyDesignatedMustFail: boolean;
      claimIds: string[];
      reasons: Record<string, string>;
      controls: ControlEntry[];
      checks: { assertions: ReturnType<typeof claimAssertions> }[];
    }
  | undefined
> => {
  const input = await certificationInput(authority);
  const packet = await readJson(input, config.packet);
  if (!isRecord(packet) || typeof packet.certificationProfiles !== "string") {
    return undefined;
  }
  const adapter = await readValidatedAdapterManifest(
    config.controlAdapter,
    input.source
  );
  const profileAuthority = await readProfileAuthority([config.packet], input);
  const profile = [...profileAuthority.values()]
    .flat()
    .find((entry) => entry.profileId === config.profile);
  if (profile === undefined) {
    throw new Error(`${config.profile} is not declared by ${config.packet}`);
  }
  const reasons = await readUndetectedRegister(
    config.packet,
    config.profile,
    input
  );
  const negativeControls = profile.negativeControls;
  const declared = selectProfileControls(controls, profile);
  const plans = await readPlans(
    adapter,
    {
      packets: [config.packet],
      plans: [],
    },
    input
  );
  assertProfileClaimInventory(profile, plans, profileAuthority);
  const checks = plans.flatMap((plan) =>
    plan.checks.map(({ check }) => ({
      assertions: claimAssertions(check),
    }))
  );
  assertClaimCoverage(
    config.profile,
    profile.claimIds,
    declared,
    reasons,
    checks
  );
  const conditionalAssertions = profileConditionalAssertions(
    profile.claimIds,
    plans
  );
  const required = new Set(conditionalAssertions);
  const branchChecks = plans.flatMap(({ checks: compiled }) =>
    compiled.flatMap(({ check }) =>
      claimAssertions(check).some(({ assertionId }) =>
        required.has(assertionId)
      )
        ? [check.checkId]
        : []
    )
  );
  return {
    negativeControls,
    claimIds: profile.claimIds,
    reasons,
    controls: declared,
    checks,
    conditionalAssertions,
    branchChecks,
    semanticAssertions: profileSemanticAssertions(profile.claimIds, plans),
    everyDesignatedMustFail: requiresEveryDesignatedFailure(profile),
  };
};

const readAdapterManifest = async (
  path: string,
  authority?: CertificationAuthorityInput
): Promise<Record<string, unknown>> => {
  const input = await certificationInput(authority);
  const manifest = await readJson(input, path);
  if (!(isRecord(manifest) && Array.isArray(manifest.command))) {
    throw new TypeError(`${display(path)} must be an adapter manifest`);
  }
  return manifest;
};

const sortedStrings = (value: unknown): string[] =>
  readStrings(value).toSorted();

const configuration = (manifest: Record<string, unknown>) => {
  const command = readStrings(manifest.command);
  const normalized: string[] = [];
  const argumentsIterator = command.values();
  for (const argument of argumentsIterator) {
    if (argument === "--adapter-id" || argument === "--mutant-env") {
      if (argument === "--adapter-id") {
        normalized.push(argument, "<adapter>");
      }
      argumentsIterator.next();
    } else if (argument !== "--mutant-from-env" && argument !== undefined) {
      normalized.push(argument);
    }
  }
  return {
    authorityPackets: sortedStrings(manifest.authorityPackets),
    boundary: manifest.boundary,
    capabilities: sortedStrings(manifest.capabilities),
    command: normalized,
    executable: manifest.executable,
    language: manifest.language,
    protocol: manifest.protocol,
    storage: manifest.storage ?? "none",
    suiteId: manifest.suiteId,
    suiteVersion: manifest.suiteVersion,
  };
};

const readActivation = (
  probe: unknown
): { activation?: Activation; problem?: string } => {
  if (!isRecord(probe)) {
    return { problem: "unreadable probe record" };
  }
  if (isRecord(probe.exit)) {
    return {
      problem: `adapter exited (code ${String(probe.exit.code)}, signal ${String(probe.exit.signal)})`,
    };
  }
  if (typeof probe.error === "string") {
    return { problem: probe.error };
  }
  const reply = isRecord(probe.reply) ? probe.reply : {};
  const activation = parseControlActivation(reply.result);
  return activation === undefined
    ? {
        problem: `activation control did not answer: ${JSON.stringify(reply.error ?? reply.result)}`,
      }
    : { activation };
};

const runProcess = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<{ code: number | null; stderr: string; timedOut: boolean }> => {
  const child = spawn("bun", args, {
    cwd: REPO_ROOT,
    env: { ...env, [CONTROL_INVOCATION]: undefined },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf-8")).slice(-STDERR_TAIL_CHARS);
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const closed = Promise.withResolvers<number | null>();
  child.on("close", closed.resolve);
  child.on("error", () => {
    closed.resolve(null);
  });
  const code = await closed.promise;
  clearTimeout(timer);
  return { code, stderr, timedOut };
};

const inSequence = async <T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  index = 0,
  done: readonly R[] = []
): Promise<R[]> => {
  const item = items[index];
  if (item === undefined) {
    return [...done];
  }
  const next = await run(item);
  return await inSequence(items, run, index + 1, [...done, next]);
};

const replayCommand = (
  config: NegativeControlPortConfig,
  mutantId: string
): string =>
  `${config.mutantEnv}=${mutantId} bun ${HARNESS} --adapter ${display(config.mutantAdapter)} --packet ${display(config.packet)}${(config.capabilities ?? []).map((capability) => ` --capability ${capability}`).join("")} --allow-failing-evidence`;

/** Points harness replays at the real manifest instead of the probe wrapper. */
const rewriteReplays = (
  text: string,
  rewrite: (replay: string) => string
): string => {
  let artifact: unknown;
  try {
    artifact = JSON.parse(text);
  } catch {
    return text;
  }
  if (!(isRecord(artifact) && Array.isArray(artifact.checkResults))) {
    return text;
  }
  const checkResults = artifact.checkResults.map((checkResult: unknown) =>
    isRecord(checkResult) &&
    isRecord(checkResult.failure) &&
    typeof checkResult.failure.replay === "string"
      ? {
          ...checkResult,
          failure: {
            ...checkResult.failure,
            replay: rewrite(checkResult.failure.replay),
          },
        }
      : checkResult
  );
  return `${JSON.stringify({ ...artifact, checkResults }, null, 2)}\n`;
};

const readHarnessArtifacts = async (logRoot: string): Promise<string[]> => {
  const runs = await readdir(logRoot, { withFileTypes: true });
  const files = await Promise.all(
    runs
      .filter((entry) => entry.isDirectory())
      .map(async ({ name }) => {
        const directory = nodePath.join(logRoot, name);
        return (await readdir(directory))
          .filter((file) => file.endsWith(".log"))
          .map((file) => nodePath.join(directory, file));
      })
  );
  return files.flat().toSorted();
};

const retainHarnessArtifacts = async (
  logRoot: string,
  wrappedPath: string,
  replayPrefix: string,
  adapterPath: string,
  retain: (text: string) => Promise<string>
): Promise<string[]> =>
  await inSequence(
    await readHarnessArtifacts(logRoot),
    async (file) =>
      await retain(
        rewriteReplays(
          await readFile(file, "utf-8"),
          (replay) =>
            `${replayPrefix}${replay.split(wrappedPath).join(display(adapterPath))}`
        )
      )
  );

const runHarness = async (
  config: NegativeControlPortConfig,
  adapterPath: string,
  mutantId: string | undefined,
  workDirectory: string,
  options: NegativeControlRunOptions,
  retain: (text: string) => Promise<string>
): Promise<HarnessRun> => {
  const label = mutantId ?? "control";
  const runDirectory = nodePath.join(workDirectory, label);
  const probeDirectory = nodePath.join(runDirectory, "probes");
  const harnessLogs = nodePath.join(runDirectory, "harness-logs");
  await mkdir(probeDirectory, { recursive: true });
  await mkdir(harnessLogs, { recursive: true });
  const manifest = await readAdapterManifest(adapterPath, options.authority);
  const wrappedPath = nodePath.join(runDirectory, "adapter.json");
  await writeFile(
    wrappedPath,
    `${JSON.stringify({
      ...manifest,
      executable: process.execPath,
      command: [
        "bun",
        PROBE,
        "--record",
        probeDirectory,
        "--operation",
        config.activationOperation,
        "--",
        ...(typeof manifest.executable === "string"
          ? [manifest.executable, ...readStrings(manifest.command).slice(1)]
          : readStrings(manifest.command)),
      ],
    })}\n`
  );
  const evidencePath = nodePath.join(runDirectory, "evidence.json");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== config.mutantEnv)
    ),
    ...(mutantId === undefined ? {} : { [config.mutantEnv]: mutantId }),
    VERIFY_LOG_DIR: harnessLogs,
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = await runProcess(
    [
      HARNESS,
      "--adapter",
      wrappedPath,
      "--concurrency",
      String(options.concurrency ?? 4),
      "--allow-failing-evidence",
      ...(config.capabilities ?? []).flatMap((capability) => [
        "--capability",
        capability,
      ]),
      "--evidence-out",
      evidencePath,
      "--summary-only",
    ],
    env,
    timeoutMs
  );
  const probeFiles = await readdir(probeDirectory);
  const probes = await Promise.all(
    probeFiles.map(async (name) =>
      readActivation(
        JSON.parse(await readFile(nodePath.join(probeDirectory, name), "utf-8"))
      )
    )
  );
  const activations = probes.flatMap(({ activation }) =>
    activation === undefined ? [] : [activation]
  );
  const unanswered = probes.flatMap(({ problem }) =>
    problem === undefined ? [] : [problem]
  );
  const retained = await retainHarnessArtifacts(
    harnessLogs,
    wrappedPath,
    mutantId === undefined ? "" : `${config.mutantEnv}=${mutantId} `,
    adapterPath,
    retain
  );
  const observed = {
    activations,
    ...(retained.length === 0 ? {} : { artifacts: retained }),
    unanswered,
  };
  if (run.timedOut) {
    return { ...observed, failure: `harness timed out after ${timeoutMs}ms` };
  }
  if (run.code !== 0) {
    return {
      ...observed,
      failure: `harness exited ${String(run.code)}: ${run.stderr.trim()}`,
    };
  }
  try {
    const evidence: unknown = JSON.parse(await readFile(evidencePath, "utf-8"));
    assertConformanceEvidence(evidence, `${label} evidence`);
    return { ...observed, evidence };
  } catch (error: unknown) {
    return {
      ...observed,
      failure: `harness evidence unusable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export const runBranchControl = async (
  config: NegativeControlPortConfig,
  adapter: string,
  checks: readonly string[],
  directory: string,
  options: NegativeControlRunOptions
): Promise<
  NonNullable<NegativeControlReport["control"]["branchControls"]>[number]
> => {
  await mkdir(directory, { recursive: true });
  const evidencePath = nodePath.join(directory, "evidence.json");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== config.mutantEnv)
  );
  const run = await runProcess(
    [
      HARNESS,
      "--adapter",
      adapter,
      "--packet",
      config.packet,
      ...checks.flatMap((check) => ["--check", check]),
      "--allow-failing-evidence",
      "--concurrency",
      String(options.concurrency ?? 4),
      "--evidence-out",
      evidencePath,
      "--summary-only",
    ],
    env,
    timeoutMs
  );
  if (run.timedOut || run.code !== 0) {
    return {
      adapter: display(adapter),
      conditionalAssertions: [],
      reason: run.timedOut
        ? `harness timed out after ${timeoutMs}ms`
        : `harness exited ${String(run.code)}: ${run.stderr.trim()}`,
      status: "error",
    };
  }
  try {
    const evidence: unknown = JSON.parse(await readFile(evidencePath, "utf-8"));
    assertConformanceEvidence(evidence, `${display(adapter)} branch evidence`);
    return {
      adapter: display(adapter),
      conditionalAssertions: evidence.checkResults.flatMap((check) =>
        check.assertionResults.filter(
          (assertion) => assertion.when !== undefined
        )
      ),
      status:
        checks.length > 0 &&
        checks.every((id) =>
          evidence.checkResults.some(
            (check) => check.checkId === id && check.status === "pass"
          )
        )
          ? "pass"
          : "fail",
    };
  } catch (error: unknown) {
    return {
      adapter: display(adapter),
      conditionalAssertions: [],
      reason: `harness evidence unusable: ${error instanceof Error ? error.message : String(error)}`,
      status: "error",
    };
  }
};

const emptyTotals = (): NegativeControlReport["totals"] => ({
  activated: 0,
  equivalent: 0,
  invalid: 0,
  killed: 0,
  survived: 0,
  unsupported: 0,
});

const runUnclaimedDiagnostics = async (
  report: NegativeControlReport,
  controlManifest: Record<string, unknown>,
  evidence: ConformanceEvidence | undefined,
  config: NegativeControlPortConfig,
  options: NegativeControlRunOptions,
  workDirectory: string
): Promise<void> => {
  if (
    report.mode !== "enforcing" ||
    !evidence?.checkResults.some(({ checkId }) =>
      checkId.startsWith(`profile.${config.profile}.`)
    )
  ) {
    return;
  }
  const diagnosticAdapter = nodePath.join(
    workDirectory,
    "diagnostic-adapter.json"
  );
  await writeFile(
    diagnosticAdapter,
    JSON.stringify({ ...controlManifest, profiles: [] })
  );
  const diagnostic = await runNegativeControls(
    { ...config, controlAdapter: diagnosticAdapter },
    options
  );
  report.mutants = diagnostic.mutants;
  report.totals = diagnostic.totals;
  report.notRun = diagnostic.notRun;
  report.findings.push(
    "diagnostic outcomes use an unclaimed profile and do not count toward the gate"
  );
};

const runBranchControls = async (
  report: NegativeControlReport,
  config: NegativeControlPortConfig,
  options: NegativeControlRunOptions,
  workDirectory: string,
  checks: readonly string[]
): Promise<void> => {
  if (
    report.mode !== "enforcing" ||
    (config.branchAdapters?.length ?? 0) === 0 ||
    checks.length === 0
  ) {
    return;
  }
  const branchControls = await inSequence(
    (config.branchAdapters ?? []).map((adapter, index) => ({ adapter, index })),
    async ({ adapter, index }) =>
      await runBranchControl(
        config,
        adapter,
        checks,
        nodePath.join(workDirectory, `branch-${index}`),
        options
      )
  );
  report.control.branchControls = branchControls;
};

export const runNegativeControls = async (
  config: NegativeControlPortConfig,
  options: NegativeControlRunOptions = {}
): Promise<NegativeControlReport> => {
  const input = await certificationInput(options.authority);
  const manifest = await readControlManifest(config.packet, input);
  const obligations = await readProfileObligations(
    config,
    manifest.controls,
    input
  );
  const selected = manifest.controls.filter(
    (control) =>
      (obligations === undefined ||
        control.profiles.includes(config.profile)) &&
      (options.mutants === undefined ||
        options.mutants.length === 0 ||
        options.mutants.includes(control.mutantId))
  );
  const report: NegativeControlReport = {
    control: { adapter: display(config.controlAdapter), status: "error" },
    counted: false,
    findings: [],
    manifest: display(manifest.path),
    mode:
      obligations === undefined || (options.mutants?.length ?? 0) > 0
        ? "report"
        : "enforcing",
    mutantAdapter: display(config.mutantAdapter),
    mutants: [],
    notRun: [],
    packet: display(config.packet),
    port: config.port,
    profile: config.profile,
    totals: emptyTotals(),
  };
  const [controlManifest, mutantManifest] = await Promise.all([
    readAdapterManifest(config.controlAdapter, input),
    readAdapterManifest(config.mutantAdapter, input),
  ]);
  if (!readStrings(controlManifest.profiles).includes(config.profile)) {
    report.mode = "report";
  }
  if (
    JSON.stringify(configuration(controlManifest)) !==
    JSON.stringify(configuration(mutantManifest))
  ) {
    report.findings.push(
      `${report.mutantAdapter} and ${report.control.adapter} differ in configuration`
    );
    report.notRun = selected.map(({ mutantId }) => mutantId);
    return report;
  }

  const workDirectory = await mkdtemp(
    nodePath.join(tmpdir(), "tuvren-negative-controls-")
  );
  let logs: VerificationLogs | undefined;
  const retain = async (text: string): Promise<string> => {
    logs ??= await createVerificationLogs(
      fromRoot(
        options.logDirectory ??
          process.env.VERIFY_LOG_DIR ??
          ".cache/verification"
      )
    );
    return await logs.create(text);
  };
  try {
    const controlRun = await runHarness(
      config,
      config.controlAdapter,
      undefined,
      workDirectory,
      options,
      retain
    );
    const { evidence } = controlRun;
    report.control = {
      adapter: report.control.adapter,
      ...(controlRun.artifacts === undefined
        ? {}
        : { artifacts: controlRun.artifacts }),
      status: evidence?.status ?? "error",
      ...(evidence === undefined
        ? {}
        : {
            failedChecks: evidence.checkResults
              .filter(({ status }) => status === "fail")
              .map(({ checkId }) => checkId),
            summary: evidence.summary,
            conditionalAssertions: evidence.checkResults.flatMap((check) =>
              check.assertionResults.filter(
                (assertion) => assertion.when !== undefined
              )
            ),
          }),
      ...(controlRun.failure === undefined
        ? {}
        : { reason: controlRun.failure }),
    };
    if (evidence?.status !== "pass") {
      report.findings.push(
        `unmutated control ${report.control.adapter} did not pass (${report.control.status}${
          controlRun.failure === undefined ? "" : `: ${controlRun.failure}`
        }${
          (report.control.failedChecks ?? []).length > 0
            ? `; failed checks ${(report.control.failedChecks ?? []).join(", ")}`
            : ""
        }); no mutant is counted`
      );
      report.notRun = selected.map(({ mutantId }) => mutantId);
      await runUnclaimedDiagnostics(
        report,
        controlManifest,
        evidence,
        config,
        options,
        workDirectory
      );
      return report;
    }
    await runBranchControls(
      report,
      config,
      options,
      workDirectory,
      obligations?.branchChecks ?? []
    );
    report.counted = true;

    report.mutants = await inSequence(
      selected,
      async (control): Promise<MutantReport> => {
        if (
          config.mutants !== undefined &&
          !config.mutants.includes(control.mutantId)
        ) {
          const reason = config.unsupportedReasons?.[control.mutantId];
          return {
            ...describeControl(control),
            outcome: reason?.trim() ? "unsupported" : "invalid",
            reason: reason?.trim()
              ? reason
              : "mutant is not supported and has no recorded per-port reason",
          };
        }
        if (!control.profiles.includes(config.profile)) {
          return {
            ...describeControl(control),
            outcome: "unsupported",
            reason: `applies to ${control.profiles.join(", ")}, not ${config.profile}; not run`,
          };
        }
        const run = await runHarness(
          config,
          config.mutantAdapter,
          control.mutantId,
          workDirectory,
          options,
          retain
        );
        return {
          ...classifyMutantRun(
            control,
            run,
            config.unsupportedReasons?.[control.mutantId],
            obligations?.semanticAssertions,
            obligations?.claimIds,
            obligations?.everyDesignatedMustFail
          ),
          ...(run.artifacts === undefined ? {} : { artifacts: run.artifacts }),
          replay: replayCommand(config, control.mutantId),
        };
      }
    );
    const postRun = await runHarness(
      config,
      config.controlAdapter,
      undefined,
      nodePath.join(workDirectory, "post-baseline"),
      options,
      retain
    );
    recordPostBaseline(report, postRun, evidence);
  } finally {
    await rm(workDirectory, { force: true, recursive: true });
    await logs?.finish(false);
  }

  countMutantOutcomes(report);
  return report;
};

const pad = (rows: readonly string[][]): string => {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0))
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join("  ")
        .trimEnd()
    )
    .join("\n");
};

export const formatNegativeControlSummary = (
  report: NegativeControlReport
): string => {
  const { totals } = report;
  const control =
    report.control.summary === undefined
      ? report.control.status
      : `${report.control.status} (${report.control.summary.passedChecks}/${report.control.summary.applicableChecks ?? report.control.summary.totalChecks})`;
  const lines = [
    `negative controls ${report.port} (${report.profile}, ${report.mode} mode): unmutated control ${report.control.adapter} ${control}`,
  ];
  if (!report.counted) {
    lines.push(
      ...report.findings.map((finding) => `finding: ${finding}`),
      `not run: ${report.notRun.join(", ")}`
    );
    if (report.mutants.length === 0) {
      return `${lines.join("\n")}\n`;
    }
    lines.push("diagnostic outcomes only; no mutant counts toward the gate");
  }
  lines.push(
    `activated ${totals.activated}, killed ${totals.killed}, survived ${totals.survived}, equivalent ${totals.equivalent}, unsupported ${totals.unsupported}, invalid ${totals.invalid} of ${report.mutants.length}`,
    pad([
      [
        "mutant",
        "kind",
        "activated",
        "outcome",
        "designated failures",
        "collateral",
      ],
      ...report.mutants.map((mutant) => [
        mutant.mutantId,
        mutant.kind,
        String(mutant.activated),
        mutant.outcome,
        String(mutant.designatedFailures.length),
        String(mutant.collateral.count),
      ]),
    ])
  );
  for (const mutant of report.mutants) {
    if (mutant.reason !== undefined) {
      lines.push(`  ${mutant.mutantId}: ${mutant.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
};

const parseCli = (
  args: readonly string[]
): NegativeControlRunOptions & {
  ports: string[];
  profiles: string[];
  reportOut?: string;
} => {
  const parsed: NegativeControlRunOptions & {
    mutants: string[];
    ports: string[];
    profiles: string[];
    reportOut?: string;
  } = { mutants: [], ports: [], profiles: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${arg} requires a value`);
    }
    index += 1;
    switch (arg) {
      case "--port": {
        parsed.ports.push(value);
        break;
      }
      case "--profile": {
        parsed.profiles.push(value);
        break;
      }
      case "--mutant": {
        parsed.mutants.push(value);
        break;
      }
      case "--concurrency": {
        parsed.concurrency = Number(value);
        break;
      }
      case "--timeout-ms": {
        parsed.timeoutMs = Number(value);
        break;
      }
      case "--report-out": {
        parsed.reportOut = value;
        break;
      }
      default: {
        throw new Error(`unknown negative-control argument ${arg}`);
      }
    }
  }
  return parsed;
};

const nodeLauncher = Buffer.from("#!/usr/bin/env node\n");
const runtimeInjection = [
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
];

const fileIdentity = (file: BigIntStats) =>
  [file.dev, file.ino, file.size, file.mode, file.mtimeNs, file.ctimeNs].map(
    String
  );

const inventoryPath = (hash: Hash, directories: readonly string[]) => {
  for (const directory of directories) {
    // A missing search directory resolves nothing. Distinguish it from an
    // empty directory and fail closed on errors other than absence.
    if (!statSync(directory, { throwIfNoEntry: false })) {
      hash.update(JSON.stringify([directory, null]));
      continue;
    }
    accessSync(directory, constants.X_OK);
    hash.update(JSON.stringify([directory, realpathSync.native(directory)]));
    for (const name of readdirSync(directory).sort()) {
      const path = `${directory}/${name}`;
      const real = realpathSync.native(path);
      if (path.includes("\uFFFD") || real.includes("\uFFFD")) {
        throw new Error("ambiguous PATH entry");
      }
      const entry = lstatSync(path, { bigint: true });
      const target = entry.isSymbolicLink()
        ? statSync(path, { bigint: true })
        : entry;
      hash.update(
        JSON.stringify([
          name,
          real,
          fileIdentity(target),
          entry.isSymbolicLink() ? fileIdentity(entry) : null,
        ])
      );
    }
  }
};

// Reuse relies on the certificate inputs determining the control verdict
// (ADR-0084, decisions 2 and 3). Their digests must match exactly: implementation
// identity, adapter and mutant manifests, verifier authority, profile and
// configuration.
//
// Only consumers in one invocation at the repo root can share. We compare
// the entire harness child environment except the exchange address and
// diagnostic log directory. Mutant selectors, temporary paths and supervisor
// epochs are assigned during execution.
//
// We inventory every PATH entry (name, resolved target and metadata, not
// bytes), hash known launcher contents and decline reuse when a known runtime
// injection variable is set. These tripwires catch ordinary host changes and
// can only force another run. They cannot prove host equality: they can miss
// metadata-preserving rewrites, auto-loaded files like bunfig.toml, shared
// libraries, the loader (we compare LD_LIBRARY_PATH, NIX_LD and
// NIX_LD_LIBRARY_PATH values, not their targets), the kernel, a running
// database server and files referenced only by other files.
//
// We assume the host is not modified during one invocation. A standalone
// certificate would bind the same digests despite such changes, so reuse adds
// no assumption. It is neither a persistent cache nor a defense against
// dishonest first-party code.
export const digestControlRuntime = async (
  commands: Set<string>
): Promise<string | undefined> => {
  const { PATH } = process.env;
  const directories = PATH?.split(nodePath.delimiter);
  if (
    process.cwd() !== REPO_ROOT ||
    !directories ||
    runtimeInjection.some((name) => process.env[name]) ||
    directories.some((dir) => !nodePath.isAbsolute(dir))
  ) {
    return undefined;
  }
  // The exchange address is stripped before spawn; VERIFY_LOG_DIR only
  // selects diagnostic destinations and is replaced for each mutant run.
  const environment = Object.keys(process.env)
    .filter((key) => key !== CONTROL_INVOCATION && key !== "VERIFY_LOG_DIR")
    .toSorted()
    .map((key) => [key, process.env[key]]);
  const hash = createHash("sha256").update(JSON.stringify(environment));
  const executables = new Set(commands);
  try {
    inventoryPath(hash, directories);
    for (const command of executables) {
      const file = command.includes("/")
        ? fromRoot(command)
        : which(command, { PATH });
      if (!file) {
        return undefined;
      }
      await access(file, constants.X_OK);
      const resolved = await realpath(file);
      const bytes = await readFile(resolved);
      if (bytes.subarray(0, nodeLauncher.length).equals(nodeLauncher)) {
        executables.add("/usr/bin/env");
        executables.add("node");
      } else if (bytes.subarray(0, 2).toString() === "#!") {
        // A wrapper with an unknown interpreter chain cannot establish equality.
        return undefined;
      }
      hash.update(
        JSON.stringify([
          command,
          file,
          resolved,
          createHash("sha256").update(bytes).digest("hex"),
        ])
      );
    }
  } catch {
    return undefined;
  }
  return hash.digest("hex");
};

const snapshotControls = async (
  configs: readonly NegativeControlPortConfig[]
) => {
  const packet = configs[0]?.packet;
  if (packet === undefined) {
    throw new Error("no control packet selected");
  }
  if (configs.some((config) => config.packet !== packet)) {
    throw new Error("control profile spans multiple authority packets");
  }
  const verifierDigests = await computeVerifierDigests([packet]);
  const commands = new Set([process.execPath, "bun", "git", "ps"]);
  const inspectAdapter = async (adapter: string) => {
    const manifest = await readValidatedAdapterManifest(adapter);
    commands.add(manifest.executable ?? manifest.command[0]);
    if (manifest.storage === "postgres-database") {
      commands.add("psql");
    }
    return manifest;
  };
  let rustSources: string | undefined;
  const adapterPaths = configs.flatMap((config) =>
    [config.controlAdapter, ...(config.branchAdapters ?? [])].map(
      (adapter) => ({ adapter, packet: config.packet })
    )
  );
  const adapters = await inSequence(
    adapterPaths,
    async ({ adapter, packet: adapterPacket }) => {
      const manifest = await inspectAdapter(adapter);
      if (manifest.language === "rust") {
        rustSources ??= await digestRustControlSources();
      }
      if (
        manifest.authorityPackets.length !== 1 ||
        manifest.authorityPackets[0] !== adapterPacket
      ) {
        throw new Error(`${adapter} must run its full packet inventory`);
      }
      return {
        adapter: display(adapter),
        adapterManifest: await digestAdapterManifest(adapter),
        implementation: await computeImplementationDigest(manifest),
      };
    }
  );
  const mutantManifests = await inSequence(configs, async (config) => {
    await inspectAdapter(config.mutantAdapter);
    return {
      adapter: display(config.controlAdapter),
      digest: await digestAdapterManifest(config.mutantAdapter),
    };
  });
  const runtime =
    process.env[CONTROL_INVOCATION] === undefined
      ? undefined
      : await digestControlRuntime(commands);
  return { verifierDigests, adapters, mutantManifests, rustSources, runtime };
};

const assertRegisterGate = async (
  config: NegativeControlPortConfig,
  reports: readonly NegativeControlReport[],
  authority?: CertificationAuthorityInput
): Promise<void> => {
  const input = await certificationInput(authority);
  const manifest = await readControlManifest(config.packet, input);
  const obligations = await readProfileObligations(
    config,
    manifest.controls,
    input
  );
  if (obligations === undefined) {
    return;
  }
  const killed = new Map<string, string[]>();
  for (const report of reports.filter(
    (entry) =>
      entry.profile === config.profile &&
      entry.mode === "enforcing" &&
      entry.counted &&
      entry.control.status === "pass" &&
      entry.control.postBaseline?.status === "pass"
  )) {
    for (const mutant of report.mutants.filter(
      (entry) => entry.outcome === "killed"
    )) {
      killed.set(mutant.mutantId, [
        ...(killed.get(mutant.mutantId) ?? []),
        ...mutant.designatedFailures,
      ]);
    }
  }
  assertClaimCoverage(
    config.profile,
    obligations.claimIds,
    obligations.controls,
    obligations.reasons,
    obligations.checks,
    killed
  );
};

interface CertificationGateFleet {
  certifiedReports: readonly NegativeControlReport[];
  diagnosticReports: readonly NegativeControlReport[];
}

const certificationGateFleet = (
  manifest: CertificationManifest,
  reports: readonly NegativeControlReport[]
): CertificationGateFleet => {
  const certifiedReports: NegativeControlReport[] = [];
  const diagnosticReports: NegativeControlReport[] = [];
  for (const report of reports) {
    const certified = findCertifiedEntriesForAdapter(
      manifest,
      report.control.adapter,
      fromRoot(".")
    ).some((entry) => entry.profile === report.profile);
    (certified ? certifiedReports : diagnosticReports).push(report);
  }
  return { certifiedReports, diagnosticReports };
};

export const checkFleetGate = async (
  configs: readonly NegativeControlPortConfig[],
  reports: readonly NegativeControlReport[],
  authority?: CertificationAuthorityInput
): Promise<string[]> => {
  const input = await certificationInput(authority);
  const failures: string[] = [];
  const certificationManifest = await readCertificationManifest(
    CERTIFICATION_MANIFEST_PATH,
    input.source
  );
  const { certifiedReports } = certificationGateFleet(
    certificationManifest,
    reports
  );
  for (const config of configs) {
    try {
      const manifest = await readControlManifest(config.packet, input);
      const obligations = await readProfileObligations(
        config,
        manifest.controls,
        input
      );
      if (obligations === undefined) {
        continue;
      }
      const fleet = certifiedReports.filter(
        (report) =>
          report.profile === config.profile && report.mode === "enforcing"
      );
      assertNegativeControlGate(
        config.profile,
        obligations.negativeControls,
        fleet
      );
      await assertRegisterGate(config, reports, input);
      assertConditionalBranchCoverage(
        obligations.conditionalAssertions,
        fleet
          .filter((report) => report.counted)
          .flatMap((report) => [
            report.control.conditionalAssertions ?? [],
            ...(report.control.branchControls ?? [])
              .filter((control) => control.status === "pass")
              .map((control) => control.conditionalAssertions),
          ])
      );
    } catch (error: unknown) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  return failures;
};

export const selectControlConfigs = (args: readonly string[]) => {
  const options = parseCli(args);
  const unknown = options.ports.filter(
    (port) => !NEGATIVE_CONTROL_PORTS.some((config) => config.port === port)
  );
  if (unknown.length > 0) {
    throw new Error(`unknown negative-control port(s) ${unknown.join(", ")}`);
  }
  const unknownProfiles = options.profiles.filter(
    (profile) =>
      !NEGATIVE_CONTROL_PORTS.some((config) => config.profile === profile)
  );
  if (unknownProfiles.length > 0) {
    throw new Error(
      `unknown negative-control profile(s) ${unknownProfiles.join(", ")}`
    );
  }
  const configs = NEGATIVE_CONTROL_PORTS.filter(
    ({ port, profile }) =>
      (options.ports.length === 0 || options.ports.includes(port)) &&
      (options.profiles.length === 0 || options.profiles.includes(profile))
  );
  if (configs.length === 0) {
    throw new Error("no negative-control configuration selected");
  }
  const recordProvenance =
    options.reportOut !== undefined && (options.mutants?.length ?? 0) === 0;
  const groups = [...new Set(configs.map(({ profile }) => profile))].map(
    (profile) => ({
      profile,
      configs: configs.filter((config) => config.profile === profile),
    })
  );
  return { options, configs, groups, recordProvenance };
};

const readSharedProfile = (
  text: string,
  group: ReturnType<typeof selectControlConfigs>["groups"][number],
  reused: Map<NegativeControlPortConfig, NegativeControlReport>
): void => {
  const saved: NegativeControlReport[] = JSON.parse(text);
  if (!Array.isArray(saved) || saved.length !== group.configs.length) {
    throw new Error(`${group.profile}: incomplete shared control reports`);
  }
  for (const [position, config] of group.configs.entries()) {
    const report = saved[position];
    if (
      report.profile !== config.profile ||
      report.port !== config.port ||
      report.packet !== display(config.packet) ||
      report.control.adapter !== display(config.controlAdapter) ||
      report.mutantAdapter !== display(config.mutantAdapter)
    ) {
      throw new Error(
        `${group.profile}: shared control configuration mismatch`
      );
    }
    reused.set(config, report);
  }
};

export const runControlSelection = async (
  selection: ReturnType<typeof selectControlConfigs>,
  execute: (
    config: NegativeControlPortConfig
  ) => Promise<NegativeControlReport>,
  snapshot = snapshotControls
) => {
  const { options, configs, groups, recordProvenance } = selection;
  const snapshots = recordProvenance
    ? await inSequence(groups, async (group) => await snapshot(group.configs))
    : [];
  const address = recordProvenance
    ? process.env[CONTROL_INVOCATION]
    : undefined;
  const reused = new Map<NegativeControlPortConfig, NegativeControlReport>();
  const pending = new Map<string, string>();
  if (address !== undefined) {
    for (const [index, inputs] of snapshots.entries()) {
      if (inputs.runtime === undefined) {
        continue;
      }
      const group = groups[index];
      const key = createHash("sha256")
        .update(
          JSON.stringify({
            group,
            inputs,
            concurrency: options.concurrency ?? 4,
            timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          })
        )
        .digest("hex");
      const text = await exchangeControlReports(address, key);
      if (text === null) {
        continue;
      }
      if (text === undefined) {
        pending.set(group.profile, key);
        continue;
      }
      readSharedProfile(text, group, reused);
    }
  }
  const reports = await runControlBatches(configs, async (config) => {
    const report = reused.get(config) ?? (await execute(config));
    process.stdout.write(formatNegativeControlSummary(report));
    return report;
  });
  const publications = [...pending].map(([profile, key]) => ({
    profile,
    key,
    text: JSON.stringify(
      reports.filter((report) => report.profile === profile)
    ),
  }));
  const shareable = new Set<string>();
  const checkInputs = async (
    group: (typeof groups)[number],
    failures: string[]
  ) => {
    const initial = snapshots[groups.indexOf(group)];
    if (initial === undefined) {
      return undefined;
    }
    const { runtime, ...before } = initial;
    const { runtime: finalRuntime, ...after } = await snapshot(group.configs);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      failures.push(
        `${group.profile}: verifier or implementation inputs changed during the control run`
      );
    } else if (runtime !== undefined && runtime === finalRuntime) {
      shareable.add(group.profile);
    }
    return { before, after };
  };
  const publish = async (): Promise<void> => {
    if (address !== undefined) {
      for (const { profile, key, text } of publications) {
        if (shareable.has(profile)) {
          await exchangeControlReports(address, key, text);
        }
      }
    }
  };
  return { reports, checkInputs, publish };
};

const main = async (): Promise<void> => {
  const selection = selectControlConfigs(process.argv.slice(2));
  const { options, groups } = selection;
  const input = await certificationInput(options.authority);
  const { reports, checkInputs, publish } = await runControlSelection(
    selection,
    (config) => runNegativeControls(config, { ...options, authority: input })
  );
  const gateFailures: string[] = [];
  const controlRuns = await inSequence(groups, async (group) => {
    const groupReports = reports.filter(
      (report) => report.profile === group.profile
    );
    const failures =
      (options.mutants?.length ?? 0) === 0
        ? await checkFleetGate(group.configs, groupReports, input)
        : [];
    const inputs = await checkInputs(group, failures);
    gateFailures.push(...failures);
    if (inputs === undefined) {
      return [];
    }
    const { before, after } = inputs;
    let registerValid = true;
    try {
      const first = group.configs[0];
      if (first === undefined) {
        throw new Error("missing control configuration");
      }
      await assertRegisterGate(first, groupReports, input);
    } catch {
      registerValid = false;
    }
    return await inSequence(group.configs, async (config) => {
      const report = groupReports.find(
        (entry) => entry.control.adapter === display(config.controlAdapter)
      );
      const adapter = before.adapters.find(
        (entry) => entry.adapter === display(config.controlAdapter)
      );
      if (report === undefined || adapter === undefined) {
        throw new Error("missing implementation control report");
      }
      let ownValid =
        report.mode === "enforcing" &&
        report.findings.length === 0 &&
        report.notRun.length === 0;
      try {
        const manifest = await readControlManifest(config.packet, input);
        const obligations = await readProfileObligations(
          config,
          manifest.controls,
          input
        );
        if (obligations === undefined) {
          throw new Error("missing profile obligations");
        }
        assertNegativeControlGate(group.profile, obligations.negativeControls, [
          report,
        ]);
      } catch {
        ownValid = false;
      }
      const ownStable =
        JSON.stringify(before.verifierDigests) ===
          JSON.stringify(after.verifierDigests) &&
        JSON.stringify(adapter) ===
          JSON.stringify(
            after.adapters.find((entry) => entry.adapter === adapter.adapter)
          ) &&
        JSON.stringify(
          before.mutantManifests.find(
            (entry) => entry.adapter === adapter.adapter
          )
        ) ===
          JSON.stringify(
            after.mutantManifests.find(
              (entry) => entry.adapter === adapter.adapter
            )
          );
      const identity = {
        profile: group.profile,
        status:
          ownStable && registerValid && ownValid
            ? ("pass" as const)
            : ("fail" as const),
        verifierDigests: before.verifierDigests,
        adapters: [adapter],
        outcomes: controlOutcomes([report]),
      };
      return { ...identity, id: await controlRunId(identity) };
    });
  });
  const completedRuns = controlRuns.flat();
  const text = `${JSON.stringify({ reports, ...(completedRuns.length === 1 ? { controlRun: completedRuns[0] } : {}), ...(completedRuns.length > 1 ? { controlRuns: completedRuns } : {}) }, null, 2)}\n`;
  const logs = await createVerificationLogs(
    fromRoot(process.env.VERIFY_LOG_DIR ?? ".cache/verification")
  );
  const file = await logs.create(text);
  await logs.finish(false);
  process.stdout.write(`negative-control report written to ${file}\n`);
  if (options.reportOut !== undefined) {
    await mkdir(nodePath.dirname(fromRoot(options.reportOut)), {
      recursive: true,
    });
    await writeFile(fromRoot(options.reportOut), text);
  }
  if (gateFailures.length > 0) {
    throw new Error(gateFailures.join("; "));
  }
  await publish();
};

if (import.meta.main) {
  await main();
}

export {
  baselinesCoverKills,
  classifyMutantRun,
} from "../harness/core/negative-controls.js";
export type {
  Activation,
  CollateralFailure,
  ControlEntry,
  HarnessRun,
  MutantReport,
  NegativeControlOutcome,
  NegativeControlReport,
} from "../harness/core/negative-controls.js";
