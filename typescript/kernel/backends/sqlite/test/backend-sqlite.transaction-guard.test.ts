import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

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
