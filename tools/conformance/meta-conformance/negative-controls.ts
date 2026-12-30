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
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import nodePath from "node:path";
import process from "node:process";

import { which } from "bun";

import { createVerificationLogs } from "../../scripts/lib/verification-logs.ts";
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
import { readProfileAuthority } from "../certification/profile.ts";
import {
  computeImplementationDigest,
  computeVerifierDigests,
  digestAdapterManifest,
  digestRustControlSources,
} from "../certification/provenance.ts";
import type { CertificationAuthorityInput } from "../certification/schema-validation.ts";
import type { NegativeControlReport } from "../harness/core/negative-controls.js";
import { readAdapterManifest as readValidatedAdapterManifest } from "../harness/run-plans.ts";
import {
  assertClaimCoverage,
  assertConditionalBranchCoverage,
  assertNegativeControlGate,
} from "./claim-coverage.ts";
import { runControlBatches } from "./control-batches.ts";
import {
  CONTROL_INVOCATION,
  exchangeControlReports,
} from "./control-invocation.ts";
import {
  DEFAULT_TIMEOUT_MS,
  REPO_ROOT,
  certificationInput,
  display,
  fromRoot,
  inSequence,
  readControlManifest,
  readProfileObligations,
  runNegativeControls,
} from "./control-runner.ts";
import type { NegativeControlRunOptions } from "./control-runner.ts";
import {
  controlPartition,
  LIVE_CONTROL_PARTITIONS,
  liveControlPartition,
  NEGATIVE_CONTROL_PORTS,
} from "./negative-control-config.ts";
import type { NegativeControlPortConfig } from "./negative-control-config.ts";

// biome-ignore lint/performance/noBarrelFile: preserve the compatibility entry point for existing callers.
export { readNegativeControlManifestFromAuthority } from "../harness/core/control-manifest.js";

export { runBranchControl, runNegativeControls } from "./control-runner.ts";
export type { NegativeControlRunOptions } from "./control-runner.ts";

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

// One snapshot spans every selected profile. A separate instance re-reads
// the same inputs after execution, including any on-disk changes.
const createControlSnapshot = () => {
  const packets = new Map<
    string,
    Awaited<ReturnType<typeof computeVerifierDigests>>
  >();
  const implementations = new Map<string, string>();
  return async (configs: readonly NegativeControlPortConfig[]) => {
    const packet = configs[0]?.packet;
    if (packet === undefined) {
      throw new Error("no control packet selected");
    }
    if (configs.some((config) => config.packet !== packet)) {
      throw new Error("control profile spans multiple authority packets");
    }

    let verifierDigests = packets.get(packet);
    if (!verifierDigests) {
      verifierDigests = await computeVerifierDigests([packet]);
      packets.set(packet, verifierDigests);
    }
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
        let implementation = implementations.get(adapter);
        if (implementation === undefined) {
          implementation = await computeImplementationDigest(manifest);
          implementations.set(adapter, implementation);
        }
        return {
          adapter: display(adapter),
          adapterManifest: await digestAdapterManifest(adapter),
          implementation,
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

export const selectControlConfigs = (
  args: readonly string[],
  available = NEGATIVE_CONTROL_PORTS
) => {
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
  const configs = available.filter(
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

/** Each CI partition executes and certifies its own complete configurations. */
export const selectControlInvocation = async (args: readonly string[]) => {
  if (args[0] !== "--ci-partition") {
    return selectControlConfigs(args);
  }
  const partition = args[1];
  if (
    partition !== "durable" &&
    !LIVE_CONTROL_PARTITIONS.some((id) => id === partition)
  ) {
    throw new Error("Unknown control partition");
  }
  const paths = new Set(
    NEGATIVE_CONTROL_PORTS.map((config) => config.controlAdapter)
  );
  const selected = new Set<string>();
  const peers = new Set<string>();
  for (const path of paths) {
    const adapter = await readValidatedAdapterManifest(path);
    const owner =
      partition === "durable"
        ? controlPartition(adapter)
        : liveControlPartition(adapter);
    if (owner === partition) {
      selected.add(path);
    } else if (partition !== "memory" && owner !== "memory") {
      peers.add(path);
    }
  }
  const configs = NEGATIVE_CONTROL_PORTS.filter((config) =>
    selected.has(config.controlAdapter)
  );
  if (peers.size === 0) {
    return selectControlConfigs(args.slice(2), configs);
  }
  // Conditional assertions can select opposite outcomes on the two storage
  // models. Probe the other branch locally, without sharing any mutant runs.
  const withPeers = configs.map((config) => {
    const branchAdapters = new Set(config.branchAdapters);
    for (const peer of NEGATIVE_CONTROL_PORTS) {
      if (
        peer.packet === config.packet &&
        peer.profile === config.profile &&
        peers.has(peer.controlAdapter)
      ) {
        branchAdapters.add(peer.controlAdapter);
      }
    }
    return { ...config, branchAdapters: [...branchAdapters] };
  });
  return selectControlConfigs(args.slice(2), withPeers);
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
  selection: ReturnType<typeof selectControlConfigs> & {
    profileSizes?: ReadonlyMap<string, number>;
  },
  execute: (
    config: NegativeControlPortConfig
  ) => Promise<NegativeControlReport>,
  snapshot?: ReturnType<typeof createControlSnapshot>
) => {
  const { options, configs, groups, recordProvenance } = selection;
  const captureBefore = snapshot ?? createControlSnapshot();
  const captureAfter = snapshot ?? createControlSnapshot();
  const snapshots = recordProvenance
    ? await inSequence(
        groups,
        async (group) => await captureBefore(group.configs)
      )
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
  const reports = await runControlBatches(
    configs,
    async (config) => {
      const report = reused.get(config) ?? (await execute(config));
      process.stdout.write(formatNegativeControlSummary(report));
      return report;
    },
    selection.profileSizes
  );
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
    const { runtime: finalRuntime, ...after } = await captureAfter(
      group.configs
    );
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
  const selection = await selectControlInvocation(process.argv.slice(2));
  const { options, groups } = selection;
  const input = await certificationInput(options.authority);
  const profiles = await readProfileAuthority(
    [...new Set(selection.configs.map(({ packet }) => packet))],
    input
  );
  const profileSizes = new Map(
    [...profiles.values()]
      .flat()
      .map((profile) => [profile.profileId, profile.negativeControls.length])
  );
  const { reports, checkInputs, publish } = await runControlSelection(
    { ...selection, profileSizes },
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
