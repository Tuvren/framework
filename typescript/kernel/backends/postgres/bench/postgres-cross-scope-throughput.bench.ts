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

// Cross-scope throughput: does the Postgres backend wrongly serialize
// writers bound to DIFFERENT scopes? Architecturally no — each instance
// binds one Scope (`options.scope`), owns its own pool/queue, and same-
// scope serialization is a transaction-scoped advisory lock keyed by
// (schemaName, scope) only (ADR-0067). N instances on N scopes running
// concurrent writes should scale near-linearly vs the same total write
// count run serially. Same-scope lock contention is covered by
// `backend-postgres.pool-contention.test.ts`; isolation correctness by
// `backend-postgres.scope-isolation.test.ts`.

import { randomUUID } from "node:crypto";
import process from "node:process";

import {
  formatNs,
  percentile,
  readSampleCount,
} from "@tuvren/backend-shared/bench";
import type { TimingStats } from "@tuvren/backend-shared/bench";
import { createStoredObjectRecord } from "@tuvren/backend-testkit";

import { createPostgresBackend, destroyPostgresBackend } from "../src/index.js";
import type { PostgresBackendOptions } from "../src/index.js";

const closeBackend = async (
  backend: ReturnType<typeof createPostgresBackend>
): Promise<void> => {
  await backend.destroy();
};

// Network-bound, real-postgres bench: each repetition allocates fresh scopes
// so per-scope object count never grows across repetitions (a growing scope
// would conflate this bench's cross-scope-parallelism question with the
// already-measured whole-blob write-latency growth curve). Override via
// BENCH_SAMPLE_COUNT; the default is intentionally smaller than the
// per-write latency benches' n=15 because each sample here is itself
// SCOPE_COUNT * WRITES_PER_SCOPE real transact() round trips, not one.
//
// The SAME growth-curve confound also applies WITHIN a repetition, not just
// across repetitions: the postgres write path re-encodes/persists the
// scope's whole committed blob on every transact(), so its cost grows with
// how many objects are already in that scope. A serial baseline that runs
// all 80 writes into ONE scope would therefore have writes 21-80 landing on
// a scope that has already grown past the 0-20 range any single concurrent
// leg ever reaches -- inflating the serial denominator with cost the
// concurrent run never pays and biasing the scaling factor below the 1/4
// ideal as a measurement artifact, not a real speedup. The serial baseline
// below instead runs SCOPE_COUNT sequential, freshly-scoped
// WRITES_PER_SCOPE-write legs (same total 80 writes, same per-scope 0-20
// growth profile as each concurrent leg), so the only variable the
// concurrent/serial ratio can reflect is serialization itself.
const SAMPLE_COUNT = readSampleCount(process.env.BENCH_SAMPLE_COUNT) ?? 5;
const SCOPE_COUNT = 4;
const WRITES_PER_SCOPE = 20;
const DEVENV_DATABASE_NAME = "tuvren_runtime";

interface RepetitionResult {
  concurrentNs: number;
  serialNs: number;
}

const assertScopeIsolation = async (
  backends: ReturnType<typeof createPostgresBackend>[],
  expectedHashesByScope: string[][]
): Promise<void> => {
  /* oxlint-disable no-await-in-loop -- Query each scope and hash serially so isolation failures are deterministic and the benchmark does not add read concurrency. */
  for (const [scopeIndex, backend] of backends.entries()) {
    const ownHashes = expectedHashesByScope[scopeIndex] ?? [];
    const siblingHashes = expectedHashesByScope
      .filter((_unused, otherIndex) => otherIndex !== scopeIndex)
      .flat();

    await backend.transact(async (tx) => {
      for (const hash of ownHashes) {
        if (!(await tx.objects.has(hash))) {
          throw new Error(
            `expected scope ${scopeIndex} to contain its own write ${hash}`
          );
        }
      }
      for (const hash of siblingHashes) {
        if (await tx.objects.has(hash)) {
          throw new Error(
            `expected scope ${scopeIndex} to be isolated from sibling scope write ${hash}`
          );
        }
      }
    });
  }
  /* oxlint-enable no-await-in-loop */
};

const summarize = (samples: readonly number[]): TimingStats => {
  const sorted = samples.toSorted((left, right) => left - right);

  return {
    averageNs:
      samples.reduce((total, sample) => total + sample, 0) / samples.length,
    bestNs: Math.min(...samples),
    medianNs: percentile(sorted, 0.5),
    n: samples.length,
    p95Ns: percentile(sorted, 0.95),
  };
};

const createBenchBackendOptions = (
  schemaName: string,
  scope?: string
): PostgresBackendOptions => {
  const host = process.env.PGHOST;
  const portValue = process.env.PGPORT;
  const username = process.env.PGUSER ?? process.env.USER;

  if (host === undefined || host.length === 0) {
    throw new Error(
      "PGHOST is missing. Load the repo environment with direnv and start PostgreSQL with `bun run services:up` before running this benchmark."
    );
  }

  if (portValue === undefined || portValue.length === 0) {
    throw new Error(
      "PGPORT is missing. Load the repo environment with direnv and start PostgreSQL with `bun run services:up` before running this benchmark."
    );
  }

  if (username === undefined || username.length === 0) {
    throw new Error(
      "PGUSER/USER is missing. This benchmark requires a local database user."
    );
  }

  const port = Math.trunc(Number(portValue));

  if (!Number.isSafeInteger(port) || port <= 0) {
    throw new Error(
      `PGPORT must be a positive integer, received "${portValue}"`
    );
  }

  return {
    database: DEVENV_DATABASE_NAME,
    host,
    port,
    schemaName,
    scope,
    username,
  };
};

const seededObjectBytes = (
  repetition: number,
  scopeIndex: number,
  writeIndex: number
): Uint8Array =>
  new Uint8Array([
    repetition % 251,
    scopeIndex % 251,
    writeIndex % 251,
    Math.floor(writeIndex / 251) % 251,
  ]);

const runRepetition = async (
  schemaName: string,
  repetition: number
): Promise<RepetitionResult> => {
  const concurrentScopeNames = Array.from(
    { length: SCOPE_COUNT },
    (_unused, index) => `cross-scope-concurrent-${repetition}-${index}`
  );
  // Fair serial baseline: SCOPE_COUNT freshly-scoped legs of WRITES_PER_SCOPE
  // writes each, run sequentially -- same total write count and the same
  // per-scope 0-20 growth profile as the concurrent legs, so this baseline
  // isolates serialization instead of also charging the serial run for
  // whole-blob write cost the concurrent run never pays (see the
  // module-level comment above).
  const serialScopeNames = Array.from(
    { length: SCOPE_COUNT },
    (_unused, index) => `cross-scope-serial-${repetition}-${index}`
  );

  const concurrentBackends = concurrentScopeNames.map((scope) =>
    createPostgresBackend(createBenchBackendOptions(schemaName, scope))
  );
  const serialBackends = serialScopeNames.map((scope) =>
    createPostgresBackend(createBenchBackendOptions(schemaName, scope))
  );

  // Pre-initialize every backend (schema/table provisioning, the per-scope
  // snapshot row) OUTSIDE the timed window, the same discipline
  // `backend-postgres.pool-contention.test.ts` uses -- otherwise cold-start
  // schema initialization on the first backend would masquerade as
  // cross-scope contention.
  /* oxlint-disable no-await-in-loop -- Keep benchmark setup, each per-scope write stream, the serial baseline, and teardown ordered so measured work does not overlap accidentally. */
  for (const backend of [...concurrentBackends, ...serialBackends]) {
    await backend.health();
  }

  const expectedHashesByScope: string[][] = concurrentScopeNames.map(() => []);

  const startedConcurrentAt = process.hrtime.bigint();
  await Promise.all(
    concurrentBackends.map(async (backend, scopeIndex) => {
      for (let writeIndex = 0; writeIndex < WRITES_PER_SCOPE; writeIndex += 1) {
        const record = await createStoredObjectRecord(
          seededObjectBytes(repetition, scopeIndex, writeIndex),
          1000 + writeIndex
        );
        expectedHashesByScope[scopeIndex]?.push(record.hash);
        await backend.transact(async (tx) => {
          await tx.objects.put(record);
        });
      }
    })
  );
  const concurrentNs = Number(process.hrtime.bigint() - startedConcurrentAt);

  const startedSerialAt = process.hrtime.bigint();
  for (
    let scopeIndex = 0;
    scopeIndex < serialBackends.length;
    scopeIndex += 1
  ) {
    const backend = serialBackends[scopeIndex];

    if (backend === undefined) {
      throw new Error(`missing serial backend for scope index ${scopeIndex}`);
    }

    for (let writeIndex = 0; writeIndex < WRITES_PER_SCOPE; writeIndex += 1) {
      const record = await createStoredObjectRecord(
        seededObjectBytes(repetition, SCOPE_COUNT + scopeIndex, writeIndex),
        1000 + writeIndex
      );
      await backend.transact(async (tx) => {
        await tx.objects.put(record);
      });
    }
  }
  const serialNs = Number(process.hrtime.bigint() - startedSerialAt);

  // Scope-isolation sanity check for this repetition's concurrent run: each
  // scope must see exactly its own writes and none of its siblings'.
  await assertScopeIsolation(concurrentBackends, expectedHashesByScope);

  for (const backend of [...concurrentBackends, ...serialBackends]) {
    await closeBackend(backend);
  }
  /* oxlint-enable no-await-in-loop */

  return { concurrentNs, serialNs };
};

const main = async (): Promise<void> => {
  process.stdout.write("postgres backend cross-scope throughput benchmark\n");
  process.stdout.write(
    `sample count: ${SAMPLE_COUNT} (BENCH_SAMPLE_COUNT to override), ${SCOPE_COUNT} scopes x ${WRITES_PER_SCOPE} writes per repetition\n`
  );

  const schemaName = `bench_cross_scope_${randomUUID().replaceAll("-", "_")}`;
  const results: RepetitionResult[] = [];

  try {
    /* oxlint-disable no-await-in-loop -- Benchmark repetitions must run serially to keep samples independent and preserve their output order. */
    for (let repetition = 0; repetition < SAMPLE_COUNT; repetition += 1) {
      results.push(await runRepetition(schemaName, repetition));
    }
    /* oxlint-enable no-await-in-loop */
  } finally {
    await destroyPostgresBackend(createBenchBackendOptions(schemaName));
  }

  const concurrentSamples = results.map((result) => result.concurrentNs);
  const serialSamples = results.map((result) => result.serialNs);
  const concurrentStats = summarize(concurrentSamples);
  const serialStats = summarize(serialSamples);
  const scalingFactorBest = concurrentStats.bestNs / serialStats.bestNs;
  const scalingFactorMedian = concurrentStats.medianNs / serialStats.medianNs;

  process.stdout.write(
    `concurrent (${SCOPE_COUNT} scopes in parallel, ${WRITES_PER_SCOPE} writes each): best ${formatNs(
      concurrentStats.bestNs
    )}, median ${formatNs(concurrentStats.medianNs)}, p95 ${formatNs(
      concurrentStats.p95Ns
    )}, avg ${formatNs(concurrentStats.averageNs)}\n`
  );
  process.stdout.write(
    `serial (${SCOPE_COUNT} fresh scopes, ${WRITES_PER_SCOPE} writes each, run sequentially): best ${formatNs(
      serialStats.bestNs
    )}, median ${formatNs(serialStats.medianNs)}, p95 ${formatNs(
      serialStats.p95Ns
    )}, avg ${formatNs(serialStats.averageNs)}\n`
  );
  process.stdout.write(
    `scaling factor (concurrent / serial): best ${scalingFactorBest.toFixed(
      3
    )}, median ${scalingFactorMedian.toFixed(3)} (near 1/${SCOPE_COUNT}=${(
      1 / SCOPE_COUNT
    ).toFixed(
      3
    )} indicates no cross-scope serialization; near 1 would indicate full serialization)\n`
  );

  process.stdout.write(
    `${JSON.stringify(
      {
        benchmark: "postgres-cross-scope-throughput",
        concurrentStats,
        generatedAt: new Date().toISOString(),
        scalingFactorBest,
        scalingFactorMedian,
        scopeCount: SCOPE_COUNT,
        serialStats,
        writesPerScope: WRITES_PER_SCOPE,
      },
      null,
      2
    )}\n`
  );
};

await main();
