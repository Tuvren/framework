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

import { createKernelConformanceBinding } from "@tuvren/backend-testkit";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createMemoryKernelSubstrate } from "../../../../typescript/kernel/conformance-adapter/src/host-substrates.ts";
import type { ConformanceCheckResult } from "../../../scripts/lib/conformance-contract.ts";
import { validateAdapterDefinition } from "../../adapter-protocol/protocol-contract.ts";
import { selectChecks } from "../core/check-selection.ts";
import { createSerializedInProcessAdapterSession } from "../core/in-process-adapter-transport.ts";
import { readAdapterManifest, readPlans } from "../run-plans.ts";
import { runScheduledChecks } from "../run.ts";

const OPAQUE_HANDLE_FIELDS: ReadonlySet<string> = new Set([
  "fencingToken",
  "operationHandle",
  "operationHandles",
  "transactionHandle",
]);

type HandleOrdinals = Map<string, number>;

const ordinalFor = (handles: HandleOrdinals, handle: string): string => {
  let ordinal = handles.get(handle);
  if (ordinal === undefined) {
    ordinal = handles.size + 1;
    handles.set(handle, ordinal);
  }
  return `<opaque-handle:${ordinal}>`;
};

const canonicalize = (
  value: unknown,
  handles: HandleOrdinals,
  handleField = false
): unknown => {
  if (typeof value === "string") {
    return handleField ? ordinalFor(handles, value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry, handles, handleField));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        canonicalize(entry, handles, OPAQUE_HANDLE_FIELDS.has(key)),
      ])
    );
  }
  return value;
};

const observationTrace = (result: ConformanceCheckResult): unknown[] => {
  const trace = result.details?.traceObservations;
  if (!Array.isArray(trace) || trace.length === 0) {
    throw new Error(`${result.checkId} produced no observation trace`);
  }
  return trace;
};

const observationDigest = (result: ConformanceCheckResult): string =>
  createHash("sha256")
    .update(JSON.stringify(canonicalize(observationTrace(result), new Map())))
    .digest("hex");

const maskHandles = (value: unknown): string =>
  JSON.stringify(canonicalize(value, new Map()));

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

test("memory backend verdicts and observation digests match across stdio and serialized in-process transports", async () => {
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
  const scheduledIndexes = scheduled
    .map(({ index }) => index)
    .toSorted((left, right) => left - right);
  expect(left.map(({ index }) => index)).toEqual(scheduledIndexes);
  expect(right.map(({ index }) => index)).toEqual(scheduledIndexes);
  const selected = new Map(scheduled.map((entry) => [entry.index, entry]));
  for (const side of [left, right]) {
    for (const { checkResult, index } of side) {
      const entry = selected.get(index);
      expect(checkResult.checkId).toBe(
        entry?.compiledCheck.check.checkId ?? ""
      );
      expect(checkResult.details).toMatchObject({
        adapterId: manifest.adapterId,
        packetId: entry?.plan.plan.packetId,
        planId: entry?.plan.plan.planId,
        planVersion: entry?.plan.plan.planVersion,
      });
    }
  }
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

test("handle normalization keeps identity, order and repetition and leaves other values alone", () => {
  const uuid = (n: number): string =>
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const receipt = (handles: readonly string[]) => [
    {
      outcome: { value: { result: { operationHandles: handles } } },
      operation: "kernel.barrier.release",
    },
  ];
  const digest = (handles: readonly string[]) => maskHandles(receipt(handles));
  const [a, b] = [uuid(1), uuid(2)];

  expect(digest([a, b])).toBe(digest([uuid(7), uuid(9)]));
  expect(digest([a, b])).not.toBe(digest([b, b]));
  expect(digest([a, a])).not.toBe(digest([a, b]));
  expect(digest([a, b, a])).not.toBe(digest([a, b, b]));
  expect(
    maskHandles({ value: { result: { threadId: a }, message: a } })
  ).toContain(a);
});

test("destroying an instance rolls back its open backend transaction before closing the substrate", async () => {
  const substrate = createMemoryKernelSubstrate();
  const bytes = "00ff80";
  const hash = createHash("sha256").update(bytes, "hex").digest("hex");
  let presentAtClose: boolean | undefined;
  const binding = createKernelConformanceBinding({
    createKernel: createRuntimeKernel,
    substrate: {
      ...substrate,
      close: async (instance) => {
        presentAtClose = await instance.backend.transact(
          async (tx) => await tx.objects.has(hash)
        );
        await substrate.close(instance);
      },
    },
  });
  const instance = await binding.createInstance();
  try {
    const opened = await binding.dispatch(
      "kernel.backend.transaction.open",
      {},
      undefined,
      instance
    );
    if (
      opened.kind !== "result" ||
      typeof opened.value !== "object" ||
      opened.value === null ||
      !("result" in opened.value)
    ) {
      throw new TypeError("expected a transaction open observation");
    }
    const { result } = opened.value;
    if (
      typeof result !== "object" ||
      result === null ||
      !("transactionHandle" in result) ||
      typeof result.transactionHandle !== "string"
    ) {
      throw new TypeError("expected a transaction handle");
    }
    const { transactionHandle } = result;
    expect(
      await binding.dispatch(
        "kernel.backend.objects.put",
        {
          transactionHandle,
          record: {
            byteLength: 3,
            bytes: { $bytes: bytes },
            createdAtMs: 1,
            hash,
            mediaType: "application/octet-stream",
          },
        },
        undefined,
        instance
      )
    ).toEqual({ kind: "result", value: { result: {} } });
    expect(
      await binding.dispatch(
        "kernel.backend.objects.has",
        { hash, transactionHandle },
        undefined,
        instance
      )
    ).toEqual({ kind: "result", value: { result: true } });
  } finally {
    await binding.destroyInstance(instance);
  }
  expect(presentAtClose).toBe(false);
});
