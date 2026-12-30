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

import type {
  StoredBranch,
  StoredOrderedPathChunk,
  StoredRun,
  StoredTurn,
} from "@tuvren/kernel-protocol";

import { createBackendInvariantRecordUtils } from "./backend-invariant-record-utils.js";
import type {
  BackendInvariantRecordUtils,
  BackendInvariantRecordUtilsConfig,
} from "./backend-invariant-record-utils.js";
import type { BackendState } from "./backend-invariant-state.js";

/** Builds a fully-formed `<prefix>_backend_<reason>` error code. */
const errorCode = (errorPrefix: string, suffix: string): string =>
  `${errorPrefix}_backend_${suffix}`;

/**
 * Asserts a backward branch-head move (rewind) preserved history: the same
 * transaction must have created an archive branch pointing at the abandoned
 * head (`archivedFromBranchId` = the moved branch, head = the old head), and
 * every still-active run on the branch must sit at the new head — active
 * runs stranded on the abandoned segment must have been failed.
 *
 * Defined at module scope (rather than nested inside
 * {@link createBackendInvariantIntegrityAssertions}) so its independent
 * validation loops do not accrue an extra nesting-depth penalty toward
 * cognitive-complexity limits; its dependencies are passed explicitly
 * instead of closed over.
 *
 * @param state - The loaded (post-transaction) state projection to
 *   validate.
 * @param baseState - The state projection loaded before the transaction,
 *   used to recognize which archive branches this transaction created.
 * @throws {TuvrenPersistenceError} The injected persistence error with code
 *   `backward_branch_move_missing_archive` or
 *   `<prefix>_backend_backward_branch_move_active_run_not_failed`.
 */
const assertBackwardBranchMoveIsArchivedCore = (
  state: BackendState,
  baseState: BackendState,
  previousBranch: StoredBranch,
  nextBranch: StoredBranch,
  errorPrefix: string,
  getRunActiveTurnNodeHash: (run: StoredRun) => string,
  persistenceError: BackendInvariantRecordUtils["persistenceError"]
): void => {
  let archiveBranchFound = false;

  for (const branch of state.branches.values()) {
    if (branch.branchId === nextBranch.branchId) {
      continue;
    }

    const branchBeforeTransaction = baseState.branches.get(branch.branchId);

    if (
      branchBeforeTransaction === undefined &&
      branch.archivedFromBranchId === nextBranch.branchId &&
      branch.headTurnNodeHash === previousBranch.headTurnNodeHash
    ) {
      archiveBranchFound = true;
      break;
    }
  }

  if (!archiveBranchFound) {
    throw persistenceError(
      "stored backward branch moves must preserve the abandoned head as an archive branch",
      "backward_branch_move_missing_archive",
      {
        branchId: nextBranch.branchId,
        nextHeadTurnNodeHash: nextBranch.headTurnNodeHash,
        previousHeadTurnNodeHash: previousBranch.headTurnNodeHash,
      }
    );
  }

  for (const run of state.runs.values()) {
    if (
      run.branchId !== nextBranch.branchId ||
      (run.status !== "running" && run.status !== "paused")
    ) {
      continue;
    }

    const activeTurnNodeHash = getRunActiveTurnNodeHash(run);

    if (activeTurnNodeHash === nextBranch.headTurnNodeHash) {
      continue;
    }

    throw persistenceError(
      "stored backward branch moves must fail active runs from the abandoned segment",
      errorCode(errorPrefix, "backward_branch_move_active_run_not_failed"),
      {
        activeTurnNodeHash,
        branchHeadTurnNodeHash: nextBranch.headTurnNodeHash,
        branchId: nextBranch.branchId,
        runId: run.runId,
        startTurnNodeHash: run.startTurnNodeHash,
        status: run.status,
      }
    );
  }
};

/**
 * Configuration for {@link createBackendInvariantIntegrityAssertions}: the
 * record-utils error-prefix config plus the one backend-owned dependency this
 * surface needs.
 */
export interface BackendInvariantIntegrityAssertionsConfig extends BackendInvariantRecordUtilsConfig {
  /**
   * Resolves a run's active turn node: its most recently created node, or its
   * start turn node when it has created none. This stays backend-owned (each
   * backend derives it from its own `createdTurnNodesCbor` lineage decoder)
   * and is injected here rather than imported, mirroring the
   * `decodeRunCreatedTurnNodeHashes` injection precedent in
   * `backend-invariant-run-logic.ts`.
   */
  /* oxlint-disable typescript/method-signature-style -- Compatibility: preserve the published method-signature variance under strictFunctionTypes. */
  getRunActiveTurnNodeHash(run: StoredRun): string;
  /* oxlint-enable typescript/method-signature-style */
}

/**
 * The integrity-assertion invariant surface
 * `createBackendInvariantIntegrityAssertions` builds. Declared explicitly
 * (rather than inferred) for the same declaration-emit portability reason as
 * `BackendInvariantRecordUtils`.
 */
export interface BackendInvariantIntegrityAssertions {
  /* oxlint-disable typescript/method-signature-style -- Compatibility: preserve the published method-signature variance under strictFunctionTypes. */
  assertBackwardBranchMoveIsArchived(
    state: BackendState,
    baseState: BackendState,
    previousBranch: StoredBranch,
    nextBranch: StoredBranch
  ): void;
  assertChunkedTurnTreePathChunkLayout(
    chunk: StoredOrderedPathChunk,
    index: number,
    totalChunks: number
  ): void;
  /** Candidates are earlier heads at the start node in increasing creation order. */
  assertLoadedTurnParent(
    turn: StoredTurn,
    parentTurn: StoredTurn | null,
    candidateTurnsAtStart: readonly StoredTurn[],
    label: string
  ): void;
  assertTurnParentLink(
    state: BackendState,
    turn: StoredTurn,
    label: string
  ): void;
  ensureImmutableRecordMatch<T>(
    existing: T,
    incoming: T,
    areEqual: (left: T, right: T) => boolean,
    label: string
  ): void;
  listTurnsByThread(
    state: BackendState,
    threadId: string,
    excludedTurnId?: string
  ): StoredTurn[];
  /** Fixed item capacity of every non-final ordered path chunk. */
  readonly ORDERED_PATH_CHUNK_SIZE: number;
  /* oxlint-enable typescript/method-signature-style */
}

const turnOrdinal = (state: BackendState, id: string): number => {
  const ordinal = state.turnOrdinals.get(id);
  if (ordinal === undefined || !Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new Error("Invalid stored Turn creation ordinal");
  }
  return ordinal;
};

/** Check the complete order projection once per Scope, before checking individual links. */
export const assertTurnOrdinals = (state: BackendState): void => {
  if (state.turnOrdinals.size !== state.turns.size) {
    throw new Error("Stored Turn order must cover exactly the stored Turns");
  }
  const seen = new Map<string, Set<number>>();
  for (const [id, turn] of state.turns) {
    const ordinal = turnOrdinal(state, id);
    const positions = seen.get(turn.threadId) ?? new Set<number>();
    if (turn.turnId !== id || positions.has(ordinal)) {
      throw new Error(
        "Invalid stored Turn identity or duplicate creation ordinal within a Thread"
      );
    }
    positions.add(ordinal);
    seen.set(turn.threadId, positions);
  }
};

/** Lists a Thread's Turns by recorded creation order, optionally omitting one Turn. */
export const listTurnsByThread = (
  state: BackendState,
  threadId: string,
  excludedTurnId?: string
): StoredTurn[] => {
  const turns: StoredTurn[] = [];

  for (const turn of state.turns.values()) {
    if (turn.threadId !== threadId || turn.turnId === excludedTurnId) {
      continue;
    }

    turns.push(turn);
  }

  turns.sort(
    (left, right) =>
      turnOrdinal(state, left.turnId) - turnOrdinal(state, right.turnId)
  );
  return turns;
};

const earlierHeadsAtStart = (
  state: BackendState,
  turn: StoredTurn
): StoredTurn[] => {
  const ordinal = turnOrdinal(state, turn.turnId);
  return listTurnsByThread(state, turn.threadId, turn.turnId).filter(
    (candidateTurn) =>
      candidateTurn.headTurnNodeHash === turn.startTurnNodeHash &&
      turnOrdinal(state, candidateTurn.turnId) < ordinal
  );
};

const createParentChoiceAssertion =
  (
    errorPrefix: string,
    persistenceError: BackendInvariantRecordUtils["persistenceError"]
  ) =>
  (
    turn: StoredTurn,
    parentTurn: StoredTurn | null,
    label: string,
    matches: {
      hasAny: boolean;
      latestSameBranchId: string | null;
      parentEligible: boolean;
      candidateIds: (branchId?: string) => string[];
    }
  ): void => {
    if (parentTurn === null) {
      if (!matches.hasAny) {
        return;
      }

      throw persistenceError(
        `${label} must reference the previous semantic turn when one exists`,
        "turn_parent_required",
        {
          candidateParentTurnIds: matches.candidateIds(),
          startTurnNodeHash: turn.startTurnNodeHash,
          turnId: turn.turnId,
        }
      );
    }

    if (parentTurn.threadId !== turn.threadId) {
      throw persistenceError(
        "stored turns must reference a parent turn on the same thread",
        errorCode(errorPrefix, "turn_parent_thread_mismatch"),
        {
          parentThreadId: parentTurn.threadId,
          threadId: turn.threadId,
          turnId: turn.turnId,
        }
      );
    }

    if (parentTurn.headTurnNodeHash !== turn.startTurnNodeHash) {
      throw persistenceError(
        `${label} must chain contiguously into record.startTurnNodeHash`,
        "turn_parent_start_turn_node_mismatch",
        {
          parentTurnHeadTurnNodeHash: parentTurn.headTurnNodeHash,
          parentTurnId: parentTurn.turnId,
          startTurnNodeHash: turn.startTurnNodeHash,
          turnId: turn.turnId,
        }
      );
    }

    if (
      !matches.parentEligible ||
      (matches.latestSameBranchId !== null &&
        matches.latestSameBranchId !== parentTurn.turnId)
    ) {
      throw persistenceError(
        `${label} must reference the immediately previous semantic turn at record.startTurnNodeHash`,
        errorCode(errorPrefix, "turn_parent_not_immediate_predecessor"),
        {
          candidateParentTurnIds: matches.candidateIds(turn.branchId),
          expectedParentTurnId: matches.latestSameBranchId,
          parentTurnId: parentTurn.turnId,
          turnId: turn.turnId,
        }
      );
    }
  };

type LatestTurnByBranch = Map<string, string>;
type HeadsByNode = Map<string, LatestTurnByBranch>;

interface EarlierHeads {
  hasAny: boolean;
  latestSameBranchId: string | null;
}

/**
 * Check order once and prepare parent checks for one immutable Scope snapshot.
 * Capture the earlier matches before adding each head. Defer errors to the
 * caller's validation order and enumerate candidate IDs only on rejection.
 */
export const createTurnParentValidator = (
  state: BackendState,
  config: BackendInvariantRecordUtilsConfig
): ((turn: StoredTurn, label: string) => void) => {
  assertTurnOrdinals(state);
  const utils = createBackendInvariantRecordUtils(config);
  const assertParentChoice = createParentChoiceAssertion(
    config.errorPrefix,
    // oxlint-disable-next-line typescript/unbound-method -- The factory returns a standalone error constructor.
    utils.persistenceError
  );
  const earlier = new Map<StoredTurn, EarlierHeads>();
  const threads = new Map<string, HeadsByNode>();
  const ordered = [...state.turnOrdinals].toSorted(
    ([, left], [, right]) => left - right
  );
  for (const [id] of ordered) {
    const turn = utils.ensureTurnExists(state, id, "turn.turnId");
    const heads =
      threads.get(turn.threadId) ?? new Map<string, LatestTurnByBranch>();
    const matches = heads.get(turn.startTurnNodeHash);
    earlier.set(turn, {
      hasAny: matches !== undefined,
      latestSameBranchId: matches?.get(turn.branchId) ?? null,
    });
    const branches =
      heads.get(turn.headTurnNodeHash) ?? new Map<string, string>();
    branches.set(turn.branchId, id);
    heads.set(turn.headTurnNodeHash, branches);
    threads.set(turn.threadId, heads);
  }

  return (turn, label) => {
    const matches = earlier.get(turn);
    if (!matches) {
      throw new Error("Turn does not belong to this validation pass");
    }
    const parent =
      turn.parentTurnId === null
        ? null
        : utils.ensureTurnExists(state, turn.parentTurnId, label);
    assertParentChoice(turn, parent, label, {
      ...matches,
      // assertParentChoice checks Thread and head equality before eligibility.
      parentEligible:
        parent !== null &&
        turnOrdinal(state, parent.turnId) < turnOrdinal(state, turn.turnId),
      candidateIds: (branchId) =>
        earlierHeadsAtStart(state, turn)
          .filter(
            (candidate) =>
              branchId === undefined || candidate.branchId === branchId
          )
          .map((candidate) => candidate.turnId),
    });
  };
};

/** Fixed item capacity of every non-final ordered path chunk. */
export const ORDERED_PATH_CHUNK_SIZE = 32;

/**
 * Builds the integrity-assertion invariant surface shared by the SQLite and
 * PostgreSQL backends: turn-parent-link legality, backward-branch-move
 * archival, chunked ordered-path-chunk layout, and the generic
 * idempotent-rewrite guard for immutable content-addressed records. The only
 * backend-specific behavior is the error-code prefix (delegated to the
 * record-utils factory built from the same config) and the injected
 * `getRunActiveTurnNodeHash` dependency.
 */
export const createBackendInvariantIntegrityAssertions = (
  config: BackendInvariantIntegrityAssertionsConfig
): BackendInvariantIntegrityAssertions => {
  // oxlint-disable-next-line typescript/unbound-method -- Compatibility: preserve method-signature variance; the injected implementation is a standalone function.
  const { ensureImmutableRecordMatch, ensureTurnExists, persistenceError } =
    createBackendInvariantRecordUtils(config);

  const code = (suffix: string): string =>
    `${config.errorPrefix}_backend_${suffix}`;

  const assertParentChoice = createParentChoiceAssertion(
    config.errorPrefix,
    persistenceError
  );

  const assertLoadedTurnParent = (
    turn: StoredTurn,
    parentTurn: StoredTurn | null,
    candidates: readonly StoredTurn[],
    label: string
  ): void => {
    const latest = candidates.findLast(
      (candidate) => candidate.branchId === turn.branchId
    );
    assertParentChoice(turn, parentTurn, label, {
      hasAny: candidates.length > 0,
      latestSameBranchId: latest?.turnId ?? null,
      parentEligible: candidates.some(
        (candidate) => candidate.turnId === turn.parentTurnId
      ),
      candidateIds: (branchId) =>
        candidates
          .filter(
            (candidate) =>
              branchId === undefined || candidate.branchId === branchId
          )
          .map((candidate) => candidate.turnId),
    });
  };

  /**
   * Checks the named parent against earlier heads at the start node.
   * The latest same-Branch match wins. Any matching source is eligible
   * for a fork with no same-Branch match. Null requires no match.
   *
   * @throws {TuvrenPersistenceError} The injected persistence error with code
   *   `turn_parent_required`,
   *   `<prefix>_backend_turn_parent_thread_mismatch`,
   *   `turn_parent_start_turn_node_mismatch`, or
   *   `<prefix>_backend_turn_parent_not_immediate_predecessor`.
   */
  const assertTurnParentLink = (
    state: BackendState,
    turn: StoredTurn,
    label: string
  ): void => {
    const candidateTurnsAtStart = earlierHeadsAtStart(state, turn);
    const parentTurn =
      turn.parentTurnId === null
        ? null
        : ensureTurnExists(state, turn.parentTurnId, label);
    assertLoadedTurnParent(turn, parentTurn, candidateTurnsAtStart, label);
  };

  const assertBackwardBranchMoveIsArchived = (
    state: BackendState,
    baseState: BackendState,
    previousBranch: StoredBranch,
    nextBranch: StoredBranch
  ): void => {
    assertBackwardBranchMoveIsArchivedCore(
      state,
      baseState,
      previousBranch,
      nextBranch,
      config.errorPrefix,
      // oxlint-disable-next-line typescript/unbound-method -- Compatibility: preserve method-signature variance; the injected implementation is a standalone function.
      config.getRunActiveTurnNodeHash,
      persistenceError
    );
  };

  /**
   * Asserts the canonical chunk layout of a chunked ordered path: every
   * chunk holds 1..{@link ORDERED_PATH_CHUNK_SIZE} items, and every chunk
   * except the final one is exactly full.
   *
   * @throws {TuvrenPersistenceError} The injected persistence error with code
   *   `<prefix>_backend_ordered_path_chunk_size_invalid` or
   *   `<prefix>_backend_ordered_path_chunk_not_fixed_size`.
   */
  const assertChunkedTurnTreePathChunkLayout = (
    chunk: StoredOrderedPathChunk,
    index: number,
    totalChunks: number
  ): void => {
    if (chunk.itemCount < 1 || chunk.itemCount > ORDERED_PATH_CHUNK_SIZE) {
      throw persistenceError(
        "ordered path chunks must contain between one and the fixed chunk size number of items",
        code("ordered_path_chunk_size_invalid"),
        {
          chunkHash: chunk.chunkHash,
          chunkItemCount: chunk.itemCount,
          chunkSize: ORDERED_PATH_CHUNK_SIZE,
        }
      );
    }

    if (
      index < totalChunks - 1 &&
      chunk.itemCount !== ORDERED_PATH_CHUNK_SIZE
    ) {
      throw persistenceError(
        "non-final ordered path chunks must use the fixed chunk size",
        code("ordered_path_chunk_not_fixed_size"),
        {
          chunkHash: chunk.chunkHash,
          chunkIndex: index,
          chunkItemCount: chunk.itemCount,
          chunkSize: ORDERED_PATH_CHUNK_SIZE,
          totalChunks,
        }
      );
    }
  };

  return {
    ORDERED_PATH_CHUNK_SIZE,
    assertBackwardBranchMoveIsArchived,
    assertChunkedTurnTreePathChunkLayout,
    assertLoadedTurnParent,
    assertTurnParentLink,
    ensureImmutableRecordMatch,
    listTurnsByThread,
  };
};
