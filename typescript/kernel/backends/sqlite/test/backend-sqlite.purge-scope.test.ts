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

import { ok, rejects, strictEqual } from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, describe, test } from "node:test";

import type { TurnTreeSchema } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";
import Database from "better-sqlite3";

import {
  checkScopeRaces,
  checkScopeRecovery,
  commitFault,
} from "../../shared/test/scope-lifecycle.js";
import { createSqliteBackend } from "../src/index.js";
import { createTempDatabasePath } from "./backend-sqlite-test-helpers.js";

const TEST_SCHEMA = {
  incorporationRules: [{ objectType: "message", targetPath: "messages" }],
  paths: [
    { collection: "ordered", path: "messages" },
    { collection: "single", path: "context.manifest" },
  ],
  schemaId: "schema_sqlite_purge",
} satisfies TurnTreeSchema;

const openBackends: { close: () => Promise<void> }[] = [];

after(async () => {
  for (const backend of openBackends) {
    // oxlint-disable-next-line no-await-in-loop -- Close backends serially to preserve teardown and first-failure order.
    await backend.close();
  }
});

const seedThread = async (
  backend: ReturnType<typeof createSqliteBackend>,
  threadId: string,
  branchId: string
): Promise<string> => {
  const kernel = createRuntimeKernel({ backend });
  const schemaId = await kernel.schema.register(TEST_SCHEMA);
  await kernel.thread.create(threadId, schemaId, branchId);
  return threadId;
};

/* oxlint-disable typescript/no-floating-promises -- Node test registrations are intentionally left to the test runner so existing scheduling and failure handling remain unchanged. */
describe("createSqliteBackend purgeScope", () => {
  test("removes content and retains retirement while a sibling Scope survives", async () => {
    // Tenant A binds the default Scope (its file is the base path verbatim);
    // tenant B binds a named Scope (a deterministic sibling file). They share a
    // base path but address independent files.
    const basePath = createTempDatabasePath();
    const backendA = createSqliteBackend({ databasePath: basePath });
    const backendB = createSqliteBackend({
      databasePath: basePath,
      scope: "tenant-b",
    });
    openBackends.push(backendA, backendB);

    await seedThread(backendA, "thread_a", "branch_a");
    const threadIdB = await seedThread(backendB, "thread_b", "branch_b");

    // Tenant A's file exists before offboarding.
    ok(existsSync(basePath));

    ok(backendA.purgeScope !== undefined);
    await backendA.purgeScope?.();

    strictEqual(existsSync(basePath), true);
    await backendA.close();

    // Reopening the same file preserves only the retirement marker.
    const backendAReopened = createSqliteBackend({ databasePath: basePath });
    openBackends.push(backendAReopened);
    strictEqual(await backendAReopened.getScopeState?.(), "retired");
    const kernelAReopened = createRuntimeKernel({ backend: backendAReopened });
    strictEqual(await kernelAReopened.thread.get("thread_a"), null);

    // Tenant B is wholly untouched: its thread is still resolvable.
    const kernelB = createRuntimeKernel({ backend: backendB });
    const reloadedB = await kernelB.thread.get(threadIdB);
    strictEqual(reloadedB?.threadId, threadIdB);
  });
});

/* oxlint-disable-next-line typescript/no-floating-promises -- Node owns the test registration. */
test("Scope cutoff serializes competing attachments and survives interrupted maintenance", async () => {
  const fault = commitFault();
  const databasePath = createTempDatabasePath();
  const open = (scope: string) =>
    createSqliteBackend({ databasePath, scope, phaseObserver: fault });
  await checkScopeRaces(open, "sqlite");
  await checkScopeRecovery(open, fault);
});

/* oxlint-disable-next-line typescript/no-floating-promises -- Node owns the test registration. */
test("a nested closure on another attachment cannot wait for its own SQLite file lock", async () => {
  const databasePath = createTempDatabasePath();
  const first = createSqliteBackend({ databasePath });
  const second = createSqliteBackend({ databasePath });
  const distinct = createSqliteBackend({
    databasePath: createTempDatabasePath(),
  });
  try {
    await first.transact(async () => {
      await Promise.resolve();
      for (const result of await Promise.all([
        second.health(),
        second.fsck(),
      ])) {
        ok(!result.ok && result.reason.length > 0);
      }
      const health = await distinct.health();
      const integrity = await distinct.fsck();
      ok(health.ok);
      ok(integrity.ok);
      strictEqual(await distinct.beginScopeClosure?.(), "closing");
      await rejects(async () => await second.beginScopeClosure?.(), {
        code: "sqlite_backend_nested_transaction",
      });
    });
    strictEqual(await first.getScopeState?.(), "open");
    const kernel = createRuntimeKernel({ backend: first });
    strictEqual(await second.beginScopeClosure?.(), "closing");
    await rejects(kernel.store.put(Uint8Array.of(1)), {
      code: "scope_write_closed",
    });
  } finally {
    await Promise.all([first.close(), second.close(), distinct.close()]);
  }
});

/* oxlint-disable-next-line typescript/no-floating-promises -- Node owns the test registration. */
test("repeating setHead leaves SQLite data_version unchanged until cutoff", async () => {
  const databasePath = createTempDatabasePath();
  const backend = createSqliteBackend({ databasePath });
  const observer = new Database(databasePath, { readonly: true });
  try {
    const kernel = createRuntimeKernel({ backend });
    const schema = await kernel.schema.register(TEST_SCHEMA);
    const thread = await kernel.thread.create("thread", schema, "branch");
    const version = () => observer.pragma("data_version", { simple: true });
    const before = version();
    strictEqual(typeof before, "number");
    const repeat = async () =>
      await kernel.branch.setHead("branch", thread.rootTurnNodeHash);
    await repeat();
    strictEqual(version(), before);
    await backend.beginScopeClosure?.();
    ok(version() !== before);
    await rejects(repeat(), { code: "scope_write_closed" });
  } finally {
    observer.close();
    await backend.close();
  }
});
