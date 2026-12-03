import { TuvrenPersistenceError } from "@tuvren/core";
import type { RuntimeBackend, RuntimeBackendTx } from "@tuvren/kernel-protocol";

type TransactionCommand =
  | {
      kind: "call";
      run: (tx: RuntimeBackendTx) => Promise<void>;
      next: Promise<TransactionCommand>;
    }
  | { kind: "commit" }
  | { kind: "abort" };

const runCommands = async (
  tx: RuntimeBackendTx,
  current: Promise<TransactionCommand>,
  abort: Error
): Promise<void> => {
  const command = await current;
  if (command.kind === "abort") {
    throw abort;
  }
  if (command.kind === "call") {
    await command.run(tx);
    await runCommands(tx, command.next, abort);
  }
};

const startTransaction = (backend: RuntimeBackend) => {
  const transactionHandle = crypto.randomUUID();
  const abort = new TuvrenPersistenceError("binding requested rollback", {
    code: "binding_transaction_abort",
  });
  const entered = Promise.withResolvers<"entered">();
  let inbox = Promise.withResolvers<TransactionCommand>();
  let finishing = false;
  const first = inbox.promise;
  const completion = (async () => {
    try {
      await backend.transact(async (tx) => {
        entered.resolve("entered");
        await runCommands(tx, first, abort);
      });
      return { outcome: "committed" as const };
    } catch (error: unknown) {
      return error === abort
        ? { outcome: "aborted" as const }
        : { error, outcome: "failed" as const };
    }
  })();
  return {
    transactionHandle,
    async ready() {
      const result = await Promise.race([entered.promise, completion]);
      if (result !== "entered") {
        throw result.outcome === "failed"
          ? result.error
          : new Error("backend transaction ended before entering work");
      }
    },
    async call<T>(work: (tx: RuntimeBackendTx) => Promise<T>): Promise<T> {
      if (finishing) {
        throw new Error("backend transaction is closing");
      }
      const reply = Promise.withResolvers<T>();
      const next = Promise.withResolvers<TransactionCommand>();
      inbox.resolve({
        kind: "call",
        next: next.promise,
        run: async (tx) => {
          try {
            reply.resolve(await work(tx));
          } catch (error: unknown) {
            reply.reject(error);
          }
        },
      });
      inbox = next;
      return await reply.promise;
    },
    beginFinish(kind: "commit" | "abort") {
      if (finishing) {
        return false;
      }
      finishing = true;
      inbox.resolve({ kind });
      return true;
    },
    completion,
  };
};

export const createBackendTransactions = () => {
  let active: ReturnType<typeof startTransaction> | undefined;
  const requireActive = (handle: string) => {
    if (active?.transactionHandle !== handle) {
      throw new Error("unknown backend transaction handle for this instance");
    }
    return active;
  };
  const settle = async (transaction: NonNullable<typeof active>) => {
    try {
      const result = await transaction.completion;
      if (result.outcome === "failed") {
        throw result.error;
      }
      return result;
    } finally {
      if (active === transaction) {
        active = undefined;
      }
    }
  };
  return {
    async open(backend: RuntimeBackend) {
      if (active !== undefined) {
        throw new Error("adapter instance already has an open transaction");
      }
      const transaction = startTransaction(backend);
      active = transaction;
      try {
        await transaction.ready();
        return { transactionHandle: transaction.transactionHandle };
      } catch (error: unknown) {
        active = undefined;
        throw error;
      }
    },
    async call<T>(handle: string, work: (tx: RuntimeBackendTx) => Promise<T>) {
      return await requireActive(handle).call(work);
    },
    async finish(handle: string, kind: "commit" | "abort") {
      const transaction = requireActive(handle);
      if (!transaction.beginFinish(kind)) {
        throw new Error("backend transaction is closing");
      }
      return await settle(transaction);
    },
    requireIdle() {
      if (active !== undefined) {
        throw new Error("adapter instance has an open backend transaction");
      }
    },
    async abortOpen() {
      if (active !== undefined) {
        active.beginFinish("abort");
        await settle(active);
      }
    },
  };
};

export const probeBackendReentrancy = async (
  backend: RuntimeBackend,
  operation: unknown
): Promise<{ outcome: "returned" | "rejected" | "unsupported" }> => {
  let action: (() => Promise<unknown>) | undefined;
  switch (operation) {
    case "transact": {
      action = async () =>
        await backend.transact(async () => await Promise.resolve(null));
      break;
    }
    case "reclaim": {
      action = backend.reclaim?.bind(backend);
      break;
    }
    case "purgeScope": {
      action = backend.purgeScope?.bind(backend);
      break;
    }
    default: {
      throw new TypeError("unknown backend reentrancy probe");
    }
  }
  if (action === undefined) {
    return { outcome: "unsupported" };
  }
  return await backend.transact(async () => {
    try {
      await action();
      return { outcome: "returned" };
    } catch {
      return { outcome: "rejected" };
    }
  });
};
