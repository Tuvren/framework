import { execFile } from "node:child_process";

import { createPostgresBackend } from "@tuvren/backend-postgres";
import type {
  KernelBackendSubstrate,
  KernelSubstrateStorage,
} from "@tuvren/backend-testkit";

import {
  certifyDurable,
  durableCapabilities,
  freezeBackendPort,
} from "./durable.ts";

const sql = async (database: string, command: string): Promise<string> => {
  const result = Promise.withResolvers<string>();
  execFile(
    "psql",
    [
      "--no-psqlrc",
      "--quiet",
      "--tuples-only",
      "--no-align",
      "--set",
      "ON_ERROR_STOP=1",
      "--dbname",
      database,
      "--command",
      command,
    ],
    { encoding: "utf-8" },
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Node execFile delivers command output through the callback.
    (error, stdout) => {
      if (error === null) {
        result.resolve(stdout.trim());
      } else {
        result.reject(error);
      }
    }
  );
  return await result.promise;
};

const owned = new WeakSet<KernelSubstrateStorage>();
const substrate: KernelBackendSubstrate = {
  capabilities: [
    ...durableCapabilities,
    "clock.backend-server",
    "kernel.shared-lease-clock",
  ],
  concurrentAttachment: true,
  durability: "durable",
  implementationId: "typescript-kernel-postgres",
  storageKind: "postgres-database",
  close: async (instance) => {
    await instance.close?.();
  },
  open: async ({ storageRef }, options) => {
    const backend = createPostgresBackend({
      ...options,
      database: storageRef,
      schemaName: "tuvren_cert",
    });
    return await Promise.resolve({
      backend: freezeBackendPort(backend),
      close: async () => {
        await backend.close();
      },
    });
  },
  provision: async () => {
    const storageRef = `tuvren_cert_${crypto.randomUUID().replaceAll("-", "")}`;
    await sql("postgres", `CREATE DATABASE "${storageRef}"`);
    const storage = { storageRef };
    owned.add(storage);
    return storage;
  },
  readServerClockMs: async ({ storageRef }) => {
    const value = await sql(
      storageRef,
      "SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint"
    );
    const now = Number(value);
    if (value.length === 0 || !Number.isSafeInteger(now)) {
      throw new Error("PostgreSQL returned an invalid server clock reading");
    }
    return now;
  },
  release: async (storage) => {
    if (owned.has(storage)) {
      await sql(
        "postgres",
        `DROP DATABASE "${storage.storageRef}" WITH (FORCE)`
      );
      owned.delete(storage);
    }
  },
};

await certifyDurable(substrate, new URL(import.meta.url));
