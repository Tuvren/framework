import { TuvrenPersistenceError } from "@tuvren/core";
import type { RuntimeBackend, RuntimeBackendTx } from "@tuvren/kernel-protocol";

import { KernelBindingProtocolError } from "./kernel-conformance-binding-types.js";
import type {
  KernelBindingAdapterErrorEnvelope,
  KernelBindingOperationOutcome,
} from "./kernel-conformance-binding-types.js";

type FinishKind = "commit" | "abort";

type TransactionCommand =
  | {
      kind: "call";
      run: (tx: RuntimeBackendTx) => Promise<void>;
      next: Promise<TransactionCommand>;
    }
  | { kind: FinishKind };

class RollbackRequestError extends TuvrenPersistenceError {
  constructor() {
    super("binding requested rollback", { code: "binding_transaction_abort" });
    this.name = "RollbackRequestError";
  }
}

export const isBackendRollbackRequest = (error: unknown): boolean =>
  error instanceof RollbackRequestError;

const causedByRollbackRequest = (error: unknown): boolean => {
  const seen = new Set<object>();
  let next = error;
  while (typeof next === "object" && next !== null && !seen.has(next)) {
    if (isBackendRollbackRequest(next)) {
      return true;
    }
    seen.add(next);
    next = Reflect.get(next, "cause");
  }
  return false;
};

const transactionStateError = (message: string): KernelBindingProtocolError =>
  new KernelBindingProtocolError("backend_transaction_state", message);

const runCommands = async (
  tx: RuntimeBackendTx,
  next: Promise<TransactionCommand>
): Promise<FinishKind> => {
  const command = await next;
  if (command.kind === "call") {
    await command.run(tx);
    return await runCommands(tx, command.next);
  }
  return command.kind;
};

const startTransaction = (backend: RuntimeBackend) => {
  const transactionHandle = crypto.randomUUID();
  const entered = Promise.withResolvers<"entered">();
  let inbox = Promise.withResolvers<TransactionCommand>();
  let finishing = false;
  let firstError: KernelBindingAdapterErrorEnvelope | undefined;
  let requestedFinish: FinishKind | undefined;
  const completion = (async () => {
    try {
      const first = inbox.promise;
      await backend.transact(async (tx) => {
        entered.resolve("entered");
        requestedFinish = await runCommands(tx, first);
        if (requestedFinish === "abort" || firstError !== undefined) {
          throw new RollbackRequestError();
        }
      });
      return { outcome: "committed" as const };
    } catch (error: unknown) {
      if (requestedFinish !== undefined && causedByRollbackRequest(error)) {
        if (requestedFinish === "commit" && firstError !== undefined) {
          return { error: firstError, outcome: "poisoned" as const };
        }
        return { outcome: "aborted" as const };
      }
      return { error, outcome: "failed" as const };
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
    async call(
      work: (tx: RuntimeBackendTx) => Promise<KernelBindingOperationOutcome>
    ): Promise<KernelBindingOperationOutcome> {
      if (finishing) {
        throw transactionStateError("backend transaction is closing");
      }
      const reply = Promise.withResolvers<KernelBindingOperationOutcome>();
      const next = Promise.withResolvers<TransactionCommand>();
      inbox.resolve({
        kind: "call",
        next: next.promise,
        run: async (tx) => {
          try {
            if (firstError !== undefined) {
              throw transactionStateError(
                "backend transaction requires rollback"
              );
            }
            const outcome = await work(tx);
            if (outcome.kind === "error") {
              firstError = outcome.error;
            }
            reply.resolve(outcome);
          } catch (error: unknown) {
            reply.reject(error);
          }
        },
      });
      inbox = next;
      return await reply.promise;
    },
    beginFinish(kind: FinishKind) {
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
      throw transactionStateError(
        "unknown backend transaction handle for this instance"
      );
    }
    return active;
  };
  const requireIdle = () => {
    if (active !== undefined) {
      throw transactionStateError(
        "adapter instance has an open backend transaction"
      );
    }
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
      requireIdle();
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
    async call(
      handle: string,
      work: (tx: RuntimeBackendTx) => Promise<KernelBindingOperationOutcome>
    ) {
      return await requireActive(handle).call(work);
    },
    async finish(handle: string, kind: FinishKind) {
      const transaction = requireActive(handle);
      if (!transaction.beginFinish(kind)) {
        throw transactionStateError("backend transaction is closing");
      }
      return await settle(transaction);
    },
    requireIdle,
    async abortOpen() {
      if (active !== undefined) {
        active.beginFinish("abort");
        await settle(active);
      }
    },
  };
};

const REENTRANCY_WAIT_MS = 100;

export const probeBackendReentrancy = async (
  backend: RuntimeBackend,
  operation: unknown
): Promise<{
  outcome: "returned" | "rejected" | "blocked" | "unsupported";
}> => {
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
    const nested = (async () => {
      try {
        await action();
        return { outcome: "returned" as const };
      } catch {
        return { outcome: "rejected" as const };
      }
    })();
    const deadline = Promise.withResolvers<{ outcome: "blocked" }>();
    const timer = setTimeout(() => {
      deadline.resolve({ outcome: "blocked" });
    }, REENTRANCY_WAIT_MS);
    try {
      return await Promise.race([nested, deadline.promise]);
    } finally {
      clearTimeout(timer);
    }
  });
};
