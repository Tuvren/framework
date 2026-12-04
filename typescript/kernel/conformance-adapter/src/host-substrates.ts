/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type {
  KernelBackendSubstrate,
  KernelSubstrateInstance,
  KernelSubstrateStorage,
} from "@tuvren/backend-testkit";

import * as hostSupport from "./host-support.js";

export type FirstPartyKernelBackend = "memory" | "postgres" | "sqlite";

// oxlint-disable-next-line typescript/strict-void-return -- child_process execFile is the callback API beneath this async boundary.
const exec = promisify(execFile);
const SERVER_CLOCK_VALUE = /^\d+$/u;

const BASE_CAPABILITIES = [
  "kernel.fault-injection",
  "kernel.syscall",
  "kernel.codec",
  "kernel.backend-spi",
  "kernel.backend-spi.transaction-clock",
  "kernel.backend-spi.scope-removal",
  "kernel.protocol",
  "kernel.edge-validation",
  "kernel.logical",
  "kernel.run-liveness",
] as const;

const COMMON_CAPABILITIES = [
  "kernel.barrier",
  "kernel.restart-recovery",
  "kernel.scope-isolation",
  "kernel.reclamation",
  "kernel-protocol.thread.enumeration",
] as const;

const postgresCommand = async (
  database: string,
  sql: string,
  tuplesOnly = false
): Promise<string> => {
  const { stdout } = await exec("psql", [
    ...(tuplesOnly ? ["-XAt"] : ["-Xq"]),
    "-F",
    "\t",
    "-v",
    "ON_ERROR_STOP=1",
    "-d",
    database,
    "-c",
    sql,
  ]);
  return stdout;
};

const provisionPostgresDatabase = async (): Promise<string> => {
  const database = `tuvren_cert_${Date.now()}_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  await postgresCommand("postgres", `CREATE DATABASE "${database}"`);
  return database;
};

const dropPostgresDatabase = async (database: string): Promise<void> => {
  await postgresCommand(
    "postgres",
    `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`
  );
};

const readPostgresServerClockMs = async (database: string): Promise<number> => {
  const stdout = await postgresCommand(
    database,
    "SELECT current_database(), (extract(epoch from clock_timestamp()) * 1000)::bigint",
    true
  );
  const [connected, value, ...extra] = stdout.trim().split("\t");
  if (
    connected !== database ||
    value === undefined ||
    !SERVER_CLOCK_VALUE.test(value) ||
    extra.length !== 0
  ) {
    throw new Error("PostgreSQL returned an invalid server clock reading");
  }
  const nowMs = Number(value);
  if (!Number.isSafeInteger(nowMs)) {
    throw new TypeError(
      "PostgreSQL server clock is outside the safe integer range"
    );
  }
  return nowMs;
};

const adaptOpened = async (
  backend: FirstPartyKernelBackend,
  storage: KernelSubstrateStorage,
  options: { now?: () => number; scope?: string },
  memory?: {
    store?: Awaited<ReturnType<typeof hostSupport.createMemorySubstrate>>;
  }
): Promise<KernelSubstrateInstance> => {
  const opened = await hostSupport.createConfiguredBackend(
    {
      adapterId: `typescript-kernel-${backend}`,
      backend,
      storageRef: storage.storageRef,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
    },
    {
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(memory?.store === undefined ? {} : { store: memory.store }),
      substrate: storage,
    }
  );
  return {
    backend: opened.backend,
    close: opened.cleanup,
  };
};

export const createMemoryKernelSubstrate = (): KernelBackendSubstrate => {
  const stores = new WeakMap<
    KernelSubstrateStorage,
    Promise<Awaited<ReturnType<typeof hostSupport.createMemorySubstrate>>>
  >();
  return {
    capabilities: [...BASE_CAPABILITIES, ...COMMON_CAPABILITIES],
    concurrentAttachment: true,
    durability: "process",
    implementationId: "typescript-kernel-memory",
    storageKind: "none",
    close: async (instance) => {
      await instance.close?.();
    },
    open: async (storage, options) => {
      let pending = stores.get(storage);
      if (pending === undefined) {
        pending = (async () => {
          try {
            return await hostSupport.createMemorySubstrate();
          } catch (error: unknown) {
            stores.delete(storage);
            throw error;
          }
        })();
        stores.set(storage, pending);
      }
      const store = await pending;
      return await adaptOpened("memory", storage, options, { store });
    },
    provision: async () =>
      await Promise.resolve({ storageRef: `memory-${randomUUID()}` }),
    release: async (storage) => {
      stores.delete(storage);
      await Promise.resolve();
    },
  };
};

export const createSqliteKernelSubstrate = (): KernelBackendSubstrate => {
  const owned = new WeakMap<KernelSubstrateStorage, string>();
  return {
    capabilities: [
      ...BASE_CAPABILITIES,
      "kernel.barrier",
      "kernel.persistence.durable",
      "kernel.restart-recovery",
      "kernel.scope-isolation",
      "kernel.reclamation",
      "kernel-protocol.thread.enumeration",
    ],
    concurrentAttachment: true,
    durability: "durable",
    implementationId: "typescript-kernel-sqlite",
    storageKind: "sqlite-directory",
    close: async (instance) => {
      await instance.close?.();
    },
    open: async (storage, options) =>
      await adaptOpened("sqlite", storage, options),
    provision: async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "tuvren-sqlite-"));
      const storage = { storageRef: directory };
      owned.set(storage, directory);
      return storage;
    },
    release: async (storage) => {
      const directory = owned.get(storage);
      if (directory !== undefined) {
        await rm(directory, { force: true, recursive: true });
      }
    },
  };
};

export const createPostgresKernelSubstrate = (): KernelBackendSubstrate => {
  const owned = new WeakMap<KernelSubstrateStorage, string>();
  return {
    capabilities: [
      ...BASE_CAPABILITIES,
      "kernel.shared-lease-clock",
      "clock.backend-server",
      "kernel.barrier",
      "kernel.persistence.durable",
      "kernel.restart-recovery",
      "kernel.scope-isolation",
      "kernel.reclamation",
      "kernel-protocol.thread.enumeration",
    ],
    concurrentAttachment: true,
    durability: "durable",
    implementationId: "typescript-kernel-postgres",
    storageKind: "postgres-database",
    close: async (instance) => {
      await instance.close?.();
    },
    open: async (storage, options) =>
      await adaptOpened("postgres", storage, options),
    provision: async () => {
      const database = await provisionPostgresDatabase();
      const storage = { storageRef: database };
      owned.set(storage, database);
      return storage;
    },
    readServerClockMs: async (storage) =>
      await readPostgresServerClockMs(storage.storageRef),
    release: async (storage) => {
      const database = owned.get(storage);
      if (database !== undefined) {
        await dropPostgresDatabase(database);
      }
    },
  };
};

export const createFirstPartyKernelSubstrate = (
  backend: FirstPartyKernelBackend
): KernelBackendSubstrate => {
  if (backend === "postgres") {
    return createPostgresKernelSubstrate();
  }
  if (backend === "sqlite") {
    return createSqliteKernelSubstrate();
  }
  return createMemoryKernelSubstrate();
};
