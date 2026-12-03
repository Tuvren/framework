import { decorateTransactions } from "./kernel-mutant-backend.js";
import type { KernelMutantDefinition } from "./kernel-mutant-types.js";

const readNowMs = (input: unknown): number | undefined => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return undefined;
  }
  const nowMs: unknown = Reflect.get(input, "nowMs");
  return typeof nowMs === "number" ? nowMs : undefined;
};

export const CLOCK_KERNEL_MUTANTS: readonly KernelMutantDefinition[] = [
  {
    createSeams: () => ({
      operationBackend: (backend, operationContext, activate) => {
        if (
          operationContext.operation !== "kernel.runLiveness.preemptExpired"
        ) {
          return backend;
        }
        const nowMs = readNowMs(operationContext.input);
        if (nowMs === undefined) {
          return backend;
        }
        const context = { nowMs, used: false };
        return decorateTransactions(backend, (tx) => {
          if (tx.now === undefined) {
            return tx;
          }
          const backendNow = tx.now.bind(tx);
          return {
            ...tx,
            now: () => {
              if (context.used) {
                return backendNow();
              }
              context.used = true;
              if (context.nowMs !== backendNow()) {
                activate();
              }
              return context.nowMs;
            },
          };
        });
      },
    }),
    kind: "implementation",
    mutantId: "kernel.worker-clock-expiry",
    signal: "mutant.worker-clock-expiry.entered",
  },
];
