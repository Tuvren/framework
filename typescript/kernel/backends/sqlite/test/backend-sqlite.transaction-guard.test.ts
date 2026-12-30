import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import type { RuntimeBackendTx } from "@tuvren/kernel-protocol";

import { createSqliteBackend } from "../src/index.js";
import { createTempDatabasePath } from "./backend-sqlite-test-helpers.js";

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null
    ? Reflect.get(error, "code")
    : null;

const captureErrorCode = async (operation: () => unknown): Promise<unknown> => {
  try {
    await operation();
    return null;
  } catch (error: unknown) {
    return errorCode(error);
  }
};

/* oxlint-disable typescript/no-floating-promises -- Node test registration is owned by the node:test runner. */
test("sqlite isolates suspended transactions, queues independent work and expires handles", async () => {
  const backend = createSqliteBackend({
    databasePath: createTempDatabasePath(),
  });
  const ready = Promise.withResolvers<RuntimeBackendTx>();
  const release = Promise.withResolvers<null>();
  const order: string[] = [];
  try {
    const owner = backend.transact(async (tx) => {
      await Promise.resolve();
      ready.resolve(tx);
      await release.promise;
      await tx.threads.get("missing");
      order.push("owner");
      // Await the observation outside the lock so a regression cannot self-deadlock.
      return {
        nested: captureErrorCode(
          async () =>
            await backend.transact(async () => await Promise.resolve("nested"))
        ),
      };
    });
    const handle = await ready.promise;
    const read = async () => await handle.threads.get("missing");
    const live = await captureErrorCode(read);
    const queued = backend.transact(async () => {
      await Promise.resolve();
      order.push("queued");
    });
    release.resolve(null);
    const { nested } = await owner;
    await queued;
    const observed = [live, await captureErrorCode(read), await nested, order];
    const expected = [
      "sqlite_backend_inactive_transaction_handle",
      "sqlite_backend_inactive_transaction_handle",
      "sqlite_backend_nested_transaction",
      ["owner", "queued"],
    ];
    deepStrictEqual(observed, expected);
  } finally {
    release.resolve(null);
    await backend.close();
  }
});

test("sqlite nested transact, reclaim, and purgeScope inside an active transaction keep their rejection behavior", async () => {
  const backend = createSqliteBackend({
    databasePath: createTempDatabasePath(),
  });
  const reclaim = backend.reclaim?.bind(backend);
  const purgeScope = backend.purgeScope?.bind(backend);
  if (reclaim === undefined || purgeScope === undefined) {
    throw new Error("expected maintenance operations on the backend");
  }
  try {
    const codes = await backend.transact(async () => [
      // oxlint-disable-next-line typescript/promise-function-async -- The non-async thunk preserves synchronous guard throws so the capture observes the backend's exact behavior.
      await captureErrorCode(() =>
        backend.transact(async () => {
          await Promise.resolve();
        })
      ),
      await captureErrorCode(reclaim),
      await captureErrorCode(purgeScope),
    ]);
    deepStrictEqual(codes, [
      "sqlite_backend_nested_transaction",
      "sqlite_backend_nested_transaction",
      "sqlite_backend_nested_transaction",
    ]);
  } finally {
    await backend.close();
  }
});
/* oxlint-enable typescript/no-floating-promises */
