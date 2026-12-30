import { decodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import type {
  RuntimeBackend,
  RuntimeBackendTx,
  StoredTurnTreePath,
} from "@tuvren/kernel-protocol";

import {
  decorateBackend,
  decorateTransactions,
} from "./kernel-mutant-backend.js";
import type {
  KernelMutantActivate,
  KernelMutantDefinition,
} from "./kernel-mutant-types.js";

const ORDERED_PATH_CHUNK_THRESHOLD = 32;

type BackendMutation = (
  backend: RuntimeBackend,
  activate: KernelMutantActivate
) => RuntimeBackend;
type TransactionMutation = (
  tx: RuntimeBackendTx,
  activate: KernelMutantActivate
) => RuntimeBackendTx;

const backendMutant = (
  name: string,
  mutate: BackendMutation
): KernelMutantDefinition => ({
  kind: "implementation",
  mutantId: `kernel.backend-spi.${name}`,
  signal: `mutant.backend-spi.${name}.entered`,
  createSeams: () => ({
    backend: (backend, _context, activate) => mutate(backend, activate),
  }),
});

const transactionMutant = (
  name: string,
  mutate: TransactionMutation
): KernelMutantDefinition =>
  backendMutant(name, (backend, activate) =>
    decorateTransactions(backend, (tx) => mutate(tx, activate))
  );

const alterStoredRecord = <RecordType>(
  record: RecordType | null,
  activate: KernelMutantActivate,
  alter: (value: RecordType) => RecordType
): RecordType | null => {
  if (record === null) {
    return null;
  }
  activate();
  return alter(record);
};

const acceptNestedTransaction: BackendMutation = (backend, activate) => {
  let entering: RuntimeBackendTx | undefined;
  return decorateBackend(backend, {
    transact: async <T>(work: (tx: RuntimeBackendTx) => Promise<T>) => {
      if (entering !== undefined) {
        activate();
        return await work(entering);
      }
      return await backend.transact(async (tx) => {
        entering = tx;
        let result: Promise<T>;
        try {
          result = work(tx);
        } finally {
          entering = undefined;
        }
        return await result;
      });
    },
  });
};

const queueNestedMaintenance =
  (member: "purgeScope" | "reclaim"): BackendMutation =>
  (backend, activate) => {
    let entering: Promise<undefined> | undefined;
    const defer = <Args extends unknown[], Result>(
      method: ((...args: Args) => Promise<Result>) | undefined
    ) =>
      method === undefined
        ? undefined
        : async (...args: Args): Promise<Result> => {
            if (entering !== undefined) {
              activate();
              await entering;
            }
            return await method(...args);
          };
    return decorateBackend(backend, {
      transact: async <T>(work: (tx: RuntimeBackendTx) => Promise<T>) => {
        const released = Promise.withResolvers<undefined>();
        try {
          return await backend.transact(async (tx) => {
            entering = released.promise;
            let result: Promise<T>;
            try {
              result = work(tx);
            } finally {
              entering = undefined;
            }
            return await result;
          });
        } finally {
          released.resolve(undefined);
        }
      },
      ...(member === "purgeScope"
        ? { purgeScope: defer(backend.purgeScope?.bind(backend)) }
        : { reclaim: defer(backend.reclaim?.bind(backend)) }),
    });
  };

export const BACKEND_SPI_KERNEL_MUTANTS: readonly KernelMutantDefinition[] = [
  backendMutant("allow-nested-transaction", acceptNestedTransaction),
  backendMutant(
    "allow-nested-scope-removal",
    queueNestedMaintenance("purgeScope")
  ),
  backendMutant("allow-nested-reclaim", queueNestedMaintenance("reclaim")),
  backendMutant("commit-aborted-transaction", (backend, activate) =>
    decorateBackend(backend, {
      transact: async <T>(work: (tx: RuntimeBackendTx) => Promise<T>) => {
        const completed = await backend.transact(async (tx) => {
          try {
            return { value: await work(tx) };
          } catch (error: unknown) {
            activate();
            return { rollback: error };
          }
        });
        if ("rollback" in completed) {
          throw completed.rollback;
        }
        return completed.value;
      },
    })
  ),
  backendMutant("report-healthy-backend-offline", (backend, activate) =>
    decorateBackend(backend, {
      health: async () => {
        const health = await backend.health();
        if (!health.ok) {
          return health;
        }
        activate();
        return { ok: false, reason: "readiness flag interpreted as failure" };
      },
    })
  ),
  backendMutant("skip-scope-closure", (backend, activate) =>
    decorateBackend(backend, {
      beginScopeClosure: async () => {
        activate();
        return await Promise.resolve("closing" as const);
      },
    })
  ),
  backendMutant("skip-scope-retirement", (backend, activate) =>
    decorateBackend(backend, {
      retireScope: async () => {
        activate();
        return await Promise.resolve("retired" as const);
      },
    })
  ),
  backendMutant("skip-scope-removal", (backend, activate) =>
    decorateBackend(backend, {
      purgeScope: async () => {
        activate();
        await Promise.resolve();
      },
    })
  ),
  backendMutant("skip-reclaim-sweep", (backend, activate) =>
    decorateBackend(backend, {
      reclaim: async () => {
        activate();
        return await Promise.resolve({
          releasedArchivedBranchCount: 0,
          releasedObjectCount: 0,
          releasedOrderedPathChunkCount: 0,
          releasedRunCount: 0,
          releasedTurnCount: 0,
          releasedTurnNodeCount: 0,
          releasedTurnTreeCount: 0,
          retainedObjectCount: 0,
        });
      },
    })
  ),
  transactionMutant("omit-first-listed-thread", (tx, activate) => {
    const list = tx.threads.list?.bind(tx.threads);
    if (list === undefined) {
      return tx;
    }
    return {
      ...tx,
      threads: {
        ...tx.threads,
        list: async (options) => {
          const page = await list(options);
          if (page.threads.length === 0) {
            return page;
          }
          activate();
          return { ...page, threads: page.threads.slice(1) };
        },
      },
    };
  }),
  transactionMutant("offset-transaction-clock", (tx, activate) => {
    const { now } = tx;
    if (now === undefined) {
      return tx;
    }
    return {
      ...tx,
      now: () => {
        activate();
        return now.call(tx) + 1;
      },
    };
  }),
  transactionMutant("erase-object-media-type", (tx, activate) => ({
    ...tx,
    objects: {
      ...tx.objects,
      get: async (hash) =>
        alterStoredRecord(await tx.objects.get(hash), activate, (record) => ({
          ...record,
          mediaType: "application/unknown",
        })),
    },
  })),
  transactionMutant("report-missing-object-present", (tx, activate) => ({
    ...tx,
    objects: {
      ...tx.objects,
      has: async (hash) => {
        if (!(await tx.objects.has(hash))) {
          activate();
        }
        return true;
      },
    },
  })),
  transactionMutant("shift-schema-creation", (tx, activate) => ({
    ...tx,
    schemas: {
      ...tx.schemas,
      get: async (id) =>
        alterStoredRecord(await tx.schemas.get(id), activate, (record) => ({
          ...record,
          createdAtMs: record.createdAtMs + 1,
        })),
    },
  })),
  transactionMutant("shift-tree-creation", (tx, activate) => ({
    ...tx,
    turnTrees: {
      ...tx.turnTrees,
      get: async (hash) =>
        alterStoredRecord(await tx.turnTrees.get(hash), activate, (record) => ({
          ...record,
          createdAtMs: record.createdAtMs + 1,
        })),
    },
  })),
  transactionMutant("zero-chunk-item-count", (tx, activate) => ({
    ...tx,
    orderedPathChunks: {
      ...tx.orderedPathChunks,
      get: async (hash) =>
        alterStoredRecord(
          await tx.orderedPathChunks.get(hash),
          activate,
          (record) => ({ ...record, itemCount: 0 })
        ),
    },
  })),
  transactionMutant("zero-path-item-count", (tx, activate) => ({
    ...tx,
    turnTreePaths: {
      ...tx.turnTreePaths,
      get: async (hash, path) =>
        alterStoredRecord(
          await tx.turnTreePaths.get(hash, path),
          activate,
          (record) =>
            record.collectionKind === "ordered"
              ? { ...record, orderedCount: 0 }
              : record
        ),
    },
  })),
  transactionMutant("omit-indexed-paths", (tx, activate) => ({
    ...tx,
    turnTreePaths: {
      ...tx.turnTreePaths,
      listByTurnTree: async (hash) => {
        const records = await tx.turnTreePaths.listByTurnTree(hash);
        if (records.length > 0) {
          activate();
        }
        return records.slice(1);
      },
    },
  })),
  transactionMutant("shift-node-creation", (tx, activate) => ({
    ...tx,
    turnNodes: {
      ...tx.turnNodes,
      get: async (hash) =>
        alterStoredRecord(await tx.turnNodes.get(hash), activate, (record) => ({
          ...record,
          createdAtMs: record.createdAtMs + 1,
        })),
    },
  })),
  transactionMutant("shift-thread-creation", (tx, activate) => ({
    ...tx,
    threads: {
      ...tx.threads,
      get: async (id) =>
        alterStoredRecord(await tx.threads.get(id), activate, (record) => ({
          ...record,
          createdAtMs: record.createdAtMs + 1,
        })),
    },
  })),
  transactionMutant("shift-branch-timestamp", (tx, activate) => ({
    ...tx,
    branches: {
      ...tx.branches,
      get: async (id) =>
        alterStoredRecord(await tx.branches.get(id), activate, (record) => ({
          ...record,
          updatedAtMs: record.updatedAtMs + 1,
        })),
    },
  })),
  transactionMutant("shift-turn-timestamp", (tx, activate) => ({
    ...tx,
    turns: {
      ...tx.turns,
      get: async (id) =>
        alterStoredRecord(await tx.turns.get(id), activate, (record) => ({
          ...record,
          updatedAtMs: record.updatedAtMs + 1,
        })),
    },
  })),
  transactionMutant("shift-run-timestamp", (tx, activate) => ({
    ...tx,
    runs: {
      ...tx.runs,
      get: async (id) =>
        alterStoredRecord(await tx.runs.get(id), activate, (record) => ({
          ...record,
          updatedAtMs: record.updatedAtMs + 1,
        })),
    },
  })),
  transactionMutant("shift-staged-creation", (tx, activate) => ({
    ...tx,
    stagedResults: {
      ...tx.stagedResults,
      get: async (runId, taskId) =>
        alterStoredRecord(
          await tx.stagedResults.get(runId, taskId),
          activate,
          (record) => ({ ...record, createdAtMs: record.createdAtMs + 1 })
        ),
    },
  })),
  transactionMutant("omit-observe-annotations", (tx, activate) => ({
    ...tx,
    observeAnnotations: {
      ...tx.observeAnnotations,
      listByRun: async (id) => {
        const records = await tx.observeAnnotations.listByRun(id);
        if (records.length > 0) {
          activate();
        }
        return records.slice(1);
      },
    },
  })),
  transactionMutant("reverse-thread-branches", (tx, activate) => ({
    ...tx,
    branches: {
      ...tx.branches,
      listByThread: async (id) => {
        const records = await tx.branches.listByThread(id);
        if (records.length > 1) {
          activate();
        }
        return records.toReversed();
      },
    },
  })),
  transactionMutant("reverse-branch-runs", (tx, activate) => ({
    ...tx,
    runs: {
      ...tx.runs,
      listByBranch: async (id) => {
        const records = await tx.runs.listByBranch(id);
        if (records.length > 1) {
          activate();
        }
        return records.toReversed();
      },
    },
  })),
  transactionMutant("reverse-run-staging", (tx, activate) => ({
    ...tx,
    stagedResults: {
      ...tx.stagedResults,
      listByRun: async (id) => {
        const records = await tx.stagedResults.listByRun(id);
        if (records.length > 1) {
          activate();
        }
        return records.toReversed();
      },
    },
  })),
  transactionMutant("include-live-lease", (tx, activate) => ({
    ...tx,
    runs: {
      ...tx.runs,
      listExpired: async (nowMs) => {
        const records = await tx.runs.listExpired(Number.MAX_SAFE_INTEGER);
        if (records.some((run) => (run.leaseExpiresAtMs ?? 0) > nowMs)) {
          activate();
        }
        return records;
      },
    },
  })),
  transactionMutant("rank-turns-by-time-and-id", (tx, activate) => ({
    ...tx,
    turns: {
      ...tx.turns,
      listByThread: async (id) => {
        const records = await tx.turns.listByThread(id);
        const ranked = records.toSorted(
          (left, right) =>
            left.createdAtMs - right.createdAtMs ||
            left.turnId.localeCompare(right.turnId)
        );
        if (ranked.some((record, index) => record !== records[index])) {
          activate();
        }
        return ranked;
      },
    },
  })),
  transactionMutant("omit-thread-turns", (tx, activate) => ({
    ...tx,
    turns: {
      ...tx.turns,
      listByThread: async (id) => {
        const records = await tx.turns.listByThread(id);
        if (records.length > 0) {
          activate();
        }
        return records.slice(1);
      },
    },
  })),
  backendMutant("clear-unrelated-run-staging", (backend, activate) => {
    const runsWithStaging = new Set<string>();
    return decorateTransactions(backend, (tx) => ({
      ...tx,
      stagedResults: {
        ...tx.stagedResults,
        set: async (record) => {
          await tx.stagedResults.set(record);
          runsWithStaging.add(record.runId);
        },
        clearRun: async (id) => {
          await Promise.all(
            [...runsWithStaging].map(async (runId) => {
              await tx.stagedResults.clearRun(runId);
              if (runId !== id) {
                activate();
              }
            })
          );
        },
      },
    }));
  }),
  transactionMutant("leave-running-run-staging", (tx, activate) => ({
    ...tx,
    stagedResults: {
      ...tx.stagedResults,
      clearRun: async (id) => {
        const run = await tx.runs.get(id);
        if (run?.status === "running") {
          activate();
          return;
        }
        await tx.stagedResults.clearRun(id);
      },
    },
  })),
  backendMutant("reclaim-reachable-objects", (backend, activate) => {
    let swept = false;
    const reclaim = backend.reclaim?.bind(backend);
    return decorateTransactions(
      backend,
      (tx) => ({
        ...tx,
        objects: {
          ...tx.objects,
          get: async (hash) => {
            const record = await tx.objects.get(hash);
            if (!swept || record === null) {
              return record;
            }
            activate();
            return null;
          },
        },
      }),
      reclaim === undefined
        ? {}
        : {
            reclaim: async (options) => {
              const summary = await reclaim(options);
              swept = true;
              return summary;
            },
          }
    );
  }),
  transactionMutant("deduplicate-invalid-path-batch", (tx, activate) => ({
    ...tx,
    turnTreePaths: {
      ...tx.turnTreePaths,
      putMany: async (records) => {
        const unique = new Map(
          records.map((record) => [
            JSON.stringify([record.turnTreeHash, record.path]),
            record,
          ])
        );
        if (unique.size < records.length) {
          activate();
        }
        await tx.turnTreePaths.putMany([...unique.values()]);
      },
    },
  })),
  transactionMutant("leave-completed-run-staging", (tx, activate) => ({
    ...tx,
    stagedResults: {
      ...tx.stagedResults,
      clearRun: async (id) => {
        const run = await tx.runs.get(id);
        if (run?.status === "completed") {
          activate();
          return;
        }
        await tx.stagedResults.clearRun(id);
      },
    },
  })),
  transactionMutant("read-archivally-failed-run-as-active", (tx, activate) => ({
    ...tx,
    runs: {
      ...tx.runs,
      get: async (id) => {
        const run = await tx.runs.get(id);
        if (run?.status !== "failed") {
          return run;
        }
        activate();
        return { ...run, status: "running" };
      },
    },
  })),
  transactionMutant("flatten-undersized-chunked-path", (tx, activate) => ({
    ...tx,
    turnTreePaths: {
      ...tx.turnTreePaths,
      putMany: async (records) => {
        const convert = async (
          record: StoredTurnTreePath
        ): Promise<StoredTurnTreePath> => {
          if (
            record.collectionKind !== "ordered" ||
            record.orderedEncoding !== "chunked" ||
            record.orderedCount > ORDERED_PATH_CHUNK_THRESHOLD
          ) {
            return record;
          }
          const chunks = decodeDeterministicKernelRecord(
            record.orderedChunkListCbor
          );
          if (
            !Array.isArray(chunks) ||
            chunks.length !== 1 ||
            typeof chunks[0] !== "string"
          ) {
            return record;
          }
          const chunk = await tx.orderedPathChunks.get(chunks[0]);
          if (chunk?.itemCount !== record.orderedCount) {
            return record;
          }
          activate();
          return {
            collectionKind: "ordered",
            orderedCount: record.orderedCount,
            orderedEncoding: "flat",
            orderedInlineCbor: chunk.itemsCbor,
            path: record.path,
            turnTreeHash: record.turnTreeHash,
          };
        };
        await tx.turnTreePaths.putMany(await Promise.all(records.map(convert)));
      },
    },
  })),
];
