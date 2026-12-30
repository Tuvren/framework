/* oxlint-disable require-await -- Repository calls return the asynchronous RuntimeBackend protocol over the transaction draft. */
import { isDeepStrictEqual } from "node:util";

import {
  assertStoredBranch,
  assertStoredObject,
  assertStoredObjectIdentity,
  assertStoredObserveAnnotation,
  assertStoredOrderedPathChunk,
  assertStoredOrderedPathChunkIdentity,
  assertStoredRun,
  assertStoredSchema,
  assertStoredStagedResult,
  assertStoredThread,
  assertStoredTurn,
  assertStoredTurnNode,
  assertStoredTurnNodeIdentity,
  assertStoredTurnTree,
  assertStoredTurnTreeIdentity,
  assertStoredTurnTreePath,
} from "@tuvren/kernel-protocol";
import type {
  RuntimeBackendTx,
  StoredBranch,
  StoredRun,
  StoredThread,
  StoredTurn,
} from "@tuvren/kernel-protocol";

import {
  belongsTo,
  listTurnsByThread,
  ordinal,
  normalizePath,
  checkRunSpan,
  checkRunUpdate,
  compare,
  consumedObjects,
  ensureMonotonic,
  persistenceError,
  relationship,
  requireRow,
  treeSchema,
} from "./invariants.ts";
import type { BackendState } from "./invariants.ts";

const byThread = (a: StoredThread, b: StoredThread): number =>
  a.createdAtMs - b.createdAtMs || a.threadId.localeCompare(b.threadId);

const checkBranch = (state: BackendState, row: StoredBranch): void => {
  belongsTo(state, row.headTurnNodeHash, row.threadId);
  if (
    row.archivedFromBranchId !== undefined &&
    requireRow(
      state.branches,
      row.archivedFromBranchId,
      "missing_branch_reference"
    ).threadId !== row.threadId
  ) {
    throw persistenceError(
      "Archive crosses threads",
      "branch_archive_thread_mismatch"
    );
  }
  const previous = state.branches.get(row.branchId);
  if (previous === undefined) {
    return;
  }
  if (
    relationship(state, previous.headTurnNodeHash, row.headTurnNodeHash) ===
    "lateral"
  ) {
    throw persistenceError(
      "Branch head moves laterally",
      "branch_head_lateral_move"
    );
  }
  ensureMonotonic(
    previous.updatedAtMs,
    row.updatedAtMs,
    "branch_updated_at_regressed"
  );
};

const checkTurn = (state: BackendState, row: StoredTurn): void => {
  const branch = requireRow(
    state.branches,
    row.branchId,
    "missing_branch_reference"
  );
  if (branch.threadId !== row.threadId) {
    throw persistenceError(
      "Turn crosses threads",
      "turn_branch_thread_mismatch"
    );
  }
  belongsTo(state, row.startTurnNodeHash, row.threadId);
  belongsTo(state, row.headTurnNodeHash, row.threadId);
  if (row.parentTurnId !== null) {
    requireRow(state.turns, row.parentTurnId, "missing_turn_reference");
  }
  const previous = state.turns.get(row.turnId);
  if (previous !== undefined) {
    if (
      previous.threadId !== row.threadId ||
      previous.branchId !== row.branchId ||
      previous.parentTurnId !== row.parentTurnId ||
      previous.startTurnNodeHash !== row.startTurnNodeHash ||
      previous.createdAtMs !== row.createdAtMs
    ) {
      throw persistenceError(
        "Cannot change Turn identity or ancestry",
        "turn_immutable_fields"
      );
    }
    ensureMonotonic(
      previous.updatedAtMs,
      row.updatedAtMs,
      "turn_updated_at_regressed"
    );
  }
};

const checkRun = (state: BackendState, row: StoredRun): void => {
  const branch = requireRow(
    state.branches,
    row.branchId,
    "missing_branch_reference"
  );
  const turn = requireRow(state.turns, row.turnId, "missing_turn_reference");
  const start = requireRow(
    state.turnNodes,
    row.startTurnNodeHash,
    "missing_turn_node_reference"
  );
  belongsTo(state, row.startTurnNodeHash, turn.threadId);
  if (turn.branchId !== row.branchId) {
    throw persistenceError("Run crosses branches", "run_branch_mismatch");
  }
  if (start.schemaId !== row.schemaId) {
    throw persistenceError(
      "Run uses a different schema from its start node",
      "run_schema_mismatch"
    );
  }
  checkRunSpan(state, turn, row.startTurnNodeHash);
  const previous = state.runs.get(row.runId);
  if (previous !== undefined) {
    checkRunUpdate(previous, row);
    return;
  }
  if (row.status !== "running") {
    throw persistenceError(
      "Run must start running",
      "run_initial_status_invalid"
    );
  }
  if (branch.headTurnNodeHash !== row.startTurnNodeHash) {
    throw persistenceError(
      "Run must start at the branch head",
      "run_start_turn_node_mismatch"
    );
  }
};

const put = <T>(map: Map<string, T>, key: string, row: T): void => {
  const previous = map.get(key);
  // CBOR validators may cache a DataView on incoming bytes. Keep the persisted
  // value and equality comparison independent of the decoder's cache.
  const candidate = structuredClone(row);
  if (previous === undefined) {
    map.set(key, candidate);
  } else if (!isDeepStrictEqual(previous, candidate)) {
    throw persistenceError(
      "Snapshot row is immutable",
      "immutable_record_conflict"
    );
  }
};

const group = <T>(
  map: Map<string, Map<string, T>>,
  key: string
): Map<string, T> => {
  const rows = map.get(key) ?? new Map<string, T>();
  map.set(key, rows);
  return rows;
};

export const createRepositories = (
  state: BackendState,
  now: () => number,
  assertActive: () => void,
  alternateRejectionCode: boolean
): RuntimeBackendTx => {
  const read = <T>(
    map: ReadonlyMap<string, T> | undefined,
    key: string
  ): T | null => {
    assertActive();
    return structuredClone(map?.get(key) ?? null);
  };

  const list = <T>(
    values: Iterable<T> | undefined,
    include: (row: T) => boolean,
    order: (a: T, b: T) => number
  ): T[] => {
    assertActive();
    return structuredClone([...(values ?? [])].filter(include).toSorted(order));
  };

  return {
    branches: {
      get: async (id) => read(state.branches, id),
      listByThread: async (id) =>
        list(
          state.branches.values(),
          (row) => row.threadId === id,
          (a, b) => compare(a, b, a.branchId, b.branchId)
        ),
      set: async (row) => {
        assertActive();
        assertStoredBranch(row, "branch");
        checkBranch(state, row);
        state.branches.set(row.branchId, structuredClone(row));
      },
    },
    objects: {
      get: async (hash) => read(state.objects, hash),
      has: async (hash) => {
        assertActive();
        return state.objects.has(hash);
      },
      put: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredObject(candidate, "object");
        await assertStoredObjectIdentity(candidate, "object");
        put(state.objects, candidate.hash, candidate);
      },
    },
    observeAnnotations: {
      listByRun: async (id) =>
        list(
          state.observeAnnotations.get(id),
          () => true,
          (a, b) => compare(a, b, a.annotationHash, b.annotationHash)
        ),
      set: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredObserveAnnotation(candidate, "annotation");
        const entries = state.observeAnnotations.get(candidate.runId) ?? [];
        entries.push(candidate);
        state.observeAnnotations.set(candidate.runId, entries);
      },
    },
    orderedPathChunks: {
      get: async (hash) => read(state.orderedPathChunks, hash),
      put: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredOrderedPathChunk(candidate, "chunk");
        await assertStoredOrderedPathChunkIdentity(candidate, "chunk");
        put(state.orderedPathChunks, candidate.chunkHash, candidate);
      },
    },
    runs: {
      get: async (id) => read(state.runs, id),
      listByBranch: async (id) =>
        list(
          state.runs.values(),
          (row) => row.branchId === id,
          (a, b) => compare(a, b, a.runId, b.runId)
        ),
      listExpired: async (ms) =>
        list(
          state.runs.values(),
          (row) =>
            row.status === "running" &&
            row.leaseExpiresAtMs !== undefined &&
            row.leaseExpiresAtMs <= ms,
          (a, b) => compare(a, b, a.runId, b.runId)
        ),
      set: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredRun(candidate, "run");
        checkRun(state, candidate);
        state.runs.set(candidate.runId, candidate);
      },
    },
    schemas: {
      get: async (id) => read(state.schemas, id),
      put: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredSchema(candidate, "schema");
        put(state.schemas, candidate.schemaId, candidate);
      },
    },
    stagedResults: {
      clearRun: async (id) => {
        assertActive();
        state.stagedResults.delete(id);
      },
      get: async (id, task) => read(state.stagedResults.get(id), task),
      listByRun: async (id) =>
        list(
          state.stagedResults.get(id)?.values(),
          () => true,
          (a, b) => compare(a, b, a.taskId, b.taskId)
        ),
      set: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredStagedResult(candidate, "staged result");
        const run = requireRow(
          state.runs,
          candidate.runId,
          "missing_run_reference"
        );
        requireRow(
          state.objects,
          candidate.objectHash,
          "missing_object_reference"
        );
        if (run.status !== "running") {
          throw persistenceError(
            "Staged result requires a running run",
            "staged_result_run_not_running"
          );
        }
        const rows = group(state.stagedResults, candidate.runId);
        const previous = rows.get(candidate.taskId);
        if (
          alternateRejectionCode &&
          previous !== undefined &&
          !isDeepStrictEqual(previous, structuredClone(candidate))
        ) {
          throw persistenceError(
            "Staged result is immutable",
            "fixture_noncanonical_staging_error"
          );
        }
        put(rows, candidate.taskId, candidate);
      },
    },
    threads: {
      get: async (id) => read(state.threads, id),
      list: async (options) => {
        const { cursor, filter, limit } = options ?? {};
        const entries = list(
          state.threads.values(),
          (row) =>
            (filter?.schemaId === undefined ||
              row.schemaId === filter.schemaId) &&
            (cursor === undefined ||
              row.createdAtMs > cursor.lastCreatedAtMs ||
              (row.createdAtMs === cursor.lastCreatedAtMs &&
                row.threadId.localeCompare(cursor.lastThreadId) > 0)),
          byThread
        );
        const threads = entries.slice(0, limit ?? entries.length);
        const last = threads.at(-1);
        return {
          threads,
          ...(threads.length < entries.length && last !== undefined
            ? {
                nextCursor: {
                  kind: "list-threads",
                  v: 1,
                  filter,
                  lastCreatedAtMs: last.createdAtMs,
                  lastThreadId: last.threadId,
                },
              }
            : {}),
        };
      },
      put: async (row) => {
        assertActive();
        assertStoredThread(row, "thread");
        const root = requireRow(
          state.turnNodes,
          row.rootTurnNodeHash,
          "missing_turn_node_reference"
        );
        if (root.previousTurnNodeHash !== null) {
          throw persistenceError(
            "Thread root must be a genesis node",
            "thread_root_not_genesis"
          );
        }
        put(state.threads, row.threadId, row);
      },
    },
    turnNodes: {
      get: async (hash) => read(state.turnNodes, hash),
      put: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        assertStoredTurnNode(candidate, "node");
        await assertStoredTurnNodeIdentity(candidate, "node");
        requireRow(
          state.turnTrees,
          candidate.turnTreeHash,
          "missing_turn_tree_reference"
        );
        if (candidate.previousTurnNodeHash !== null) {
          requireRow(
            state.turnNodes,
            candidate.previousTurnNodeHash,
            "missing_turn_node_reference"
          );
        }
        if (candidate.eventHash !== null) {
          requireRow(
            state.objects,
            candidate.eventHash,
            "missing_object_reference"
          );
        }
        for (const hash of consumedObjects(candidate)) {
          requireRow(state.objects, hash, "missing_object_reference");
        }
        put(state.turnNodes, candidate.hash, candidate);
      },
    },
    turns: {
      get: async (id) => read(state.turns, id),
      listByThread: async (id) => {
        assertActive();
        return structuredClone(listTurnsByThread(state, id));
      },
      set: async (row) => {
        assertActive();
        assertStoredTurn(row, "turn");
        checkTurn(state, row);
        if (!state.turns.has(row.turnId)) {
          const last = listTurnsByThread(state, row.threadId).at(-1);
          const position = last === undefined ? 1 : ordinal(state, last) + 1;
          if (!Number.isSafeInteger(position)) {
            throw persistenceError(
              "Turn creation order exhausted",
              "turn_order_exhausted"
            );
          }
          state.turnOrdinals.set(row.turnId, position);
        }
        state.turns.set(row.turnId, structuredClone(row));
      },
    },
    turnTreePaths: {
      get: async (hash, path) => read(state.turnTreePaths.get(hash), path),
      listByTurnTree: async (hash) =>
        list(
          state.turnTreePaths.get(hash)?.values(),
          () => true,
          (a, b) => a.path.localeCompare(b.path)
        ),
      putMany: async (rows) => {
        assertActive();
        const keys = new Set<string>();
        for (const row of structuredClone(rows)) {
          const key = JSON.stringify([row.turnTreeHash, row.path]);
          if (keys.has(key)) {
            throw persistenceError(
              "Duplicate path write",
              "duplicate_turn_tree_path_batch_entry"
            );
          }
          keys.add(key);
          const tree = requireRow(
            state.turnTrees,
            row.turnTreeHash,
            "missing_turn_tree_reference"
          );
          assertStoredTurnTreePath(
            row,
            treeSchema(state, tree.schemaId),
            "path"
          );
          // oxlint-disable-next-line no-await-in-loop -- Preserve input order when two rows share chunks.
          const path = await normalizePath(state, row, now);
          put(group(state.turnTreePaths, path.turnTreeHash), path.path, path);
        }
      },
    },
    turnTrees: {
      get: async (hash) => read(state.turnTrees, hash),
      put: async (row) => {
        assertActive();
        const candidate = structuredClone(row);
        const schema = treeSchema(state, candidate.schemaId);
        assertStoredTurnTree(candidate, schema, "tree");
        await assertStoredTurnTreeIdentity(candidate, schema, "tree");
        put(state.turnTrees, candidate.hash, candidate);
      },
    },
  };
};
