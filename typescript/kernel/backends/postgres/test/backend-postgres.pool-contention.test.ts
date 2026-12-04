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

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";

import { createStoredObjectRecord } from "@tuvren/backend-testkit";

import { createPostgresBackend } from "../src/index.js";
import {
  assertDevenvPostgresReady,
  cleanupAllocatedSchemas,
  createPostgresTestBackendOptions,
} from "./postgres-test-helpers.js";

/**
 * KRT-BK011: backend-specific storage test uplift.
 *
 * `createPostgresClient` hardcodes `max: 1` on every `postgres.js` client, so
 * each `PostgresBackend` instance owns exactly one physical connection. Under
 * ADR-0067, same-scope multi-instance serialization uses a transaction-scoped
 * advisory lock keyed by `(schemaName, scope)` at the start of every
 * `transact()`/`reclaim()`/`purgeScope()` — the relational replacement for
 * the blob-era `SELECT ... FOR UPDATE` on the single snapshot row.
 *
 * `backend-postgres.scope-isolation.test.ts` already covers two backend
 * instances sharing a schema but bound to *different* scopes. This file is
 * the same-scope counterpart: it proves genuine PostgreSQL-level advisory-
 * lock contention between two independent instances, and that a single
 * instance's one physical connection safely serializes several concurrent
 * `transact()` calls rather than erroring under pool exhaustion.
 */

// Closes a backend's connection pool without dropping its schema, so two
// backends sharing a schema can each be closed independently before the
// afterAll teardown drops the schema.
const closeBackend = async (
  backend: ReturnType<typeof createPostgresBackend>
): Promise<void> => {
  await backend.destroy();
};

beforeAll(async () => {
  await assertDevenvPostgresReady();
});

afterAll(async () => {
  await cleanupAllocatedSchemas();
});

describe("@tuvren/backend-postgres pool contention (KRT-BK011)", () => {
  test("a backend instance's held-open transaction blocks a second instance's concurrent transact() on the same scope until it commits", async () => {
    const sharedOptions = createPostgresTestBackendOptions({
      scope: "contention-scope",
    });
    const backendX = createPostgresBackend(sharedOptions);
    const backendY = createPostgresBackend(sharedOptions);

    // Pre-initialize both backends (creates the relational schema) before the
    // contention window below so cold-start schema init does not masquerade
    // as lock wait. Y should block on exactly one thing: the same-scope
    // advisory lock X holds for the duration of its open transaction.
    expect(await backendX.health()).toEqual({ ok: true });
    expect(await backendY.health()).toEqual({ ok: true });

    const recordX = await createStoredObjectRecord(
      new Uint8Array([101, 101]),
      1
    );
    const recordY = await createStoredObjectRecord(
      new Uint8Array([202, 202]),
      2
    );

    const sequence: string[] = [];
    const xHoldingRowLock = Promise.withResolvers<null>();
    const xHold = Promise.withResolvers<null>();

    try {
      // By the time `work` starts executing, `PostgresBackend.transact` has
      // already taken the scope advisory lock (`pg_advisory_xact_lock`), so
      // the lock is genuinely held the instant this callback body starts.
      const xPromise = backendX.transact(async (tx) => {
        sequence.push("x-holding-row-lock");
        xHoldingRowLock.resolve(null);
        await tx.objects.put(recordX);
        await xHold.promise;
        sequence.push("x-about-to-commit");
      });

      await xHoldingRowLock.promise;

      const yPromise = backendY.transact(async (tx) => {
        sequence.push("y-work-ran-after-x-committed");
        await tx.objects.put(recordY);
      });

      try {
        // Prove Y is genuinely blocked *while* X still holds the lock, instead
        // of only inferring it from final ordering: race Y's settlement
        // against a generous timeout. If the lock genuinely blocks, Y stays
        // pending no matter how long, so this has no false-failure risk -- it
        // only fails if the lock is broken, which is exactly the regression
        // this test exists to catch.
        const settlement = (async () => {
          await Promise.allSettled([yPromise]);
          return "settled";
        })();
        const timeout = (async () => {
          await delay(300);
          return "pending";
        })();
        const yStatusWhileXHolds = await Promise.race([settlement, timeout]);
        expect(yStatusWhileXHolds).toBe("pending");
      } finally {
        // Always release X's held-open transaction, even if the assertion
        // above throws -- otherwise X's FOR UPDATE lock stays open and
        // afterAll's DROP SCHEMA ... CASCADE teardown hangs on it.
        xHold.resolve(null);
      }

      await xPromise;
      await yPromise;

      expect(sequence).toEqual([
        "x-holding-row-lock",
        "x-about-to-commit",
        "y-work-ran-after-x-committed",
      ]);

      await backendX.transact(async (tx) => {
        expect(await tx.objects.has(recordX.hash)).toBe(true);
        expect(await tx.objects.has(recordY.hash)).toBe(true);
      });
    } finally {
      await closeBackend(backendX);
      await closeBackend(backendY);
    }
  });

  test("a single instance safely serializes several concurrent transact() calls through its one max: 1 connection without corruption or pool errors", async () => {
    // This does not exercise raw postgres.js pool-level concurrency in
    // isolation -- `PostgresBackend.transact`'s in-process `transactionQueue`
    // already serializes concurrent calls on one instance before any of them
    // reach the pool. What this proves is the end-to-end guarantee that
    // matters operationally: firing several concurrent `transact()` calls at
    // one `max: 1` backend instance never throws a pool-exhaustion error and
    // never corrupts state, regardless of which layer performs the
    // serialization.
    const options = createPostgresTestBackendOptions();
    const backend = createPostgresBackend(options);

    const records = await Promise.all(
      [1, 2, 3, 4, 5].map(
        async (seed) =>
          await createStoredObjectRecord(
            new Uint8Array([seed, seed, seed]),
            seed
          )
      )
    );

    const hashes = await Promise.all(
      records.map(
        async (record) =>
          await backend.transact(async (tx) => {
            await tx.objects.put(record);
            return record.hash;
          })
      )
    );

    expect([...hashes].toSorted()).toEqual(
      records.map((record) => record.hash).toSorted()
    );

    await backend.transact(async (tx) => {
      /* oxlint-disable no-await-in-loop -- Verify records serially through the transaction-bound repository and preserve assertion order. */
      for (const record of records) {
        expect(await tx.objects.has(record.hash)).toBe(true);
        const stored = await tx.objects.get(record.hash);
        expect(stored?.hash).toBe(record.hash);
      }
      /* oxlint-enable no-await-in-loop */
    });

    await closeBackend(backend);
  });

  test("a second instance's transact() on a scope held open past SCOPE_LOCK_TIMEOUT_MS rejects with the normalized engine error instead of blocking forever, and the holder still commits", async () => {
    // The two tests above prove the lock genuinely blocks a concurrent
    // same-scope transact(), releasing the hold well inside
    // SCOPE_LOCK_TIMEOUT_MS (5000ms) so the blocked call always resumes
    // normally. This test proves the other half of ADR-0067's contract: the
    // `SET LOCAL lock_timeout = '5000ms'` guard that precedes
    // `pg_advisory_xact_lock` actually fires when the wait is *not*
    // released in time, so a second instance fails fast with a normalized
    // `TuvrenPersistenceError` rather than hanging indefinitely.
    const sharedOptions = createPostgresTestBackendOptions({
      scope: "lock-timeout-scope",
    });
    const backendA = createPostgresBackend(sharedOptions);
    const backendB = createPostgresBackend(sharedOptions);

    expect(await backendA.health()).toEqual({ ok: true });
    expect(await backendB.health()).toEqual({ ok: true });

    const recordA = await createStoredObjectRecord(
      new Uint8Array([11, 22, 33]),
      1
    );

    const aHoldingLock = Promise.withResolvers<null>();
    const aHold = Promise.withResolvers<null>();

    try {
      // By the time `work` starts executing, backendA's `transact` has
      // already acquired the (schemaName, scope) advisory lock, so the
      // lock is genuinely held for the whole `aHold` wait below.
      const aPromise = backendA.transact(async (tx) => {
        await tx.objects.put(recordA);
        aHoldingLock.resolve(null);
        await aHold.promise;
      });

      await aHoldingLock.promise;

      const startedAt = Date.now();
      let caughtError: unknown;
      try {
        await backendB.transact(async (tx) => {
          await tx.objects.has(recordA.hash);
        });
      } catch (error) {
        caughtError = error;
      }
      const elapsedMs = Date.now() - startedAt;

      // Release the holder and let it finish committing before asserting,
      // so a failed assertion below cannot leave backendA's transaction
      // open and hang the afterAll teardown's DROP SCHEMA.
      aHold.resolve(null);
      await aPromise;

      expect(caughtError).toBeInstanceOf(Error);
      if (!(caughtError instanceof Error)) {
        throw new TypeError("expected a normalized lock timeout error");
      }

      // Bounded: the wait must actually reach close to the 5000ms
      // lock_timeout (some scheduling slack allowed) and must not degrade
      // into an effectively unbounded hang.
      expect(elapsedMs).toBeGreaterThanOrEqual(4500);
      expect(elapsedMs).toBeLessThan(20_000);

      expect(Reflect.get(caughtError, "code")).toBe(
        "postgres_backend_engine_error"
      );
      const details: unknown =
        "details" in caughtError ? caughtError.details : undefined;
      // 55P03 is PostgreSQL's `lock_not_available` SQLSTATE, raised when a
      // statement bound by `lock_timeout` cannot acquire its lock in time.
      expect(details).toMatchObject({ postgresCode: "55P03" });

      // The holder's write is durable: the bounded wait on the second
      // instance did not disturb or roll back the first instance's commit.
      await backendA.transact(async (tx) => {
        expect(await tx.objects.has(recordA.hash)).toBe(true);
      });
    } finally {
      await closeBackend(backendA);
      await closeBackend(backendB);
    }
  }, 20_000);
});
