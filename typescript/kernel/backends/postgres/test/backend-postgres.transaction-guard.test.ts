import { afterAll, beforeAll, expect, test } from "bun:test";

import { createPostgresBackend } from "../src/index.ts";
import {
  assertDevenvPostgresReady,
  cleanupAllocatedSchemas,
  createPostgresTestBackendOptions,
} from "./postgres-test-helpers.ts";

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

beforeAll(async () => {
  await assertDevenvPostgresReady();
});

afterAll(async () => {
  await cleanupAllocatedSchemas();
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
