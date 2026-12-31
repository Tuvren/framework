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

import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";

import type { RuntimeBackend, StoredTurn } from "@tuvren/kernel-protocol";

import fixture from "../../../../spec/conformance/kernel/fixtures/lineage/turn-order.json" with { type: "json" };
import { createRuntimeKernel } from "../src/index.js";

interface Store extends RuntimeBackend {
  close?: () => Promise<void>;
  fsck?: () => Promise<{ ok: boolean }>;
}
type Open = (now: () => number, scope?: string) => Store;
const { histories, variants, matrix, threadId, tieMs } = fixture.input;
type History = keyof typeof histories;
const actions: Record<string, (typeof histories)[History]> = histories;
const clocks: Record<string, (typeof variants)[keyof typeof variants]> =
  variants;
const committed: Record<string, number[]> = fixture.expected.committedSlots;
export const turnCases = Object.entries(matrix).flatMap(([history, names]) =>
  names.map((variant) => ({ history, variant }))
);

export const seedThread = async (
  backend: RuntimeBackend,
  now: () => number
) => {
  const kernel = createRuntimeKernel({ backend, now });
  const schemaId = await kernel.schema.register({
    incorporationRules: [{ objectType: "message", targetPath: "messages" }],
    paths: [{ collection: "ordered", path: "messages" }],
    schemaId: "ordered-turns",
  });
  const root = await kernel.thread.create(threadId, schemaId, "main");
  return { kernel, schemaId, root: root.rootTurnNodeHash };
};

const verifyPrefix = async (
  backend: Store,
  now: () => number,
  ids: string[],
  rows: Map<string, StoredTurn>
) => {
  const kernel = createRuntimeKernel({ backend, now });
  await backend.transact(async (tx) => {
    deepStrictEqual(await tx.turns.listByThread(threadId), [...rows.values()]);
    /* oxlint-disable no-await-in-loop -- Read every attempted and absent ID in the same draft. */
    for (const id of ids) {
      deepStrictEqual(await tx.turns.get(id), rows.get(id) ?? null);
    }
    /* oxlint-enable no-await-in-loop */
  });
  await Promise.all(
    ids.map(async (id) => {
      const row = rows.get(id);
      const turn = await kernel.turn.get(id);
      if (!row) {
        strictEqual(turn, null);
        return;
      }
      const { createdAtMs, updatedAtMs, ...logical } = row;
      deepStrictEqual(turn, logical);
    })
  );
};

export const checkTurnHistory = async (
  open: Open,
  history: string,
  variant: string
) => {
  const { ids, tied } = clocks[variant];
  let time = tieMs;
  const now = () => time;
  let backend = open(now);
  const rows = new Map<string, StoredTurn>();
  const verify = async () => {
    await verifyPrefix(backend, now, ids, rows);
  };
  try {
    const { kernel, schemaId, root } = await seedThread(backend, now);
    const nodes: Record<string, string> = { R: root };
    /* oxlint-disable no-await-in-loop -- Each action consumes the preceding committed prefix. */
    for (const step of actions[history]) {
      const timestamp = tied ? tieMs : step.atMs;
      time = timestamp;
      const node = nodes[step.node];
      if (!("slot" in step) || step.slot === undefined) {
        strictEqual(step.action, "fork");
        await kernel.branch.create("fork", threadId, node);
      } else {
        const id = ids[step.slot];
        if ("branch" in step && step.branch !== undefined) {
          ok(step.parent !== undefined);
          const parent = step.parent === null ? null : ids[step.parent];
          const create = kernel.turn.create(
            id,
            threadId,
            step.branch,
            parent,
            node
          );
          const row = {
            turnId: id,
            threadId,
            branchId: step.branch,
            parentTurnId: parent,
            startTurnNodeHash: node,
            headTurnNodeHash: node,
            createdAtMs: time,
            updatedAtMs: timestamp,
          };
          if ("error" in step && step.error !== undefined) {
            await rejects(create, { code: step.error });
            await rejects(
              backend.transact(async (tx) => {
                await tx.turns.set(row);
              }),
              /immediately previous semantic turn/u
            );
          } else {
            await create;
            rows.set(id, row);
          }
        } else {
          const row = rows.get(id);
          ok(row);
          if ("error" in step && step.error !== undefined) {
            await rejects(kernel.turn.updateHead(id, node), {
              code: step.error,
            });
            await rejects(
              backend.transact(async (tx) => {
                await tx.turns.set({
                  ...row,
                  headTurnNodeHash: node,
                  updatedAtMs: timestamp,
                });
              }),
              /chain contiguously|immediately previous semantic turn/u
            );
          } else {
            strictEqual(step.action, "checkpoint");
            await kernel.run.create(
              id,
              id,
              row.branchId,
              schemaId,
              row.headTurnNodeHash,
              [{ deterministic: false, id: "step", sideEffects: false }]
            );
            const checkpoint = await kernel.run.completeStep(id, "step");
            ok(checkpoint.turnNodeHash !== undefined);
            await kernel.run.complete(id, "completed");
            nodes[step.node] = checkpoint.turnNodeHash;
            rows.set(id, {
              ...row,
              headTurnNodeHash: checkpoint.turnNodeHash,
              updatedAtMs: timestamp,
            });
          }
        }
      }
      await verify();
    }
    /* oxlint-enable no-await-in-loop */
    deepStrictEqual(
      [...rows.keys()],
      committed[history].map((slot) => ids[slot])
    );
    if (backend.fsck) {
      deepStrictEqual(await backend.fsck(), { ok: true });
      await backend.close?.();
      backend = open(now);
      await verify();
      deepStrictEqual(await backend.fsck?.(), { ok: true });
    }
    await createRuntimeKernel({ backend, now }).maintenance.reclaim();
    await verify();
    if (backend.fsck) {
      deepStrictEqual(await backend.fsck(), { ok: true });
    }
  } finally {
    await backend.close?.();
  }
};

const now = () => tieMs;

export const checkTurnDrafts = async (open: Open) => {
  const first = open(now, "first");
  const second = open(now, "second");
  try {
    const { root, kernel, schemaId } = await seedThread(first, now);
    const other = await seedThread(second, now);
    const parent = {
      turnId: "z",
      threadId,
      branchId: "main",
      parentTurnId: null,
      startTurnNodeHash: root,
      headTurnNodeHash: root,
      createdAtMs: tieMs,
      updatedAtMs: tieMs,
    };
    const child = { ...parent, turnId: "a", parentTurnId: "z" };
    const write = async (abort: boolean) => {
      await first.transact(async (tx) => {
        await tx.turns.set(parent);
        await tx.turns.set(child);
        await tx.turns.set(parent);
        deepStrictEqual(await tx.turns.listByThread(threadId), [parent, child]);
        if (abort) {
          throw new Error("abort draft");
        }
      });
    };
    await rejects(write(true), /abort draft/u);
    strictEqual(await kernel.turn.get("z"), null);
    strictEqual(await kernel.turn.get("a"), null);
    await write(false);
    await kernel.run.create("checkpoint", "z", "main", schemaId, root, [
      { id: "step", deterministic: false, sideEffects: false },
    ]);
    const run = await first.transact(
      async (tx) => await tx.runs.get("checkpoint")
    );
    await rejects(kernel.run.completeStep("checkpoint", "step"), {
      code: "kernel_runtime_turn_head_has_dependent_turns",
    });
    const branch = await kernel.branch.get("main");
    strictEqual(branch?.headTurnNodeHash, root);
    deepStrictEqual(
      await first.transact(async (tx) => await tx.runs.get("checkpoint")),
      run
    );
    const updated = { ...child, updatedAtMs: tieMs + 1 };
    await first.transact(async (tx) => {
      await tx.turns.set(updated);
    });
    await rejects(
      first.transact(async (tx) => {
        await tx.turns.set(child);
      }),
      /updatedAtMs/u
    );
    await kernel.branch.create("fork", threadId, root);
    await kernel.turn.create("fork-source", threadId, "fork", "z", root);
    await rejects(
      first.transact(async (tx) => {
        await tx.turns.set({
          ...child,
          turnId: "stale-fork",
          parentTurnId: "fork-source",
        });
      }),
      /immediately previous semantic turn/u
    );
    await rejects(
      first.transact(async (tx) => {
        await tx.turns.set({ ...parent, turnId: "missing-parent" });
      }),
      /previous semantic turn/u
    );
    await kernel.turn.create("next", threadId, "main", "a", root);
    await other.kernel.turn.create("a", threadId, "main", null, other.root);
    const local = await kernel.turn.get("a");
    const remote = await other.kernel.turn.get("a");
    strictEqual(local?.parentTurnId, "z");
    strictEqual(remote?.parentTurnId, null);
    const independent = await kernel.thread.create(
      "second-thread",
      schemaId,
      "other"
    );
    await kernel.turn.create(
      "independent",
      "second-thread",
      "other",
      null,
      independent.rootTurnNodeHash
    );
    for (const store of [first, second]) {
      if (store.fsck) {
        // oxlint-disable-next-line no-await-in-loop -- Check each Scope independently.
        deepStrictEqual(await store.fsck(), { ok: true });
      }
    }
    deepStrictEqual(
      await first.transact(async (tx) => await tx.turns.listByThread(threadId)),
      [
        parent,
        updated,
        {
          ...parent,
          turnId: "fork-source",
          branchId: "fork",
          parentTurnId: "z",
        },
        { ...child, turnId: "next", parentTurnId: "a" },
      ]
    );
  } finally {
    await first.close?.();
    await second.close?.();
  }
};

/** Reclaim a middle ordinal, leaving a gap before the latest surviving Turn. */
export const checkOrderAfterSweep = async (
  open: Open,
  readPositions?: () => Record<string, number> | Promise<Record<string, number>>
) => {
  let backend = open(now);
  try {
    const { kernel, root, schemaId } = await seedThread(backend, now);
    await kernel.turn.create("z", threadId, "main", null, root);
    await kernel.turn.create("abandoned", threadId, "main", "z", root);
    await kernel.run.create("run", "abandoned", "main", schemaId, root, [
      { id: "step", deterministic: false, sideEffects: false },
    ]);
    await kernel.run.completeStep("run", "step");
    await kernel.run.complete("run", "completed");
    await kernel.branch.setHead("main", root);
    const survivor = await kernel.turn.create("b", threadId, "main", "z", root);
    if (readPositions) {
      const initial = { z: 1, abandoned: 2, b: 3 };
      deepStrictEqual(await readPositions(), initial);
      await backend.transact(async (tx) => {
        const row = await tx.turns.get("b");
        ok(row);
        await tx.turns.set({ ...row, updatedAtMs: tieMs + 1 });
      });
      deepStrictEqual(await readPositions(), initial);
    }
    const summary = await kernel.maintenance.reclaim();
    strictEqual(summary.releasedTurnCount, 1);
    strictEqual(await kernel.turn.get("abandoned"), null);
    deepStrictEqual(await kernel.turn.get("b"), survivor);
    if (readPositions) {
      deepStrictEqual(await readPositions(), { z: 1, b: 3 });
      await backend.close?.();
      backend = open(now);
      const reopened = await backend.transact(
        async (tx) => await tx.turns.get("b")
      );
      strictEqual(reopened?.updatedAtMs, tieMs + 1);
      deepStrictEqual(await readPositions(), { z: 1, b: 3 });
    }
    await createRuntimeKernel({ backend, now }).turn.create(
      "a",
      threadId,
      "main",
      "b",
      root
    );
    if (readPositions) {
      deepStrictEqual(await readPositions(), { z: 1, b: 3, a: 4 });
    }
    const list = await backend.transact(
      async (tx) => await tx.turns.listByThread(threadId)
    );
    deepStrictEqual(
      list.map((turn) => turn.turnId),
      ["z", "b", "a"]
    );
    if (backend.fsck) {
      deepStrictEqual(await backend.fsck(), { ok: true });
    }
  } finally {
    await backend.close?.();
  }
};

export const checkRetainedArchive = async (open: Open) => {
  let backend = open(now);
  try {
    const { kernel, root, schemaId } = await seedThread(backend, now);
    await kernel.turn.create("first", threadId, "main", null, root);
    await kernel.run.create("run", "first", "main", schemaId, root, [
      { id: "step", deterministic: false, sideEffects: false },
    ]);
    const bytes = Uint8Array.of(8, 9);
    const { objectHash } = await kernel.staging.stage(
      "run",
      bytes,
      "task",
      "message",
      "completed"
    );
    const { turnNodeHash: tip } = await kernel.run.completeStep("run", "step");
    ok(tip !== undefined && tip !== root);
    await kernel.run.complete("run", "completed");
    const { archiveBranch } = await kernel.branch.setHead("main", root);
    ok(archiveBranch);
    strictEqual(archiveBranch.headTurnNodeHash, tip);
    const archive = archiveBranch.branchId;
    const parent = await kernel.turn.create(
      "parent",
      threadId,
      archive,
      null,
      root
    );
    await kernel.turn.updateHead("parent", tip);
    const advanced = await kernel.turn.get("parent");
    strictEqual(advanced?.headTurnNodeHash, tip);
    await kernel.turn.updateHead("parent", root);
    deepStrictEqual(await kernel.turn.get("parent"), parent);
    const child = await kernel.turn.create(
      "child",
      threadId,
      "main",
      "parent",
      root
    );
    await rejects(kernel.turn.updateHead("parent", tip), {
      code: "kernel_runtime_turn_head_has_dependent_turns",
    });

    const sweepAndRead = async () => {
      const summary = await createRuntimeKernel({
        backend,
        now,
      }).maintenance.reclaim();
      strictEqual(summary.releasedArchivedBranchCount, 0);
      if (backend.fsck) {
        deepStrictEqual(await backend.fsck(), { ok: true });
        await backend.close?.();
        backend = open(now);
        deepStrictEqual(await backend.fsck?.(), { ok: true });
      }
      const read = createRuntimeKernel({ backend, now });
      deepStrictEqual(await read.turn.get("parent"), parent);
      deepStrictEqual(await read.turn.get("child"), child);
      strictEqual(child.parentTurnId, "parent");
      strictEqual(parent.branchId, archive);
      deepStrictEqual(await read.branch.get(archive), archiveBranch);
      const main = await read.branch.get("main");
      strictEqual(main?.headTurnNodeHash, root);
      const node = await read.node.get(tip);
      ok(node);
      strictEqual(node.hash, tip);
      strictEqual(node.previousTurnNodeHash, root);
      deepStrictEqual(await read.tree.resolve(node.turnTreeHash, "messages"), [
        objectHash,
      ]);
      deepStrictEqual(await read.store.get(objectHash), bytes);
      return read;
    };
    await sweepAndRead();
    const read = await sweepAndRead();
    const next = await read.turn.create(
      "next",
      threadId,
      "main",
      "child",
      root
    );
    strictEqual(next.parentTurnId, "child");
    const list = await backend.transact(
      async (tx) => await tx.turns.listByThread(threadId)
    );
    deepStrictEqual(
      list.map((row) => row.turnId),
      ["first", "parent", "child", "next"]
    );

    // The nested archive shares the retained tip. Only its source reference
    // reaches the source Branch's new, divergent checkpoint.
    await read.branch.create("fork", threadId, tip);
    const { archiveBranch: source } = await read.branch.setHead("fork", root);
    ok(source);
    const { archiveBranch: nested } = await read.branch.setHead(
      source.branchId,
      root
    );
    ok(nested);
    await read.turn.create("diverge", threadId, source.branchId, "next", root);
    await read.run.create(
      "diverge",
      "diverge",
      source.branchId,
      schemaId,
      root,
      [{ id: "step", deterministic: false, sideEffects: false }]
    );
    const { turnNodeHash: other } = await read.run.completeStep(
      "diverge",
      "step"
    );
    ok(other !== undefined && other !== root && other !== tip);
    await read.run.complete("diverge", "completed");
    const after = await sweepAndRead();
    deepStrictEqual(await after.branch.get(nested.branchId), nested);
    const retained = await after.branch.get(source.branchId);
    strictEqual(retained?.headTurnNodeHash, other);
    ok(await after.node.get(other));
  } finally {
    await backend.close?.();
  }
};
