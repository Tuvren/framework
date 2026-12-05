import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createSqliteBackend } from "@tuvren/backend-sqlite";
import type {
  KernelBackendSubstrate,
  KernelSubstrateStorage,
} from "@tuvren/backend-testkit";

import {
  certifyDurable,
  durableCapabilities,
  freezeBackendPort,
} from "./durable.ts";

const owned = new WeakSet<KernelSubstrateStorage>();
const scratch = fileURLToPath(
  new URL("../../../.cache/certify-sqlite/", import.meta.url)
);
const substrate: KernelBackendSubstrate = {
  capabilities: durableCapabilities,
  concurrentAttachment: true,
  durability: "durable",
  implementationId: "typescript-kernel-sqlite",
  storageKind: "sqlite-directory",
  close: async (instance) => {
    await instance.close?.();
  },
  open: async ({ storageRef }, options) => {
    const backend = createSqliteBackend({
      ...options,
      databasePath: path.join(storageRef, "kernel.sqlite"),
    });
    return await Promise.resolve({
      backend: freezeBackendPort(backend),
      close: async () => {
        await backend.close();
      },
    });
  },
  provision: async () => {
    await mkdir(scratch, { recursive: true });
    const storage = {
      storageRef: await mkdtemp(path.join(scratch, "storage-")),
    };
    owned.add(storage);
    return storage;
  },
  release: async (storage) => {
    if (owned.has(storage)) {
      await rm(storage.storageRef, { force: true, recursive: true });
      owned.delete(storage);
    }
  },
};

await certifyDurable(substrate, new URL(import.meta.url));
