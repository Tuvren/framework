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

import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import path from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

import type { Sql } from "postgres";

import {
  createPostgresClient,
  SCOPE_LOCK_TIMEOUT_MS,
} from "./postgres-backend-persistence.js";
import type { PostgresBackendPersistenceOptions } from "./postgres-backend-persistence.js";
import { persistenceError } from "./postgres-errors.js";

type ScopeEndpoint =
  | string
  | { readonly database: string | null; readonly socket: string };

export interface ScopeOwner {
  readonly key: bigint;
  readonly endpoint: ScopeEndpoint;
  holder: string | undefined;
}

export const scopeOwners = new AsyncLocalStorage<readonly ScopeOwner[]>();

const existingPath = (filename: string): string | undefined => {
  try {
    return realpathSync.native(filename);
  } catch {
    // The client can be constructed before PostgreSQL starts.
    return undefined;
  }
};

const socketEndpoint = (filename: string): string => {
  const socket = existingPath(filename);
  if (socket !== undefined) {
    return socket;
  }
  const directory = existingPath(path.dirname(filename));
  return directory === undefined
    ? filename
    : path.join(directory, path.basename(filename));
};

// Compare only resolved routing fields. A URI and discrete settings can
// describe the same socket, even when their authentication options differ.
export const scopeEndpoint = ({ options }: Sql): ScopeEndpoint => {
  if (options.path !== false) {
    return { database: options.database, socket: options.path };
  }
  const targets = options.host.map((host, index) => ({
    host: host.toLowerCase(),
    port: options.port[index],
  }));
  const [first] = targets;
  const identical = targets.every(
    (target) => target.host === first?.host && target.port === first?.port
  );
  return JSON.stringify([options.database, identical ? [first] : targets]);
};

// Either socket directory may have appeared since the clients were created.
export const sameEndpoint = (
  left: ScopeEndpoint,
  right: ScopeEndpoint
): boolean => {
  if (typeof left === "string" || typeof right === "string") {
    return left === right;
  }
  return (
    left.database === right.database &&
    (left.socket === right.socket ||
      socketEndpoint(left.socket) === socketEndpoint(right.socket))
  );
};

const nestedScope = () =>
  persistenceError(
    "postgres backend cannot queue nested work on the same Scope",
    "postgres_backend_nested_transaction"
  );

// A pooler can supply a cancellation PID unrelated to the PostgreSQL process.
// Identify the server incarnation and backend holding the transaction lock.
export const SERVER_START =
  "extract(epoch from pg_catalog.pg_postmaster_start_time())::text";

export const checkScopeAncestors = async (
  key: bigint,
  endpoint: ScopeEndpoint,
  options: PostgresBackendPersistenceOptions
): Promise<readonly ScopeOwner[]> => {
  const ancestors = (scopeOwners.getStore() ?? []).filter(
    (owner) => owner.holder !== undefined
  );
  const candidates = ancestors.filter((owner) => owner.key === key);
  if (candidates.length === 0) {
    return ancestors;
  }
  if (candidates.some((owner) => sameEndpoint(owner.endpoint, endpoint))) {
    throw nestedScope();
  }

  // Another route may lead to the same database. The attachment's own
  // connection may already be waiting behind the ancestor. Bound even the
  // pooler's queue wait and close the disposable connection on every exit.
  const probe = createPostgresClient(options);
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(
      persistenceError(
        "postgres backend timed out identifying the Scope lock owner. Check pool capacity or retry outside the active transaction.",
        "postgres_backend_operation_failed"
      )
    );
  }, SCOPE_LOCK_TIMEOUT_MS);
  try {
    const rows = await Promise.race([
      deadline.promise,
      probe.unsafe<{ holder: string }[]>(
        `SELECT ${SERVER_START} || '/' || pid::text AS holder FROM pg_catalog.pg_locks
         WHERE locktype = 'advisory' AND granted AND objsubid = 1
           AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
           AND ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
        [key.toString()]
      ),
    ]);
    if (
      rows.some((row) =>
        candidates.some((owner) => owner.holder === row.holder)
      )
    ) {
      throw nestedScope();
    }
    return ancestors;
  } finally {
    clearTimeout(timer);
    await probe.end({ timeout: 0 });
  }
};
