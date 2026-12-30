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
import { AsyncLocalStorage } from "node:async_hooks";

import { seedThread } from "../../../runtime/test/turn-order-histories.js";
import { createMemoryBackend, createMemoryScopeStore } from "../src/index.js";
import type { MemoryScopeStore } from "../src/index.js";
import type { BackendState } from "../src/lib/memory-backend-types.js";

const scope = "point-read";
const now = () => 1000;

const editSnapshot = async <T>(
  store: MemoryScopeStore,
  edit: (state: BackendState) => T
): Promise<T> =>
  // oxlint-disable-next-line require-await -- The queue requires a Promise even for synchronous test edits.
  await store.runExclusive(scope, async () => edit(store.getState(scope)));

// Drafts copy the Map but share immutable rows. Count Thread selection and
// identity checks separately so rescanning a shared start also trips the bound.
const countRead = async (
  store: MemoryScopeStore,
  read: () => Promise<Uint8Array | null>
) => {
  const visits = { threads: 0, identities: 0 };
  const original = await editSnapshot(store, ({ turns }) => {
    const rows = [...turns];
    turns.clear();
    for (const [id, row] of rows.toReversed()) {
      turns.set(id, {
        ...row,
        get threadId() {
          visits.threads += 1;
          return row.threadId;
        },
        get turnId() {
          visits.identities += 1;
          return row.turnId;
        },
      });
    }
    return rows;
  });
  try {
    const result = await read();
    return { result, ...visits };
  } finally {
    await editSnapshot(store, ({ turns }) => {
      turns.clear();
      for (const [id, row] of original) {
        turns.set(id, row);
      }
    });
  }
};

for (const advancing of [false, true]) {
  for (const width of [128, 4]) {
    const shape = advancing ? "advancing" : "shared";
    test(`point reads bound predecessor visits for ${shape} starts with ${width} Turns per Thread`, async () => {
      const store = createMemoryScopeStore();
      const backend = createMemoryBackend({
        store,
        asyncContext: new AsyncLocalStorage(),
        now,
        scope,
      });
      const { kernel, root, schemaId } = await seedThread(backend, now);
      const bytes = new Uint8Array([5, 9, 33, 224]);
      const hit = await kernel.store.put(bytes);
      const miss = hit.slice(0, -1) + (hit.endsWith("0") ? "1" : "0");
      let start = root;
      let parent: string | null = null;
      let thread = "thread";
      let branch = "main";
      /* oxlint-disable no-await-in-loop -- Each insertion depends on the prior committed head. */
      for (let n = 1; n <= 128; n += 1) {
        if (n > 1 && (n - 1) % width === 0) {
          thread = `thread-${n}`;
          branch = `branch-${n}`;
          const next = await kernel.thread.create(thread, schemaId, branch);
          start = next.rootTurnNodeHash;
          parent = null;
        }
        const id = `turn-${500 - n}`;
        await kernel.turn.create(id, thread, branch, parent, start);
        if (advancing) {
          await kernel.run.create(id, id, branch, schemaId, start, [
            { id: "step", deterministic: false, sideEffects: false },
          ]);
          const checkpoint = await kernel.run.completeStep(id, "step");
          await kernel.run.complete(id, "completed");
          if (
            checkpoint.turnNodeHash === undefined ||
            checkpoint.turnNodeHash === start
          ) {
            throw new Error("Checkpoint did not advance the Turn");
          }
          start = checkpoint.turnNodeHash;
        }
        parent = id;
        if (![8, 16, 32, 64, 128].includes(n)) {
          continue;
        }
        const found = await countRead(
          store,
          async () => await kernel.store.get(hit)
        );
        const absent = await countRead(
          store,
          async () => await kernel.store.get(miss)
        );
        expect(found.result).toEqual(bytes);
        expect(absent.result).toBeNull();
        for (const { threads, identities } of [found, absent]) {
          expect(threads).toBeGreaterThanOrEqual(n);
          expect(identities).toBeGreaterThanOrEqual(n);
          expect(threads).toBeLessThanOrEqual(10 * n);
          expect(identities).toBeLessThanOrEqual(16 * n);
        }
      }
      /* oxlint-enable no-await-in-loop */
    });
  }
}

test("point reads and reclamation validate only committed predecessors", async () => {
  const store = createMemoryScopeStore();
  const backend = createMemoryBackend({
    store,
    asyncContext: new AsyncLocalStorage(),
    now,
    scope,
  });
  const { kernel, root } = await seedThread(backend, now);
  const bytes = new Uint8Array([7, 11]);
  const hit = await kernel.store.put(bytes);
  await kernel.turn.create("z", "thread", "main", null, root);
  await kernel.turn.create("a", "thread", "main", "z", root);
  const draft = {
    threadId: "thread",
    branchId: "main",
    startTurnNodeHash: root,
    headTurnNodeHash: root,
    createdAtMs: now(),
    updatedAtMs: now(),
    turnId: "draft",
    parentTurnId: "a",
  };
  const insert = async (parentTurnId: string) => {
    await backend.transact(async (tx) => {
      await tx.turns.set({ ...draft, parentTurnId });
    });
  };
  await expect(insert("z")).rejects.toMatchObject({
    code: "memory_backend_turn_parent_not_immediate_predecessor",
    details: { candidateParentTurnIds: ["z", "a"], expectedParentTurnId: "a" },
  });
  await expect(insert("absent")).rejects.toMatchObject({
    code: "missing_turn_reference",
  });
  await expect(
    backend.transact(async (tx) => {
      await tx.turns.set(draft);
      throw new Error("abort draft");
    })
  ).rejects.toThrow("abort draft");
  expect(await kernel.store.get(hit)).toEqual(bytes);
  expect(await kernel.turn.get("draft")).toBeNull();
  await kernel.turn.create("later", "thread", "main", "a", root);
  await kernel.maintenance.reclaim();
  const committed = await backend.transact(
    async (tx) => await tx.turns.listByThread("thread")
  );
  expect(committed.map((turn) => [turn.turnId, turn.parentTurnId])).toEqual([
    ["z", null],
    ["a", "z"],
    ["later", "a"],
  ]);
});

test("a point read rejects a future fork parent even with reversed physical order", async () => {
  const store = createMemoryScopeStore();
  const backend = createMemoryBackend({
    store,
    asyncContext: new AsyncLocalStorage(),
    now,
    scope,
  });
  const { kernel, root } = await seedThread(backend, now);
  const hit = await kernel.store.put(new Uint8Array([1]));
  await kernel.turn.create("first", "thread", "main", null, root);
  await kernel.branch.create("fork", "thread", root);
  await kernel.turn.create("child", "thread", "fork", "first", root);
  await kernel.turn.create("later", "thread", "main", "first", root);
  await editSnapshot(store, (state) => {
    state.turns = new Map([...state.turns].toReversed());
    state.turnOrdinals = new Map([...state.turnOrdinals].toReversed());
  });
  expect(await kernel.store.get(hit)).toEqual(new Uint8Array([1]));
  await editSnapshot(store, ({ turns }) => {
    const child = turns.get("child");
    if (!child) {
      throw new Error("Missing fork Turn");
    }
    turns.set("child", { ...child, parentTurnId: "later" });
  });
  await expect(kernel.store.get(hit)).rejects.toMatchObject({
    code: "memory_backend_turn_parent_not_immediate_predecessor",
    details: {
      candidateParentTurnIds: [],
      expectedParentTurnId: null,
      parentTurnId: "later",
      turnId: "child",
    },
  });
});
