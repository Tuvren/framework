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

import { readFile } from "node:fs/promises";

import { markdown } from "bun";

import {
  CERTIFICATION_MANIFEST_PATH,
  readCertificationManifest,
} from "../../conformance/certification/certification-manifest.js";
import { readProfileAuthority } from "../../conformance/certification/profile.js";
import type { AdapterManifest } from "../../conformance/harness/adapter-client.js";
import {
  readAdapterManifest,
  readPlans,
} from "../../conformance/harness/run-plans.js";
import type {
  CompatibilityMatrix,
  CONFORMANCE_RUNNERS,
} from "../compatibility-report.js";
import type { EvidenceViolations } from "./compatibility-evidence.js";

type ReportRunners = typeof CONFORMANCE_RUNNERS;

const canonical = "spec/kernel/authority-packet.json";
const legacy = "spec/kernel/legacy/authority-packet.json";
const packetNames = new Map([
  [canonical, "canonical"],
  [legacy, "legacy"],
]);
const begin = "<!-- BEGIN generated kernel support -->";
const end = "<!-- END generated kernel support -->";
const header =
  "| Implementation | Selected packets | Raw result | Profile certificates |";

export const readKernelAuthority = async () => {
  const fleet = await readCertificationManifest(CERTIFICATION_MANIFEST_PATH);
  const inventory: {
    entry: (typeof fleet.inventory)[number];
    adapter: AdapterManifest;
    legacyOnly: (ids: readonly string[]) => Promise<boolean>;
  }[] = [];
  for (const entry of fleet.inventory) {
    const adapter = await readAdapterManifest(entry.adapter);
    if (adapter.boundary !== "kernel") {
      continue;
    }
    let legacyIds: Set<string> | undefined;
    const legacyOnly = async (checkIds: readonly string[]) => {
      if (!adapter.authorityPackets.includes(legacy) || checkIds.length === 0) {
        return false;
      }
      if (!legacyIds) {
        const plans = await readPlans(adapter, {
          packets: [legacy],
          plans: [],
        });
        legacyIds = new Set(
          plans.flatMap((plan) => plan.checks.map(({ check }) => check.checkId))
        );
      }
      const ids = legacyIds;
      return checkIds.every((id) => ids.has(id));
    };
    inventory.push({ entry, adapter, legacyOnly });
  }
  const profileIds = new Set(fleet.certified.map(({ profile }) => profile));
  const packets = new Set(
    inventory.flatMap(({ adapter }) => adapter.authorityPackets)
  );
  for (const packet of packets) {
    const authority = await readProfileAuthority([packet]);
    for (const profiles of authority.values()) {
      for (const { profileId } of profiles) {
        profileIds.add(profileId);
      }
    }
  }
  return { inventory, profileIds };
};

type KernelResult =
  CompatibilityMatrix["implementations"][number]["results"][number];

interface KernelLane {
  adapter: AdapterManifest;
  path: string;
  result: KernelResult;
  onlyLegacy: boolean;
}

const rawResult = (result: KernelResult, onlyLegacy: boolean) => {
  const { passedChecks, failedChecks, unsupportedChecks, nonApplicableChecks } =
    result.checkSummary;
  const scope = onlyLegacy ? " (legacy only)" : "";
  const counts = [`${passedChecks} passed${scope}`];
  if (failedChecks) {
    counts.push(`${failedChecks} failed`);
  }
  if (unsupportedChecks) {
    counts.push(`${unsupportedChecks} unsupported`);
  }
  counts.push(`${nonApplicableChecks ?? 0} N/A`);
  return result.status === "pass"
    ? counts.join(", ")
    : `${result.status}: ${counts.join(", ")}`;
};

export const checkKernelInventory = async (
  matrix: CompatibilityMatrix,
  runners: ReportRunners,
  violations: EvidenceViolations,
  authority = readKernelAuthority()
) => {
  const fleet = await authority;
  const lanes: KernelLane[] = [];
  for (const { entry, adapter, legacyOnly } of fleet.inventory) {
    const matches = runners.filter(
      (runner) =>
        runner.project === entry.project &&
        runner.adapterManifestPath === entry.adapter
    );
    const [runner] = matches;
    if (!runner || matches.length !== 1) {
      violations.integrity(
        `${entry.project}: expected one report runner for ${entry.adapter}, found ${matches.length}`
      );
      continue;
    }
    const { implementationId, language, suiteId, suiteVersion } = adapter;
    if (
      implementationId !== runner.implementationId ||
      language !== runner.language
    ) {
      violations.integrity(
        `${entry.project}: ${entry.adapter} declares ${implementationId} (${language}), but the report runner declares ${runner.implementationId} (${runner.language})`
      );
      continue;
    }
    const result = matrix.implementations
      .find((item) => item.implementationId === implementationId)
      ?.results.find(
        (item) => item.suiteId === suiteId && item.suiteVersion === suiteVersion
      );
    const expected = `${entry.project}: expected ${entry.state} for ${implementationId} ${suiteId}@${suiteVersion}`;
    if (!result) {
      violations.integrity(`${expected}, found no result`);
      continue;
    }
    if (result.status !== "fail" && result.status !== entry.state) {
      violations.inventoryMismatch(`${expected}, found ${result.status}`);
    }
    lanes.push({
      adapter,
      path: entry.adapter,
      result,
      onlyLegacy:
        result.checkSummary.passedChecks > 0 &&
        (await legacyOnly(result.checkIds)),
    });
  }
  return {
    lanes,
    profileIds: fleet.profileIds,
    certificates: matrix.certificates,
  };
};

export type KernelInventory = Awaited<ReturnType<typeof checkKernelInventory>>;

export const renderKernelSupport = ({
  lanes,
  profileIds,
  certificates,
}: KernelInventory) => {
  const rows: string[] = [];
  for (const { adapter, path, result, onlyLegacy } of lanes) {
    const { implementationId } = adapter;
    const packets = adapter.authorityPackets.map(
      (packet) => packetNames.get(packet) ?? packet
    );
    const raw = rawResult(result, onlyLegacy);
    const profiles = certificates
      .filter((row) => row.implementationId === implementationId)
      .map((row) => row.profile)
      .sort()
      .map((profile) => `\`${profile}\``);
    rows.push(
      `| [${implementationId}](${path}) | ${packets.join(" + ")} | ${raw} | ${profiles.join(", ") || "None"} |`
    );
  }
  const names = new Set([
    ...profileIds,
    ...certificates.map((row) => row.profile),
  ]);
  return {
    expected: [begin, "", header, "|---|---|---|---|", ...rows, "", end].join(
      "\n"
    ),
    profileIds: [...names].sort((a, b) => b.length - a.length),
  };
};

const navigationProblem = (readme: string) => {
  let lastHeading: string | undefined;
  let tableHeading: string | undefined;
  const links: string[] = [];
  markdown.render(
    readme,
    {
      heading: (_, { id }) => {
        lastHeading = id;
        return null;
      },
      html: (text) => {
        if (text.trim() === begin) {
          tableHeading = lastHeading;
        }
        return null;
      },
      link: (text, { href }) => {
        if (text.toLowerCase() === "kernel support") {
          links.push(href);
        }
        return text;
      },
    },
    { headings: { ids: true } }
  );
  if (tableHeading !== "kernel-support") {
    return "#kernel-support must reach the heading immediately preceding the marked table";
  }
  if (!links.length || links.some((href) => href !== `#${tableHeading}`)) {
    return "link Kernel support to #kernel-support";
  }
};

const supportProblem = (
  readme: string,
  expected: string,
  profileIds: readonly string[]
) => {
  const lines = readme.split("\n");
  const start = lines.indexOf(begin);
  const finish = lines.indexOf(end);
  if (
    start < 0 ||
    finish <= start ||
    readme.indexOf(begin) !== readme.lastIndexOf(begin) ||
    readme.indexOf(end) !== readme.lastIndexOf(end)
  ) {
    return {
      tableMismatch: true,
      problem: "place exactly one pair of markers around the generated table",
    };
  }
  const difference = expected
    .split("\n")
    .findIndex((line, i) => lines[start + i] !== line);
  if (difference !== -1) {
    return {
      tableMismatch: true,
      problem: `generated table differs at line ${start + difference + 1}`,
    };
  }
  for (const [i, line] of lines.entries()) {
    if (i >= start && i <= finish) {
      continue;
    }
    const profile = profileIds.find((id) => line.includes(id));
    if (profile) {
      return {
        tableMismatch: false,
        problem: `line ${i + 1}: ${profile} — profile certificates are listed only in the generated Kernel support table`,
      };
    }
  }
  return { tableMismatch: false, problem: navigationProblem(readme) };
};

export const compareKernelSupport = async ({
  expected,
  profileIds,
}: ReturnType<typeof renderKernelSupport>) => {
  const readme = await readFile(
    new URL("../../../README.md", import.meta.url),
    "utf8"
  );
  const { tableMismatch, problem } = supportProblem(
    readme,
    expected,
    profileIds
  );
  if (problem) {
    return {
      tableMismatch,
      diagnostic: `README.md kernel support is stale: ${problem}. Expected table:\n\n${expected}`,
    };
  }
};
