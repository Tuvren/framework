import { TuvrenPersistenceError } from "@tuvren/core";
import type { RuntimeBackendTx, ScopeState } from "@tuvren/kernel-protocol";

import type { BackendTransactionGuard } from "./backend-transaction-guard.js";

export type ScopeOperation = "inspect" | "close" | "retire" | "purge";

export const readScopeState = (value: unknown): ScopeState => {
  if (value === undefined) {
    return "open";
  }
  if (value === "closing" || value === "retired") {
    return value;
  }
  throw new TuvrenPersistenceError("Invalid stored Scope state", {
    code: "scope_state_invalid",
  });
};

export const nextScopeState = (
  current: ScopeState,
  operation: ScopeOperation
): ScopeState => {
  if (operation === "inspect" || current === "retired") {
    return current;
  }
  if (operation === "close") {
    return "closing";
  }
  if (operation === "retire" && current === "open") {
    throw new TuvrenPersistenceError("Close the Scope before retiring it", {
      code: "scope_not_closing",
    });
  }
  return "retired";
};

/**
 * Expose only explicitly classified operations. Keep the Scope lock through
 * already issued writes, even when work fails while a write is suspended.
 */
export const runScopedTransaction = async <T>(
  backend: "memory" | "sqlite" | "postgres",
  guard: BackendTransactionGuard,
  state: ScopeState,
  createRepositories: (assertActive: () => void) => RuntimeBackendTx,
  work: (repositories: RuntimeBackendTx) => Promise<T>
): Promise<T> => {
  let active = true;
  const assertActive = (): void => {
    if (!active || !guard.isWithinTransactionContext()) {
      throw new TuvrenPersistenceError(
        `${backend} backend transaction handles must not outlive their transaction`,
        { code: `${backend}_backend_inactive_transaction_handle` }
      );
    }
  };
  const tx = createRepositories(assertActive);
  const pending = new Set<Promise<void>>();
  const write =
    <Args extends unknown[]>(operation: (...args: Args) => Promise<void>) =>
    // Preserve synchronous errors from native handles.
    // oxlint-disable-next-line typescript/promise-function-async
    (...args: Args): Promise<void> => {
      if (state !== "open") {
        assertActive();
        throw new TuvrenPersistenceError(
          "Scope is closed to application writes",
          {
            code: "scope_write_closed",
          }
        );
      }
      const result = operation(...args);
      pending.add(result);
      const settled = (): void => {
        pending.delete(result);
      };
      // Remove the entry before an awaiting caller resumes, on either outcome.
      // oxlint-disable-next-line promise/prefer-await-to-then, promise/prefer-catch
      void result.then(settled, settled);
      return result;
    };

  const { now } = tx;
  const repositories: RuntimeBackendTx = {
    ...(now === undefined
      ? {}
      : {
          now: () => {
            assertActive();
            return now();
          },
        }),
    branches: {
      get: tx.branches.get,
      listByThread: tx.branches.listByThread,
      set: write(tx.branches.set),
    },
    objects: {
      get: tx.objects.get,
      has: tx.objects.has,
      put: write(tx.objects.put),
    },
    observeAnnotations: {
      listByRun: tx.observeAnnotations.listByRun,
      set: write(tx.observeAnnotations.set),
    },
    orderedPathChunks: {
      get: tx.orderedPathChunks.get,
      put: write(tx.orderedPathChunks.put),
    },
    runs: {
      get: tx.runs.get,
      listByBranch: tx.runs.listByBranch,
      listExpired: tx.runs.listExpired,
      set: write(tx.runs.set),
    },
    schemas: { get: tx.schemas.get, put: write(tx.schemas.put) },
    stagedResults: {
      clearRun: write(tx.stagedResults.clearRun),
      get: tx.stagedResults.get,
      listByRun: tx.stagedResults.listByRun,
      set: write(tx.stagedResults.set),
    },
    threads: {
      get: tx.threads.get,
      ...(tx.threads.list === undefined ? {} : { list: tx.threads.list }),
      put: write(tx.threads.put),
    },
    turnNodes: { get: tx.turnNodes.get, put: write(tx.turnNodes.put) },
    turns: {
      get: tx.turns.get,
      listByThread: tx.turns.listByThread,
      set: write(tx.turns.set),
    },
    turnTreePaths: {
      get: tx.turnTreePaths.get,
      listByTurnTree: tx.turnTreePaths.listByTurnTree,
      putMany: write(tx.turnTreePaths.putMany),
    },
    turnTrees: { get: tx.turnTrees.get, put: write(tx.turnTrees.put) },
  };
  try {
    const result = await guard.runWork(async () => await work(repositories));
    if (pending.size > 0) {
      throw new TuvrenPersistenceError(
        "Await repository writes before returning",
        {
          code: "scope_write_pending",
        }
      );
    }
    return result;
  } finally {
    active = false;
    if (pending.size > 0) {
      await Promise.allSettled(pending);
    }
  }
};
