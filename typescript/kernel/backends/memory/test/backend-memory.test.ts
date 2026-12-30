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

import {
  createMemoryBackend,
  createMemoryScopeStore,
} from "@tuvren/backend-memory";
import {
  createHashFromIndex,
  createHashSequence,
  createIncrementingClock as createNowClock,
  createCanonicalKernelTestSchema as createSchema,
  createStoredObjectRecord as createStoredObject,
  createStoredSchemaRecord as createStoredSchema,
  createStoredTurnNodeRecord as createStoredTurnNode,
  createStoredTurnTreeRecord as createStoredTurnTree,
  delay,
} from "@tuvren/backend-testkit";
import { DEFAULT_SCOPE, TuvrenPersistenceError } from "@tuvren/core";
import {
  decodeDeterministicKernelRecord,
  encodeDeterministicKernelRecord,
} from "@tuvren/kernel-protocol";
import type {
  RuntimeBackendTx as KrakenBackendTx,
  StoredBranch,
  StoredObserveAnnotation,
  StoredRun,
  StoredThread,
  StoredTurn,
  StoredTurnTreePath,
  TurnTreeManifest,
} from "@tuvren/kernel-protocol";

import {
  createEmptyState,
  validateCommittedState,
} from "../src/lib/memory-backend-state.js";
import type { BackendState } from "../src/lib/memory-backend-types.js";
import {
  createCanonicalTurnTreePaths,
  rejectionOf,
} from "./backend-memory-test-helpers.js";

test("escaped repository handles throw before returning a promise", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
  let escaped: KrakenBackendTx | undefined;

  await backend.transact(async (tx) => {
    escaped = tx;
    await Promise.resolve();
  });

  if (escaped === undefined) {
    throw new Error("transaction did not expose its repository handle");
  }
  const transactionHandle = escaped;

  let returned: Promise<unknown> | undefined;
  expect(() => {
    returned = transactionHandle.objects.get("missing-object");
  }).toThrow("must not outlive their transaction");
  expect(returned).toBeUndefined();
});

const singlePath = (
  turnTreeHash: string,
  singleHash: string | null
): StoredTurnTreePath => ({
  collectionKind: "single",
  path: "context.manifest",
  singleHash,
  turnTreeHash,
});

const buildCommittedStateWithRun = async (): Promise<{
  runId: string;
  state: BackendState;
}> => {
  const schema = createSchema();
  const turnTree = await createStoredTurnTree(
    schema,
    { "context.manifest": null, messages: [] },
    11
  );
  const paths = createCanonicalTurnTreePaths(turnTree, []);
  const rootNode = await createStoredTurnNode({
    consumedStagedResults: [],
    createdAtMs: 12,
    eventHash: null,
    previousTurnNodeHash: null,
    schemaId: schema.schemaId,
    turnTreeHash: turnTree.hash,
  });
  const thread: StoredThread = {
    createdAtMs: 13,
    rootTurnNodeHash: rootNode.hash,
    schemaId: schema.schemaId,
    threadId: "thread_obs",
  };
  const branch: StoredBranch = {
    branchId: "branch_obs",
    createdAtMs: 14,
    headTurnNodeHash: rootNode.hash,
    threadId: thread.threadId,
    updatedAtMs: 14,
  };
  const turn: StoredTurn = {
    branchId: branch.branchId,
    createdAtMs: 15,
    headTurnNodeHash: rootNode.hash,
    parentTurnId: null,
    startTurnNodeHash: rootNode.hash,
    threadId: thread.threadId,
    turnId: "turn_obs",
    updatedAtMs: 15,
  };
  const run: StoredRun = {
    branchId: branch.branchId,
    createdAtMs: 16,
    createdTurnNodesCbor: encodeDeterministicKernelRecord([]),
    currentStepIndex: 1,
    runId: "run_obs",
    schemaId: schema.schemaId,
    startTurnNodeHash: rootNode.hash,
    status: "completed",
    stepSequenceCbor: encodeDeterministicKernelRecord([
      { deterministic: false, id: "step", sideEffects: false },
    ]),
    turnId: turn.turnId,
    updatedAtMs: 16,
  };

  const state = createEmptyState();
  state.schemas.set(schema.schemaId, createStoredSchema(schema, 10));
  state.turnTrees.set(turnTree.hash, turnTree);
  state.turnTreePaths.set(
    turnTree.hash,
    new Map(paths.map((path) => [path.path, path]))
  );
  state.turnNodes.set(rootNode.hash, rootNode);
  state.threads.set(thread.threadId, thread);
  state.branches.set(branch.branchId, branch);
  state.turnOrdinals.set(turn.turnId, 1);
  state.turns.set(turn.turnId, turn);
  state.runs.set(run.runId, run);
  return { runId: run.runId, state };
};

test("committed Turn positions cover exactly the Turns and are safe and unique per Thread", async () => {
  const { state } = await buildCommittedStateWithRun();
  const turn = state.turns.get("turn_obs");
  if (!turn) {
    throw new Error("Missing seed Turn");
  }
  const validate = () => {
    validateCommittedState(state, state);
  };
  validate();
  state.turnOrdinals.set("extra", 2);
  expect(validate).toThrow(/exactly/u);
  state.turnOrdinals.delete(turn.turnId);
  expect(validate).toThrow(/ordinal/u);
  state.turnOrdinals.clear();
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    state.turnOrdinals.set(turn.turnId, invalid);
    expect(validate).toThrow(/ordinal/u);
  }
  state.turnOrdinals.set(turn.turnId, 1);
  state.turns.set("second", { ...turn, turnId: "second" });
  state.turnOrdinals.set("second", 1);
  expect(validate).toThrow(/duplicate creation ordinal/u);
});

const makeAnnotation = (
  runId: string,
  turnNodeHash: string | null
): StoredObserveAnnotation => ({
  annotationCbor: new Uint8Array([1]),
  annotationHash: createHashFromIndex(20),
  createdAtMs: 20,
  runId,
  turnNodeHash,
});

test("reclaim preserves maintenance diagnostics while commit uses the SPI code", async () => {
  const { state } = await buildCommittedStateWithRun();
  const [thread] = state.threads.values();
  if (thread === undefined) {
    throw new Error("expected a thread");
  }
  const schema = state.schemas.get(thread.schemaId);
  if (schema === undefined) {
    throw new Error("expected a schema");
  }
  const otherSchemaId = "schema_other";
  state.schemas.set(otherSchemaId, { ...schema, schemaId: otherSchemaId });
  state.threads.set(thread.threadId, { ...thread, schemaId: otherSchemaId });
  const store = createMemoryScopeStore();
  store.setState(DEFAULT_SCOPE, state);
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
    store,
  });

  if (backend.reclaim === undefined) {
    throw new Error("expected reclamation support");
  }
  const maintenanceError = await rejectionOf(backend.reclaim());
  expect(maintenanceError).toBeInstanceOf(TuvrenPersistenceError);
  expect(maintenanceError).toMatchObject({
    code: "memory_backend_thread_schema_mismatch",
    details: { threadId: thread.threadId },
  });
  expect(store.getState(DEFAULT_SCOPE)).toBe(state);

  const commitError = await rejectionOf(backend.transact(async () => {}));
  expect(commitError).toBeInstanceOf(TuvrenPersistenceError);
  expect(commitError).toMatchObject({
    code: "thread_schema_mismatch",
    details: { threadId: thread.threadId },
  });
  expect(store.getState(DEFAULT_SCOPE)).toBe(state);
});

test("a rejected write keeps its canonical reference code and rolls back", async () => {
  const { runId, state } = await buildCommittedStateWithRun();
  const store = createMemoryScopeStore();
  store.setState(DEFAULT_SCOPE, state);
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
    store,
  });
  const missingHash = createHashFromIndex(900);

  const error = await rejectionOf(
    backend.transact(async (tx) => {
      await tx.stagedResults.set({
        createdAtMs: 18,
        objectHash: missingHash,
        objectType: "application/octet-stream",
        runId,
        status: "completed",
        taskId: "task",
      });
    })
  );
  expect(error).toMatchObject({
    code: "missing_object_reference",
    details: { hash: missingHash, label: "record.objectHash" },
    message: "record.objectHash must reference an existing object",
  });
  expect(store.getState(DEFAULT_SCOPE)).toBe(state);
  expect(state.stagedResults.size).toBe(0);
});

test("reclaim retains the terminal-run maintenance diagnostic", async () => {
  const { runId, state } = await buildCommittedStateWithRun();
  const object = await createStoredObject(new Uint8Array([1, 2, 3]), 17);
  state.objects.set(object.hash, object);
  state.stagedResults.set(
    runId,
    new Map([
      [
        "task",
        {
          createdAtMs: 18,
          objectHash: object.hash,
          objectType: "application/octet-stream",
          runId,
          status: "completed",
          taskId: "task",
        },
      ],
    ])
  );
  const store = createMemoryScopeStore();
  store.setState(DEFAULT_SCOPE, state);
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
    store,
  });

  if (backend.reclaim === undefined) {
    throw new Error("expected reclamation support");
  }
  const maintenanceError = await rejectionOf(backend.reclaim());
  expect(maintenanceError).toMatchObject({
    code: "memory_backend_run_has_terminal_staged_results",
    details: { runId },
  });
  expect(store.getState(DEFAULT_SCOPE)).toBe(state);
  const commitError = await rejectionOf(backend.transact(async () => {}));
  expect(commitError).toMatchObject({
    code: "staged_result_run_not_running",
    details: { runId },
  });
});

describe("@tuvren/backend-memory capabilities", () => {
  test("advertises non-support for the shared lease clock (single-writer)", () => {
    // The in-process reference backend has no cross-owner contention, so it keeps
    // the in-process clock rather than serving as an authoritative shared lease
    // clock (ADR-0050, kernel spec §5.2).
    expect(
      createMemoryBackend({
        asyncContext: new AsyncLocalStorage(),
      }).capabilities()["shared-lease-clock"]
    ).toBe(false);
  });
});

describe("@tuvren/backend-memory", () => {
  test("clones stored bytes defensively", async () => {
    const backend = createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
    });
    const objectRecord = await createStoredObject(new Uint8Array([1, 2, 3]), 1);

    await backend.transact(async (tx) => {
      await tx.objects.put(objectRecord);
    });

    objectRecord.bytes[0] = 99;

    await backend.transact(async (tx) => {
      const firstRead = await tx.objects.get(objectRecord.hash);
      if (firstRead === null) {
        throw new Error("expected stored object");
      }

      firstRead.bytes[1] = 88;
      const secondRead = await tx.objects.get(objectRecord.hash);
      if (secondRead === null) {
        throw new Error("expected stored object");
      }

      expect([...secondRead.bytes]).toEqual([1, 2, 3]);
    });
  });

  test("serializes concurrent transactions and rejects nested transactions", async () => {
    const backend = createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
    });
    const order: string[] = [];

    const firstTransaction = backend.transact(async () => {
      order.push("first:start");
      await delay(20);
      order.push("first:end");
    });
    const secondTransaction = backend.transact(async () => {
      order.push("second:start", "second:end");
      await Promise.resolve();
    });

    await Promise.all([firstTransaction, secondTransaction]);
    expect(order).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
    ]);

    const nestedTransactionError = await rejectionOf(
      backend.transact(async () => {
        await backend.transact(async () => {
          await Promise.resolve();
        });
      })
    );
    expect(nestedTransactionError.message).toContain("must not be nested");
  });

  test("rejects repository handle use after the transaction ends", async () => {
    const backend = createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
    });
    const objectRecord = await createStoredObject(new Uint8Array([1]), 1);
    const escapedTransactions: KrakenBackendTx[] = [];

    await backend.transact(async (tx) => {
      escapedTransactions.push(tx);
      await Promise.resolve();
    });

    const [txHandle] = escapedTransactions;

    if (txHandle === undefined) {
      throw new Error("expected escaped transaction handle");
    }

    expect(
      await rejectionOf(txHandle.objects.put(objectRecord))
    ).toBeInstanceOf(TuvrenPersistenceError);

    await backend.transact(async (tx) => {
      expect(await tx.objects.get(objectRecord.hash)).toBeNull();
    });
  });

  test("stores schemas, turn trees, and path rows while promoting large ordered paths to chunked storage", async () => {
    const backend = createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
      now: createNowClock(10),
    });
    const schema = createSchema();
    const schemaRecord = createStoredSchema(schema, 10);
    const largeOrderedHashes = createHashSequence(33, 500);
    const manifest: TurnTreeManifest = {
      "context.manifest": null,
      messages: largeOrderedHashes,
    };
    const turnTreeRecord = await createStoredTurnTree(schema, manifest, 11);
    const singlePathRecord: StoredTurnTreePath = {
      collectionKind: "single",
      path: "context.manifest",
      singleHash: null,
      turnTreeHash: turnTreeRecord.hash,
    };
    const orderedPath: StoredTurnTreePath = {
      collectionKind: "ordered",
      orderedCount: largeOrderedHashes.length,
      orderedEncoding: "flat",
      orderedInlineCbor: encodeDeterministicKernelRecord(largeOrderedHashes),
      path: "messages",
      turnTreeHash: turnTreeRecord.hash,
    };

    await backend.transact(async (tx) => {
      await tx.schemas.put(schemaRecord);
      await tx.turnTrees.put(turnTreeRecord);
      await tx.turnTreePaths.putMany([orderedPath, singlePathRecord]);
    });

    await backend.transact(async (tx) => {
      const paths = await tx.turnTreePaths.listByTurnTree(turnTreeRecord.hash);
      expect(paths.map((path) => path.path)).toEqual([
        "context.manifest",
        "messages",
      ]);

      const [, messagesPath] = paths;
      if (
        messagesPath === undefined ||
        messagesPath.collectionKind !== "ordered" ||
        messagesPath.orderedEncoding !== "chunked"
      ) {
        throw new Error("expected chunked ordered path");
      }

      const chunkHashes = decodeDeterministicKernelRecord(
        messagesPath.orderedChunkListCbor
      );
      if (!Array.isArray(chunkHashes)) {
        throw new TypeError("expected chunk hash list");
      }

      expect(chunkHashes).toHaveLength(2);
      const storedChunks = await Promise.all(
        chunkHashes.map(async (chunkHash, index) => {
          if (typeof chunkHash !== "string") {
            throw new TypeError(`expected chunk hash at index ${index}`);
          }

          const storedChunk = await tx.orderedPathChunks.get(chunkHash);
          if (storedChunk === null) {
            throw new Error(`expected stored chunk at index ${index}`);
          }

          return storedChunk;
        })
      );
      const totalCount = storedChunks.reduce(
        (sum, storedChunk) => sum + storedChunk.itemCount,
        0
      );

      expect(totalCount).toBe(33);
    });
  });

  test("reuses ordered-path chunks across turn trees with the same chunk content", async () => {
    const backend = createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
      now: createNowClock(200),
    });
    const schema = createSchema();
    const schemaRecord = createStoredSchema(schema, 200);
    const orderedHashes = createHashSequence(33, 900);
    const orderedPath: StoredTurnTreePath = {
      collectionKind: "ordered",
      orderedCount: orderedHashes.length,
      orderedEncoding: "flat",
      orderedInlineCbor: encodeDeterministicKernelRecord(orderedHashes),
      path: "messages",
      turnTreeHash: "",
    };
    const firstTurnTree = await createStoredTurnTree(
      schema,
      {
        "context.manifest": null,
        messages: orderedHashes,
      },
      201
    );
    const secondTurnTree = await createStoredTurnTree(
      schema,
      {
        "context.manifest": createHashFromIndex(9010),
        messages: orderedHashes,
      },
      202
    );

    await backend.transact(async (tx) => {
      await tx.schemas.put(schemaRecord);
      await tx.turnTrees.put(firstTurnTree);
      await tx.turnTrees.put(secondTurnTree);
      await tx.turnTreePaths.putMany([
        { ...orderedPath, turnTreeHash: firstTurnTree.hash },
        singlePath(firstTurnTree.hash, null),
      ]);
      await tx.turnTreePaths.putMany([
        { ...orderedPath, turnTreeHash: secondTurnTree.hash },
        singlePath(secondTurnTree.hash, createHashFromIndex(9010)),
      ]);
    });

    await backend.transact(async (tx) => {
      const firstMessages = await tx.turnTreePaths.get(
        firstTurnTree.hash,
        "messages"
      );
      const secondMessages = await tx.turnTreePaths.get(
        secondTurnTree.hash,
        "messages"
      );

      if (
        firstMessages === null ||
        secondMessages === null ||
        firstMessages.collectionKind !== "ordered" ||
        secondMessages.collectionKind !== "ordered" ||
        firstMessages.orderedEncoding !== "chunked" ||
        secondMessages.orderedEncoding !== "chunked"
      ) {
        throw new Error("expected chunked message paths");
      }

      expect(
        decodeDeterministicKernelRecord(firstMessages.orderedChunkListCbor)
      ).toEqual(
        decodeDeterministicKernelRecord(secondMessages.orderedChunkListCbor)
      );
    });
  });

  test("orders runs with the same creation time by ID within their branch", async () => {
    const backend = createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
      now: createNowClock(300),
    });
    const schema = createSchema();
    const schemaRecord = createStoredSchema(schema, 300);
    const turnTree = await createStoredTurnTree(
      schema,
      {
        "context.manifest": null,
        messages: [],
      },
      301
    );
    const turnNode = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 302,
      eventHash: null,
      previousTurnNodeHash: null,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    const lateTurnNode = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 303,
      eventHash: null,
      previousTurnNodeHash: turnNode.hash,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    const thread: StoredThread = {
      createdAtMs: 304,
      rootTurnNodeHash: turnNode.hash,
      schemaId: schema.schemaId,
      threadId: "thread_ordering",
    };
    const earlyBranch: StoredBranch = {
      branchId: "branch_b",
      createdAtMs: 305,
      headTurnNodeHash: turnNode.hash,
      threadId: thread.threadId,
      updatedAtMs: 305,
    };
    const lateBranch: StoredBranch = {
      branchId: "branch_a",
      createdAtMs: 306,
      headTurnNodeHash: lateTurnNode.hash,
      threadId: thread.threadId,
      updatedAtMs: 306,
    };
    const otherBranchTurn: StoredTurn = {
      branchId: earlyBranch.branchId,
      createdAtMs: 306,
      headTurnNodeHash: turnNode.hash,
      parentTurnId: null,
      startTurnNodeHash: turnNode.hash,
      threadId: thread.threadId,
      turnId: "turn_ordering_other_branch",
      updatedAtMs: 306,
    };
    const orderedRunsTurn: StoredTurn = {
      branchId: lateBranch.branchId,
      createdAtMs: 306,
      headTurnNodeHash: lateTurnNode.hash,
      parentTurnId: null,
      startTurnNodeHash: lateTurnNode.hash,
      threadId: thread.threadId,
      turnId: "turn_ordering_runs",
      updatedAtMs: 307,
    };
    const otherBranchRun: StoredRun = {
      branchId: earlyBranch.branchId,
      createdAtMs: 307,
      createdTurnNodesCbor: encodeDeterministicKernelRecord([]),
      currentStepIndex: 0,
      runId: "run_other_branch",
      schemaId: schema.schemaId,
      startTurnNodeHash: turnNode.hash,
      status: "running",
      stepSequenceCbor: encodeDeterministicKernelRecord([
        {
          deterministic: false,
          id: "model_call",
          sideEffects: false,
        },
      ]),
      turnId: otherBranchTurn.turnId,
      updatedAtMs: 308,
    };
    const orderedRunB: StoredRun = {
      branchId: lateBranch.branchId,
      createdAtMs: 307,
      createdTurnNodesCbor: encodeDeterministicKernelRecord([]),
      currentStepIndex: 1,
      runId: "run_b",
      schemaId: schema.schemaId,
      startTurnNodeHash: lateTurnNode.hash,
      status: "completed",
      stepSequenceCbor: encodeDeterministicKernelRecord([
        {
          deterministic: false,
          id: "tool_execution",
          sideEffects: true,
        },
      ]),
      turnId: orderedRunsTurn.turnId,
      updatedAtMs: 308,
    };
    const orderedRunA: StoredRun = {
      ...orderedRunB,
      runId: "run_a",
    };
    await backend.transact(async (tx) => {
      await tx.schemas.put(schemaRecord);
      await tx.turnTrees.put(turnTree);
      await tx.turnTreePaths.putMany(
        createCanonicalTurnTreePaths(turnTree, [])
      );
      await tx.turnNodes.put(turnNode);
      await tx.turnNodes.put(lateTurnNode);
      await tx.threads.put(thread);
      await tx.branches.set(earlyBranch);
      await tx.branches.set(lateBranch);
      await tx.turns.set(otherBranchTurn);
      await tx.turns.set(orderedRunsTurn);
      await tx.runs.set(otherBranchRun);
      await tx.runs.set({
        ...orderedRunB,
        currentStepIndex: 0,
        status: "running",
      });
      await tx.runs.set(orderedRunB);
      await tx.runs.set({
        ...orderedRunA,
        currentStepIndex: 0,
        status: "running",
      });
      await tx.runs.set(orderedRunA);
    });

    await backend.transact(async (tx) => {
      const runs = await tx.runs.listByBranch(lateBranch.branchId);
      expect(runs.map((run) => run.runId)).toEqual(["run_a", "run_b"]);
    });
  });
});

// The reclamation sweep deletes a run's observe annotations alongside the run
// (sweepRuns). That stays referentially closed only if every committed
// annotation references an existing run and turn node — `validateCommittedState`
// enforces this as a commit-time invariant (the write-path set() check is
// point-in-time; this guards the final committed state), so a kept annotation
// can never dangle after a sweep. These tests call the validator directly with a
// crafted state because the public write path forbids constructing the
// inconsistency in the first place.
describe("@tuvren/backend-memory validateCommittedState observe-annotation invariant", () => {
  test("accepts a committed annotation whose run and turn node both exist", async () => {
    const { runId, state } = await buildCommittedStateWithRun();
    const rootNodeHash = state.threads.get("thread_obs")?.rootTurnNodeHash;
    state.observeAnnotations.set(runId, [
      makeAnnotation(runId, rootNodeHash ?? null),
    ]);

    expect(() => {
      validateCommittedState(state, createEmptyState());
    }).not.toThrow();
  });

  test("rejects a committed annotation whose run does not exist", async () => {
    const { state } = await buildCommittedStateWithRun();
    state.observeAnnotations.set("ghost_run", [
      makeAnnotation("ghost_run", null),
    ]);

    expect(() => {
      validateCommittedState(state, createEmptyState());
    }).toThrow("must reference an existing run");
  });

  test("rejects a committed annotation whose turn node does not exist", async () => {
    const { runId, state } = await buildCommittedStateWithRun();
    state.observeAnnotations.set(runId, [
      makeAnnotation(runId, createHashFromIndex(999)),
    ]);

    expect(() => {
      validateCommittedState(state, createEmptyState());
    }).toThrow("must reference an existing turn node");
  });
});

// Issue #108 M2: `assertTurnNodeBelongsToThread` now resolves every turn
// node's root+depth through one `TurnNodeLineageIndex` shared across the
// whole `validateCommittedState` pass instead of walking
// `previousTurnNodeHash` ancestry fresh per call. These cases prove that
// memoization did not change the two failure modes the walk itself detects:
// a cyclic lineage, and a lineage that reaches a different thread's root.
// The public write path forbids constructing either shape directly, so
// these craft a state and call the validator directly, the same pattern
// the observe-annotation invariant tests above use.
describe("@tuvren/backend-memory validateCommittedState turn node lineage invariant (issue #108 M2)", () => {
  test("rejects a branch head whose turn node lineage is cyclic", async () => {
    const schema = createSchema();
    const turnTree = await createStoredTurnTree(
      schema,
      { "context.manifest": null, messages: [] },
      30
    );
    // `hashTurnNodeIdentity` does not fold `createdAtMs` into a turn node's
    // content-addressed hash -- only its distinct `eventHash` keeps these
    // three otherwise-identically-shaped nodes from colliding onto the same
    // map key.
    const rootNode = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 31,
      eventHash: createHashFromIndex(300),
      previousTurnNodeHash: null,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    const nodeA = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 32,
      eventHash: createHashFromIndex(301),
      previousTurnNodeHash: null,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    const nodeB = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 33,
      eventHash: createHashFromIndex(302),
      previousTurnNodeHash: nodeA.hash,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    // The public write path can never produce a real cycle (a node's hash is
    // derived from its own previousTurnNodeHash, so two nodes cannot both
    // legitimately point at each other); craft one directly onto the loaded
    // state, at the same key `nodeA.hash` already occupies, the way a
    // database mutated outside the backend could.
    const cyclicNodeA = { ...nodeA, previousTurnNodeHash: nodeB.hash };

    const thread: StoredThread = {
      createdAtMs: 34,
      rootTurnNodeHash: rootNode.hash,
      schemaId: schema.schemaId,
      threadId: "thread_cycle",
    };
    const branch: StoredBranch = {
      branchId: "branch_cycle",
      createdAtMs: 35,
      headTurnNodeHash: cyclicNodeA.hash,
      threadId: thread.threadId,
      updatedAtMs: 35,
    };

    const state = createEmptyState();
    state.turnNodes.set(rootNode.hash, rootNode);
    state.turnNodes.set(cyclicNodeA.hash, cyclicNodeA);
    state.turnNodes.set(nodeB.hash, nodeB);
    state.threads.set(thread.threadId, thread);
    state.branches.set(branch.branchId, branch);

    expect(() => {
      validateCommittedState(state, createEmptyState());
    }).toThrow("must not traverse a cyclic turn node lineage");
  });

  test("rejects a branch head whose turn node lineage reaches a different thread's root", async () => {
    const schema = createSchema();
    const turnTree = await createStoredTurnTree(
      schema,
      { "context.manifest": null, messages: [] },
      40
    );
    // Distinct `eventHash` values, for the same reason as the cyclic-lineage
    // test above: these three would otherwise collide onto one map key.
    const ownRoot = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 41,
      eventHash: createHashFromIndex(400),
      previousTurnNodeHash: null,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    const foreignRoot = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 42,
      eventHash: createHashFromIndex(401),
      previousTurnNodeHash: null,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });
    const foreignChild = await createStoredTurnNode({
      consumedStagedResults: [],
      createdAtMs: 43,
      eventHash: createHashFromIndex(402),
      previousTurnNodeHash: foreignRoot.hash,
      schemaId: schema.schemaId,
      turnTreeHash: turnTree.hash,
    });

    const thread: StoredThread = {
      createdAtMs: 44,
      rootTurnNodeHash: ownRoot.hash,
      schemaId: schema.schemaId,
      threadId: "thread_cross_root",
    };
    const branch: StoredBranch = {
      branchId: "branch_cross_root",
      createdAtMs: 45,
      // Genuinely on the foreign root's lineage, not the owning thread's own
      // root -- a real cross-thread-root membership violation, not a cycle.
      headTurnNodeHash: foreignChild.hash,
      threadId: thread.threadId,
      updatedAtMs: 45,
    };

    const state = createEmptyState();
    state.turnNodes.set(ownRoot.hash, ownRoot);
    state.turnNodes.set(foreignRoot.hash, foreignRoot);
    state.turnNodes.set(foreignChild.hash, foreignChild);
    state.threads.set(thread.threadId, thread);
    state.branches.set(branch.branchId, branch);

    expect(() => {
      validateCommittedState(state, createEmptyState());
    }).toThrow("must belong to the referenced thread by lineage walk");
  });
});
