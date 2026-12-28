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
import type { AdapterManifest } from "../../conformance/harness/adapter-client.js";
import {
  readAdapterManifest,
  readPlans,
} from "../../conformance/harness/run-plans.js";
import type {
  CompatibilityMatrix,
  CONFORMANCE_RUNNERS,
} from "../compatibility-report.js";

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

const legacyOnly = async (
  adapter: AdapterManifest,
  checkIds: readonly string[]
) => {
  if (!adapter.authorityPackets.includes(legacy) || checkIds.length === 0) {
    return false;
  }
  const plans = await readPlans(adapter, { packets: [legacy], plans: [] });
  const ids = new Set(
    plans.flatMap((plan) => plan.checks.map(({ check }) => check.checkId))
  );
  return checkIds.every((id) => ids.has(id));
};

const rawResult = async (
  adapter: AdapterManifest,
  result: CompatibilityMatrix["implementations"][number]["results"][number]
) => {
  const { passedChecks, failedChecks, unsupportedChecks, nonApplicableChecks } =
    result.checkSummary;
  const scope =
    passedChecks > 0 && (await legacyOnly(adapter, result.checkIds))
      ? " (legacy only)"
      : "";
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

const renderKernelSupport = async (
  matrix: CompatibilityMatrix,
  runners: ReportRunners
) => {
  const fleet = await readCertificationManifest(CERTIFICATION_MANIFEST_PATH);
  const rows: string[] = [];
  for (const entry of fleet.inventory) {
    const adapter = await readAdapterManifest(entry.adapter);
    if (adapter.boundary !== "kernel") {
      continue;
    }
    const matches = runners.filter(
      (runner) =>
        runner.project === entry.project &&
        runner.adapterManifestPath === entry.adapter
    );
    const [runner] = matches;
    if (!runner || matches.length !== 1) {
      throw new Error(
        `${entry.project}: expected one report runner for ${entry.adapter}, found ${matches.length}`
      );
    }
    const { implementationId, language, suiteId, suiteVersion } = adapter;
    if (
      implementationId !== runner.implementationId ||
      language !== runner.language
    ) {
      throw new Error(
        `${entry.project}: ${entry.adapter} declares ${implementationId} (${language}), but the report runner declares ${runner.implementationId} (${runner.language})`
      );
    }
    const result = matrix.implementations
      .find((item) => item.implementationId === implementationId)
      ?.results.find(
        (item) => item.suiteId === suiteId && item.suiteVersion === suiteVersion
      );
    if (result?.status !== entry.state) {
      throw new Error(
        `${entry.project}: expected ${entry.state} for ${implementationId} ${suiteId}@${suiteVersion}, found ${result?.status ?? "no result"}`
      );
    }
    const packets = adapter.authorityPackets.map(
      (packet) => packetNames.get(packet) ?? packet
    );
    const raw = await rawResult(adapter, result);
    const profiles = matrix.certificates
      .filter((row) => row.implementationId === implementationId)
      .map((row) => row.profile)
      .sort()
      .map((profile) => `\`${profile}\``);
    rows.push(
      `| [${implementationId}](${entry.adapter}) | ${packets.join(" + ")} | ${raw} | ${profiles.join(", ") || "None"} |`
    );
  }
  return [begin, "", header, "|---|---|---|---|", ...rows, "", end].join("\n");
};

const supportProblem = (readme: string, expected: string) => {
  let headings = 0;
  let tables = 0;
  let inSupport = false;
  let inMarkers = false;
  let tableInPlace = false;
  const links: string[] = [];
  markdown.render(readme, {
    heading: (text) => {
      inSupport = text.toLowerCase() === "kernel support";
      if (inSupport) {
        headings++;
      }
      return null;
    },
    link: (text, { href }) => {
      if (text.toLowerCase() === "kernel support") {
        links.push(href);
      }
      return text;
    },
    html: (text) => {
      if (text.trim() === begin) {
        inMarkers = true;
      } else if (text.trim() === end) {
        inMarkers = false;
      }
      return null;
    },
    th: (text) => ` ${text} |`,
    thead: (cells) => {
      if (`|${cells}` === header) {
        tables++;
        tableInPlace = inSupport && inMarkers;
      }
      return null;
    },
  });
  if (headings !== 1 || tables !== 1) {
    return `expected one Kernel support heading and one table, found ${headings} and ${tables}`;
  }
  if (!links.length || links.some((href) => href !== "#kernel-support")) {
    return "link Kernel support to #kernel-support";
  }
  const lines = readme.split("\n");
  const start = lines.indexOf(begin);
  if (
    !tableInPlace ||
    start < 0 ||
    start !== lines.lastIndexOf(begin) ||
    lines.indexOf(end) <= start ||
    lines.indexOf(end) !== lines.lastIndexOf(end)
  ) {
    return "place one marked table under Kernel support";
  }
  const difference = expected
    .split("\n")
    .findIndex((line, i) => lines[start + i] !== line);
  return difference === -1
    ? undefined
    : `generated table differs at line ${start + difference + 1}`;
};

export const assertKernelSupport = async (
  matrix: CompatibilityMatrix,
  runners: ReportRunners
) => {
  const readme = await readFile(
    new URL("../../../README.md", import.meta.url),
    "utf8"
  );
  const expected = await renderKernelSupport(matrix, runners);
  const problem = supportProblem(readme, expected);
  if (problem) {
    throw new Error(
      `README.md kernel support is stale: ${problem}. Expected table:\n\n${expected}`
    );
  }
};
