import {
  createMemoryBackend,
  createMemoryScopeStore,
} from "@tuvren/backend-memory";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import type { BackendCertificationConfig } from "./backend-certification.js";
import type { KernelSubstrateStorage } from "./kernel-binding-substrate.js";

export const createReferenceMemoryConfig = (): BackendCertificationConfig => {
  const stores = new WeakMap<
    KernelSubstrateStorage,
    ReturnType<typeof createMemoryScopeStore>
  >();
  return {
    createKernel: createRuntimeKernel,
    environment: {
      backendVersion: "bundled reference memory",
      fingerprint: "reference memory controls",
      toolchainVersion: "host JavaScript runtime",
    },
    substrate: {
      capabilities: [
        "kernel-protocol.thread.enumeration",
        "kernel.barrier",
        "kernel.codec",
        "kernel.edge-validation",
        "kernel.fault-injection",
        "kernel.logical",
        "kernel.protocol",
        "kernel.reclamation",
        "kernel.restart-recovery",
        "kernel.run-liveness",
        "kernel.scope-isolation",
        "kernel.syscall",
      ],
      concurrentAttachment: true,
      durability: "process",
      implementationId: "tuvren-reference-memory",
      storageKind: "none",
      close: async (instance) => {
        await instance.close?.();
      },
      open: async (storage, options) => {
        const store = stores.get(storage);
        if (store === undefined) {
          throw new Error("reference memory storage was not provisioned");
        }
        return await Promise.resolve({
          // This private diagnostic runs in the portable graph, independently
          // of the host-supplied substrate under certification.
          backend: Object.freeze(
            createMemoryBackend({ ...options, store, asyncContext: "limited" })
          ),
        });
      },
      provision: async () => {
        const storage = { storageRef: crypto.randomUUID() };
        stores.set(storage, createMemoryScopeStore());
        return await Promise.resolve(storage);
      },
      release: async (storage) => {
        stores.delete(storage);
        await Promise.resolve();
      },
    },
  };
};
