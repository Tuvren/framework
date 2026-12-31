import type { ReclamationSummary } from "@tuvren/kernel-protocol";

import {
  active,
  consumedObjects,
  decodeHashes,
  pathHashes,
} from "./invariants.ts";
import type { BackendState } from "./invariants.ts";

const leaselessAbandonmentMs = 24 * 60 * 60 * 1000;

const prune = <T>(
  rows: Map<string, T>,
  keep: (key: string, row: T) => boolean
): number => {
  const originalSize = rows.size;
  for (const [key, row] of rows) {
    if (!keep(key, row)) {
      rows.delete(key);
    }
  }
  return originalSize - rows.size;
};

const markRetainedRuns = (
  state: BackendState,
  nodes: ReadonlySet<string>,
  markNode: (hash: string) => void
): Set<string> => {
  const retainedRuns = new Set<string>();
  let marked = true;
  while (marked) {
    marked = false;
    for (const [id, run] of state.runs) {
      const turn = state.turns.get(run.turnId);
      if (
        !retainedRuns.has(id) &&
        turn !== undefined &&
        nodes.has(turn.headTurnNodeHash) &&
        [
          run.startTurnNodeHash,
          ...decodeHashes(run.createdTurnNodesCbor),
        ].every((hash) => nodes.has(hash))
      ) {
        retainedRuns.add(id);
        for (const row of state.observeAnnotations.get(id) ?? []) {
          if (row.turnNodeHash !== null) {
            markNode(row.turnNodeHash);
          }
        }
        marked = true;
      }
    }
  }

  return retainedRuns;
};

// A retained head keeps every Turn and archive at that node. Index their
// Branch references once so each marked node can enqueue the required heads.
const indexBranchHeads = (state: BackendState): Map<string, string[]> => {
  const heads = new Map<string, string[]>();
  const link = (node: string, branchId: string): void => {
    const branch = state.branches.get(branchId);
    if (branch !== undefined) {
      const targets = heads.get(node) ?? [];
      targets.push(branch.headTurnNodeHash);
      heads.set(node, targets);
    }
  };
  for (const turn of state.turns.values()) {
    link(turn.headTurnNodeHash, turn.branchId);
  }
  for (const branch of state.branches.values()) {
    if (branch.archivedFromBranchId !== undefined) {
      link(branch.headTurnNodeHash, branch.archivedFromBranchId);
    }
  }
  return heads;
};

export const sweep = (state: BackendState, now: number): ReclamationSummary => {
  const horizon = Math.min(
    ...[...state.runs.values()]
      .filter(
        (run) =>
          active(run) &&
          (run.status === "paused" ||
            run.leaseExpiresAtMs !== undefined ||
            now - run.updatedAtMs < leaselessAbandonmentMs)
      )
      .map((run) => run.createdAtMs)
  );
  const nodes = new Set<string>();
  const trees = new Set<string>();
  const objects = new Set<string>();
  const chunks = new Set<string>();

  const markChunk = (hash: string): void => {
    chunks.add(hash);
    const chunk = state.orderedPathChunks.get(hash);
    if (chunk !== undefined) {
      for (const object of decodeHashes(chunk.itemsCbor)) {
        objects.add(object);
      }
    }
  };

  const markTree = (hash: string): void => {
    trees.add(hash);
    for (const row of state.turnTreePaths.get(hash)?.values() ?? []) {
      if (
        row.collectionKind === "ordered" &&
        row.orderedEncoding === "chunked"
      ) {
        for (const chunk of decodeHashes(row.orderedChunkListCbor)) {
          markChunk(chunk);
        }
      } else {
        const value = pathHashes(state, row);
        for (const object of typeof value === "string"
          ? [value]
          : (value ?? [])) {
          objects.add(object);
        }
      }
    }
  };

  const branchHeads = indexBranchHeads(state);
  const markNode = (hash: string): void => {
    const pending = [hash];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined || nodes.has(current)) {
        continue;
      }
      const node = state.turnNodes.get(current);
      if (node === undefined) {
        throw new Error("Snapshot lost a reachable node");
      }
      nodes.add(current);
      markTree(node.turnTreeHash);
      if (node.eventHash !== null) {
        objects.add(node.eventHash);
      }
      for (const object of consumedObjects(node)) {
        objects.add(object);
      }
      for (const head of branchHeads.get(current) ?? []) {
        pending.push(head);
      }
      if (node.previousTurnNodeHash !== null) {
        pending.push(node.previousTurnNodeHash);
      }
    }
  };

  for (const thread of state.threads.values()) {
    markNode(thread.rootTurnNodeHash);
  }
  for (const branch of state.branches.values()) {
    if (branch.archivedFromBranchId === undefined) {
      markNode(branch.headTurnNodeHash);
    }
  }
  for (const run of state.runs.values()) {
    if (active(run)) {
      for (const hash of [
        run.startTurnNodeHash,
        ...decodeHashes(run.createdTurnNodesCbor),
      ]) {
        markNode(hash);
      }
      for (const row of state.stagedResults.get(run.runId)?.values() ?? []) {
        objects.add(row.objectHash);
      }
    }
  }
  for (const [hash, row] of state.turnNodes) {
    if (row.createdAtMs >= horizon) {
      markNode(hash);
    }
  }
  for (const [hash, row] of state.turnTrees) {
    if (row.createdAtMs >= horizon) {
      markTree(hash);
    }
  }
  for (const [hash, row] of state.orderedPathChunks) {
    if (row.createdAtMs >= horizon) {
      markChunk(hash);
    }
  }

  const retainedRuns = markRetainedRuns(state, nodes, markNode);
  const releasedRunCount = prune(state.runs, (id) => retainedRuns.has(id));
  prune(state.observeAnnotations, (id) => retainedRuns.has(id));
  prune(state.stagedResults, (id) => retainedRuns.has(id));
  prune(state.turnTreePaths, (hash) => trees.has(hash));
  const releasedTurnCount = prune(state.turns, (_, turn) =>
    nodes.has(turn.headTurnNodeHash)
  );
  prune(state.turnOrdinals, (id) => state.turns.has(id));
  return {
    releasedRunCount,
    releasedArchivedBranchCount: prune(state.branches, (_, branch) =>
      nodes.has(branch.headTurnNodeHash)
    ),
    releasedObjectCount: prune(
      state.objects,
      (hash, row) => objects.has(hash) || row.createdAtMs >= horizon
    ),
    releasedOrderedPathChunkCount: prune(state.orderedPathChunks, (hash) =>
      chunks.has(hash)
    ),
    releasedTurnCount,
    releasedTurnNodeCount: prune(state.turnNodes, (hash) => nodes.has(hash)),
    releasedTurnTreeCount: prune(state.turnTrees, (hash) => trees.has(hash)),
    retainedObjectCount: state.objects.size,
  };
};
