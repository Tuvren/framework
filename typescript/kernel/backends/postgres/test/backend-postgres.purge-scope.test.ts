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
  assertDevenvPostgresReady,
  cleanupAllocatedSchemas,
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
  await checkScopeRaces(open, "postgres");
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
