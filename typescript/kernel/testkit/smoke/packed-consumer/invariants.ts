import { isDeepStrictEqual } from "node:util";

import { assertHashString, TuvrenPersistenceError } from "@tuvren/core";
import {
  assertTurnTreeSchema,
  decodeDeterministicKernelRecord,
  encodeDeterministicKernelRecord,
  hashKernelRecord,
} from "@tuvren/kernel-protocol";
import type {
  StoredBranch,
  StoredObject,
  StoredObserveAnnotation,
  StoredOrderedPathChunk,
  StoredRun,
  StoredSchema,
  StoredStagedResult,
  StoredThread,
  StoredTurn,
  StoredTurnNode,
  StoredTurnTree,
  StoredTurnTreePath,
} from "@tuvren/kernel-protocol";

export interface BackendState {
  branches: Map<string, StoredBranch>;
  objects: Map<string, StoredObject>;
  observeAnnotations: Map<string, StoredObserveAnnotation[]>;
  orderedPathChunks: Map<string, StoredOrderedPathChunk>;
  runs: Map<string, StoredRun>;
  schemas: Map<string, StoredSchema>;
  stagedResults: Map<string, Map<string, StoredStagedResult>>;
  threads: Map<string, StoredThread>;
  turnNodes: Map<string, StoredTurnNode>;
  turnOrdinals: Map<string, number>;
  turns: Map<string, StoredTurn>;
  turnTreePaths: Map<string, Map<string, StoredTurnTreePath>>;
  turnTrees: Map<string, StoredTurnTree>;
}

export const persistenceError = (message: string, code: string): Error =>
  new TuvrenPersistenceError(message, { code });

const requireInvariant = (condition: boolean, code: string): void => {
  if (!condition) {
    throw persistenceError(`Snapshot invariant rejected: ${code}`, code);
  }
};

export const requireRow = <T>(
  rows: ReadonlyMap<string, T>,
  key: string,
  code: string
): T => {
  const row = rows.get(key);
  if (row === undefined) {
    throw persistenceError(`Missing snapshot reference: ${code}`, code);
  }
  return row;
};

export const compare = (
  a: { createdAtMs: number },
  b: { createdAtMs: number },
  keyA: string,
  keyB: string
): number => a.createdAtMs - b.createdAtMs || keyA.localeCompare(keyB);

export const ordinal = (state: BackendState, turn: StoredTurn): number => {
  const position = requireRow(
    state.turnOrdinals,
    turn.turnId,
    "snapshot_turn_order_incompatible"
  );
  requireInvariant(
    Number.isSafeInteger(position) && position > 0,
    "snapshot_turn_order_invalid"
  );
  return position;
};

export const listTurnsByThread = (
  state: BackendState,
  threadId: string
): StoredTurn[] =>
  [...state.turns.values()]
    .filter((turn) => turn.threadId === threadId)
    .toSorted((a, b) => ordinal(state, a) - ordinal(state, b));

const decode = (bytes: Uint8Array): unknown =>
  decodeDeterministicKernelRecord(Uint8Array.from(bytes));

export const decodeHashes = (bytes: Uint8Array): string[] => {
  const value = decode(bytes);
  if (!Array.isArray(value)) {
    throw new TypeError("Expected an array of hashes");
  }
  return value.map((hash: unknown) => {
    assertHashString(hash, "hash");
    return hash;
  });
};

const ancestry = (state: BackendState, hash: string): Set<string> => {
  const chain = new Set<string>();
  let cursor: string | null = hash;
  while (cursor !== null) {
    requireInvariant(!chain.has(cursor), "cyclic_turn_node_lineage");
    chain.add(cursor);
    cursor = requireRow(
      state.turnNodes,
      cursor,
      "missing_turn_node_reference"
    ).previousTurnNodeHash;
  }
  return chain;
};

export const belongsTo = (
  state: BackendState,
  hash: string,
  threadId: string
): void => {
  const thread = requireRow(
    state.threads,
    threadId,
    "missing_thread_reference"
  );
  requireInvariant(
    ancestry(state, hash).has(thread.rootTurnNodeHash),
    "thread_lineage_mismatch"
  );
};

export const relationship = (
  state: BackendState,
  from: string,
  to: string
): "same" | "forward" | "backward" | "lateral" => {
  if (from === to) {
    return "same";
  }
  if (ancestry(state, to).has(from)) {
    return "forward";
  }
  return ancestry(state, from).has(to) ? "backward" : "lateral";
};

export const consumedObjects = (node: StoredTurnNode): string[] => {
  const rows = decode(node.consumedStagedResultsCbor);
  if (!Array.isArray(rows)) {
    throw new TypeError("Consumed staging must be an array");
  }
  return rows.map((row: unknown) => {
    if (typeof row !== "object" || row === null || !("objectHash" in row)) {
      throw new TypeError("Consumed staging must include an object hash");
    }
    assertHashString(row.objectHash, "consumed object hash");
    return row.objectHash;
  });
};

export const checkRunSpan = (
  state: BackendState,
  turn: StoredTurn,
  start: string
): void => {
  requireInvariant(
    ancestry(state, turn.headTurnNodeHash).has(start) &&
      ancestry(state, start).has(turn.startTurnNodeHash),
    "run_turn_span_mismatch"
  );
};

export const ensureMonotonic = (
  previous: number,
  next: number,
  code: string
): void => {
  requireInvariant(previous <= next, code);
};

export const checkRunUpdate = (old: StoredRun, row: StoredRun): void => {
  ensureMonotonic(old.updatedAtMs, row.updatedAtMs, "run_updated_at_regressed");
  requireInvariant(
    old.status === "running" ||
      old.status === row.status ||
      (old.status === "paused" && row.status === "failed"),
    "run_status_invalid"
  );
  requireInvariant(
    old.currentStepIndex <= row.currentStepIndex,
    "run_step_index_regressed"
  );
  requireInvariant(
    old.branchId === row.branchId &&
      old.turnId === row.turnId &&
      old.schemaId === row.schemaId &&
      old.startTurnNodeHash === row.startTurnNodeHash &&
      old.createdAtMs === row.createdAtMs &&
      Buffer.compare(old.stepSequenceCbor, row.stepSequenceCbor) === 0,
    "run_immutable_fields"
  );
};

const validateThreads = (state: BackendState): void => {
  const roots = new Set<string>();
  for (const thread of state.threads.values()) {
    const root = requireRow(
      state.turnNodes,
      thread.rootTurnNodeHash,
      "missing_turn_node_reference"
    );
    requireInvariant(
      root.previousTurnNodeHash === null,
      "thread_root_not_genesis"
    );
    requireInvariant(
      thread.schemaId === root.schemaId,
      "thread_schema_mismatch"
    );
    requireInvariant(!roots.has(root.hash), "thread_root_not_unique");
    roots.add(root.hash);
  }
};

const validateBranches = (
  state: BackendState,
  original: BackendState
): void => {
  for (const branch of state.branches.values()) {
    belongsTo(state, branch.headTurnNodeHash, branch.threadId);
    if (
      branch.archivedFromBranchId !== undefined &&
      !original.branches.has(branch.branchId)
    ) {
      const source = requireRow(
        state.branches,
        branch.archivedFromBranchId,
        "missing_branch_reference"
      );
      const old = requireRow(
        original.branches,
        source.branchId,
        "missing_branch_reference"
      );
      requireInvariant(
        branch.threadId === source.threadId,
        "branch_archive_thread_mismatch"
      );
      requireInvariant(
        branch.headTurnNodeHash === old.headTurnNodeHash,
        "branch_archive_head_mismatch"
      );
      requireInvariant(
        relationship(state, old.headTurnNodeHash, source.headTurnNodeHash) ===
          "backward",
        "branch_archive_without_backward_move"
      );
    }
    const old = original.branches.get(branch.branchId);
    if (
      old !== undefined &&
      relationship(state, old.headTurnNodeHash, branch.headTurnNodeHash) ===
        "backward"
    ) {
      requireInvariant(
        [...state.branches.values()].some(
          (archive) =>
            !original.branches.has(archive.branchId) &&
            archive.archivedFromBranchId === branch.branchId &&
            archive.headTurnNodeHash === old.headTurnNodeHash
        ),
        "backward_branch_move_missing_archive"
      );
    }
  }
};

const validateTurns = (state: BackendState): void => {
  requireInvariant(
    state.turnOrdinals.size === state.turns.size,
    "snapshot_turn_order_invalid"
  );
  const seen = new Map<string, Set<number>>();
  for (const [id, turn] of state.turns) {
    const position = ordinal(state, turn);
    const positions = seen.get(turn.threadId) ?? new Set<number>();
    requireInvariant(
      id === turn.turnId && !positions.has(position),
      "snapshot_turn_order_invalid"
    );
    positions.add(position);
    seen.set(turn.threadId, positions);
    const branch = requireRow(
      state.branches,
      turn.branchId,
      "missing_branch_reference"
    );
    requireInvariant(
      turn.threadId === branch.threadId,
      "turn_branch_thread_mismatch"
    );
    belongsTo(state, turn.startTurnNodeHash, turn.threadId);
    belongsTo(state, turn.headTurnNodeHash, turn.threadId);
    requireInvariant(
      ancestry(state, turn.headTurnNodeHash).has(turn.startTurnNodeHash),
      "turn_head_outside_span"
    );
    const parent =
      turn.parentTurnId === null
        ? undefined
        : requireRow(state.turns, turn.parentTurnId, "missing_turn_reference");
    const candidateParents = listTurnsByThread(state, turn.threadId).filter(
      (candidate) =>
        ordinal(state, candidate) < position &&
        candidate.headTurnNodeHash === turn.startTurnNodeHash
    );
    requireInvariant(
      candidateParents.length === 0 || parent !== undefined,
      "turn_parent_required"
    );
    if (parent !== undefined) {
      requireInvariant(
        parent.threadId === turn.threadId &&
          parent.headTurnNodeHash === turn.startTurnNodeHash,
        "turn_parent_start_turn_node_mismatch"
      );
      const latest = candidateParents.findLast(
        (candidate) => candidate.branchId === turn.branchId
      );
      requireInvariant(
        ordinal(state, parent) < position &&
          (latest === undefined || latest.turnId === parent.turnId),
        "turn_parent_not_immediate_predecessor"
      );
    }
  }
};

export const active = (run: StoredRun): boolean =>
  run.status === "running" || run.status === "paused";

const validateRuns = (state: BackendState): void => {
  const activeBranches = new Set<string>();
  for (const run of state.runs.values()) {
    const branch = requireRow(
      state.branches,
      run.branchId,
      "missing_branch_reference"
    );
    const turn = requireRow(state.turns, run.turnId, "missing_turn_reference");
    requireInvariant(turn.branchId === branch.branchId, "run_branch_mismatch");
    const start = requireRow(
      state.turnNodes,
      run.startTurnNodeHash,
      "missing_turn_node_reference"
    );
    requireInvariant(start.schemaId === run.schemaId, "run_schema_mismatch");
    checkRunSpan(state, turn, start.hash);
    let head = start.hash;
    for (const hash of decodeHashes(run.createdTurnNodesCbor)) {
      const node = requireRow(
        state.turnNodes,
        hash,
        "missing_turn_node_reference"
      );
      requireInvariant(
        node.previousTurnNodeHash === head,
        "run_created_turn_nodes_not_contiguous"
      );
      head = hash;
    }
    if (active(run)) {
      requireInvariant(
        head === branch.headTurnNodeHash,
        "active_run_branch_head_mismatch"
      );
      requireInvariant(
        head === turn.headTurnNodeHash,
        "active_run_turn_head_mismatch"
      );
      requireInvariant(
        !activeBranches.has(branch.branchId),
        "multiple_active_runs"
      );
      activeBranches.add(branch.branchId);
    }
    requireInvariant(
      run.status === "running" || !state.stagedResults.has(run.runId),
      "staged_result_run_not_running"
    );
  }
};

export const pathHashes = (
  state: BackendState,
  row: StoredTurnTreePath
): string[] | string | null => {
  if (row.collectionKind === "single") {
    return row.singleHash;
  }
  if (row.orderedEncoding === "flat") {
    return decodeHashes(row.orderedInlineCbor);
  }
  requireInvariant(
    row.orderedCount > 32,
    "chunked_turn_tree_path_below_threshold"
  );
  const hashes = decodeHashes(row.orderedChunkListCbor).flatMap((hash) =>
    decodeHashes(
      requireRow(state.orderedPathChunks, hash, "missing_ordered_path_chunk")
        .itemsCbor
    )
  );
  requireInvariant(
    hashes.length === row.orderedCount,
    "chunked_turn_tree_path_count_mismatch"
  );
  return hashes;
};

export const validate = (state: BackendState, original: BackendState): void => {
  validateThreads(state);
  validateBranches(state, original);
  validateTurns(state);
  validateRuns(state);
  for (const tree of state.turnTrees.values()) {
    const rows = state.turnTreePaths.get(tree.hash);
    const actual = Object.fromEntries(
      [...(rows?.values() ?? [])].map((row) => [
        row.path,
        pathHashes(state, row),
      ])
    );
    const manifest = decode(tree.manifestCbor);
    requireInvariant(
      manifest !== null &&
        typeof manifest === "object" &&
        isDeepStrictEqual(actual, { ...manifest }),
      "turn_tree_manifest_path_mismatch"
    );
  }
};

const decodeTurnTreeSchema = (bytes: Uint8Array) => {
  const schema = decode(bytes);
  assertTurnTreeSchema(schema, "schema");
  return schema;
};
export const treeSchema = (state: BackendState, schemaId: string) =>
  decodeTurnTreeSchema(
    requireRow(state.schemas, schemaId, "missing_schema_reference").schemaCbor
  );

export const normalizePath = async (
  state: BackendState,
  row: StoredTurnTreePath,
  now: () => number
): Promise<StoredTurnTreePath> => {
  if (row.collectionKind === "single" || row.orderedEncoding !== "flat") {
    return row;
  }
  const hashes = decodeHashes(row.orderedInlineCbor);
  const size = 32;
  if (hashes.length <= size) {
    return row;
  }
  const chunks: string[] = [];
  for (let start = 0; start < hashes.length; start += size) {
    const items = hashes.slice(start, start + size);
    const itemHashesCbor = encodeDeterministicKernelRecord(items);
    // oxlint-disable-next-line no-await-in-loop -- Preserve manifest order in the chunk list.
    const chunkHash = await hashKernelRecord(items);
    if (!state.orderedPathChunks.has(chunkHash)) {
      state.orderedPathChunks.set(chunkHash, {
        chunkHash,
        createdAtMs: now(),
        itemCount: items.length,
        itemsCbor: itemHashesCbor,
      });
    }
    chunks.push(chunkHash);
  }
  return {
    collectionKind: "ordered",
    orderedChunkListCbor: encodeDeterministicKernelRecord(chunks),
    orderedCount: hashes.length,
    orderedEncoding: "chunked",
    path: row.path,
    turnTreeHash: row.turnTreeHash,
  };
};
