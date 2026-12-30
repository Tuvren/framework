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

import { assertHashString, TuvrenPersistenceError } from "@tuvren/core";
import type { EpochMs } from "@tuvren/core";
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

import type { BackendState } from "./backend-invariant-state.js";

/** Configuration for {@link createBackendInvariantRecordUtils}. */
export interface BackendInvariantRecordUtilsConfig {
  /**
   * Clones a CBOR-encoded byte field for every `cloneStored*` helper that
   * carries one (e.g. `cloneStoredSchema`'s `schemaCbor`, `cloneStoredRun`'s
   * `stepSequenceCbor`). Defaults to the same plain, byte-for-byte
   * {@link cloneBytes} every consumer used before this field existed, so a
   * consumer that omits it (the in-memory backend) keeps its original
   * behavior unchanged.
   *
   * The SQLite and PostgreSQL backends inject their own
   * `cloneEncodedBytes`, which additionally re-attaches the `dataView`
   * property their deterministic CBOR decoder expects on an encoded
   * payload — a marker plain `cloneBytes` does not carry, because those two
   * backends round-trip stored bytes through that decoder (via a loaded
   * database row) in a way the in-memory backend, which never leaves the
   * process, does not need to.
   */
  /* oxlint-disable typescript/method-signature-style -- Compatibility: preserve the published method-signature variance under strictFunctionTypes. */
  cloneEncodedBytes?(bytes: Uint8Array): Uint8Array;
  /**
   * The backend-owned error-code prefix (e.g. `"memory"`, `"sqlite"`,
   * `"postgres"`). Persistence errors use `${errorPrefix}_backend_<reason>`
   * unless `canonicalRejections` selects the catalogued SPI identifiers.
   */
  errorPrefix: string;
  /** Use catalogued SPI identifiers for immutable and missing-reference rejections. */
  canonicalRejections?: boolean;
  /* oxlint-enable typescript/method-signature-style */
}

/**
 * The record-utils invariant surface `createBackendInvariantRecordUtils`
 * builds. Declared explicitly (rather than inferred) so downstream
 * declaration emit across the workspace's TS project-reference graph stays
 * portable: an inferred return type here would force every consumer's
 * generated `.d.ts` to describe an anonymous structural type instead of
 * referencing this named one.
 */
export interface BackendInvariantRecordUtils {
  /* oxlint-disable typescript/method-signature-style -- Compatibility: preserve the published method-signature variance under strictFunctionTypes. */
  areBytesEqual(left: Uint8Array, right: Uint8Array): boolean;
  areStoredObjectsEqual(left: StoredObject, right: StoredObject): boolean;
  areStoredOrderedPathChunksEqual(
    left: StoredOrderedPathChunk,
    right: StoredOrderedPathChunk
  ): boolean;
  areStoredSchemasEqual(left: StoredSchema, right: StoredSchema): boolean;
  areStoredStagedResultsEqual(
    left: StoredStagedResult,
    right: StoredStagedResult
  ): boolean;
  areStoredThreadsEqual(left: StoredThread, right: StoredThread): boolean;
  areStoredTurnNodesEqual(left: StoredTurnNode, right: StoredTurnNode): boolean;
  areStoredTurnTreePathsEqual(
    left: StoredTurnTreePath,
    right: StoredTurnTreePath
  ): boolean;
  areStoredTurnTreesEqual(left: StoredTurnTree, right: StoredTurnTree): boolean;
  assertImmutableBytes(
    previousValue: Uint8Array,
    nextValue: Uint8Array,
    label: string,
    fieldCode: string
  ): void;
  assertImmutableField<T>(
    previousValue: T,
    nextValue: T,
    label: string,
    fieldCode: string
  ): void;
  assertImmutableOptionalField<T>(
    previousValue: T | undefined,
    nextValue: T | undefined,
    label: string,
    fieldCode: string
  ): void;
  assertRunStatusTransition(
    previousStatus: StoredRun["status"],
    nextStatus: StoredRun["status"]
  ): void;
  cloneBytes(bytes: Uint8Array): Uint8Array;
  cloneStoredBranch(record: StoredBranch): StoredBranch;
  cloneStoredObject(record: StoredObject): StoredObject;
  cloneStoredObserveAnnotation(
    record: StoredObserveAnnotation
  ): StoredObserveAnnotation;
  cloneStoredOrderedPathChunk(
    record: StoredOrderedPathChunk
  ): StoredOrderedPathChunk;
  cloneStoredRun(record: StoredRun): StoredRun;
  cloneStoredSchema(record: StoredSchema): StoredSchema;
  cloneStoredStagedResult(record: StoredStagedResult): StoredStagedResult;
  cloneStoredThread(record: StoredThread): StoredThread;
  cloneStoredTurn(record: StoredTurn): StoredTurn;
  cloneStoredTurnNode(record: StoredTurnNode): StoredTurnNode;
  cloneStoredTurnTree(record: StoredTurnTree): StoredTurnTree;
  cloneStoredTurnTreePath(record: StoredTurnTreePath): StoredTurnTreePath;
  compareByTimestampAndKey(
    leftTimestamp: number,
    rightTimestamp: number,
    leftKey: string,
    rightKey: string
  ): number;
  compareStoredBranch(left: StoredBranch, right: StoredBranch): number;
  compareStoredObserveAnnotation(
    left: StoredObserveAnnotation,
    right: StoredObserveAnnotation
  ): number;
  compareStoredRun(left: StoredRun, right: StoredRun): number;
  compareStoredStagedResult(
    left: StoredStagedResult,
    right: StoredStagedResult
  ): number;
  /** Display order by time and ID only. Use listTurnsByThread for lineage. */
  compareStoredTurn(left: StoredTurn, right: StoredTurn): number;
  ensureBranchExists(
    state: BackendState,
    branchId: string,
    label: string
  ): StoredBranch;
  ensureImmutableRecordMatch<T>(
    existing: T,
    incoming: T,
    areEqual: (left: T, right: T) => boolean,
    label: string
  ): void;
  ensureObjectExists(
    state: BackendState,
    hash: string,
    label: string
  ): StoredObject;
  ensureOrderedPathChunkExists(
    state: BackendState,
    chunkHash: string,
    label: string
  ): StoredOrderedPathChunk;
  ensureRunExists(state: BackendState, runId: string, label: string): StoredRun;
  ensureSchemaRecordExists(
    state: BackendState,
    schemaId: string,
    label: string
  ): StoredSchema;
  ensureThreadExists(
    state: BackendState,
    threadId: string,
    label: string
  ): StoredThread;
  ensureTurnExists(
    state: BackendState,
    turnId: string,
    label: string
  ): StoredTurn;
  ensureTurnNodeExists(
    state: BackendState,
    hash: string,
    label: string
  ): StoredTurnNode;
  ensureTurnTreeExists(
    state: BackendState,
    hash: string,
    label: string
  ): StoredTurnTree;
  isExpiredLeasedRunningRun(run: StoredRun, nowMs: EpochMs): boolean;
  persistenceError(
    message: string,
    errorCode: string,
    details?: unknown
  ): TuvrenPersistenceError;
  putImmutableRecord<T>(
    records: Map<string, T>,
    key: string,
    record: T,
    cloneRecord: (record: T) => T,
    areEqual: (left: T, right: T) => boolean,
    label: string
  ): void;
  validateHashString(hash: string): string;
  /* oxlint-enable typescript/method-signature-style */
}

/** Copies a byte array so a caller mutating the result cannot corrupt stored state. */
export const cloneBytes = (bytes: Uint8Array): Uint8Array =>
  Uint8Array.from(bytes);

/**
 * Default administrative expiry horizon (ms) for a leaseless running run with
 * no recent activity — see isExpiredLeaselessRunningRun.
 */
// 24 hours.
export const LEASELESS_RUN_EXPIRY_MS = 86_400_000;

/**
 * A leaseless running run (no executionOwnerId/fencingToken/leaseExpiresAtMs
 * at all) whose updatedAtMs has not advanced in at least
 * leaselessRunExpiryMs is treated as abandoned by a crashed/disconnected
 * creator. Unlike isExpiredLeasedRunningRun, this is judged on last-activity
 * time (updatedAtMs), not an explicit expiry field, since a leaseless run has
 * no such field. Only "running" is eligible — a "paused" run is an orderly,
 * intentional state and never auto-expires this way.
 */
export const isExpiredLeaselessRunningRun = (
  run: StoredRun,
  nowMs: EpochMs,
  leaselessRunExpiryMs: number = LEASELESS_RUN_EXPIRY_MS
): boolean =>
  run.status === "running" &&
  run.executionOwnerId === undefined &&
  run.fencingToken === undefined &&
  run.leaseExpiresAtMs === undefined &&
  nowMs - run.updatedAtMs >= leaselessRunExpiryMs;

/** Byte-for-byte equality of two `Uint8Array`s. */
export const areBytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) {
    return false;
  }

  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }

  return true;
};

// Equality helpers below compare a stored record's full field set
// (byte-for-byte for any CBOR payload), letting a backend's
// ensureImmutableRecordMatch tell a legitimate idempotent rewrite of a
// content-addressed record apart from a genuine mutation attempt.

export const areStoredObjectsEqual = (
  left: StoredObject,
  right: StoredObject
): boolean =>
  left.hash === right.hash &&
  left.mediaType === right.mediaType &&
  left.byteLength === right.byteLength &&
  left.createdAtMs === right.createdAtMs &&
  areBytesEqual(left.bytes, right.bytes);

export const areStoredSchemasEqual = (
  left: StoredSchema,
  right: StoredSchema
): boolean =>
  left.schemaId === right.schemaId &&
  left.createdAtMs === right.createdAtMs &&
  areBytesEqual(left.schemaCbor, right.schemaCbor);

export const areStoredTurnTreesEqual = (
  left: StoredTurnTree,
  right: StoredTurnTree
): boolean =>
  left.hash === right.hash &&
  left.schemaId === right.schemaId &&
  left.createdAtMs === right.createdAtMs &&
  areBytesEqual(left.manifestCbor, right.manifestCbor);

export const areStoredOrderedPathChunksEqual = (
  left: StoredOrderedPathChunk,
  right: StoredOrderedPathChunk
): boolean =>
  left.chunkHash === right.chunkHash &&
  left.itemCount === right.itemCount &&
  left.createdAtMs === right.createdAtMs &&
  areBytesEqual(left.itemsCbor, right.itemsCbor);

export const areStoredTurnNodesEqual = (
  left: StoredTurnNode,
  right: StoredTurnNode
): boolean =>
  left.hash === right.hash &&
  left.previousTurnNodeHash === right.previousTurnNodeHash &&
  left.turnTreeHash === right.turnTreeHash &&
  left.schemaId === right.schemaId &&
  left.eventHash === right.eventHash &&
  left.createdAtMs === right.createdAtMs &&
  areBytesEqual(
    left.consumedStagedResultsCbor,
    right.consumedStagedResultsCbor
  );

export const areStoredThreadsEqual = (
  left: StoredThread,
  right: StoredThread
): boolean =>
  left.threadId === right.threadId &&
  left.createdAtMs === right.createdAtMs &&
  left.schemaId === right.schemaId &&
  left.rootTurnNodeHash === right.rootTurnNodeHash;

export const areStoredStagedResultsEqual = (
  left: StoredStagedResult,
  right: StoredStagedResult
): boolean => {
  if (
    left.runId !== right.runId ||
    left.taskId !== right.taskId ||
    left.objectHash !== right.objectHash ||
    left.objectType !== right.objectType ||
    left.status !== right.status ||
    left.createdAtMs !== right.createdAtMs
  ) {
    return false;
  }

  if (left.status === "interrupted" && right.status === "interrupted") {
    return areBytesEqual(left.interruptPayloadCbor, right.interruptPayloadCbor);
  }

  return left.status !== "interrupted" && right.status !== "interrupted";
};

export const areStoredTurnTreePathsEqual = (
  left: StoredTurnTreePath,
  right: StoredTurnTreePath
): boolean => {
  if (
    left.turnTreeHash !== right.turnTreeHash ||
    left.path !== right.path ||
    left.collectionKind !== right.collectionKind
  ) {
    return false;
  }

  if (left.collectionKind === "single" && right.collectionKind === "single") {
    return left.singleHash === right.singleHash;
  }

  if (left.collectionKind === "ordered" && right.collectionKind === "ordered") {
    if (
      left.orderedEncoding !== right.orderedEncoding ||
      left.orderedCount !== right.orderedCount
    ) {
      return false;
    }

    if (left.orderedEncoding === "flat" && right.orderedEncoding === "flat") {
      return areBytesEqual(left.orderedInlineCbor, right.orderedInlineCbor);
    }

    if (
      left.orderedEncoding === "chunked" &&
      right.orderedEncoding === "chunked"
    ) {
      return areBytesEqual(
        left.orderedChunkListCbor,
        right.orderedChunkListCbor
      );
    }
  }

  return false;
};

/** Shared ordering: `leftTimestamp`/`rightTimestamp` first, then key. */
export const compareByTimestampAndKey = (
  leftTimestamp: number,
  rightTimestamp: number,
  leftKey: string,
  rightKey: string
): number => {
  if (leftTimestamp !== rightTimestamp) {
    return leftTimestamp - rightTimestamp;
  }

  return leftKey.localeCompare(rightKey);
};

// Comparator helpers below give every listing endpoint a stable,
// deterministic order: primarily by `createdAtMs`, falling back to the
// record's identity key to break ties between same-millisecond writes.

export const compareStoredBranch = (
  left: StoredBranch,
  right: StoredBranch
): number =>
  compareByTimestampAndKey(
    left.createdAtMs,
    right.createdAtMs,
    left.branchId,
    right.branchId
  );

export const compareStoredRun = (left: StoredRun, right: StoredRun): number =>
  compareByTimestampAndKey(
    left.createdAtMs,
    right.createdAtMs,
    left.runId,
    right.runId
  );

export const compareStoredObserveAnnotation = (
  left: StoredObserveAnnotation,
  right: StoredObserveAnnotation
): number =>
  compareByTimestampAndKey(
    left.createdAtMs,
    right.createdAtMs,
    left.annotationHash,
    right.annotationHash
  );

/** Display order by time and ID only. Use listTurnsByThread for lineage. */
export const compareStoredTurn = (
  left: StoredTurn,
  right: StoredTurn
): number =>
  compareByTimestampAndKey(
    left.createdAtMs,
    right.createdAtMs,
    left.turnId,
    right.turnId
  );

export const compareStoredStagedResult = (
  left: StoredStagedResult,
  right: StoredStagedResult
): number =>
  compareByTimestampAndKey(
    left.createdAtMs,
    right.createdAtMs,
    left.taskId,
    right.taskId
  );

const persistenceError = (
  message: string,
  errorCode: string,
  details?: unknown
): TuvrenPersistenceError =>
  new TuvrenPersistenceError(message, {
    code: errorCode,
    details,
  });

const validateHashString = (hash: string): string => {
  assertHashString(hash, "hash");
  return hash;
};

const cloneStoredThread = (record: StoredThread): StoredThread => ({
  ...record,
});

const cloneStoredBranch = (record: StoredBranch): StoredBranch => ({
  ...record,
});

const cloneStoredTurn = (record: StoredTurn): StoredTurn => ({
  ...record,
});

const isExpiredLeasedRunningRun = (run: StoredRun, nowMs: EpochMs): boolean =>
  run.status === "running" &&
  run.executionOwnerId !== undefined &&
  run.fencingToken !== undefined &&
  run.leaseExpiresAtMs !== undefined &&
  run.leaseExpiresAtMs <= nowMs;

/**
 * Builds the record-utils invariant surface (immutability assertions,
 * existence checks, clone/equality/compare helpers, and the shared
 * persistence-error constructor) shared by the memory, SQLite, and
 * PostgreSQL backends. The only backend-specific behavior is the error-code
 * prefix baked into `${errorPrefix}_backend_<reason>` codes; every other
 * behavior is identical across backends.
 */
export const createBackendInvariantRecordUtils = (
  config: BackendInvariantRecordUtilsConfig
): BackendInvariantRecordUtils => {
  const code = (suffix: string): string =>
    `${config.errorPrefix}_backend_${suffix}`;

  // oxlint-disable-next-line typescript/unbound-method -- Compatibility: preserve method-signature variance; the injected implementation is a standalone function.
  const cloneEncodedBytes = config.cloneEncodedBytes ?? cloneBytes;

  const assertRunStatusTransition = (
    previousStatus: StoredRun["status"],
    nextStatus: StoredRun["status"]
  ): void => {
    if (previousStatus === nextStatus) {
      return;
    }

    const isLegalTransition =
      (previousStatus === "running" &&
        (nextStatus === "completed" ||
          nextStatus === "failed" ||
          nextStatus === "paused")) ||
      // A paused run can still fail during resume reconciliation or approval
      // handling; Epic V relies on both local and remote kernels accepting that
      // terminal transition consistently.
      (previousStatus === "paused" && nextStatus === "failed");

    if (!isLegalTransition) {
      throw persistenceError(
        "stored runs must not use illegal status transitions",
        code("run_status_transition_illegal"),
        {
          nextStatus,
          previousStatus,
        }
      );
    }
  };

  const assertImmutableField = <T>(
    previousValue: T,
    nextValue: T,
    label: string,
    fieldCode: string
  ): void => {
    if (previousValue !== nextValue) {
      throw persistenceError(`${label} must remain immutable`, fieldCode, {
        nextValue,
        previousValue,
      });
    }
  };

  const assertImmutableOptionalField = <T>(
    previousValue: T | undefined,
    nextValue: T | undefined,
    label: string,
    fieldCode: string
  ): void => {
    if (previousValue !== nextValue) {
      throw persistenceError(`${label} must remain immutable`, fieldCode, {
        nextValue,
        previousValue,
      });
    }
  };

  const assertImmutableBytes = (
    previousValue: Uint8Array,
    nextValue: Uint8Array,
    label: string,
    fieldCode: string
  ): void => {
    if (!areBytesEqual(previousValue, nextValue)) {
      throw persistenceError(`${label} must remain immutable`, fieldCode, {
        label,
      });
    }
  };

  const ensureImmutableRecordMatch = <T>(
    existing: T,
    incoming: T,
    areEqual: (left: T, right: T) => boolean,
    label: string
  ): void => {
    if (!areEqual(existing, incoming)) {
      throw persistenceError(
        `${label} writes must be idempotent for the same identity key`,
        config.canonicalRejections === true
          ? "immutable_record_conflict"
          : code("immutable_record_conflict"),
        { label }
      );
    }
  };

  const putImmutableRecord = <T>(
    records: Map<string, T>,
    key: string,
    record: T,
    cloneRecord: (record: T) => T,
    areEqual: (left: T, right: T) => boolean,
    label: string
  ): void => {
    const existing = records.get(key);

    if (existing !== undefined) {
      ensureImmutableRecordMatch(existing, record, areEqual, label);
      return;
    }

    records.set(key, cloneRecord(record));
  };

  const ensureObjectExists = (
    state: BackendState,
    hash: string,
    label: string
  ): StoredObject => {
    const record = state.objects.get(hash);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing object`,
        config.canonicalRejections === true
          ? "missing_object_reference"
          : code("missing_object_reference"),
        {
          hash,
          label,
        }
      );
    }

    return record;
  };

  const ensureSchemaRecordExists = (
    state: BackendState,
    schemaId: string,
    label: string
  ): StoredSchema => {
    const record = state.schemas.get(schemaId);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing schema`,
        code("missing_schema_reference"),
        {
          label,
          schemaId,
        }
      );
    }

    return record;
  };

  const ensureTurnTreeExists = (
    state: BackendState,
    hash: string,
    label: string
  ): StoredTurnTree => {
    const record = state.turnTrees.get(hash);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing turn tree`,
        code("missing_turn_tree_reference"),
        { hash, label }
      );
    }

    return record;
  };

  const ensureOrderedPathChunkExists = (
    state: BackendState,
    chunkHash: string,
    label: string
  ): StoredOrderedPathChunk => {
    const record = state.orderedPathChunks.get(chunkHash);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing ordered path chunk`,
        code("missing_ordered_path_chunk_reference"),
        { chunkHash, label }
      );
    }

    return record;
  };

  const ensureTurnNodeExists = (
    state: BackendState,
    hash: string,
    label: string
  ): StoredTurnNode => {
    const record = state.turnNodes.get(hash);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing turn node`,
        code("missing_turn_node_reference"),
        { hash, label }
      );
    }

    return record;
  };

  const ensureThreadExists = (
    state: BackendState,
    threadId: string,
    label: string
  ): StoredThread => {
    const record = state.threads.get(threadId);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing thread`,
        code("missing_thread_reference"),
        { label, threadId }
      );
    }

    return record;
  };

  const ensureBranchExists = (
    state: BackendState,
    branchId: string,
    label: string
  ): StoredBranch => {
    const record = state.branches.get(branchId);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing branch`,
        code("missing_branch_reference"),
        { branchId, label }
      );
    }

    return record;
  };

  const ensureTurnExists = (
    state: BackendState,
    turnId: string,
    label: string
  ): StoredTurn => {
    const record = state.turns.get(turnId);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing turn`,
        config.canonicalRejections === true
          ? "missing_turn_reference"
          : code("missing_turn_reference"),
        { label, turnId }
      );
    }

    return record;
  };

  const ensureRunExists = (
    state: BackendState,
    runId: string,
    label: string
  ): StoredRun => {
    const record = state.runs.get(runId);

    if (record === undefined) {
      throw persistenceError(
        `${label} must reference an existing run`,
        code("missing_run_reference"),
        { label, runId }
      );
    }

    return record;
  };

  const cloneStoredObject = (record: StoredObject): StoredObject => ({
    ...record,
    bytes: cloneBytes(record.bytes),
  });

  const cloneStoredSchema = (record: StoredSchema): StoredSchema => ({
    ...record,
    schemaCbor: cloneEncodedBytes(record.schemaCbor),
  });

  const cloneStoredTurnTree = (record: StoredTurnTree): StoredTurnTree => ({
    ...record,
    manifestCbor: cloneEncodedBytes(record.manifestCbor),
  });

  const cloneStoredOrderedPathChunk = (
    record: StoredOrderedPathChunk
  ): StoredOrderedPathChunk => ({
    ...record,
    itemsCbor: cloneEncodedBytes(record.itemsCbor),
  });

  const cloneStoredTurnNode = (record: StoredTurnNode): StoredTurnNode => ({
    ...record,
    consumedStagedResultsCbor: cloneEncodedBytes(
      record.consumedStagedResultsCbor
    ),
  });

  const cloneStoredRun = (record: StoredRun): StoredRun => ({
    ...record,
    createdTurnNodesCbor: cloneEncodedBytes(record.createdTurnNodesCbor),
    stepSequenceCbor: cloneEncodedBytes(record.stepSequenceCbor),
    ...(record.pendingSignalsCbor === undefined
      ? {}
      : {
          pendingSignalsCbor: cloneEncodedBytes(record.pendingSignalsCbor),
        }),
  });

  const cloneStoredObserveAnnotation = (
    record: StoredObserveAnnotation
  ): StoredObserveAnnotation => ({
    ...record,
    annotationCbor: cloneEncodedBytes(record.annotationCbor),
  });

  const cloneStoredStagedResult = (
    record: StoredStagedResult
  ): StoredStagedResult => {
    if (record.status === "interrupted") {
      return {
        ...record,
        interruptPayloadCbor: cloneEncodedBytes(record.interruptPayloadCbor),
      };
    }

    return { ...record };
  };

  const cloneStoredTurnTreePath = (
    record: StoredTurnTreePath
  ): StoredTurnTreePath => {
    if (record.collectionKind === "single") {
      return { ...record };
    }

    if (record.orderedEncoding === "flat") {
      return {
        ...record,
        orderedInlineCbor: cloneEncodedBytes(record.orderedInlineCbor),
      };
    }

    return {
      ...record,
      orderedChunkListCbor: cloneEncodedBytes(record.orderedChunkListCbor),
    };
  };

  return {
    areBytesEqual,
    areStoredObjectsEqual,
    areStoredOrderedPathChunksEqual,
    areStoredSchemasEqual,
    areStoredStagedResultsEqual,
    areStoredThreadsEqual,
    areStoredTurnNodesEqual,
    areStoredTurnTreePathsEqual,
    areStoredTurnTreesEqual,
    assertImmutableBytes,
    assertImmutableField,
    assertImmutableOptionalField,
    assertRunStatusTransition,
    cloneBytes,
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
    compareByTimestampAndKey,
    compareStoredBranch,
    compareStoredObserveAnnotation,
    compareStoredRun,
    compareStoredStagedResult,
    compareStoredTurn,
    ensureBranchExists,
    ensureImmutableRecordMatch,
    ensureObjectExists,
    ensureOrderedPathChunkExists,
    ensureRunExists,
    ensureSchemaRecordExists,
    ensureThreadExists,
    ensureTurnExists,
    ensureTurnNodeExists,
    ensureTurnTreeExists,
    isExpiredLeasedRunningRun,
    persistenceError,
    putImmutableRecord,
    validateHashString,
  };
};
