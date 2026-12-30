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

import { test, afterEach } from "bun:test";
import { deepStrictEqual, rejects, strictEqual, ok } from "node:assert/strict";

import {
  turnCases,
  checkTurnHistory,
  checkTurnDrafts,
  checkOrderAfterSweep,
  seedThread,
} from "../../../runtime/test/turn-order-histories.js";
import { createPostgresBackend } from "../src/index.js";
import { qualifyIdentifier } from "../src/lib/postgres-sql.js";
import {
  createPostgresTestBackendOptions,
  cleanupAllocatedSchemas,
  createAdminClient,
} from "./postgres-test-helpers.js";

afterEach(cleanupAllocatedSchemas);
const fresh = () => {
  const options = createPostgresTestBackendOptions();
  return (now: () => number, scope?: string) =>
    createPostgresBackend({ ...options, now, scope });
};
for (const { history, variant } of turnCases) {
  test(`Turn order ${history} ${variant}`, async () => {
    await checkTurnHistory(fresh(), history, variant);
  });
}
test("draft allocations abort and remain independent across Scopes", async () => {
  await checkTurnDrafts(fresh());
});

test("PostgreSQL refuses the pre-order layout without modifying its records", async () => {
  const options = createPostgresTestBackendOptions();
  ok(options.schemaName !== undefined);
  const backend = createPostgresBackend(options);
  try {
    const { kernel, root } = await seedThread(backend, () => 1000);
    await kernel.turn.create("original", "thread", "main", null, root);
  } finally {
    await backend.close();
  }
  const admin = createAdminClient(options);
  const turns = qualifyIdentifier(options.schemaName, "turns");
  const ledger = qualifyIdentifier(
    options.schemaName,
    "backend_postgres_migrations"
  );
  const read = async () => [
    [...(await admin.unsafe(`SELECT * FROM ${turns}`))],
    [...(await admin.unsafe(`SELECT * FROM ${ledger} ORDER BY name`))],
  ];
  const reopened = createPostgresBackend(options);
  try {
    await admin.unsafe(`ALTER TABLE ${turns} DROP COLUMN creation_ordinal`);
    const before = await read();
    await rejects(
      reopened.transact(async (tx) => await tx.turns.get("original")),
      { code: "postgres_backend_turn_order_incompatible" }
    );
    deepStrictEqual(await read(), before);
  } finally {
    await reopened.close();
    await admin.end({ timeout: 0 });
  }
});

test("PostgreSQL rejects ordinal exhaustion atomically and allows a rewrite", async () => {
  const options = createPostgresTestBackendOptions();
  ok(options.schemaName !== undefined);
  const backend = createPostgresBackend(options);
  const admin = createAdminClient(options);
  const turns = qualifyIdentifier(options.schemaName, "turns");
  try {
    const { kernel, root } = await seedThread(backend, () => 1000);
    const parent = await kernel.turn.create(
      "original",
      "thread",
      "main",
      null,
      root
    );
    await rejects(
      async () => await admin.unsafe(`UPDATE ${turns} SET creation_ordinal = 0`)
    );
    await admin.unsafe(
      `UPDATE ${turns} SET creation_ordinal = 9007199254740991`
    );
    await rejects(
      kernel.turn.create("overflow", "thread", "main", "original", root)
    );
    await kernel.turn.updateHead("original", root);
    strictEqual(await kernel.turn.get("overflow"), null);
    deepStrictEqual(await kernel.turn.get("original"), parent);
    deepStrictEqual(await backend.fsck(), { ok: true });
  } finally {
    await admin.end({ timeout: 0 });
    await backend.close();
  }
});

test("the next Turn follows all survivors after reclaiming a middle ordinal", async () => {
  await checkOrderAfterSweep(fresh());
});
