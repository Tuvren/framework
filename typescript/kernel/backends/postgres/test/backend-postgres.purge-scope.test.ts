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
import { setImmediate } from "node:timers/promises";

import { createStoredObjectRecord } from "@tuvren/backend-testkit";
import type { TurnTreeSchema } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import {
  checkScopeRaces,
  checkScopeRecovery,
  commitFault,
} from "../../shared/test/scope-lifecycle.js";
import { createPostgresBackend } from "../src/index.js";
import {
  deriveAdvisoryLockKey,
  qualifyIdentifier,
} from "../src/lib/postgres-sql.js";
import {
  assertDevenvPostgresReady,
  cleanupAllocatedSchemas,
  createAdminClient,
  createPostgresTestBackendOptions,
} from "./postgres-test-helpers.js";

const TEST_SCHEMA = {
  incorporationRules: [{ objectType: "message", targetPath: "messages" }],
  paths: [
    { collection: "ordered", path: "messages" },
    { collection: "single", path: "context.manifest" },
  ],
  schemaId: "schema_postgres_purge",
} satisfies TurnTreeSchema;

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

describe("createPostgresBackend purgeScope", () => {
  test("drops every family-table row tagged with the bound scope while a co-tenant scope sharing the schema survives", async () => {
    const baseOptions = createPostgresTestBackendOptions();
    const scopeA = createPostgresBackend({ ...baseOptions, scope: "tenant-a" });
    const scopeB = createPostgresBackend({ ...baseOptions, scope: "tenant-b" });

    try {
      const kernelA = createRuntimeKernel({ backend: scopeA });
      const kernelB = createRuntimeKernel({ backend: scopeB });
      const schemaIdA = await kernelA.schema.register(TEST_SCHEMA);
      await kernelA.thread.create("thread_a", schemaIdA, "branch_a");
      const schemaIdB = await kernelB.schema.register(TEST_SCHEMA);
      const threadB = await kernelB.thread.create(
        "thread_b",
        schemaIdB,
        "branch_b"
      );

      expect(scopeA.purgeScope).toBeDefined();
      await scopeA.purgeScope?.();

      // A new attachment sees the retirement record without the Thread.
      const scopeAReopened = createPostgresBackend({
        ...baseOptions,
        scope: "tenant-a",
      });
      try {
        const kernelAReopened = createRuntimeKernel({
          backend: scopeAReopened,
        });
        expect(await kernelAReopened.thread.get("thread_a")).toBeNull();
        expect(await scopeAReopened.getScopeState?.()).toBe("retired");
      } finally {
        await closeBackend(scopeAReopened);
      }

      // Tenant B's row is untouched: its thread is still resolvable.
      const reloadedB = await kernelB.thread.get(threadB.threadId);
      expect(reloadedB?.threadId).toBe(threadB.threadId);
    } finally {
      await closeBackend(scopeA);
      await closeBackend(scopeB);
    }
  });
});

test("Scope cutoff serializes competing attachments and survives interrupted maintenance", async () => {
  const fault = commitFault();
  const options = createPostgresTestBackendOptions();
  const open = (scope: string) =>
    createPostgresBackend({ ...options, scope, phaseObserver: fault });
  const sql = createAdminClient(options);
  const key = deriveAdvisoryLockKey(
    "tuvren-postgres-scope",
    String(options.schemaName),
    "race"
  );
  try {
    await checkScopeRaces(open, "postgres", async (count) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- Observe each queue depth before releasing the owner.
        const rows = await sql.unsafe(
          `SELECT pid FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
            AND ((classid::bigint << 32) | objid::bigint) = $1::bigint
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          [key.toString()]
        );
        if (rows.length === count) {
          return;
        }
        // oxlint-disable-next-line no-await-in-loop -- Yield between lock observations.
        await setImmediate();
      }
      throw new Error(`Expected ${count} waiting Scope locks`);
    });
  } finally {
    await sql.end();
  }
  await checkScopeRecovery(open, fault);
});

test("a pending native write drains and rolls back before the Scope lock is released", async () => {
  const options = createPostgresTestBackendOptions();
  const writer = createPostgresBackend(options);
  const closer = createPostgresBackend(options);
  const record = await createStoredObjectRecord(Uint8Array.of(42), 1);
  const started = Promise.withResolvers<{ write: Promise<void> }>();
  try {
    expect(await closer.getScopeState?.()).toBe("open");
    const transaction = writer.transact(async (tx) => {
      // Object identity and the SQL lookup both precede INSERT. Return before
      // that lookup can settle and race another attachment against the draft.
      started.resolve({ write: tx.objects.put(record) });
      await Promise.resolve();
    });
    const rejected = expect(transaction).rejects.toMatchObject({
      code: "scope_write_pending",
    });
    const { write } = await started.promise;
    const closing = closer.beginScopeClosure?.();
    await Promise.all([rejected, write]);
    expect(await closing).toBe("closing");
    expect(
      await closer.transact(async (tx) => await tx.objects.get(record.hash))
    ).toBeNull();
  } finally {
    await Promise.all([writer.close(), closer.close()]);
  }
});

test("matching advisory keys in distinct databases remain independent", async () => {
  const options = createPostgresTestBackendOptions();
  const first = createPostgresBackend(options);
  const second = createPostgresBackend({ ...options, database: "postgres" });
  try {
    await first.transact(async () => {
      await Promise.resolve();
      expect(await second.beginScopeClosure?.()).toBe("closing");
    });
    expect(await first.getScopeState?.()).toBe("open");
  } finally {
    await Promise.all([first.close(), second.destroy({ dropSchema: true })]);
  }
});

test("repeating setHead leaves the PostgreSQL tuple unchanged until cutoff", async () => {
  const options = createPostgresTestBackendOptions();
  const backend = createPostgresBackend(options);
  const sql = createAdminClient(options);
  try {
    const kernel = createRuntimeKernel({ backend });
    const schema = await kernel.schema.register(TEST_SCHEMA);
    const thread = await kernel.thread.create("thread", schema, "branch");
    const table = qualifyIdentifier(String(options.schemaName), "branches");
    const version = async () => {
      const [row] = await sql.unsafe<{ version: string }[]>(
        `SELECT xmin::text AS version FROM ${table}`
      );
      return row?.version;
    };
    const before = await version();
    expect(before).toBeDefined();
    const repeat = async () =>
      await kernel.branch.setHead("branch", thread.rootTurnNodeHash);
    await repeat();
    expect(await version()).toBe(before);
    await backend.beginScopeClosure?.();
    await expect(repeat()).rejects.toMatchObject({
      code: "scope_write_closed",
    });
    expect(await version()).toBe(before);
  } finally {
    await Promise.all([backend.close(), sql.end()]);
  }
});
