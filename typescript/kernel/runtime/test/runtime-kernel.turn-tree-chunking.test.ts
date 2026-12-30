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

import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { hashKernelRecord } from "@tuvren/kernel-protocol";
import type { RuntimeBackend } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { mapSequential } from "../src/lib/runtime-kernel-async.ts";
import { decodeHashArray } from "../src/lib/runtime-kernel-storage.ts";
import { createThreadFixture } from "./runtime-kernel-test-helpers.ts";

const THRESHOLD = 32;

const seededHashes = async (count: number, seed: string): Promise<string[]> => {
  const hashes: string[] = [];
  for await (const hash of mapSequential(
    Array.from({ length: count }, (_, index) => index),
    async (index) => await hashKernelRecord(`${seed}-${index}`)
  )) {
    hashes.push(hash);
  }
  return hashes;
};

const incorporateOneMessage = async (
  kernel: ReturnType<typeof createRuntimeKernel>,
  treeHash: string,
  objectHash: string,
  taskId: string
): Promise<string> =>
  await kernel.tree.incorporate(treeHash, [
    {
      objectHash,
      objectType: "message",
      status: "completed",
      taskId,
      timestamp: 1,
    },
  ]);

const growMessagesOneAtATime = async (
  kernel: ReturnType<typeof createRuntimeKernel>,
  startTreeHash: string,
  hashes: string[]
): Promise<string> => {
  let treeHash = startTreeHash;

  for await (const grownTreeHash of mapSequential(
    hashes.entries(),
    async ([index, hash]) =>
      await incorporateOneMessage(kernel, treeHash, hash, `task_${index}`)
  )) {
    treeHash = grownTreeHash;
  }

  return treeHash;
};

const rootTurnTreeHashOf = async (
  kernel: ReturnType<typeof createRuntimeKernel>,
  rootTurnNodeHash: string
): Promise<string> => {
  const rootNode = await kernel.node.get(rootTurnNodeHash);

  if (rootNode === null) {
    throw new Error("expected the fixture's root turn node to exist");
  }

  return rootNode.turnTreeHash;
};

/**
 * Wraps a RuntimeBackend so every RuntimeBackendTx.orderedPathChunks.put call
 * is counted. RuntimeBackend implementations (MemoryBackend, SqliteBackend,
 * PostgresBackend) are plain classes that define capabilities/health/transact
 * on the prototype, not as own properties, so `{ ...inner }` would silently
 * drop those methods. Only capabilities/health/transact are exercised by the
 * write paths under test, and both are optional on RuntimeBackend, so this
 * wrapper only forwards what it needs instead of spreading `inner`.
 */
const withCountingOrderedPathChunkPuts = (
  inner: RuntimeBackend
): {
  backend: RuntimeBackend;
  putCount: () => number;
} => {
  let count = 0;
  const backend: RuntimeBackend = {
    capabilities: () => inner.capabilities(),
    health: async () => await inner.health(),
    transact: async (work) =>
      await inner.transact(
        async (tx) =>
          await work({
            ...tx,
            orderedPathChunks: {
              ...tx.orderedPathChunks,
              put: async (record) => {
                count += 1;
                await tx.orderedPathChunks.put(record);
              },
            },
          })
      ),
  };
  return { backend, putCount: () => count };
};

describe("createRuntimeKernel chunk-aware TurnTree caller writes", () => {
  test("checkpoints preserve supplied trees, interleaved path order and earlier chunks across batches", async () => {
    const { backend, putCount } = withCountingOrderedPathChunkPuts(
      createMemoryBackend({ asyncContext: new AsyncLocalStorage() })
    );
    const kernel = createRuntimeKernel({ backend, now: () => 1 });
    const schemaId = await kernel.schema.register({
      incorporationRules: [
        { objectType: "message", targetPath: "messages" },
        { objectType: "reply", targetPath: "replies" },
        { objectType: "summary", targetPath: "summary" },
      ],
      paths: [
        { collection: "ordered", path: "messages" },
        { collection: "ordered", path: "replies" },
        { collection: "ordered", path: "untouched" },
        { collection: "single", path: "summary" },
      ],
      schemaId: "schema_checkpoint_chunks",
    });
    const { threadId, branchId, rootTurnNodeHash } = await kernel.thread.create(
      "thread_chunks",
      schemaId,
      "branch_chunks"
    );
    const { turnId } = await kernel.turn.create(
      "turn_chunks",
      threadId,
      branchId,
      null,
      rootTurnNodeHash
    );
    const { runId } = await kernel.run.create(
      "run_chunks",
      turnId,
      branchId,
      schemaId,
      rootTurnNodeHash,
      ["seed", "cross", "extend"].map((id) => ({
        deterministic: false,
        id,
        sideEffects: true,
      }))
    );

    const checkpoint = async (step: string, treeHash?: string) => {
      await kernel.run.beginStep(runId, step);
      const stage = async (key: string, objectType: string) => {
        const taskId = `${step}_${key}`;
        const { stagedResult } = await kernel.staging.stage(
          runId,
          new TextEncoder().encode(taskId),
          taskId,
          objectType,
          "completed"
        );
        return stagedResult;
      };
      // All timestamps tie; stage in reverse task-key order.
      const lastSummary = await stage("f", "summary");
      const secondReply = await stage("e", "reply");
      const secondMessage = await stage("d", "message");
      const firstSummary = await stage("c", "summary");
      const firstReply = await stage("b", "reply");
      const firstMessage = await stage("a", "message");
      const result = await kernel.run.completeStep(
        runId,
        step,
        undefined,
        undefined,
        treeHash
      );
      expect(result.checkpointed).toBe(true);
      if (result.turnNodeHash === undefined) {
        throw new Error("missing checkpoint hash");
      }
      const node = await kernel.node.get(result.turnNodeHash);
      if (node === null) {
        throw new Error("missing checkpoint node");
      }
      expect(node.consumedStagedResults).toEqual([
        firstMessage,
        firstReply,
        firstSummary,
        secondMessage,
        secondReply,
        lastSummary,
      ]);
      expect(await kernel.staging.current(runId)).toEqual([]);
      return {
        hash: node.turnTreeHash,
        manifest: await kernel.tree.manifest(node.turnTreeHash),
        messages: [firstMessage.objectHash, secondMessage.objectHash],
        replies: [firstReply.objectHash, secondReply.objectHash],
        results: node.consumedStagedResults,
        summary: lastSummary.objectHash,
      };
    };

    const initial = {
      messages: await seededHashes(THRESHOLD - 1, "messages"),
      replies: await seededHashes(THRESHOLD, "replies"),
      summary: await hashKernelRecord("original summary"),
      untouched: await seededHashes(2, "untouched"),
    };
    const supplied = await kernel.tree.create(schemaId, initial);
    const seed = await checkpoint("seed", supplied);
    expect(seed.hash).toBe(supplied);
    expect(seed.manifest).toEqual(initial);

    const cross = await checkpoint("cross");
    const crossed = {
      messages: [...initial.messages, ...cross.messages],
      replies: [...initial.replies, ...cross.replies],
      summary: cross.summary,
      untouched: initial.untouched,
    };
    expect(cross.manifest).toEqual(crossed);
    expect(await kernel.tree.incorporate(supplied, cross.results)).toBe(
      cross.hash
    );

    const before = putCount();
    const extend = await checkpoint("extend");
    expect(putCount() - before).toBe(2);
    const extended = {
      messages: [...crossed.messages, ...extend.messages],
      replies: [...crossed.replies, ...extend.replies],
      summary: extend.summary,
      untouched: initial.untouched,
    };
    expect(extend.manifest).toEqual(extended);
    expect(await kernel.tree.create(schemaId, extended)).toBe(extend.hash);
    expect(seed.manifest).toEqual(initial);
    expect(cross.manifest).toEqual(crossed);
    expect(await kernel.tree.manifest(supplied)).toEqual(initial);
    expect(await kernel.tree.manifest(cross.hash)).toEqual(crossed);

    const checkChunks = async (hash: string, path: string, items: string[]) => {
      const row = await backend.transact(
        async (tx) => await tx.turnTreePaths.get(hash, path)
      );
      if (row?.orderedEncoding !== "chunked") {
        throw new Error(`expected chunked ${path}`);
      }
      expect(row.orderedCount).toBe(items.length);
      expect(decodeHashArray(row.orderedChunkListCbor)).toEqual([
        await hashKernelRecord(items.slice(0, THRESHOLD)),
        await hashKernelRecord(items.slice(THRESHOLD)),
      ]);
    };
    await checkChunks(cross.hash, "messages", crossed.messages);
    await checkChunks(cross.hash, "replies", crossed.replies);
    await checkChunks(extend.hash, "messages", extended.messages);
    await checkChunks(extend.hash, "replies", extended.replies);
  });

  test("resolved manifest values match the pre-optimization full-flat-resubmission baseline", async () => {
    const fixture = await createThreadFixture();
    const rootTurnTreeHash = await rootTurnTreeHashOf(
      fixture.kernel,
      fixture.rootTurnNodeHash
    );
    const hashes = await seededHashes(THRESHOLD + 8, "correctness");

    const grownTreeHash = await growMessagesOneAtATime(
      fixture.kernel,
      rootTurnTreeHash,
      hashes
    );

    const resolvedViaIncorporate = await fixture.kernel.tree.resolve(
      grownTreeHash,
      "messages"
    );

    // What today's (unoptimized) caller would have submitted: the full flat
    // items array in one shot, via the base-less tree.create surface.
    const unoptimizedTreeHash = await fixture.kernel.tree.create(
      fixture.schemaId,
      {
        "context.manifest": null,
        messages: hashes,
      }
    );
    const resolvedViaFlat = await fixture.kernel.tree.resolve(
      unoptimizedTreeHash,
      "messages"
    );

    expect(resolvedViaIncorporate).toEqual(hashes);
    expect(resolvedViaFlat).toEqual(hashes);
    expect(resolvedViaIncorporate).toEqual(resolvedViaFlat);

    const manifest = await fixture.kernel.tree.manifest(grownTreeHash);
    expect(manifest.messages).toEqual(hashes);

    const storedPath = await fixture.backend.transact(
      async (tx) => await tx.turnTreePaths.get(grownTreeHash, "messages")
    );
    expect(storedPath?.collectionKind).toBe("ordered");
    if (storedPath?.collectionKind === "ordered") {
      expect(storedPath.orderedEncoding).toBe("chunked");
      expect(storedPath.orderedCount).toBe(hashes.length);
    }
  });

  test("collections at or below the chunking threshold keep the flat encoding unchanged", async () => {
    const fixture = await createThreadFixture();
    const rootTurnTreeHash = await rootTurnTreeHashOf(
      fixture.kernel,
      fixture.rootTurnNodeHash
    );
    const hashes = await seededHashes(THRESHOLD - 5, "below-threshold");

    const treeHash = await growMessagesOneAtATime(
      fixture.kernel,
      rootTurnTreeHash,
      hashes
    );

    const storedPath = await fixture.backend.transact(
      async (tx) => await tx.turnTreePaths.get(treeHash, "messages")
    );
    expect(storedPath?.collectionKind).toBe("ordered");
    if (storedPath?.collectionKind === "ordered") {
      expect(storedPath.orderedEncoding).toBe("flat");
      expect(storedPath.orderedCount).toBe(hashes.length);
    }

    const resolved = await fixture.kernel.tree.resolve(treeHash, "messages");
    expect(resolved).toEqual(hashes);
  });

  test("single-item appends past the threshold trigger exactly one new orderedPathChunks.put, not a full re-chunk", async () => {
    const { backend, putCount } = withCountingOrderedPathChunkPuts(
      createMemoryBackend({ asyncContext: new AsyncLocalStorage() })
    );
    const fixture = await createThreadFixture({ backend });
    const rootTurnTreeHash = await rootTurnTreeHashOf(
      fixture.kernel,
      fixture.rootTurnNodeHash
    );

    const steadyStateAppendCount = 6;
    const totalItems = THRESHOLD + 1 + steadyStateAppendCount;
    const hashes = await seededHashes(totalItems, "proportionality");

    // The threshold crossing itself (a flat prior being promoted to chunked
    // for the first time) re-chunks the whole collection, exactly like
    // today's unoptimized behavior — this is Gherkin Scenario 2's territory,
    // not Scenario 1's. Grow past that crossing first without asserting put
    // counts, then assert the "exactly one put per append" claim only once
    // a chunked prior genuinely exists (steady state).
    const crossingCount = THRESHOLD + 1;
    let treeHash = rootTurnTreeHash;

    for await (const grownTreeHash of mapSequential(
      hashes.slice(0, crossingCount).entries(),
      async ([index, hash]) =>
        await incorporateOneMessage(
          fixture.kernel,
          treeHash,
          hash,
          `crossing_task_${index}`
        )
    )) {
      treeHash = grownTreeHash;
    }

    const storedAfterCrossing = await backend.transact(
      async (tx) => await tx.turnTreePaths.get(treeHash, "messages")
    );
    expect(storedAfterCrossing?.collectionKind).toBe("ordered");
    if (storedAfterCrossing?.collectionKind === "ordered") {
      expect(storedAfterCrossing.orderedEncoding).toBe("chunked");
    }

    for await (const { grownTreeHash, previousPutCount } of mapSequential(
      hashes.slice(crossingCount).entries(),
      async ([offset, hash]) => {
        const index = crossingCount + offset;
        const before = putCount();
        treeHash = await incorporateOneMessage(
          fixture.kernel,
          treeHash,
          hash,
          `steady_state_task_${index}`
        );
        return { grownTreeHash: treeHash, previousPutCount: before };
      }
    )) {
      treeHash = grownTreeHash;
      const after = putCount();
      expect(after - previousPutCount).toBe(1);
    }

    const resolved = await fixture.kernel.tree.resolve(treeHash, "messages");
    expect(resolved).toEqual(hashes);
  });

  test("a single batched incorporate call spanning more than one new chunk resolves correctly", async () => {
    const fixture = await createThreadFixture();
    const rootTurnTreeHash = await rootTurnTreeHashOf(
      fixture.kernel,
      fixture.rootTurnNodeHash
    );

    // Grow one at a time to a partial second chunk (40 items: chunk[0] full
    // at 32, chunk[1] partial at 8) so a genuinely chunked, non-full-only
    // prior exists to append onto.
    const priorHashes = await seededHashes(40, "batch-prior");
    const priorTreeHash = await growMessagesOneAtATime(
      fixture.kernel,
      rootTurnTreeHash,
      priorHashes
    );

    const storedPrior = await fixture.backend.transact(
      async (tx) => await tx.turnTreePaths.get(priorTreeHash, "messages")
    );
    expect(storedPrior?.collectionKind).toBe("ordered");
    if (storedPrior?.collectionKind === "ordered") {
      expect(storedPrior.orderedEncoding).toBe("chunked");
      expect(storedPrior.orderedCount).toBe(priorHashes.length);
    }

    // One incorporate call staging 30 results at once: the delta (40 -> 70)
    // spans the existing partial chunk[1] (8/32 items) plus a brand new
    // chunk[2], so toStoredTurnTreePathChunkAware's new-chunk loop must
    // iterate more than once in this single call.
    const batchHashes = await seededHashes(30, "batch-delta");
    const grownTreeHash = await fixture.kernel.tree.incorporate(
      priorTreeHash,
      batchHashes.map((objectHash, index) => ({
        objectHash,
        objectType: "message",
        status: "completed" as const,
        taskId: `batch_task_${index}`,
        timestamp: 1,
      }))
    );

    const expected = [...priorHashes, ...batchHashes];
    const resolved = await fixture.kernel.tree.resolve(
      grownTreeHash,
      "messages"
    );
    expect(resolved).toEqual(expected);

    const storedGrown = await fixture.backend.transact(
      async (tx) => await tx.turnTreePaths.get(grownTreeHash, "messages")
    );
    expect(storedGrown?.collectionKind).toBe("ordered");
    if (storedGrown?.collectionKind === "ordered") {
      expect(storedGrown.orderedEncoding).toBe("chunked");
      expect(storedGrown.orderedCount).toBe(expected.length);
    }

    // Cross-check against the unoptimized baseline (a base-less tree.create
    // submitting the full flat array in one shot) to prove the multi-chunk
    // delta path resolves identically to a full re-chunk.
    const baselineTreeHash = await fixture.kernel.tree.create(
      fixture.schemaId,
      {
        "context.manifest": null,
        messages: expected,
      }
    );
    expect(grownTreeHash).toBe(baselineTreeHash);
    const resolvedBaseline = await fixture.kernel.tree.resolve(
      baselineTreeHash,
      "messages"
    );
    expect(resolvedBaseline).toEqual(expected);
  });
});
