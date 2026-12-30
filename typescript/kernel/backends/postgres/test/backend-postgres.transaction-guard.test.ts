import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  captureErrorCode,
  observeSqlTransaction,
} from "../../shared/test/sql-transaction-guard.ts";
import { createPostgresBackend } from "../src/index.ts";
import {
  assertDevenvPostgresReady,
  cleanupAllocatedSchemas,
  createPostgresTestBackendOptions,
} from "./postgres-test-helpers.ts";

beforeAll(async () => {
  await assertDevenvPostgresReady();
});

afterAll(async () => {
  await cleanupAllocatedSchemas();
});

test("postgres isolates suspended transactions, queues independent work and expires handles", async () => {
  const backend = createPostgresBackend(createPostgresTestBackendOptions());
  try {
    const observed = await observeSqlTransaction(backend);
    const expected: typeof observed = {
      live: "postgres_backend_inactive_transaction_handle",
      expired: "postgres_backend_inactive_transaction_handle",
      nested: "postgres_backend_nested_transaction",
      order: ["owner", "queued"],
      diagnostics: [
        {
          ok: false,
          reason: "health cannot run inside a transaction on this backend",
        },
        {
          ok: false,
          reason: "fsck cannot run inside a transaction on this backend",
        },
      ],
      independent: [{ ok: true }, { ok: true }],
      premature: [],
    };
    expect(observed).toEqual(expected);
  } finally {
    await backend.close();
  }
});

test("postgres nested transact, reclaim, and purgeScope inside an active transaction keep their rejection behavior", async () => {
  const backend = createPostgresBackend(createPostgresTestBackendOptions());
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
    expect(codes).toEqual([
      "postgres_backend_nested_transaction",
      "postgres_backend_nested_transaction",
      "postgres_backend_nested_transaction",
    ]);
  } finally {
    await backend.close();
  }
});
