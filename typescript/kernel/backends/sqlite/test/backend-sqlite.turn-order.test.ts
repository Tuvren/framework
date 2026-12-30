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

import {
  deepStrictEqual,
  rejects,
  strictEqual,
  throws,
} from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import Database from "better-sqlite3";

import {
  turnCases,
  checkTurnHistory,
  checkTurnDrafts,
  checkOrderAfterSweep,
  seedThread,
} from "../../../runtime/test/turn-order-histories.js";
import { createSqliteBackend } from "../src/index.js";
import { createTempDatabasePath } from "./backend-sqlite-test-helpers.js";

const fresh = () => {
  const options = { databasePath: createTempDatabasePath() };
  return (now: () => number, scope?: string) =>
    createSqliteBackend({ ...options, now, scope });
};
for (const { history, variant } of turnCases) {
  void test(`Turn order ${history} ${variant}`, async () => {
    await checkTurnHistory(fresh(), history, variant);
  });
}
void test("draft allocations abort and remain independent across Scopes", async () => {
  await checkTurnDrafts(fresh());
});

void test("SQLite refuses the pre-order layout without changing the file", async () => {
  const databasePath = createTempDatabasePath();
  const backend = createSqliteBackend({ databasePath });
  try {
    const { kernel, root } = await seedThread(backend, () => 1000);
    await kernel.turn.create("original", "thread", "main", null, root);
  } finally {
    await backend.close();
  }
  const db = new Database(databasePath);
  try {
    db.exec(
      "DROP INDEX idx_turns_thread_ordinal; ALTER TABLE turns DROP COLUMN creation_ordinal;"
    );
    db.pragma("journal_mode = DELETE");
  } finally {
    db.close();
  }
  const before = readFileSync(databasePath);
  throws(() => createSqliteBackend({ databasePath }), {
    code: "sqlite_backend_turn_order_incompatible",
  });
  deepStrictEqual(readFileSync(databasePath), before);
});

void test("SQLite rejects ordinal exhaustion atomically and allows a rewrite", async () => {
  const databasePath = createTempDatabasePath();
  const backend = createSqliteBackend({ databasePath });
  const db = new Database(databasePath);
  try {
    const { kernel, root } = await seedThread(backend, () => 1000);
    const parent = await kernel.turn.create(
      "original",
      "thread",
      "main",
      null,
      root
    );
    throws(() => db.exec("UPDATE turns SET creation_ordinal = 0"));
    db.exec("UPDATE turns SET creation_ordinal = 9007199254740991");
    await rejects(
      kernel.turn.create("overflow", "thread", "main", "original", root)
    );
    await kernel.turn.updateHead("original", root);
    strictEqual(await kernel.turn.get("overflow"), null);
    deepStrictEqual(await kernel.turn.get("original"), parent);
    deepStrictEqual(await backend.fsck(), { ok: true });
  } finally {
    db.close();
    await backend.close();
  }
});

void test("the next Turn follows all survivors after reclaiming a middle ordinal", async () => {
  await checkOrderAfterSweep(fresh());
});
