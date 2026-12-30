import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { deserialize, serialize } from "node:v8";

import type {
  KernelBackendSubstrate,
  KernelSubstrateOpenOptions,
} from "@tuvren/backend-testkit";
import { DEFAULT_SCOPE } from "@tuvren/core";
import type { RuntimeBackend } from "@tuvren/kernel-protocol";

import { persistenceError, validate } from "./invariants.ts";
import type { BackendState } from "./invariants.ts";
import { sweep } from "./reclaim.ts";
import { createRepositories } from "./repositories.ts";

const emptySnapshot = (): BackendState => ({
  branches: new Map(),
  objects: new Map(),
  observeAnnotations: new Map(),
  orderedPathChunks: new Map(),
  runs: new Map(),
  schemas: new Map(),
  stagedResults: new Map(),
  threads: new Map(),
  turnNodes: new Map(),
  turnOrdinals: new Map(),
  turns: new Map(),
  turnTreePaths: new Map(),
  turnTrees: new Map(),
});

const missingFile = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const load = async (file: string): Promise<BackendState> => {
  try {
    // This private snapshot is written and read only by this fixture. The draft
    // is validated against the backend invariants before it can be persisted.
    const stored: unknown = deserialize(await readFile(file));
    if (
      typeof stored !== "object" ||
      stored === null ||
      !("turnOrdinals" in stored) ||
      !(stored.turnOrdinals instanceof Map)
    ) {
      throw persistenceError(
        "Snapshot has no recorded Turn order",
        "snapshot_turn_order_incompatible"
      );
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Deserialize our own isolated fixture's snapshot format.
    return stored as BackendState;
  } catch (error: unknown) {
    if (missingFile(error)) {
      return emptySnapshot();
    }
    throw error;
  }
};

const persist = async (
  directory: string,
  file: string,
  state: BackendState
): Promise<void> => {
  const pending = path.join(directory, `pending-${randomUUID()}`);
  try {
    await writeFile(pending, serialize(state), { flag: "wx", flush: true });
    await rename(pending, file);
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(pending, { force: true });
  }
};

const writers = new Map<string, Promise<undefined>>();

const exclusively = async <T>(
  file: string,
  work: () => Promise<T>
): Promise<T> => {
  const previous = writers.get(file);
  const { promise, resolve } = Promise.withResolvers<undefined>();
  writers.set(file, promise);
  try {
    await previous;
    return await work();
  } finally {
    if (writers.get(file) === promise) {
      writers.delete(file);
    }
    resolve(undefined);
  }
};

// One process at a time owns a provisioned directory. Every attachment reads
// disk on each transaction, so a replacement process needs only the storage ref.
const createSnapshotBackend = (
  directory: string,
  { scope = DEFAULT_SCOPE, now = Date.now }: KernelSubstrateOpenOptions,
  alternateRejectionCode: boolean
) => {
  const file = path.join(
    directory,
    createHash("sha256").update(scope).digest("hex")
  );
  const context = new AsyncLocalStorage<{ active: boolean }>();
  let closed = false;

  const update = async <T>(
    work: (draft: BackendState, transaction: { active: boolean }) => Promise<T>
  ): Promise<T> => {
    if (closed) {
      throw new Error("Snapshot attachment is closed");
    }
    if (context.getStore()?.active === true) {
      throw persistenceError(
        "Nested snapshot transaction",
        "snapshot_nested_transaction"
      );
    }
    return await exclusively(file, async () => {
      const before = await load(file);
      const draft = structuredClone(before);
      const transaction = { active: true };
      let result: T;
      try {
        result = await context.run(
          transaction,
          async () => await work(draft, transaction)
        );
      } finally {
        transaction.active = false;
      }
      validate(draft, before);
      await persist(directory, file, draft);
      return result;
    });
  };

  return {
    capabilities: () => ({
      "maintenance.reclamation": true,
      "shared-lease-clock": false,
      "thread.enumeration": true,
    }),
    health: async () =>
      await Promise.resolve(
        closed ? { ok: false, reason: "closed" } : { ok: true }
      ),
    transact: async (work) =>
      await update(async (draft, transaction) => {
        const tx = createRepositories(
          draft,
          now,
          () => {
            if (!transaction.active || context.getStore() !== transaction) {
              throw persistenceError(
                "Inactive snapshot transaction",
                "snapshot_inactive_transaction"
              );
            }
          },
          alternateRejectionCode
        );
        return await work(tx);
      }),
    reclaim: async (options) =>
      await update(
        async (draft) =>
          await Promise.resolve(sweep(draft, options?.nowMs ?? now()))
      ),
    close: async () => {
      closed = true;
      await writers.get(file);
    },
  } satisfies RuntimeBackend & { close: () => Promise<void> };
};

export const snapshotSubstrate = (
  originalRoot: string,
  alternateRejectionCode = false
): KernelBackendSubstrate => ({
  implementationId: alternateRejectionCode
    ? "foreign-snapshot-bad-code"
    : "foreign-snapshot",
  durability: "durable",
  concurrentAttachment: true,
  storageKind: "host",
  capabilities: [
    "kernel-protocol.thread.enumeration",
    "kernel.barrier",
    "kernel.codec",
    "kernel.edge-validation",
    "kernel.fault-injection",
    "kernel.logical",
    "kernel.persistence.durable",
    "kernel.protocol",
    "kernel.reclamation",
    "kernel.restart-recovery",
    "kernel.run-liveness",
    "kernel.scope-isolation",
    "kernel.syscall",
  ],
  provision: async () => ({
    storageRef: await mkdtemp(path.join(originalRoot, "storage-")),
  }),
  open: async ({ storageRef }, options) => {
    const backend = createSnapshotBackend(
      storageRef,
      options,
      alternateRejectionCode
    );
    return await Promise.resolve({ backend, close: backend.close });
  },
  close: async (instance) => {
    await instance.close?.();
  },
  release: async ({ storageRef }) => {
    await rm(storageRef, { recursive: true, force: true });
  },
});
