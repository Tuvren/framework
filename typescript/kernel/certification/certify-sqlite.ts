import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
    const storage = {
      storageRef: await mkdtemp(path.join(tmpdir(), "tuvren-certify-sqlite-")),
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
