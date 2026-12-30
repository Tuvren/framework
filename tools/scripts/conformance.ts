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

// Discovery-driven certification lane (GH issue #87 M2.9). Runs the
// certification-discovery parity gate first, then the `conformance` target of
// exactly the validated fleet. The hardcoded project list this replaces lived
// in package.json's `conformance` script; the fleet is now enumerated by
// tools/conformance/certification/certified-projects.json, whose parity with
// tag-based discovery the gate has just enforced.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { parseCertificationManifest } from "../conformance/certification/certification-manifest.js";
import {
  controlReportCommand,
  controlReportEnvironment,
} from "../conformance/certification/control-command.js";
import { readClaimedProfiles } from "../conformance/certification/profile.js";
import { readAdapterManifest } from "../conformance/harness/run-plans.js";
import { controlPartition } from "../conformance/meta-conformance/negative-control-config.js";
import type { ControlPartition } from "../conformance/meta-conformance/negative-control-config.js";
import { runCommand } from "./lib/command-runner.js";

const ROOT = process.cwd();

const gate = spawnSync(
  "bun",
  ["tools/conformance/certification/validate-certification-discovery.ts"],
  { cwd: ROOT, stdio: "inherit" }
);
if (gate.status !== 0) {
  process.exit(gate.status ?? 1);
}

const parsedManifest: unknown = JSON.parse(
  readFileSync(
    path.join(ROOT, "tools/conformance/certification/certified-projects.json"),
    "utf-8"
  )
);
if (!(typeof parsedManifest === "object" && parsedManifest !== null)) {
  throw new TypeError("certified-projects.json must contain string projects");
}
const projectsValue =
  "projects" in parsedManifest ? parsedManifest.projects : undefined;
if (!Array.isArray(projectsValue)) {
  throw new TypeError("certified-projects.json must contain string projects");
}
const projects: string[] = [];
for (const project of projectsValue) {
  if (typeof project !== "string") {
    throw new TypeError("certified-projects.json must contain string projects");
  }
  projects.push(project);
}

type Partition = ControlPartition | "memory-targets" | "durable-targets";

const ciPartition = (args: readonly string[]): Partition | undefined => {
  if (args[0] !== "--ci-partition") {
    return;
  }
  const value = args[1];
  if (
    args.length !== 2 ||
    !(
      value === "memory-targets" ||
      value === "durable-targets" ||
      value === "memory" ||
      value === "durable"
    )
  ) {
    throw new Error(
      "Expected a memory or durable conformance partition for controls or targets"
    );
  }
  return value;
};

const args = process.argv.slice(2);
const partition = ciPartition(args);
let exitCode = 0;
if (
  partition === undefined ||
  partition === "memory-targets" ||
  partition === "durable-targets"
) {
  let selected = projects;
  if (partition) {
    const { inventory } = parseCertificationManifest(parsedManifest);
    const assignments = await Promise.all(
      projects.map(async (name) => {
        const entry = inventory.find(({ project }) => name === project);
        if (!entry) {
          throw new Error(`Missing conformance adapter for ${name}`);
        }
        const adapter = await readAdapterManifest(
          path.resolve(ROOT, entry.adapter)
        );
        return `${controlPartition(adapter)}-targets` === partition
          ? [name]
          : [];
      })
    );
    selected = assignments.flat();
    if (selected.length === 0) {
      throw new Error(`No conformance targets in ${partition}`);
    }
  }
  const run = spawnSync(
    "bun",
    [
      "./tools/run-nx.mjs",
      "run-many",
      "-t",
      "conformance",
      "-p",
      selected.join(","),
      ...(partition === undefined ? args : []),
    ],
    { cwd: ROOT, stdio: "inherit" }
  );
  exitCode = run.status ?? 1;
  if (partition) {
    process.exit(exitCode);
  }
}

const cacheRoot = path.join(ROOT, ".cache");
mkdirSync(cacheRoot, { recursive: true });
const directory = mkdtempSync(path.join(cacheRoot, "conformance-controls-"));
try {
  const report = path.join(directory, "negative-controls.json");
  const negativeControls = spawnSync(
    "bun",
    controlReportCommand("conformance", report, partition),
    { cwd: ROOT, stdio: "inherit", env: controlReportEnvironment() }
  );
  if (exitCode === 0) {
    exitCode = negativeControls.status ?? 1;
  }
  const certified =
    "certified" in parsedManifest && Array.isArray(parsedManifest.certified)
      ? parsedManifest.certified
      : [];
  const inventory =
    "inventory" in parsedManifest && Array.isArray(parsedManifest.inventory)
      ? parsedManifest.inventory
      : [];
  const certificates = new Map<string, string[]>();
  if (exitCode === 0) {
    for (const entry of certified) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("profile" in entry) ||
        typeof entry.profile !== "string" ||
        !("project" in entry) ||
        typeof entry.project !== "string"
      ) {
        continue;
      }
      const match = inventory.find(
        (candidate: unknown) =>
          typeof candidate === "object" &&
          candidate !== null &&
          "project" in candidate &&
          candidate.project === entry.project
      );
      if (!(
        typeof match === "object" &&
        match !== null &&
        "adapter" in match &&
        typeof match.adapter === "string"
      )) {
        throw new Error(
          `missing adapter for certified project ${String(entry.project)}`
        );
      }
      const adapterManifest = await readAdapterManifest(
        path.resolve(ROOT, match.adapter)
      );
      if (partition && controlPartition(adapterManifest) !== partition) {
        continue;
      }
      const declared = new Set<string>();
      for (const packetPath of adapterManifest.authorityPackets) {
        const packet: unknown = JSON.parse(
          readFileSync(path.resolve(ROOT, packetPath), "utf8")
        );
        if (!(
          typeof packet === "object" &&
          packet !== null &&
          "certificationProfiles" in packet &&
          typeof packet.certificationProfiles === "string"
        )) {
          continue;
        }
        const document: unknown = JSON.parse(
          readFileSync(path.resolve(ROOT, packet.certificationProfiles), "utf8")
        );
        if (!(
          typeof document === "object" &&
          document !== null &&
          "profiles" in document &&
          Array.isArray(document.profiles)
        )) {
          throw new Error(`${packet.certificationProfiles}: invalid profiles`);
        }
        for (const profile of document.profiles) {
          if (!(
            typeof profile === "object" &&
            profile !== null &&
            "profileId" in profile &&
            typeof profile.profileId === "string"
          )) {
            throw new Error(`${packet.certificationProfiles}: invalid profile`);
          }
          declared.add(profile.profileId);
        }
      }
      if (!declared.has(entry.profile)) {
        if (entry.profile !== adapterManifest.suiteId) {
          throw new Error(
            `${entry.profile} is not declared by ${match.adapter}'s authority packets`
          );
        }
        continue;
      }
      const claimed = await readClaimedProfiles(
        adapterManifest,
        adapterManifest.authorityPackets
      );
      if (!claimed.some((profile) => profile.profileId === entry.profile)) {
        throw new Error(
          `${match.adapter} does not claim required profile ${entry.profile}`
        );
      }
      certificates.set(entry.project, [
        "bun",
        "tools/conformance/harness/run.ts",
        "--adapter",
        match.adapter,
        "--control-report",
        report,
        "--require-certified",
        "--evidence-out",
        path.join(directory, entry.project, "evidence.json"),
        "--concurrency",
        "4",
        "--summary-only",
      ]);
    }
    if (partition && certificates.size === 0) {
      throw new Error(`No certified projects in the ${partition} partition`);
    }
    // The report is immutable and each implementation owns its storage and
    // output directory. Wait for every child before cleanup, even on failure.
    const results = await Promise.allSettled(
      [...certificates.values()].map((command) =>
        runCommand(command, { cwd: ROOT })
      )
    );
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
      if (result.value.code !== 0) {
        exitCode = result.value.code;
        break;
      }
    }
  }
} catch (error: unknown) {
  exitCode = 1;
  throw error;
} finally {
  if (exitCode === 0) {
    rmSync(directory, { recursive: true, force: true });
  } else {
    console.error(`Conformance artifacts retained at ${directory}`);
  }
}
process.exit(exitCode);
