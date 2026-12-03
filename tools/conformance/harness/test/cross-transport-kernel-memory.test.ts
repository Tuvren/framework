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

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { createRuntimeKernel } from "@tuvren/kernel-runtime";
import { createKernelConformanceBinding } from "@tuvren/kernel-testkit";

import { createMemoryKernelSubstrate } from "../../../../typescript/kernel/conformance-adapter/src/host-substrates.ts";
import { validateAdapterDefinition } from "../../adapter-protocol/protocol-contract.ts";
import type { ConformanceCheckResult } from "../../scripts/lib/conformance-contract.ts";
import { selectChecks } from "../core/check-selection.ts";
import { createSerializedInProcessAdapterSession } from "../core/in-process-adapter-transport.ts";
import { readAdapterManifest, readPlans } from "../run-plans.ts";
import { runScheduledChecks } from "../run.ts";

const OPAQUE_HANDLE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

const canonicalize = (value: unknown): unknown => {
  if (typeof value === "string") {
    return value.replaceAll(OPAQUE_HANDLE, "<opaque-handle>");
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)])
    );
  }
  return value;
};

const observationDigest = (result: ConformanceCheckResult): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        canonicalize(
          result.details?.traceObservations ?? result.details?.observation ?? []
        )
      )
    )
    .digest("hex");

const readMemoryProfile = async () => {
  const manifest = await readAdapterManifest(
    "typescript/kernel/conformance-adapter/adapter.json"
  );
  const plans = await readPlans(manifest, { packets: [], plans: [] });
  const selected = selectChecks(plans, manifest, {
    capabilities: [],
    checks: [],
  });
  if (selected.applicable.length === 0) {
    throw new Error("kernel.memory selected no applicable checks");
  }
  return { manifest, scheduled: selected.applicable };
};

test("kernel.memory verdicts and observation digests match across stdio and serialized in-process transports", async () => {
  const { manifest, scheduled } = await readMemoryProfile();
  const replayFor = (checkId: string) => `cross-transport:${checkId}`;
  const stdio = await runScheduledChecks(
    manifest,
    scheduled,
    4,
    replayFor,
    true
  );
  const inProcess = await runScheduledChecks(
    manifest,
    scheduled,
    4,
    replayFor,
    true,
    undefined,
    () =>
      createSerializedInProcessAdapterSession({
        adapter: createKernelConformanceBinding({
          adapterId: manifest.adapterId,
          createKernel: createRuntimeKernel,
          processEpoch: () => 1,
          substrate: createMemoryKernelSubstrate(),
        }),
        timeoutMs: 30_000,
        validateDefinition: validateAdapterDefinition,
      }).session
  );

  const byIndex = <T extends { index: number }>(results: readonly T[]) =>
    results.toSorted((left, right) => left.index - right.index);
  const left = byIndex(stdio);
  const right = byIndex(inProcess);
  expect(right.map(({ index }) => index)).toEqual(
    left.map(({ index }) => index)
  );
  expect(
    left.map(({ checkResult }) => ({
      checkId: checkResult.checkId,
      status: checkResult.status,
    }))
  ).toEqual(
    right.map(({ checkResult }) => ({
      checkId: checkResult.checkId,
      status: checkResult.status,
    }))
  );
  expect(left.every(({ checkResult }) => checkResult.status === "pass")).toBe(
    true
  );
  expect(
    left.reduce(
      (count, { checkResult }) =>
        count + (checkResult.details?.traceObservations?.length ?? 0),
      0
    )
  ).toBeGreaterThan(0);
  expect(
    left.map(({ checkResult }) => ({
      checkId: checkResult.checkId,
      digest: observationDigest(checkResult),
    }))
  ).toEqual(
    right.map(({ checkResult }) => ({
      checkId: checkResult.checkId,
      digest: observationDigest(checkResult),
    }))
  );
}, 180_000);
