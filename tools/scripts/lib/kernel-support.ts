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

import {
  CERTIFICATION_MANIFEST_PATH,
  readCertificationManifest,
} from "../../conformance/certification/certification-manifest.js";
import type { AdapterManifest } from "../../conformance/harness/adapter-client.js";
import {
  readAdapterManifest,
  readPlans,
} from "../../conformance/harness/run-plans.js";
import type { CompatibilityMatrix } from "../compatibility-report.js";

const canonical = "spec/kernel/authority-packet.json";
const legacy = "spec/kernel/legacy/authority-packet.json";
const packetNames = new Map([
  [canonical, "canonical"],
  [legacy, "legacy"],
]);
const heading = "## The certification model";
const sectionBoundary = /(?=^## )/mu;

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

const renderKernelSupport = async (matrix: CompatibilityMatrix) => {
  const fleet = await readCertificationManifest(CERTIFICATION_MANIFEST_PATH);
  const rows: string[] = [];
  for (const entry of fleet.inventory) {
    const adapter = await readAdapterManifest(entry.adapter);
    if (adapter.boundary !== "kernel") {
      continue;
    }
    const { implementationId, suiteId, suiteVersion } = adapter;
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
  return [
    heading,
    "",
    "Discovery checks Nx projects tagged `layer:certification` against the [runner inventory](tools/conformance/certification/certified-projects.json). The [shared engine](tools/conformance/harness/run.ts), not the adapter, grades the applicable checks in the selected plans. A passing result alone is not a certificate. Each kernel profile requires a complete run and matching negative controls for that implementation and backend.",
    "",
    "### Kernel support",
    "",
    `Adapters select the [canonical](${canonical}) packet and, during migration, may also select the [legacy](${legacy}) packet. Legacy checks do not certify a profile. See the [compatibility matrix](reports/compatibility/compatibility-matrix.json) for check IDs, evidence paths and undetected claims. N/A means not applicable.`,
    "",
    "| Implementation | Selected packets | Raw result | Profile certificates |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
};

export const assertKernelSupport = async (matrix: CompatibilityMatrix) => {
  const readme = await readFile(
    new URL("../../../README.md", import.meta.url),
    "utf8"
  );
  const sections = readme
    .split(sectionBoundary)
    .filter((section) => section.startsWith(heading));
  const expected = await renderKernelSupport(matrix);
  if (sections.length !== 1 || sections[0]?.trimEnd() !== expected) {
    throw new Error(
      `README.md kernel support is stale. Expected:\n\n${expected}`
    );
  }
};
