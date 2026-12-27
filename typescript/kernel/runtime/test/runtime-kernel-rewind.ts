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

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";

import type { RuntimeBackend, TurnTreeSchema } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

export const rewindActiveRun = async (
  backend: RuntimeBackend,
  schema: TurnTreeSchema,
  ownership: "leased" | "unleased"
) => {
  const kernel = createRuntimeKernel({ backend });
  const schemaId = await kernel.schema.register(schema);
  const { branchId, rootTurnNodeHash, threadId } = await kernel.thread.create(
    "thread_rewind",
    schemaId,
    "branch_rewind"
  );
  const { turnId } = await kernel.turn.create(
    "turn_rewind",
    threadId,
    branchId,
    null,
    rootTurnNodeHash
  );
  const runId = "run_rewind";
  const steps = [
    { deterministic: false, id: "checkpoint", sideEffects: false },
    { deterministic: true, id: "active", sideEffects: false },
  ];
  const created =
    ownership === "leased"
      ? await kernel.runLiveness.createLeasedRun({
          branchId,
          executionOwnerId: "owner-rewind",
          leaseExpiresAtMs: Date.now() + 60_000,
          runId,
          schemaId,
          startTurnNodeHash: rootTurnNodeHash,
          steps,
          turnId,
        })
      : await kernel.run.create(
          runId,
          turnId,
          branchId,
          schemaId,
          rootTurnNodeHash,
          steps
        );

  const signals = [{ kind: "pending" }];
  const checkpoint = await kernel.run.completeStep(
    runId,
    "checkpoint",
    undefined,
    [{ annotations: [], signals }]
  );
  const oldHead = checkpoint.turnNodeHash;
  ok(oldHead !== undefined);
  const active = await kernel.run.beginStep(runId, "active");
  strictEqual(active.currentTurnNodeHash, oldHead);
  deepStrictEqual(structuredClone(active.signals), signals);
  const staged = await kernel.staging.stage(
    runId,
    new Uint8Array([4, 5, 6]),
    "task_rewind",
    "message",
    "completed"
  );

  const other = await kernel.thread.create(
    "thread_other",
    schemaId,
    "branch_other"
  );
  const outside = await kernel.turn.create(
    "turn_other",
    other.threadId,
    other.branchId,
    null,
    other.rootTurnNodeHash
  );
  await kernel.run.create(
    "run_other",
    outside.turnId,
    other.branchId,
    schemaId,
    other.rootTurnNodeHash,
    steps
  );
  const readRuns = async (store: RuntimeBackend) =>
    await store.transact(async (tx) => ({
      outsideRun: await tx.runs.get("run_other"),
      run: await tx.runs.get(runId),
    }));
  const before = await readRuns(backend);
  strictEqual(before.outsideRun?.status, "running");
  ok(before.run);
  strictEqual(before.run.status, "running");
  const { createdTurnNodesCbor } = before.run;
  ok(before.run.pendingSignalsCbor);
  ok(before.run.pendingSignalsCbor.length > 0);
  if (ownership === "leased") {
    strictEqual(before.run.executionOwnerId, "owner-rewind");
    ok(before.run.fencingToken !== undefined);
    ok(before.run.leaseExpiresAtMs !== undefined);
    strictEqual(before.run.leaseExpiresAtMs, created.leaseExpiresAtMs);
  } else {
    strictEqual(before.run.executionOwnerId, undefined);
  }
  deepStrictEqual(await kernel.staging.current(runId), [staged.stagedResult]);

  const { archiveBranch, branch } = await kernel.branch.setHead(
    branchId,
    rootTurnNodeHash
  );
  ok(archiveBranch);
  strictEqual(archiveBranch.headTurnNodeHash, oldHead);
  strictEqual(branch.headTurnNodeHash, rootTurnNodeHash);

  const assertRewound = async (store: RuntimeBackend) => {
    const reader = createRuntimeKernel({ backend: store });
    const archive = await store.transact(
      async (tx) => await tx.branches.get(archiveBranch.branchId)
    );
    ok(archive);
    strictEqual(archive.archivedFromBranchId, branchId);
    strictEqual(archive.headTurnNodeHash, oldHead);
    const original = await reader.branch.get(branchId);
    strictEqual(original?.headTurnNodeHash, rootTurnNodeHash);
    deepStrictEqual(await reader.staging.current(runId), []);
    const { outsideRun, run } = await readRuns(store);
    deepStrictEqual(outsideRun, before.outsideRun);
    ok(run);
    strictEqual(run.status, "failed");
    deepStrictEqual(run.createdTurnNodesCbor, createdTurnNodesCbor);
    for (const field of [
      "executionOwnerId",
      "fencingToken",
      "leaseExpiresAtMs",
      "pendingSignalsCbor",
    ]) {
      strictEqual(Object.hasOwn(run, field), false, field);
    }
  };
  await assertRewound(backend);
  return assertRewound;
};
