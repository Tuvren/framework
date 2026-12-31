import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import {
  captureErrorCode,
  observeSqlTransaction,
  checkClockHandle,
} from "../../shared/test/sql-transaction-guard.ts";
import { createPostgresBackend } from "../src/index.ts";
import { createPostgresClient } from "../src/lib/postgres-backend-persistence.ts";
import {
  checkScopeAncestors,
  sameEndpoint,
  scopeEndpoint,
  scopeOwners,
} from "../src/lib/postgres-scope-owner.ts";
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
    await checkClockHandle(backend, "postgres");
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

test("equivalent endpoints reject nested closure before a pool can serve another query", async () => {
  const options = createPostgresTestBackendOptions();
  const host = String(options.host);
  const owner = createPostgresBackend(options);
  const directory = mkdtempSync(path.join(tmpdir(), "pg-"));
  try {
    const hosts = [];
    const late = path.join(directory, "late");
    if (host.includes("/")) {
      const link = path.join(directory, "s");
      symlinkSync(path.resolve(host), link);
      hosts.push(`${host}/.`, `${host}/`, link, path.join(late, "s"));
    } else {
      hosts.push(`${host},${host}`);
    }
    const aliases = [
      createPostgresBackend({
        connectionString: `postgres:///${options.database}?host=${encodeURIComponent(host)}&port=${options.port}`,
        schemaName: options.schemaName,
      }),
      ...hosts.map((alias) =>
        createPostgresBackend({ ...options, host: alias })
      ),
    ];
    try {
      if (host.includes("/")) {
        mkdirSync(late);
        symlinkSync(path.resolve(host), path.join(late, "s"));
      }
      const result = await owner.transact(async () => {
        const attempts = Promise.all(
          aliases.map(
            async (alias) =>
              await captureErrorCode(
                async () => await alias.beginScopeClosure?.()
              )
          )
        );
        return {
          attempts,
          immediate: await Promise.race([attempts, setImmediate(null)]),
        };
      });
      await result.attempts;
      expect(result.immediate).toEqual(
        aliases.map(() => "postgres_backend_nested_transaction")
      );
      expect(await owner.getScopeState?.()).toBe("open");
      expect(await aliases.at(1)?.beginScopeClosure?.()).toBe("closing");
      expect(await owner.getScopeState?.()).toBe("closing");
    } finally {
      await Promise.all(
        aliases.map(async (alias) => {
          await alias.close();
        })
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await owner.close();
  }
});

test("an unmatched route key triggers a live PostgreSQL lock holder check", async () => {
  const options = createPostgresTestBackendOptions();
  const owner = createPostgresBackend(options);
  try {
    await owner.transact(async () => {
      const active = scopeOwners.getStore()?.at(-1);
      if (active === undefined) {
        throw new Error("expected a live Scope owner");
      }
      expect(
        await captureErrorCode(
          async () =>
            await checkScopeAncestors(active.key, "another route", options)
        )
      ).toBe("postgres_backend_nested_transaction");
    });
  } finally {
    await owner.close();
  }
});

test("only redundant TCP targets collapse and database names remain distinct", async () => {
  const clients = [
    { host: "localhost", port: 5432 },
    { host: "LOCALHOST,localhost", port: 5432 },
    { host: "localhost:5432,localhost:5433" },
    { host: "localhost", port: 5432, database: "second" },
    { host: "localhost,example.invalid", port: 5432 },
  ].map((route) => createPostgresClient({ database: "first", ...route }));
  try {
    const [single, repeated, ...others] = clients.map(scopeEndpoint);
    expect(repeated).toBe(single);
    expect(others).not.toContain(single);
  } finally {
    await Promise.all(
      clients.map(async (client) => {
        await client.end();
      })
    );
  }
});

test("an offline socket keeps its directory identity before the server starts", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pg-"));
  const link = path.join(directory, "alias");
  try {
    const clients = [directory, link, path.join(directory, "missing")].map(
      (host) => createPostgresClient({ host })
    );
    try {
      const [direct, alias, missing] = clients.map(scopeEndpoint);
      if (
        direct === undefined ||
        alias === undefined ||
        missing === undefined
      ) {
        throw new Error("expected three socket endpoints");
      }
      symlinkSync(directory, link);
      expect(sameEndpoint(direct, missing)).toBe(false);
      // No server is listening here. A probe through either route would fail.
      const owner = { key: 1n, endpoint: alias, holder: "active" };
      const code = await scopeOwners.run(
        [owner],
        async () =>
          await captureErrorCode(
            async () =>
              await checkScopeAncestors(owner.key, direct, { host: directory })
          )
      );
      expect(code).toBe("postgres_backend_nested_transaction");
    } finally {
      await Promise.all(
        clients.map(async (client) => {
          await client.end();
        })
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
