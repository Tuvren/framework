import type { KernelRecord } from "@tuvren/core";
import type {
  RuntimeBackend,
  RuntimeBackendTx,
  StoredChunkedOrderedTurnTreePath,
} from "@tuvren/kernel-protocol";
import {
  decodeDeterministicKernelRecord,
  encodeDeterministicKernelRecord,
} from "@tuvren/kernel-protocol";

import { decorateBackend } from "./kernel-mutant-backend.js";
import type {
  KernelMutantActivate,
  KernelMutantDefinition,
} from "./kernel-mutant-types.js";

interface MutationState {
  read: <RecordType>(
    key: string,
    value: RecordType | null,
    alter: (value: RecordType) => RecordType | undefined
  ) => RecordType | null;
  track: (key: string) => void;
}

type RepositoryMutation = (
  tx: RuntimeBackendTx,
  state: MutationState
) => RuntimeBackendTx;

const trackWrite =
  <RecordType>(
    write: (record: RecordType) => Promise<void>,
    keyOf: (record: RecordType) => string,
    state: MutationState
  ) =>
  async (record: RecordType): Promise<void> => {
    await write(record);
    state.track(keyOf(record));
  };

const mutateGet =
  <RecordType>(
    get: (key: string) => Promise<RecordType | null>,
    state: MutationState,
    alter: (record: RecordType) => RecordType | undefined
  ) =>
  async (key: string): Promise<RecordType | null> =>
    state.read(key, await get(key), alter);

const CHUNK_SIZE = 32;

const rotateChunks = <Value>(items: readonly Value[]): Value[] => [
  ...items.slice(CHUNK_SIZE),
  ...items.slice(0, CHUNK_SIZE),
];

const rotateLongManifestPaths = (bytes: Uint8Array): Uint8Array | undefined => {
  const decoded = decodeDeterministicKernelRecord(bytes);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Array.isArray(decoded) ||
    decoded instanceof Uint8Array
  ) {
    return undefined;
  }
  const manifest: Record<string, KernelRecord> = {};
  let reordered = false;
  for (const [path, value] of Object.entries(decoded)) {
    if (Array.isArray(value) && value.length > CHUNK_SIZE) {
      manifest[path] = rotateChunks(value);
      reordered = true;
    } else {
      manifest[path] = value;
    }
  }
  return reordered ? encodeDeterministicKernelRecord(manifest) : undefined;
};

const syscallMutations: Readonly<Record<string, RepositoryMutation>> = {
  "truncate-large-object": (tx, state) => ({
    ...tx,
    objects: {
      ...tx.objects,
      put: trackWrite(
        tx.objects.put.bind(tx.objects),
        (record) => record.hash,
        state
      ),
      get: mutateGet(tx.objects.get.bind(tx.objects), state, (record) =>
        record.bytes.length > 8192
          ? { ...record, bytes: record.bytes.slice(0, 8192) }
          : undefined
      ),
    },
  }),
  "discard-schema-paths": (tx, state) => ({
    ...tx,
    schemas: {
      ...tx.schemas,
      put: trackWrite(
        tx.schemas.put.bind(tx.schemas),
        (record) => record.schemaId,
        state
      ),
      get: mutateGet(tx.schemas.get.bind(tx.schemas), state, (record) => ({
        ...record,
        schemaCbor: encodeDeterministicKernelRecord({
          schemaId: record.schemaId,
          paths: [],
          incorporationRules: [],
        }),
      })),
    },
  }),
  "rotate-manifest-segments": (tx, state) => ({
    ...tx,
    turnTrees: {
      ...tx.turnTrees,
      put: trackWrite(
        tx.turnTrees.put.bind(tx.turnTrees),
        (record) => record.hash,
        state
      ),
      get: mutateGet(tx.turnTrees.get.bind(tx.turnTrees), state, (record) => {
        const manifestCbor = rotateLongManifestPaths(record.manifestCbor);
        return manifestCbor === undefined
          ? undefined
          : { ...record, manifestCbor };
      }),
    },
  }),
  "shift-thread-schema": (tx, state) => ({
    ...tx,
    threads: {
      ...tx.threads,
      put: trackWrite(
        tx.threads.put.bind(tx.threads),
        (record) => record.threadId,
        state
      ),
      get: mutateGet(tx.threads.get.bind(tx.threads), state, (record) => ({
        ...record,
        schemaId: record.threadId,
      })),
    },
  }),
  "shift-branch-thread": (tx, state) => ({
    ...tx,
    branches: {
      ...tx.branches,
      set: trackWrite(
        tx.branches.set.bind(tx.branches),
        (record) => record.branchId,
        state
      ),
      get: mutateGet(tx.branches.get.bind(tx.branches), state, (record) => ({
        ...record,
        threadId: record.branchId,
      })),
    },
  }),
  "invent-parent-turn": (tx, state) => ({
    ...tx,
    turns: {
      ...tx.turns,
      set: trackWrite(
        tx.turns.set.bind(tx.turns),
        (record) => record.turnId,
        state
      ),
      get: mutateGet(tx.turns.get.bind(tx.turns), state, (record) => ({
        ...record,
        parentTurnId: record.parentTurnId === null ? record.turnId : null,
      })),
    },
  }),
  "drop-node-event": (tx, state) => ({
    ...tx,
    turnNodes: {
      ...tx.turnNodes,
      put: trackWrite(
        tx.turnNodes.put.bind(tx.turnNodes),
        (record) => record.hash,
        state
      ),
      get: mutateGet(tx.turnNodes.get.bind(tx.turnNodes), state, (record) =>
        record.eventHash === null ? undefined : { ...record, eventHash: null }
      ),
    },
  }),
  "discard-interrupt-detail": (tx, state) => ({
    ...tx,
    stagedResults: {
      ...tx.stagedResults,
      set: trackWrite(
        tx.stagedResults.set.bind(tx.stagedResults),
        (record) => record.runId,
        state
      ),
      listByRun: async (runId) => {
        const records = await tx.stagedResults.listByRun(runId);
        return records.map(
          (record) =>
            state.read(runId, record, (value) =>
              value.status === "interrupted"
                ? {
                    ...value,
                    interruptPayloadCbor: encodeDeterministicKernelRecord({}),
                  }
                : undefined
            ) ?? record
        );
      },
    },
  }),
  "rewind-run-step-index": (tx, state) => ({
    ...tx,
    runs: {
      ...tx.runs,
      set: trackWrite(
        tx.runs.set.bind(tx.runs),
        (record) => record.runId,
        state
      ),
      get: mutateGet(tx.runs.get.bind(tx.runs), state, (record) =>
        record.currentStepIndex === 0
          ? undefined
          : { ...record, currentStepIndex: 0 }
      ),
    },
  }),
};

const shiftLeaseOwner: RepositoryMutation = (tx, state) => ({
  ...tx,
  runs: {
    ...tx.runs,
    listExpired: async (nowMs) => {
      const records = await tx.runs.listExpired(nowMs);
      return records.map(
        (record) =>
          state.read(record.runId, record, (value) =>
            value.executionOwnerId === undefined
              ? undefined
              : { ...value, executionOwnerId: value.runId }
          ) ?? record
      );
    },
  },
});

const rotateStoredChunks = (
  record: StoredChunkedOrderedTurnTreePath
): StoredChunkedOrderedTurnTreePath | undefined => {
  const chunks = decodeDeterministicKernelRecord(record.orderedChunkListCbor);
  return Array.isArray(chunks) && chunks.length > 1
    ? {
        ...record,
        orderedChunkListCbor: encodeDeterministicKernelRecord([
          ...chunks.slice(1),
          ...chunks.slice(0, 1),
        ]),
      }
    : undefined;
};

const spiMutations: Readonly<Record<string, RepositoryMutation>> = {
  "swap-path-chunks": (tx, state) => ({
    ...tx,
    turnTreePaths: {
      ...tx.turnTreePaths,
      putMany: trackWrite(
        tx.turnTreePaths.putMany.bind(tx.turnTreePaths),
        (records) => records[0]?.turnTreeHash ?? "",
        state
      ),
      get: async (hash, path) =>
        state.read(hash, await tx.turnTreePaths.get(hash, path), (record) =>
          record.orderedEncoding === "chunked"
            ? rotateStoredChunks(record)
            : undefined
        ),
    },
  }),
  "default-object-media-type": (tx, state) => ({
    ...tx,
    objects: {
      ...tx.objects,
      put: trackWrite(
        tx.objects.put.bind(tx.objects),
        (record) => record.hash,
        state
      ),
      get: mutateGet(tx.objects.get.bind(tx.objects), state, (record) => ({
        ...record,
        mediaType: "application/octet-stream",
      })),
    },
  }),
  "drop-preemption-reason": (tx, state) => ({
    ...tx,
    runs: {
      ...tx.runs,
      set: trackWrite(
        tx.runs.set.bind(tx.runs),
        (record) => record.runId,
        state
      ),
      get: mutateGet(tx.runs.get.bind(tx.runs), state, (record) => {
        const { preemptionReason, ...rest } = record;
        return preemptionReason === undefined ? undefined : rest;
      }),
    },
  }),
};

const reopenSpiMutations: Readonly<Record<string, RepositoryMutation>> = {
  "drop-archive-source": (tx, state) => ({
    ...tx,
    branches: {
      ...tx.branches,
      set: trackWrite(
        tx.branches.set.bind(tx.branches),
        (record) => record.branchId,
        state
      ),
      get: mutateGet(tx.branches.get.bind(tx.branches), state, (record) => {
        const { archivedFromBranchId, ...rest } = record;
        return archivedFromBranchId === undefined ? undefined : rest;
      }),
    },
  }),
  "replace-object-media-type": (tx, state) => ({
    ...tx,
    objects: {
      ...tx.objects,
      put: trackWrite(
        tx.objects.put.bind(tx.objects),
        (record) => record.hash,
        state
      ),
      get: mutateGet(tx.objects.get.bind(tx.objects), state, (record) => ({
        ...record,
        mediaType: "application/unknown",
      })),
    },
  }),
};

interface ReadMutationOptions {
  readonly mutate: RepositoryMutation;
  readonly local: Set<string>;
  readonly activate: KernelMutantActivate;
  readonly afterReopen: boolean;
  readonly mutateReads: boolean;
}

const decorateRoundTripReads = (
  backend: RuntimeBackend,
  { mutate, local, activate, afterReopen, mutateReads }: ReadMutationOptions
): RuntimeBackend =>
  decorateBackend(backend, {
    transact: async <Value>(
      work: (tx: RuntimeBackendTx) => Promise<Value>
    ): Promise<Value> => {
      const writes = new Set<string>();
      const value = await backend.transact(
        async (tx) =>
          await work(
            mutate(tx, {
              track: (key) => {
                writes.add(key);
              },
              read: (key, record, alter) => {
                if (
                  !mutateReads ||
                  record === null ||
                  (afterReopen && (local.has(key) || writes.has(key)))
                ) {
                  return record;
                }
                const changed = alter(record);
                if (changed === undefined) {
                  return record;
                }
                activate();
                return changed;
              },
            })
          )
      );
      for (const key of writes) {
        local.add(key);
      }
      return value;
    },
  });

const roundTripMutant = (
  name: string,
  mutate: RepositoryMutation,
  reopen: boolean,
  operations?: readonly string[]
): KernelMutantDefinition => ({
  kind: "implementation",
  mutantId: `kernel.${name}`,
  signal: `mutant.${name}.entered`,
  createSeams: () => {
    const writesByInstance = new WeakMap<object, Set<string>>();
    return {
      ...(operations === undefined || reopen
        ? {
            backend: (backend, { instance }, activate) => {
              const local = new Set<string>();
              if (instance !== undefined) {
                writesByInstance.set(instance, local);
              }
              return decorateRoundTripReads(backend, {
                mutate,
                local,
                activate,
                afterReopen: reopen,
                mutateReads: operations === undefined,
              });
            },
          }
        : {}),
      ...(operations === undefined
        ? {}
        : {
            operationBackend: (backend, { instance, operation }, activate) => {
              if (!operations.includes(operation)) {
                return backend;
              }
              const local =
                instance === undefined
                  ? undefined
                  : writesByInstance.get(instance);
              return decorateRoundTripReads(backend, {
                mutate,
                local: local ?? new Set<string>(),
                activate,
                afterReopen: reopen,
                mutateReads: true,
              });
            },
          }),
    };
  },
});

const syscallReadOperations: Readonly<Record<string, readonly string[]>> = {
  "truncate-large-object": ["kernel.store.get"],
  "discard-schema-paths": ["kernel.schema.get"],
  "rotate-manifest-segments": ["kernel.tree.resolve", "kernel.tree.manifest"],
  "shift-thread-schema": ["kernel.thread.get"],
  "shift-branch-thread": ["kernel.branch.get"],
  "invent-parent-turn": ["kernel.turn.get"],
  "drop-node-event": ["kernel.node.get"],
  "discard-interrupt-detail": ["kernel.staging.current"],
  "rewind-run-step-index": ["kernel.run.recover"],
};
export const ROUND_TRIP_KERNEL_MUTANTS: readonly KernelMutantDefinition[] = [
  ...Object.entries(syscallMutations).flatMap(([name, mutate]) => [
    roundTripMutant(
      `round-trip.${name}`,
      mutate,
      false,
      syscallReadOperations[name]
    ),
    roundTripMutant(
      `round-trip.reopen.${name}`,
      mutate,
      true,
      syscallReadOperations[name]
    ),
  ]),
  roundTripMutant("round-trip.shift-lease-owner", shiftLeaseOwner, false, [
    "kernel.runLiveness.listExpired",
  ]),
  ...Object.entries(spiMutations).flatMap(([name, mutate]) => [
    roundTripMutant(`backend-spi.round-trip.${name}`, mutate, false),
    roundTripMutant(`backend-spi.round-trip.reopen.${name}`, mutate, true),
  ]),
  ...Object.entries(reopenSpiMutations).map(([name, mutate]) =>
    roundTripMutant(`backend-spi.round-trip.reopen.${name}`, mutate, true)
  ),
];
