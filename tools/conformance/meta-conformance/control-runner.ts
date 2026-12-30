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
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import process from "node:process";

import { assertConformanceEvidence } from "../../scripts/lib/conformance-contract.ts";
import type { ConformanceEvidence } from "../../scripts/lib/conformance-contract.ts";
import { createVerificationLogs } from "../../scripts/lib/verification-logs.ts";
import type { VerificationLogs } from "../../scripts/lib/verification-logs.ts";
import {
  assertProfileClaimInventory,
  readProfileAuthority,
  readUndetectedRegister,
} from "../certification/profile.ts";
import type { CertificationAuthorityInput } from "../certification/schema-validation.ts";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.ts";
import { selectChecks } from "../harness/core/check-selection.js";
import {
  checksForControl,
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
  claimAssertions,
  profileConditionalAssertions,
  profileSemanticAssertions,
} from "./claim-coverage.ts";
import { CONTROL_INVOCATION } from "./control-invocation.ts";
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

export const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const HARNESS = "tools/conformance/harness/run.ts";
const PROBE = nodePath.join(import.meta.dirname, "activation-probe.ts");
export const DEFAULT_TIMEOUT_MS = 600_000;
const STDERR_TAIL_CHARS = 2000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const fromRoot = (path: string): string =>
  nodePath.resolve(REPO_ROOT, path);

export const display = (path: string): string => {
  const relative = nodePath.relative(REPO_ROOT, fromRoot(path));
  return relative.startsWith("..") ? fromRoot(path) : relative;
};

const readStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

const repositoryAuthoritySource = createRepositoryAuthoritySource();

export const certificationInput = async (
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

export const readControlManifest = async (
  packetPath: string,
  authority?: CertificationAuthorityInput
) =>
  await readNegativeControlManifestFromAuthority(
    packetPath,
    await certificationInput(authority)
  );

export const readProfileObligations = async (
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
      checks: {
        checkId: string;
        assertions: ReturnType<typeof claimAssertions>;
      }[];
      applicable: ReadonlySet<string>;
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
      checkId: check.checkId,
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
  const branchChecks = checks.flatMap(({ checkId, assertions }) =>
    assertions.some(({ assertionId }) => required.has(assertionId))
      ? [checkId]
      : []
  );
  const { applicable } = selectChecks(plans, adapter, {
    capabilities: config.capabilities ?? [],
    checks: [],
  });
  return {
    applicable: new Set(
      applicable.map(({ compiledCheck }) => compiledCheck.check.checkId)
    ),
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

export const inSequence = async <T, R>(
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

const selectionArgs = (
  config: NegativeControlPortConfig,
  checks: readonly string[] | undefined
): string[] =>
  checks === undefined
    ? (config.capabilities ?? []).flatMap((id) => ["--capability", id])
    : checks.flatMap((id) => ["--check", id]);

const replayCommand = (
  config: NegativeControlPortConfig,
  mutantId: string,
  checks: readonly string[] | undefined
): string =>
  [
    `${config.mutantEnv}=${mutantId}`,
    "bun",
    HARNESS,
    "--adapter",
    display(config.mutantAdapter),
    "--packet",
    display(config.packet),
    ...selectionArgs(config, checks),
    "--allow-failing-evidence",
  ].join(" ");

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
  retain: (text: string) => Promise<string>,
  checks: readonly string[] | undefined
): Promise<HarnessRun> => {
  const label = mutantId ?? "control";
  if (checks?.length === 0) {
    return {
      activations: [],
      unanswered: [],
      failure: `${label} has no applicable detection checks`,
    };
  }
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
      ...selectionArgs(config, checks),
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
    if (checks !== undefined) {
      const observedIds = new Set(
        evidence.checkResults.map(({ checkId }) => checkId)
      );
      if (
        evidence.checkResults.length !== checks.length ||
        checks.some((id) => !observedIds.has(id))
      ) {
        throw new Error(
          `${label} did not run the selected checks exactly once`
        );
      }
    }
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

/** Only profile-backed runs have a validated set of detection checks. */
export const selectControlChecks = (
  obligations:
    | Pick<
        NonNullable<Awaited<ReturnType<typeof readProfileObligations>>>,
        "applicable" | "checks" | "branchChecks"
      >
    | undefined,
  selected: readonly ControlEntry[]
) => {
  const byMutant = new Map<string, string[]>();
  if (!obligations || selected.length === 0) {
    return { byMutant, baselineChecks: undefined };
  }

  // Both unmutated passes also cover the conditional branch assertions.
  const { applicable } = obligations;
  const targets = obligations.checks.filter(({ checkId }) =>
    applicable.has(checkId)
  );
  const baseline = new Set(
    obligations.branchChecks.filter((id) => applicable.has(id))
  );
  for (const control of selected) {
    const ids = checksForControl(control, targets);
    byMutant.set(control.mutantId, ids);
    for (const id of ids) {
      baseline.add(id);
    }
  }
  return { byMutant, baselineChecks: [...baseline] };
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
  const { byMutant, baselineChecks } = selectControlChecks(
    obligations,
    selected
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
      retain,
      baselineChecks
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
        const checks = byMutant.get(control.mutantId);
        const run = await runHarness(
          config,
          config.mutantAdapter,
          control.mutantId,
          workDirectory,
          options,
          retain,
          checks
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
          replay: replayCommand(config, control.mutantId, checks),
        };
      }
    );
    const postRun = await runHarness(
      config,
      config.controlAdapter,
      undefined,
      nodePath.join(workDirectory, "post-baseline"),
      options,
      retain,
      baselineChecks
    );
    recordPostBaseline(report, postRun, evidence);
  } finally {
    await rm(workDirectory, { force: true, recursive: true });
    await logs?.finish(false);
  }

  countMutantOutcomes(report);
  return report;
};
