import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import {
  captureErrorCode,
  observeSqlTransaction,
  checkClockHandle,
} from "../../shared/test/sql-transaction-guard.js";
import { createSqliteBackend } from "../src/index.js";
import { createTempDatabasePath } from "./backend-sqlite-test-helpers.js";

/* oxlint-disable typescript/no-floating-promises -- Node test registration is owned by the node:test runner. */
test("sqlite isolates suspended transactions, queues independent work and expires handles", async () => {
  const backend = createSqliteBackend({
    databasePath: createTempDatabasePath(),
  });
  try {
    await checkClockHandle(backend, "sqlite");
    const observed = await observeSqlTransaction(backend);
    const expected: typeof observed = {
      live: "sqlite_backend_inactive_transaction_handle",
      expired: "sqlite_backend_inactive_transaction_handle",
      nested: "sqlite_backend_nested_transaction",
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
    deepStrictEqual(observed, expected);
  } finally {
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
