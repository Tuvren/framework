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

import { AsyncLocalStorage } from "node:async_hooks";

import {
  createBackendTransactionGuard,
  runScopedTransaction,
  nextScopeState,
  readScopeState,
  NOOP_PHASE_OBSERVER,
  restoreBackendMaintenanceError,
} from "@tuvren/backend-shared";
import type { PhaseObserver, ScopeOperation } from "@tuvren/backend-shared";
import { assertScope, DEFAULT_SCOPE } from "@tuvren/core";
import type { Scope } from "@tuvren/core";
import {
  assertStoredObjectIdentity,
  assertStoredOrderedPathChunkIdentity,
  assertStoredTurnNodeIdentity,
  assertStoredTurnTreeIdentity,
  encodeDeterministicKernelRecord,
  hashKernelRecord,
} from "@tuvren/kernel-protocol";
import type {
  BackendCapability,
  RuntimeBackend as KrakenBackend,
  RuntimeBackendTx as KrakenBackendTx,
  ReclamationOptions,
  ReclamationSummary,
  ScopeState,
  StoredOrderedPathChunk,
  StoredTurnTreePath,
} from "@tuvren/kernel-protocol";
import type { ReservedSql, Sql } from "postgres";

import {
  createPostgresClient,
  normalizeSchemaName,
  SCOPE_LOCK_TIMEOUT_MS,
  wasSchemaNameDefaulted,
} from "./postgres-backend-persistence.js";
import type { PostgresBackendPersistenceOptions } from "./postgres-backend-persistence.js";
import {
  assertBranchHeadMoveIsLinearInDatabase,
  insertTurnNodeLineageMetadata,
} from "./postgres-db-lineage.js";
import {
  getErrorMessage,
  normalizeBackendError,
  persistenceError,
} from "./postgres-errors.js";
import {
  assertBackwardBranchMoveIsArchived,
  assertChunkedTurnTreePathChunkLayout,
  assertTurnParentLink,
  ensureImmutableRecordMatch,
  ORDERED_PATH_CHUNK_SIZE,
} from "./postgres-integrity-assertions.js";
import {
  ensureBranchExistsInDatabase,
  ensureObjectExistsInDatabase,
  ensureRunExistsInDatabase,
  ensureSchemaExistsInDatabase,
  ensureThreadExistsInDatabase,
  ensureTurnExistsInDatabase,
  ensureTurnNodeExistsInDatabase,
  ensureTurnTreeExistsInDatabase,
  getSchemaForSchemaIdInDatabase,
  selectBranch,
  selectBranchesByThread,
  selectExpiredRuns,
  selectObject,
  selectObserveAnnotationsByRun,
  selectOrderedPathChunk,
  selectRun,
  selectRunsByBranch,
  selectSchema,
  selectStagedResult,
  selectStagedResultsByRun,
  selectThread,
  selectTurn,
  selectTurnNode,
  selectTurnsByThread,
  selectTurnTree,
  selectTurnTreePath,
  selectTurnTreePathsByTurnTree,
} from "./postgres-lookups.js";
import { assertReclamationSurvivorInvariants } from "./postgres-reclamation-validation.js";
import { reclaimBackendState } from "./postgres-reclamation.js";
import { decodeHashStringArray, loadState } from "./postgres-records.js";
import type { BackendState } from "./postgres-records.js";
import { createCoreRepositories } from "./postgres-repositories-core.js";
import { createSupportRepositories } from "./postgres-repositories-support.js";
import {
  assertActiveRunHeadAlignment,
  assertImmutableField,
  assertImmutableOptionalField,
  assertMonotonicUpdatedAtMs,
  assertRunCreatedTurnNodesAreCanonical,
  assertRunCreatedTurnNodeWithinTurnSpan,
  assertRunStartTurnNodeWithinTurnSpan,
  assertRunUpdateIsLegal,
  classifyTurnNodeRelationship,
  decodeRunCreatedTurnNodeHashes,
  decodeTurnNodeConsumedStagedResultObjectHashes,
  validateHashString,
} from "./postgres-run-invariants.js";
import {
  ensurePostgresRelationalSchemaInitialized,
  validateRelationalSchemaPosture,
} from "./postgres-schema-init.js";
import { RELATIONAL_CONTENT_TABLES } from "./postgres-schema.js";
import type { RelationalTableName } from "./postgres-schema.js";
import type { DbSql } from "./postgres-sql.js";
import {
  assertPostgresIndexedText,
  deriveAdvisoryLockKey,
  qualifyIdentifier,
  quoteIdentifier,
} from "./postgres-sql.js";
import {
  areStoredObjectsEqual,
  areStoredOrderedPathChunksEqual,
  areStoredSchemasEqual,
  areStoredStagedResultsEqual,
  areStoredThreadsEqual,
  areStoredTurnNodesEqual,
  areStoredTurnTreePathsEqual,
  areStoredTurnTreesEqual,
  cloneStoredBranch,
  cloneStoredObject,
  cloneStoredObserveAnnotation,
  cloneStoredOrderedPathChunk,
  cloneStoredRun,
  cloneStoredSchema,
  cloneStoredStagedResult,
  cloneStoredThread,
  cloneStoredTurn,
  cloneStoredTurnNode,
  cloneStoredTurnTree,
  cloneStoredTurnTreePath,
  compareStoredBranch,
  compareStoredObserveAnnotation,
  compareStoredRun,
  compareStoredStagedResult,
  nextObserveAnnotationRecordKey,
} from "./postgres-state-utils.js";
import {
  validateCommittedState,
  validateLoadedState,
} from "./postgres-state-validation.js";
import {
  validateTransactionWriteSet,
  validateTurnNodeLineageRootIndex,
} from "./postgres-transaction-validation.js";
import { TransactionWriteTracker } from "./postgres-write-tracker.js";

/**
 * Ordered paths with at most this many items stay inline (`flat` encoding);
 * crossing it promotes the path to `chunked` encoding.
 */
const ORDERED_PATH_CHUNK_THRESHOLD = 32;

/**
 * Keys per reclamation `DELETE ... ANY(...)` statement. Each statement binds
 * only two parameters (the scope and one text[]), so this is not a
 * bind-limit guard: it caps per-statement work so a huge sweep is many
 * modest deletes (bounded row-lock footprint, plannable array sizes)
 * instead of one giant one.
 */
const RECLAMATION_DELETE_BATCH_SIZE = 500;

/**
 * Minimum interval between `health()`'s catalog-driven posture revalidations,
 * measured against the instance's `postureNow` wall clock (see
 * {@link PostgresBackendOptions.postureNow}), not the injectable ADR-0050
 * domain clock. Drift is still detected within a minute; the per-poll
 * catalog query cost is not paid on every probe. A failed validation is
 * never memoized (only a successful one advances the memo), and
 * `fsck`/`reclaim` always validate fresh via `loadValidatedState` regardless
 * of this memo.
 */
const POSTURE_REVALIDATION_INTERVAL_MS = 60_000;

/** A reserved single connection from the pool, released after use. */
/** A transaction's repository surface, plus the transaction-local clock it was built with. */
interface MutableRepositories extends KrakenBackendTx {
  readonly now: () => number;
}

/** Options for {@link PostgresBackend.destroy}. */
interface PostgresBackendDestroyOptions {
  /** When `true`, drops the backend's schema entirely after closing the connection. */
  dropSchema?: boolean;
}

/** Construction options for {@link createPostgresBackend}. */
export type PostgresBackendOptions = PostgresBackendPersistenceOptions & {
  /**
   * Undocumented test-only seam for `health()`'s posture-revalidation memo
   * (see {@link POSTURE_REVALIDATION_INTERVAL_MS}). Defaults to `Date.now`.
   * Kept separate from the public, injectable ADR-0050 domain clock (`now`)
   * so a host that legitimately freezes or coarsens `now` for lease/reclaim
   * determinism cannot also freeze how often `health()` revalidates schema
   * posture; only tests need to steer this wall clock independently.
   */
  postureNow?: () => number;
};

const POSTGRES_BACKEND_CAPABILITIES: BackendCapability = {
  "maintenance.reclamation": true,
  // Shared rendezvous for more than one execution owner: the kernel defers to
  // this backend's own per-transaction clock for run-lease stamping and expiry
  // comparison (ADR-0050, kernel spec §5.2), exposed via RuntimeBackendTx.now.
  "shared-lease-clock": true,
  "thread.enumeration": true,
};
/**
 * Drops the postgres schema named in `options.schemaName` using a fresh
 * short-lived connection. Safe to call after the backend's own pool has been
 * closed. Intended for test/conformance teardown of throwaway schemas.
 */
export const destroyPostgresBackend = async (
  options: PostgresBackendOptions
): Promise<void> => {
  const schemaName = normalizeSchemaName(options.schemaName);
  const cleanupClient = createPostgresClient(options);
  try {
    await cleanupClient.unsafe(
      `DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`
    );
  } finally {
    await cleanupClient.end({ timeout: 0 });
  }
};

/**
 * Loads the Scope's full state projection and runs the maintenance validation
 * suite used by `fsck()` and `reclaim()`: the schema's durable posture
 * (mirroring the SQLite backend's `validateMigrationState` gate — a dropped
 * required index or a collation/deferred-FK drift is caught here, not just
 * by `health()`), per-record shape/identity, the derived lineage-root index,
 * and the committed-state invariant suite.
 */
const loadValidatedState = async (
  sql: DbSql,
  schemaName: string,
  scope: string,
  phaseObserver: PhaseObserver = NOOP_PHASE_OBSERVER
): Promise<BackendState> => {
  await validateRelationalSchemaPosture(sql, schemaName);

  const endLoad = phaseObserver.startPhase("load");
  let state: BackendState;
  try {
    state = await loadState(sql, schemaName, scope);
  } finally {
    endLoad();
  }

  const endValidateLoaded = phaseObserver.startPhase("validate-loaded");
  try {
    await validateLoadedState(state);
  } catch (error: unknown) {
    throw restoreBackendMaintenanceError(error, "postgres");
  } finally {
    endValidateLoaded();
  }

  const endValidateLineageIndex = phaseObserver.startPhase(
    "validate-lineage-index"
  );
  try {
    await validateTurnNodeLineageRootIndex(sql, schemaName, scope, state);
  } finally {
    endValidateLineageIndex();
  }

  const endValidateCommitted = phaseObserver.startPhase("validate-committed");
  try {
    // Maintenance validation has no prior in-memory generation to diff
    // against, so the state is validated against itself: the transition
    // checks degrade to identity (always legal) and what remains is the
    // full standing-invariant suite, matching the SQLite maintenance paths.
    validateCommittedState(state, state, {
      assertActiveRunHeadAlignment,
      assertBackwardBranchMoveIsArchived,
      assertChunkedTurnTreePathChunkLayout,
      assertRunCreatedTurnNodeWithinTurnSpan,
      assertRunCreatedTurnNodesAreCanonical,
      assertRunStartTurnNodeWithinTurnSpan,
      assertTurnParentLink,
      classifyTurnNodeRelationship,
      decodeRunCreatedTurnNodeHashes,
      decodeTurnNodeConsumedStagedResultObjectHashes,
      validateHashString,
    });
  } catch (error: unknown) {
    throw restoreBackendMaintenanceError(error, "postgres");
  } finally {
    endValidateCommitted();
  }

  return state;
};

/**
 * Snapshot of every reclaimable record family's keys taken before the
 * in-memory sweep, so the swept projection can be diffed into row deletions.
 */
interface ReclamationSurvivorKeys {
  branches: Set<string>;
  objects: Set<string>;
  orderedPathChunks: Set<string>;
  runs: Set<string>;
  turnNodes: Set<string>;
  turns: Set<string>;
  turnTrees: Set<string>;
}

/** Captures the pre-sweep key sets for {@link applyReclamationDeletions}. */
const captureReclamationKeys = (
  state: BackendState
): ReclamationSurvivorKeys => ({
  branches: new Set(state.branches.keys()),
  objects: new Set(state.objects.keys()),
  orderedPathChunks: new Set(state.orderedPathChunks.keys()),
  runs: new Set(state.runs.keys()),
  turnNodes: new Set(state.turnNodes.keys()),
  turnTrees: new Set(state.turnTrees.keys()),
  turns: new Set(state.turns.keys()),
});

/** Keys present before the sweep but absent from the swept draft. */
const reclaimedKeys = (
  before: Set<string>,
  survivors: Map<string, unknown>
): string[] => {
  const removed: string[] = [];
  for (const key of before) {
    if (!survivors.has(key)) {
      removed.push(key);
    }
  }
  return removed;
};

/**
 * Deletes rows for this Scope whose column matches one of `keys`, batched.
 * `table` and `column` are fixed internal identifiers, never caller input.
 */
const deleteByColumn = async (
  sql: DbSql,
  schemaName: string,
  scope: string,
  table: RelationalTableName,
  column: string,
  keys: string[]
): Promise<void> => {
  if (keys.length === 0) {
    return;
  }

  const qualified = qualifyIdentifier(schemaName, table);

  /* oxlint-disable no-await-in-loop -- Delete bounded key batches serially to preserve transaction statement order and the first database failure. */
  for (
    let index = 0;
    index < keys.length;
    index += RECLAMATION_DELETE_BATCH_SIZE
  ) {
    const batch = keys.slice(index, index + RECLAMATION_DELETE_BATCH_SIZE);
    await sql.unsafe(
      `DELETE FROM ${qualified} WHERE scope = $1 AND ${quoteIdentifier(column)} = ANY($2::text[])`,
      [scope, batch]
    );
  }
  /* oxlint-enable no-await-in-loop */
};

/**
 * Deletes the rows the in-memory sweep removed. Child tables (including the
 * derived `turn_node_lineage_roots` index and run-scoped staging/annotations)
 * are deleted alongside their parents; with deferred foreign keys the order is
 * not load-bearing, but children are still listed first for clarity.
 */
const applyReclamationDeletions = async (
  sql: DbSql,
  schemaName: string,
  scope: string,
  before: ReclamationSurvivorKeys,
  survivors: BackendState
): Promise<void> => {
  const deletedRunIds = reclaimedKeys(before.runs, survivors.runs);
  const deletedTurnIds = reclaimedKeys(before.turns, survivors.turns);
  const deletedBranchIds = reclaimedKeys(before.branches, survivors.branches);
  const deletedTurnTreeHashes = reclaimedKeys(
    before.turnTrees,
    survivors.turnTrees
  );
  const deletedTurnNodeHashes = reclaimedKeys(
    before.turnNodes,
    survivors.turnNodes
  );
  const deletedChunkHashes = reclaimedKeys(
    before.orderedPathChunks,
    survivors.orderedPathChunks
  );
  const deletedObjectHashes = reclaimedKeys(before.objects, survivors.objects);

  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "staged_results",
    "run_id",
    deletedRunIds
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "observe_annotations",
    "run_id",
    deletedRunIds
  );
  await deleteByColumn(sql, schemaName, scope, "runs", "run_id", deletedRunIds);
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "turns",
    "turn_id",
    deletedTurnIds
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "branches",
    "branch_id",
    deletedBranchIds
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "turn_tree_paths",
    "turn_tree_hash",
    deletedTurnTreeHashes
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "turn_trees",
    "hash",
    deletedTurnTreeHashes
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "turn_node_lineage_roots",
    "turn_node_hash",
    deletedTurnNodeHashes
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "turn_nodes",
    "hash",
    deletedTurnNodeHashes
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "ordered_path_chunks",
    "chunk_hash",
    deletedChunkHashes
  );
  await deleteByColumn(
    sql,
    schemaName,
    scope,
    "objects",
    "hash",
    deletedObjectHashes
  );
};

/**
 * Inserts a content-addressed ordered-path chunk row, or verifies byte-level
 * equality against the existing row for the same hash (immutable put).
 */
const insertOrderedPathChunk = async (
  sql: DbSql,
  schemaName: string,
  scope: string,
  record: StoredOrderedPathChunk
): Promise<void> => {
  const existing = await selectOrderedPathChunk(
    sql,
    schemaName,
    scope,
    record.chunkHash
  );

  if (existing !== null) {
    ensureImmutableRecordMatch(
      existing,
      record,
      areStoredOrderedPathChunksEqual,
      "ordered path chunk"
    );
    return;
  }

  const table = qualifyIdentifier(schemaName, "ordered_path_chunks");
  await sql.unsafe(
    `
      INSERT INTO ${table} (
        scope,
        chunk_hash,
        item_count,
        items_cbor,
        created_at_ms
      ) VALUES ($1, $2, $3, $4, $5)
    `,
    [
      scope,
      record.chunkHash,
      record.itemCount,
      record.itemsCbor,
      record.createdAtMs,
    ]
  );
};

/**
 * Encodes a hash array as deterministic CBOR, validating every element first
 * so only well-formed hash strings are ever persisted.
 */
const encodeHashStringArray = (hashes: string[]): Uint8Array =>
  encodeDeterministicKernelRecord(
    hashes.map((hash) => validateHashString(hash))
  );

/**
 * Normalizes an incoming turn-tree path record to its canonical stored
 * encoding, resolving chunk references against the database: `single` and
 * small ordered paths pass through; a flat ordered path above the promotion
 * threshold is rewritten to `chunked` encoding.
 */
const normalizeStoredTurnTreePathInDatabase = async (
  sql: DbSql,
  schemaName: string,
  scope: string,
  record: StoredTurnTreePath,
  now: () => number
): Promise<StoredTurnTreePath> => {
  if (record.collectionKind === "single") {
    return cloneStoredTurnTreePath(record);
  }

  if (record.orderedEncoding === "chunked") {
    const chunkHashes = decodeHashStringArray(
      record.orderedChunkListCbor,
      "record.orderedChunkListCbor"
    );

    if (record.orderedCount <= ORDERED_PATH_CHUNK_THRESHOLD) {
      throw persistenceError(
        "chunked ordered turn tree paths must only be used after crossing the promotion threshold",
        "postgres_backend_chunked_turn_tree_path_below_threshold",
        {
          orderedCount: record.orderedCount,
          threshold: ORDERED_PATH_CHUNK_THRESHOLD,
        }
      );
    }

    let totalCount = 0;
    /* oxlint-disable no-await-in-loop -- Load chunk records in encoded order and stop at the first missing or invalid chunk. */
    for (const [index, chunkHash] of chunkHashes.entries()) {
      const chunk = await selectOrderedPathChunk(
        sql,
        schemaName,
        scope,
        chunkHash
      );
      if (chunk === null) {
        throw persistenceError(
          "chunked turn tree paths must reference existing chunk records",
          "postgres_backend_missing_ordered_path_chunk_reference",
          { chunkHash, path: record.path, turnTreeHash: record.turnTreeHash }
        );
      }

      assertChunkedTurnTreePathChunkLayout(chunk, index, chunkHashes.length);
      totalCount += chunk.itemCount;
    }
    /* oxlint-enable no-await-in-loop */

    if (totalCount !== record.orderedCount) {
      throw persistenceError(
        "chunked turn tree paths must agree with the stored chunk cardinality",
        "postgres_backend_chunked_turn_tree_path_count_mismatch",
        { orderedCount: record.orderedCount, totalCount }
      );
    }

    return cloneStoredTurnTreePath(record);
  }

  if (record.orderedCount <= ORDERED_PATH_CHUNK_THRESHOLD) {
    return cloneStoredTurnTreePath(record);
  }

  const orderedHashes = decodeHashStringArray(
    record.orderedInlineCbor,
    "record.orderedInlineCbor"
  );
  const chunkHashes: string[] = [];

  /* oxlint-disable no-await-in-loop -- Hash, look up, and insert promoted chunks in deterministic order while bounding retained data. */
  for (
    let index = 0;
    index < orderedHashes.length;
    index += ORDERED_PATH_CHUNK_SIZE
  ) {
    const chunkItems = orderedHashes.slice(
      index,
      index + ORDERED_PATH_CHUNK_SIZE
    );
    const itemsCbor = encodeHashStringArray(chunkItems);
    const chunkHash = await hashKernelRecord(chunkItems);
    const existingChunk = await selectOrderedPathChunk(
      sql,
      schemaName,
      scope,
      chunkHash
    );
    const chunkRecord: StoredOrderedPathChunk = {
      chunkHash,
      createdAtMs: existingChunk?.createdAtMs ?? now(),
      itemCount: chunkItems.length,
      itemsCbor,
    };

    await insertOrderedPathChunk(sql, schemaName, scope, chunkRecord);
    chunkHashes.push(chunkHash);
  }
  /* oxlint-enable no-await-in-loop */

  return {
    collectionKind: "ordered",
    orderedChunkListCbor: encodeHashStringArray(chunkHashes),
    orderedCount: record.orderedCount,
    orderedEncoding: "chunked",
    path: record.path,
    turnTreeHash: record.turnTreeHash,
  };
};

/**
 * Builds the per-transaction repository surface over the open connection by
 * composing the core and support repository factories with their
 * Postgres-specific helper dependencies.
 */
const createRepositories = (
  sql: DbSql,
  schemaName: string,
  scope: string,
  now: () => number,
  assertTransactionActive: () => void,
  writeTracker: TransactionWriteTracker
): MutableRepositories => {
  const repositories: MutableRepositories = {
    now,
    ...createSupportRepositories(
      {
        assertTransactionActive,
        schemaName,
        scope,
        sql,
        writeTracker,
      },
      {
        areStoredObjectsEqual,
        areStoredSchemasEqual,
        areStoredStagedResultsEqual,
        areStoredThreadsEqual,
        assertStoredObjectIdentity,
        assertStoredOrderedPathChunkIdentity,
        cloneStoredObject,
        cloneStoredObserveAnnotation,
        cloneStoredOrderedPathChunk,
        cloneStoredSchema,
        cloneStoredStagedResult,
        cloneStoredThread,
        compareStoredObserveAnnotation,
        compareStoredStagedResult,
        ensureImmutableRecordMatch,
        ensureObjectExistsInDatabase,
        ensureRunExistsInDatabase,
        ensureSchemaExistsInDatabase,
        ensureTurnNodeExistsInDatabase,
        insertOrderedPathChunk,
        nextObserveAnnotationRecordKey,
        selectObject,
        selectObserveAnnotationsByRun,
        selectOrderedPathChunk,
        selectSchema,
        selectStagedResult,
        selectStagedResultsByRun,
        selectThread,
      }
    ),
    ...createCoreRepositories(
      {
        assertTransactionActive,
        now,
        schemaName,
        scope,
        sql,
        writeTracker,
      },
      {
        areStoredTurnNodesEqual,
        areStoredTurnTreePathsEqual,
        areStoredTurnTreesEqual,
        assertBranchHeadMoveIsLinearInDatabase,
        assertImmutableField,
        assertImmutableOptionalField,
        assertMonotonicUpdatedAtMs,
        assertRunUpdateIsLegal,
        assertStoredTurnNodeIdentity,
        assertStoredTurnTreeIdentity,
        cloneStoredBranch,
        cloneStoredRun,
        cloneStoredTurn,
        cloneStoredTurnNode,
        cloneStoredTurnTree,
        cloneStoredTurnTreePath,
        compareStoredBranch,
        compareStoredRun,
        ensureBranchExistsInDatabase,
        ensureImmutableRecordMatch,
        ensureObjectExistsInDatabase,
        ensureSchemaExistsInDatabase,
        ensureThreadExistsInDatabase,
        ensureTurnExistsInDatabase,
        ensureTurnNodeExistsInDatabase,
        ensureTurnTreeExistsInDatabase,
        getSchemaForSchemaIdInDatabase,
        insertTurnNodeLineageMetadata,
        normalizeStoredTurnTreePathInDatabase,
        selectBranch,
        selectBranchesByThread,
        selectExpiredRuns,
        selectRun,
        selectRunsByBranch,
        selectTurn,
        selectTurnNode,
        selectTurnTree,
        selectTurnTreePath,
        selectTurnTreePathsByTurnTree,
        selectTurnsByThread,
      }
    ),
  };
  return repositories;
};

/**
 * Reads the PostgreSQL server's current wall-clock time (`clock_timestamp()`)
 * as epoch milliseconds, once per transaction, for the ADR-0050 shared
 * rendezvous clock.
 */
const readBackendClockMs = async (reserved: DbSql): Promise<number> => {
  const rows = await reserved.unsafe<{ now_ms: number | string }[]>(
    "SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS now_ms"
  );
  const rawNowMs = rows[0]?.now_ms;

  if (rawNowMs === undefined) {
    throw persistenceError(
      "postgres backend could not read the server clock",
      "postgres_backend_clock_unavailable"
    );
  }

  const nowMs = Number(rawNowMs);

  if (!Number.isSafeInteger(nowMs)) {
    throw persistenceError(
      "postgres backend server clock is out of safe-integer range",
      "postgres_backend_clock_unsafe_integer",
      { rawNowMs: String(rawNowMs) }
    );
  }

  return nowMs;
};

interface ScopeOwner {
  readonly key: bigint;
  pid: number | undefined;
}

const scopeOwners = new AsyncLocalStorage<readonly ScopeOwner[]>();

const beginScopeTransaction = async (
  reserved: ReservedSql,
  owner: ScopeOwner
): Promise<void> => {
  const begin = await reserved.unsafe("BEGIN ISOLATION LEVEL READ COMMITTED");
  owner.pid = begin.state.pid;
};

/**
 * `RuntimeBackend` implementation over a relational PostgreSQL schema
 * (ADR-0067 / issue #110): one table per record family, one row per item,
 * Scope isolation via a `scope` column on every key (ADR-0048/0049). Mutating
 * operations serialize on this instance's in-process `transactionQueue` and
 * then take a reserved connection with `BEGIN`/`COMMIT`, so same-process
 * contention is ordered by the queue while multi-worker contention is
 * resolved by PostgreSQL transaction isolation and deferred foreign keys.
 */
class PostgresBackend implements KrakenBackend {
  private readonly connectionOptions: PostgresBackendPersistenceOptions;
  private destroyed = false;
  private initializationPromise: Promise<void> | undefined;
  private readonly phaseObserver: PhaseObserver;
  private readonly schemaName: string;
  private readonly scope: Scope;
  private readonly sql: Sql;
  private readonly transactionGuard = createBackendTransactionGuard(
    new AsyncLocalStorage<object>()
  );
  private transactionQueue: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly injectedNow: (() => number) | undefined;
  private readonly scopeLockKey: bigint;
  private readonly postureNow: () => number;
  private postureValidatedAtMs: number | undefined;
  private readonly schemaNameWasDefaulted: boolean;

  constructor(options?: PostgresBackendOptions) {
    const resolvedOptions = options ?? {};

    this.connectionOptions = { ...resolvedOptions };
    this.schemaName = normalizeSchemaName(resolvedOptions.schemaName);
    // Threaded into schema-init (round-6 review P2) so the legacy-blob-
    // elsewhere guard only fires when the host never chose a schema name —
    // an explicit choice (even one that happens to equal the default
    // string) is a deliberate host decision this backend must respect.
    this.schemaNameWasDefaulted = wasSchemaNameDefaulted(
      resolvedOptions.schemaName
    );
    this.scope = resolvedOptions.scope ?? DEFAULT_SCOPE;
    assertScope(this.scope);
    // assertScope only rejects an empty string; a scope carrying U+0000
    // would otherwise reach every family table's `scope` column as a
    // caller-supplied TEXT value (ADR-0048/0049), so it needs the same
    // boundary check every other caller-supplied identifier field gets.
    assertPostgresIndexedText(this.scope, "scope");
    this.scopeLockKey = deriveAdvisoryLockKey(
      "tuvren-postgres-scope",
      this.schemaName,
      this.scope
    );
    this.sql = createPostgresClient(resolvedOptions);
    this.phaseObserver = resolvedOptions.phaseObserver ?? NOOP_PHASE_OBSERVER;
    this.now = resolvedOptions.now ?? Date.now;
    // Track whether a clock was explicitly injected so the per-transaction
    // authoritative lease clock can fall back to the PostgreSQL server clock in
    // production while staying deterministic under an injected clock (ADR-0050).
    this.injectedNow = resolvedOptions.now;
    // health()'s posture memo is keyed on its own wall clock, independent of
    // the injectable domain clock above: `now` may be frozen/coarsened by a
    // host for lease/reclaim determinism, and this memo must still revalidate
    // roughly once a minute regardless.
    this.postureNow = resolvedOptions.postureNow ?? Date.now;
  }

  /** Reports the fixed {@link POSTGRES_BACKEND_CAPABILITIES} this backend supports. */
  // The runtime interface requires an instance method even though this backend reports a fixed capability bitmask.
  // oxlint-disable-next-line class-methods-use-this
  capabilities(): BackendCapability {
    return POSTGRES_BACKEND_CAPABILITIES;
  }

  /**
   * Lightweight liveness/coherence probe (issue #108 M5). Initializes the
   * schema if needed, validates the schema's durable posture (migration
   * ledger, family tables, indexes — the relational equivalent of the
   * SQLite backend's `validateMigrationState`), and proves this Scope's
   * partition is queryable — without loading full state.
   *
   * The posture-revalidation memo ({@link POSTURE_REVALIDATION_INTERVAL_MS})
   * is keyed on `postureNow`, a dedicated wall clock that defaults to
   * `Date.now` and is never the injectable ADR-0050 domain clock (`now`): a
   * host may legitimately freeze or coarsen `now` for lease/reclaim
   * determinism, and keying this memo on it would validate posture at most
   * once per instance lifetime instead of within roughly a minute of drift,
   * as the memo's interval promises.
   *
   * This probe's own latency is bounded by more than the (now-cheapened)
   * catalog query: the underlying pool is `max: 1`, and `transact()`,
   * `reclaim()`, `purgeScope()`, and `fsck()` all serialize on that single
   * physical connection via `withSerializedConnection`. A `health()` call
   * that lands while one of those is in flight queues behind it for the
   * driver to free the connection before this probe's own query can run —
   * the posture memo only removes the catalog-query cost once posture is
   * known-good, it does not remove that head-of-line wait.
   *
   * This method issues its posture/liveness queries directly on `this.sql`
   * with no explicit `SET LOCAL lock_timeout` of its own (there is no
   * transaction to scope one to). What keeps a lock-blocked probe (e.g. a
   * concurrent `DROP SCHEMA ... CASCADE` from another process, or an
   * operator `VACUUM FULL`/`ALTER TABLE` holding `ACCESS EXCLUSIVE`) from
   * hanging this instance forever — and wedging every other operation behind
   * the `max: 1` pool's single connection — is the connection-wide
   * `lock_timeout` startup parameter set in {@link createPostgresClient}
   * (round-6 review P2): a blocked query here fails within roughly 5 seconds
   * with SQLSTATE `55P03` instead of hanging.
   */
  async health(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.transactionGuard.isReentrant()) {
      return {
        ok: false,
        reason: "health cannot run inside a transaction on this backend",
      };
    }
    try {
      const owners = scopeOwners.getStore() ?? [];
      if (
        owners.some(
          (owner) => owner.pid !== undefined && owner.key === this.scopeLockKey
        )
      ) {
        await this.rejectNestedScope(owners);
      }
      await this.ensureInitialized();
      const nowMs = this.postureNow();
      if (
        this.postureValidatedAtMs === undefined ||
        nowMs - this.postureValidatedAtMs >= POSTURE_REVALIDATION_INTERVAL_MS
      ) {
        await validateRelationalSchemaPosture(this.sql, this.schemaName);
        this.postureValidatedAtMs = nowMs;
      }
      const objectsTable = qualifyIdentifier(this.schemaName, "objects");
      await this.sql.unsafe(
        `SELECT 1 FROM ${objectsTable} WHERE scope = $1 LIMIT 1`,
        [this.scope]
      );
      return { ok: true };
    } catch (error: unknown) {
      return {
        ok: false,
        reason: getErrorMessage(normalizeBackendError(error)),
      };
    }
  }

  /**
   * Git-fsck-style maintenance validation (issue #108 M5): loads and fully
   * validates the Scope's committed relational state inside a rolled-back
   * read-only transaction. Serialized on the in-process transaction queue
   * against this instance's own writers, and run under `REPEATABLE READ` so
   * the 13 family selects all read one snapshot — a concurrent writer on
   * another instance can never yield a torn projection that reports
   * spurious corruption (the consistency the SQLite port's `BEGIN
   * IMMEDIATE` provided, achieved here without blocking those writers).
   *
   * The `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY` below never goes
   * through `acquireScopeTransactionLock` (there is no same-scope advisory
   * lock to take for a read-only maintenance pass), so it carries no
   * transaction-local `SET LOCAL lock_timeout` of its own. It is still
   * bounded: the connection-wide `lock_timeout` startup parameter set in
   * {@link createPostgresClient} (round-6 review P2) applies to every
   * statement on this reserved connection, so a `BEGIN`/read blocked behind
   * an `ACCESS EXCLUSIVE` lock (a concurrent `DROP SCHEMA ... CASCADE`, an
   * operator `VACUUM FULL`/`ALTER TABLE`) fails within roughly 5 seconds
   * with SQLSTATE `55P03` instead of holding this instance's only pooled
   * connection (`max: 1`) forever and wedging `transact`/`reclaim`/
   * `purgeScope`/`health` behind it.
   */
  async fsck(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.transactionGuard.isReentrant()) {
      return {
        ok: false,
        reason: "fsck cannot run inside a transaction on this backend",
      };
    }
    try {
      return await this.withSerializedConnection(async (reserved) => {
        let inTransaction = false;

        try {
          await reserved.unsafe(
            "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
          );
          inTransaction = true;
          await loadValidatedState(
            reserved,
            this.schemaName,
            this.scope,
            this.phaseObserver
          );
          await reserved.unsafe("ROLLBACK");
          inTransaction = false;
          return { ok: true } as const;
        } catch (error: unknown) {
          if (inTransaction) {
            try {
              await reserved.unsafe("ROLLBACK");
            } catch {
              // Prefer the original validation error.
            }
          }
          return {
            ok: false as const,
            reason: getErrorMessage(normalizeBackendError(error)),
          };
        }
      });
    } catch (error: unknown) {
      return {
        ok: false,
        reason: getErrorMessage(normalizeBackendError(error)),
      };
    }
  }

  /** Closes the underlying connection pool. Idempotent. */
  async close(): Promise<void> {
    if (this.destroyed) {
      return;
    }

    try {
      await this.sql.end({ timeout: 0 });
    } finally {
      this.destroyed = true;
      this.initializationPromise = undefined;
    }
  }

  /**
   * Closes the connection pool and, when `options.dropSchema` is `true`,
   * also drops this backend's entire PostgreSQL schema. Intended for
   * test/conformance teardown of throwaway schemas.
   */
  async destroy(options?: PostgresBackendDestroyOptions): Promise<void> {
    await this.close();

    if (options?.dropSchema === true) {
      await this.dropSchema();
    }
  }

  /**
   * Runs `work` inside a serialized `BEGIN`/`COMMIT` transaction against the
   * relational schema. A write tracker records every row the transaction
   * touches; after `work` resolves, the tracked write set is re-validated
   * against the database before `COMMIT`. The transaction's `now` is a single
   * authoritative timestamp captured once at the start (the injected clock
   * under test, otherwise the PostgreSQL server clock — ADR-0050).
   *
   * @throws {TuvrenPersistenceError} `postgres_backend_nested_transaction` when
   *   called from inside another transaction on this instance.
   */
  async transact<T>(work: (tx: KrakenBackendTx) => Promise<T>): Promise<T> {
    if (this.transactionGuard.isReentrant()) {
      throw persistenceError(
        "postgres backend transactions must not be nested",
        "postgres_backend_nested_transaction"
      );
    }

    return await this.withSerializedConnection(async (reserved, owner) => {
      let inTransaction = false;

      try {
        await beginScopeTransaction(reserved, owner);
        inTransaction = true;
        // Same-scope multi-instance serialization (ADR-0067 v1): transaction-
        // scoped advisory lock keyed by (schemaName, scope). Replaces the
        // blob-era `SELECT ... FOR UPDATE` on the single snapshot row so two
        // independent backend instances still cannot interleave writes to
        // the same Scope (plan: keep SQLite-equivalent single-writer-per-
        // scope until a later multi-writer design).
        await this.acquireScopeTransactionLock(reserved);

        // Backend-authoritative lease clock (ADR-0050): capture one authoritative
        // timestamp per transaction — the injected clock when supplied
        // (tests/conformance), else the PostgreSQL server clock.
        const txNow = await this.resolveTransactionNow(reserved);
        const writeTracker = new TransactionWriteTracker();
        const result = await runScopedTransaction(
          "postgres",
          this.transactionGuard,
          await this.readScopeState(reserved),
          (assertActive) =>
            createRepositories(
              reserved,
              this.schemaName,
              this.scope,
              () => txNow,
              assertActive,
              writeTracker
            ),
          work
        );
        const endValidateWriteSet =
          this.phaseObserver.startPhase("validate-write-set");
        try {
          await validateTransactionWriteSet(
            reserved,
            this.schemaName,
            this.scope,
            writeTracker
          );
        } finally {
          endValidateWriteSet();
        }

        const endCommitWrite = this.phaseObserver.startPhase("write");
        try {
          await reserved.unsafe("COMMIT");
        } finally {
          endCommitWrite();
        }
        inTransaction = false;
        return result;
      } catch (error: unknown) {
        if (inTransaction) {
          try {
            await reserved.unsafe("ROLLBACK");
          } catch {
            // Prefer the original error (matching fsck): a failed ROLLBACK
            // almost always means the connection itself died, which the
            // next statement on this reserved connection will surface with
            // its own normalized error.
          }
        }
        throw normalizeBackendError(error);
      }
    });
  }

  /**
   * Runs the §9.4 reachability reclamation sweep in one serialized
   * transaction: load and validate state, sweep the in-memory projection,
   * mirror removed keys as batched row deletions (with deferred FKs), then
   * assert survivor invariants before `COMMIT`.
   *
   * @throws {TuvrenPersistenceError} `postgres_backend_nested_transaction` when
   *   called from inside a transaction on this instance.
   */
  async reclaim(options?: ReclamationOptions): Promise<ReclamationSummary> {
    if (this.transactionGuard.isReentrant()) {
      throw persistenceError(
        "postgres backend reclamation must not run inside a transaction",
        "postgres_backend_nested_transaction"
      );
    }

    return await this.withSerializedConnection(async (reserved, owner) => {
      let inTransaction = false;

      try {
        await beginScopeTransaction(reserved, owner);
        inTransaction = true;
        await this.acquireScopeTransactionLock(reserved);

        const state = await loadValidatedState(
          reserved,
          this.schemaName,
          this.scope,
          this.phaseObserver
        );
        const survivorKeysBefore = captureReclamationKeys(state);
        // Reachability and the grace horizon's pinning value are derived from
        // the loaded state's own active runs (§9.4); reclaimBackendState
        // mutates the in-memory projection so the surviving key sets reveal
        // exactly what to delete. The clock argument lets a leaseless running
        // run whose updatedAtMs has gone quiet past the administrative expiry
        // horizon (KRT-BK002, ADR-0050/ADR-0051) be excluded from pinning that
        // horizon.
        const summary = reclaimBackendState(
          state,
          options?.nowMs ?? this.now()
        );

        const endDeleteWrite = this.phaseObserver.startPhase("write");
        try {
          await applyReclamationDeletions(
            reserved,
            this.schemaName,
            this.scope,
            survivorKeysBefore,
            state
          );
        } finally {
          endDeleteWrite();
        }

        const endValidateSurvivors = this.phaseObserver.startPhase(
          "validate-reclaim-survivors"
        );
        try {
          assertReclamationSurvivorInvariants(state);
        } finally {
          endValidateSurvivors();
        }

        const endCommitWrite = this.phaseObserver.startPhase("write");
        try {
          await reserved.unsafe("COMMIT");
        } finally {
          endCommitWrite();
        }
        inTransaction = false;
        return summary;
      } catch (error: unknown) {
        if (inTransaction) {
          try {
            await reserved.unsafe("ROLLBACK");
          } catch {
            // Prefer the original error (matching fsck): a failed ROLLBACK
            // almost always means the connection itself died, which the
            // next statement on this reserved connection will surface with
            // its own normalized error.
          }
        }
        throw normalizeBackendError(error);
      }
    });
  }

  async getScopeState(): Promise<ScopeState> {
    return await this.scopeOperation("inspect");
  }

  async beginScopeClosure(): Promise<ScopeState> {
    return await this.scopeOperation("close");
  }

  async retireScope(): Promise<ScopeState> {
    return await this.scopeOperation("retire");
  }

  async purgeScope(): Promise<void> {
    await this.scopeOperation("purge");
  }

  private async readScopeState(sql: DbSql): Promise<ScopeState> {
    const table = qualifyIdentifier(this.schemaName, "scope_lifecycle");
    const rows = await sql.unsafe<{ state: unknown }[]>(
      `SELECT state FROM ${table} WHERE scope = $1`,
      [this.scope]
    );
    return readScopeState(rows[0]?.state);
  }

  private async scopeOperation(operation: ScopeOperation): Promise<ScopeState> {
    if (this.transactionGuard.isReentrant()) {
      throw persistenceError(
        "Scope lifecycle operations cannot run inside a transaction",
        "postgres_backend_nested_transaction"
      );
    }
    return await this.withSerializedConnection(async (reserved, owner) => {
      await beginScopeTransaction(reserved, owner);
      let committed = false;
      try {
        await this.acquireScopeTransactionLock(reserved);
        const current = await this.readScopeState(reserved);
        const next = nextScopeState(current, operation);
        if (current !== next) {
          const lifecycle = qualifyIdentifier(
            this.schemaName,
            "scope_lifecycle"
          );
          await reserved.unsafe(
            `INSERT INTO ${lifecycle} (scope, state) VALUES ($1, $2)
              ON CONFLICT (scope) DO UPDATE SET state = excluded.state`,
            [this.scope, next]
          );
        }
        if (operation === "purge") {
          for (const tableName of RELATIONAL_CONTENT_TABLES) {
            const table = qualifyIdentifier(this.schemaName, tableName);
            // oxlint-disable-next-line no-await-in-loop -- Delete in the shared child-first order.
            await reserved.unsafe(`DELETE FROM ${table} WHERE scope = $1`, [
              this.scope,
            ]);
          }
        }
        const finish = this.phaseObserver.startPhase("write");
        try {
          await reserved.unsafe("COMMIT");
          committed = true;
        } finally {
          finish();
        }
        return next;
      } catch (error: unknown) {
        if (!committed) {
          try {
            await reserved.unsafe("ROLLBACK");
          } catch {
            // Preserve the original error if the connection was lost.
          }
        }
        throw error;
      }
    });
  }

  // A matching key can exist in another database. Check the actual holder
  // before queueing: this attachment's only connection may already be
  // waiting for the ancestor on behalf of an independent caller.
  private async rejectNestedScope(
    ancestors: readonly ScopeOwner[]
  ): Promise<void> {
    const probe = createPostgresClient(this.connectionOptions);
    try {
      const rows = await probe.unsafe<{ pid: number }[]>(
        `SELECT pid FROM pg_catalog.pg_locks
         WHERE locktype = 'advisory' AND granted AND objsubid = 1
           AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
           AND ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
        [this.scopeLockKey.toString()]
      );
      if (
        rows.some((row) =>
          ancestors.some(
            (owner) => owner.key === this.scopeLockKey && owner.pid === row.pid
          )
        )
      ) {
        throw persistenceError(
          "postgres backend cannot queue nested work on the same Scope",
          "postgres_backend_nested_transaction"
        );
      }
    } finally {
      await probe.end({ timeout: 0 });
    }
  }

  /**
   * Shared serialization prologue/epilogue for every operation that needs
   * exclusive use of the pool's single connection: waits its turn on the
   * in-process transaction queue (charged to `lock-wait`), reserves the
   * connection for `body`, and releases both in reverse order. Extracted so
   * `transact`, `reclaim`, `purgeScope`, and `fsck` cannot drift apart in
   * how they queue and reserve.
   *
   * The whole prologue/epilogue is wrapped in one `normalizeBackendError`
   * boundary so a failure in `ensureInitialized()` (e.g. schema
   * provisioning colliding with a pre-existing, host-owned table of the
   * same name) or in `sql.reserve()` surfaces as the same typed
   * `TuvrenPersistenceError` every other failure in this class does,
   * instead of an unwrapped driver error escaping before `body` ever runs.
   * `body` itself already normalizes its own errors before rethrowing, so
   * re-normalizing here is a no-op for those (a `TuvrenPersistenceError`
   * passes through {@link normalizeBackendError} unchanged).
   */
  private async withSerializedConnection<T>(
    body: (reserved: ReservedSql, owner: ScopeOwner) => Promise<T>
  ): Promise<T> {
    try {
      const ancestors = (scopeOwners.getStore() ?? []).filter(
        (owner) => owner.pid !== undefined
      );
      if (ancestors.some((owner) => owner.key === this.scopeLockKey)) {
        await this.rejectNestedScope(ancestors);
      }
      await this.ensureInitialized();

      const priorTransaction = this.transactionQueue;
      let releaseQueue: (() => void) | undefined;

      // A resolver-backed promise is the queue lock: its identity and explicit release preserve FIFO serialization.
      // oxlint-disable-next-line promise/avoid-new
      this.transactionQueue = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });

      const endQueueWait = this.phaseObserver.startPhase("lock-wait");
      await priorTransaction;
      endQueueWait();

      try {
        const reserved = await this.sql.reserve();
        const owner: ScopeOwner = { key: this.scopeLockKey, pid: undefined };

        try {
          return await scopeOwners.run(
            [...ancestors, owner],
            async () => await body(reserved, owner)
          );
        } finally {
          owner.pid = undefined;
          reserved.release();
        }
      } finally {
        releaseQueue?.();
      }
    } catch (error: unknown) {
      throw normalizeBackendError(error);
    }
  }

  /**
   * Transaction-scoped advisory lock for this instance's (schemaName, scope)
   * partition. Blocks concurrent same-scope writers across backend instances
   * until COMMIT/ROLLBACK releases the lock. The wait is bounded by
   * {@link SCOPE_LOCK_TIMEOUT_MS} via `SET LOCAL lock_timeout` (which then
   * governs the rest of the transaction too — harmless, since same-scope row
   * contention is already excluded by holding this lock). Since round-6
   * review P2, `createPostgresClient` already sets this same
   * {@link SCOPE_LOCK_TIMEOUT_MS} bound connection-wide via the `connection`
   * startup parameter, so this `SET LOCAL` is now a deliberate duplicate of
   * the connection default rather than the only bound in place — kept
   * because it is explicit and self-documenting at the one call site that
   * takes the same-scope advisory lock, and because it protects this path
   * even if a future change ever narrowed the connection-wide default. The
   * key is a bigint derived client-side from SHA-256 (see
   * {@link deriveAdvisoryLockKey}), safe to inline; the no-parameter
   * multi-statement form keeps this on one round trip.
   */
  private async acquireScopeTransactionLock(sql: DbSql): Promise<void> {
    const endLockWait = this.phaseObserver.startPhase("lock-wait");
    try {
      await sql.unsafe(
        `SET LOCAL lock_timeout = '${SCOPE_LOCK_TIMEOUT_MS}ms'; SELECT pg_advisory_xact_lock(${this.scopeLockKey})`
      );
    } finally {
      endLockWait();
    }
  }

  /**
   * Resolves the single authoritative clock reading for a transaction: the
   * injected clock when one was supplied at construction, otherwise the
   * live PostgreSQL server clock (ADR-0050 shared-rendezvous clock for a
   * multi-worker deployment).
   */
  private async resolveTransactionNow(reserved: DbSql): Promise<number> {
    if (this.injectedNow !== undefined) {
      return this.injectedNow();
    }

    return await readBackendClockMs(reserved);
  }

  /**
   * Lazily provisions this schema's relational tables exactly once per
   * instance, memoizing the in-flight promise so concurrent callers await
   * the same initialization. A failed attempt clears the memoized promise
   * so the next call retries instead of replaying the failure forever.
   */
  private async ensureInitialized(): Promise<void> {
    if (this.initializationPromise === undefined) {
      const initialization = ensurePostgresRelationalSchemaInitialized(
        this.sql,
        this.schemaName,
        this.schemaNameWasDefaulted,
        this.now,
        this.phaseObserver
      );
      // The wrapper's identity must be installed before rejection cleanup can compare and clear only the active attempt.
      // oxlint-disable-next-line promise/prefer-await-to-then, promise/prefer-await-to-callbacks
      const retryableInitialization = initialization.catch((error: unknown) => {
        if (this.initializationPromise === retryableInitialization) {
          this.initializationPromise = undefined;
        }

        throw error;
      });

      this.initializationPromise = retryableInitialization;
    }

    await this.initializationPromise;
  }

  /** Drops this backend's schema via {@link destroyPostgresBackend}, using a fresh connection. */
  private async dropSchema(): Promise<void> {
    await destroyPostgresBackend(this.connectionOptions);
  }
}

/**
 * Builds a `RuntimeBackend` over the relational PostgreSQL schema for the
 * Scope named in `options.scope` (or the default Scope). Schema/table
 * provisioning is deferred to the first call that needs it.
 *
 * The return type widens `KrakenBackend` with this backend's own
 * maintenance/lifecycle surface (mirroring {@link createSqliteBackend}'s
 * `close`/`fsck` intersection, plus this backend's `destroy`) so callers
 * reach `close()`, `destroy()`, and `fsck()` without an unsound cast.
 */
export const createPostgresBackend = (
  options?: PostgresBackendOptions
): KrakenBackend & {
  close: () => Promise<void>;
  destroy: (options?: { dropSchema?: boolean }) => Promise<void>;
  fsck: () => Promise<{ ok: true } | { ok: false; reason: string }>;
} => new PostgresBackend(options);
