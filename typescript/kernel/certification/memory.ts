import type { MemoryBackendOptions } from "@tuvren/backend-memory";
import {
  createMemoryBackend,
  createMemoryScopeStore,
} from "@tuvren/backend-memory";
import { certify } from "@tuvren/backend-testkit";
import type {
  BackendCertificationConfig,
  KernelSubstrateStorage,
} from "@tuvren/backend-testkit";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

export const memoryCertificationConfig = (
  runtime: string,
  asyncContext: MemoryBackendOptions["asyncContext"]
): BackendCertificationConfig => {
  const stores = new WeakMap<
    KernelSubstrateStorage,
    ReturnType<typeof createMemoryScopeStore>
  >();
  return {
    createKernel: createRuntimeKernel,
    environment: {
      toolchainVersion: runtime,
      backendVersion: "workspace",
      fingerprint: "typescript memory kernel certification",
    },
    substrate: {
      capabilities: [
        "kernel-protocol.thread.enumeration",
        "kernel.backend-spi.scope-removal",
        "kernel.backend-spi.transaction-clock",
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
      implementationId: "typescript-kernel-memory",
      storageKind: "none",
      close: async (instance) => {
        await instance.close?.();
      },
      open: async (storage, options) => {
        const store = stores.get(storage);
        if (store === undefined) {
          throw new Error("memory storage was not provisioned");
        }
        return await Promise.resolve({
          backend: Object.freeze(
            createMemoryBackend({ ...options, store, asyncContext })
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

export const certifyMemory = async (
  runtime: string,
  asyncContext: MemoryBackendOptions["asyncContext"],
  profile = "kernel.memory"
) =>
  await certify(memoryCertificationConfig(runtime, asyncContext), { profile });
