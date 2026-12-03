import type { RuntimeBackend } from "@tuvren/kernel-protocol";

import { decorateBackend } from "./kernel-mutant-backend.js";

interface EntryReceipt {
  barrierId: string;
  seam: string;
  operationHandle: string;
}
interface Entry {
  released: boolean;
  receipt: EntryReceipt;
  gate: PromiseWithResolvers<null>;
}
interface Barrier {
  barrierId: string;
  seam: string;
  participants: ReadonlySet<string>;
  entries: Map<string, Entry>;
  arrivals: Map<string, PromiseWithResolvers<EntryReceipt>>;
}
interface OperationState {
  interruption?: Error;
}

export interface KernelBarrierOperationView {
  readonly backend: RuntimeBackend;
  readonly throwIfInterrupted: () => void;
}

const requireString = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("barrier requires a nonempty string");
  }
  return value;
};

export const createKernelBarrierControl = (inner: RuntimeBackend) => {
  const barriers = new Map<string, Barrier>();
  let active: Barrier | undefined;
  const read = (id: unknown): Barrier => {
    const barrier = barriers.get(requireString(id));
    if (barrier === undefined) {
      throw new Error("unknown barrier");
    }
    return barrier;
  };
  const backendForOperation = (
    operationHandle: string,
    signal: AbortSignal | undefined,
    backendInner: RuntimeBackend = inner
  ): KernelBarrierOperationView => {
    const operation: OperationState = {};
    const backend = decorateBackend(backendInner, {
      // This dependency-entry gate runs before the backend acquires its Scope lock.
      transact: async (work) => {
        const barrier = active;
        if (barrier !== undefined) {
          let entry = barrier.entries.get(operationHandle);
          if (entry?.released === true && signal?.aborted !== true) {
            return await backendInner.transact(work);
          }
          if (entry === undefined) {
            entry = {
              gate: Promise.withResolvers<null>(),
              receipt: {
                barrierId: barrier.barrierId,
                operationHandle,
                seam: barrier.seam,
              },
              released: false,
            };
            barrier.entries.set(operationHandle, entry);
            barrier.arrivals.get(operationHandle)?.resolve(entry.receipt);
          }
          const abort = (): void => {
            entry?.gate.reject(signal?.reason);
          };
          try {
            signal?.throwIfAborted();
            signal?.addEventListener("abort", abort, { once: true });
            await entry.gate.promise;
            signal?.throwIfAborted();
          } catch (error: unknown) {
            operation.interruption =
              error instanceof Error ? error : new Error(String(error));
            throw error;
          } finally {
            signal?.removeEventListener("abort", abort);
          }
        }
        return await backendInner.transact(work);
      },
    });
    return {
      backend,
      throwIfInterrupted: () => {
        if (operation.interruption !== undefined) {
          throw operation.interruption;
        }
      },
    };
  };
  return {
    arm: (id: unknown, seam: unknown, participants: unknown) => {
      const barrierId = requireString(id);
      if (
        seam !== "kernel.persistence.before-transact" ||
        !Array.isArray(participants) ||
        participants.length < 1 ||
        participants.some(
          (value) => typeof value !== "string" || value.length === 0
        ) ||
        new Set(participants).size !== participants.length
      ) {
        throw new TypeError("unsupported barrier seam or participants");
      }
      if (active !== undefined || barriers.has(barrierId)) {
        throw new Error("barrier already armed");
      }
      active = {
        arrivals: new Map(),
        barrierId,
        entries: new Map(),
        participants: new Set(participants.map(requireString)),
        seam,
      };
      barriers.set(barrierId, active);
      return { barrierId, seam };
    },
    backend: inner,
    backendForOperation,
    close: (): void => {
      active = undefined;
      for (const barrier of barriers.values()) {
        for (const entry of barrier.entries.values()) {
          entry.gate.reject(new Error("barrier closed before release"));
        }
        for (const arrival of barrier.arrivals.values()) {
          arrival.reject(
            new Error("barrier closed before implementation entry receipt")
          );
        }
      }
    },
    release: (id: unknown, handles: unknown) => {
      const barrier = read(id);
      if (!Array.isArray(handles) || handles.length === 0) {
        throw new TypeError("release requires operation handles");
      }
      const entries = handles.map((handle) => {
        const entry = barrier.entries.get(requireString(handle));
        if (entry === undefined) {
          throw new Error("release before implementation entry receipt");
        }
        return entry;
      });
      for (const entry of entries) {
        entry.released = true;
        entry.gate.resolve(null);
      }
      if (
        barrier.entries.size >= barrier.participants.size &&
        [...barrier.entries.values()].every((entry) => entry.released)
      ) {
        active = undefined;
      }
      return { barrierId: barrier.barrierId, operationHandles: handles };
    },
    run: async <T>(
      operationHandle: string,
      signal: AbortSignal | undefined,
      work: (backend: RuntimeBackend) => Promise<T>
    ): Promise<T> => {
      const view = backendForOperation(operationHandle, signal);
      const result = await work(view.backend);
      view.throwIfInterrupted();
      return result;
    },
    wait: async (id: unknown, handle: unknown, timeout: unknown) => {
      const barrier = read(id);
      const operationHandle = requireString(handle);
      if (
        typeof timeout !== "number" ||
        !Number.isSafeInteger(timeout) ||
        timeout < 1
      ) {
        throw new TypeError("invalid receipt timeout");
      }
      const entry = barrier.entries.get(operationHandle);
      if (entry !== undefined) {
        return entry.receipt;
      }
      let arrival = barrier.arrivals.get(operationHandle);
      if (arrival === undefined) {
        arrival = Promise.withResolvers<EntryReceipt>();
        barrier.arrivals.set(operationHandle, arrival);
      }
      const expired = Promise.withResolvers<never>();
      const timer = setTimeout(() => {
        expired.reject(
          new Error(`missing implementation entry receipt: ${operationHandle}`)
        );
      }, timeout);
      try {
        return await Promise.race([arrival.promise, expired.promise]);
      } finally {
        clearTimeout(timer);
        barrier.arrivals.delete(operationHandle);
      }
    },
  };
};
