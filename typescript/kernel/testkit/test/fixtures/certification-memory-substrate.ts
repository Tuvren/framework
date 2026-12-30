import { AsyncLocalStorage } from "node:async_hooks";

import {
  createMemoryBackend,
  createMemoryScopeStore,
} from "@tuvren/backend-memory";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createMemoryKernelSubstrate } from "../../../conformance-adapter/src/host-substrates.js";
import type { BackendCertificationConfig } from "../../src/index.js";

export const memoryCertificationConfig = (): BackendCertificationConfig => {
  const substrate = createMemoryKernelSubstrate();
  const stores = new WeakMap<
    object,
    ReturnType<typeof createMemoryScopeStore>
  >();
  return {
    createKernel: createRuntimeKernel,
    environment: {
      toolchainVersion: "certification fixture runtime",
      backendVersion: "workspace",
      fingerprint: "memory certification fixture",
    },
    substrate: {
      ...substrate,
      open: async (storage, options) => {
        const store = stores.get(storage) ?? createMemoryScopeStore();
        stores.set(storage, store);
        return await Promise.resolve({
          backend: createMemoryBackend({
            asyncContext: new AsyncLocalStorage(),
            ...options,
            store,
          }),
        });
      },
    },
  };
};
