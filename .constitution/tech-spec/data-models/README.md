# Data Models

> **Authority note:** This file is the companion index for the sidecars in this directory, migrated from `TechSpec.md §3`. It states purpose, invariants, and migration notes. It is not a schema artifact. Each sidecar's `artifact_path` points at the boundary-owned shape (the kernel CDDL profile, the official SQLite and PostgreSQL migration directories, and the JSON Schema or semantic-convention files under `spec/`). Where no language-neutral schema exists, the sidecar points at the TypeScript module that defines the shape: transcript records in `typescript/host/repl/src/lib/repl-transcript.ts`, and durable-read cursor payloads in `typescript/runtime/src/lib/durable-reads.ts`. Per ADR-0023/ADR-0024/ADR-0025 and the authority-packet `forbiddenAuthoritySources`, the constitution is never the cross-implementation schema oracle.

## 3. State & Data Modeling

### 3.1 Canonical Kernel Record Profile

- **Purpose:** Define the durable data profile that all kernel implementations and backends must preserve.
- **Storage Shape:** Structured kernel records are deterministic CBOR maps with string keys. Opaque objects remain raw bytes plus media type metadata.
- **Constraints / Invariants:**
  - Hashes are lowercase hex-encoded SHA-256 digests.
  - Core kernel records do not use floating-point values.
  - Persisted timestamps are signed Unix epoch milliseconds.
  - Core kernel records do not use CBOR indefinite lengths.
  - Core kernel records do not use CBOR tags in v0.1.
  - TypeScript implementations must reject `NaN`, `Infinity`, non-safe integers, and non-canonical record shapes before persistence.
- **Indexes / Access Paths:** Hash-addressable records for all immutable entities; lineage walks by `previousTurnNodeHash`; run-scoped staging by `(runId, taskId)`.
- The [record grammar](../../../spec/kernel/cddl/kernel-records.cddl) pairs each stored Turn with a backend-owned `stored-turn-order` record. Its immutable `creationOrdinal` is a positive safe integer unique within the Scope and Thread. Allocate above every retained ordinal on first insertion in the same transaction. Abort discards draft positions and exhaustion rejects atomically. An explicit ordered journal may encode the position.
- The [packet](../../../spec/kernel/authority-packet.json) applies this order to admission, recovery, integrity checks and reclamation. Clocks, identifiers and collection traversal cannot establish it. This pre-1.0 storage break leaves the public Turn, repository input and transport unchanged.

#### Primitive Aliases

- `HashString`
  - lowercase hex string of a 32-byte SHA-256 digest
- `EpochMs`
  - signed integer Unix epoch milliseconds
- `KernelRecord`
  - deterministic-CBOR-encodable value using the restricted profile above

### 3.2 Canonical Entity Shapes

- **Purpose:** Define the exact logical records the TypeScript implementation persists and hashes.
- **Storage Shape:** Immutable records encoded with deterministic CBOR unless the item is an opaque Object blob.
- **Constraints / Invariants:**
  - `StoredObject.bytes` are hashed as raw bytes.
  - Every other record below is hashed from deterministic CBOR bytes.
  - `schemaId`, `threadId`, `branchId`, `turnId`, `runId`, and `taskId` are opaque framework/kernel identifiers and are never derived from storage vendor internals.
  - `StoredTurnTree.manifestCbor` is the immutable cached full-manifest representation of the logical TurnTree. `StoredTurnTreePath` rows are the backend-side indexed path realization used for efficient `resolve`, `diff`, and ordered-path chunking. Both must always describe the same logical TurnTree.
- **Indexes / Access Paths:** As listed per entity below.
- **Migration Notes:** Field additions require explicit compatibility handling; field removals or semantic changes are semver-major.

#### Canonical Entity Definitions

- `StoredObject`
  - `hash: HashString`
  - `mediaType: string`
  - `bytes: Uint8Array`
  - `byteLength: number`
  - `createdAtMs: EpochMs`
- `StoredSchema`
  - `schemaId: string`
  - `schemaCbor: Uint8Array`
  - `createdAtMs: EpochMs`
- `StoredTurnTree`
  - `hash: HashString`
  - `schemaId: string`
  - `manifestCbor: Uint8Array`
  - `createdAtMs: EpochMs`
  - identity note: `hash` is derived from the logical tree identity tuple `{ schemaId, manifest }`, so identical manifests under different schemas never alias
- `StoredTurnTreePath`
  - `turnTreeHash: HashString`
  - `path: string`
  - `collectionKind: "single" | "ordered"`
  - `singleHash?: HashString | null`
  - `orderedEncoding?: "flat" | "chunked"`
  - `orderedCount?: number`
  - `orderedInlineCbor?: Uint8Array`
  - `orderedChunkListCbor?: Uint8Array`
- `StoredOrderedPathChunk`
  - `chunkHash: HashString`
  - `itemCount: number`
  - `itemsCbor: Uint8Array`
  - `createdAtMs: EpochMs`
  - identity note: `chunkHash` is derived from the deterministic-CBOR logical chunk item list represented by `itemsCbor`; `itemCount` and `createdAtMs` are not identity inputs
- `StoredTurnNode`
  - `hash: HashString`
  - `previousTurnNodeHash: HashString | null`
  - `turnTreeHash: HashString`
  - `consumedStagedResultsCbor: Uint8Array`
  - `schemaId: string`
  - `eventHash: HashString | null`
  - `createdAtMs: EpochMs`
  - identity note: `hash` is derived from the logical TurnNode fields excluding `hash` itself; stored metadata such as `createdAtMs` is not part of the logical TurnNode identity
- `StoredObserveAnnotation`
  - `annotationHash: HashString`
  - `runId: string`
  - `turnNodeHash: HashString | null`
  - `annotationCbor: Uint8Array`
  - `createdAtMs: EpochMs`
  - identity note: Observe annotations are persisted by the kernel at `run.completeStep` as durable annotation records, but they are not TurnNode identity inputs and do not change the frozen TurnNode hash contract.
- `StoredThread`
  - `threadId: string`
  - `schemaId: string`
  - `rootTurnNodeHash: HashString`
  - `createdAtMs: EpochMs`
- `StoredBranch`
  - `branchId: string`
  - `threadId: string`
  - `headTurnNodeHash: HashString`
  - `archivedFromBranchId?: string`
  - `createdAtMs: EpochMs`
  - `updatedAtMs: EpochMs`
- `StoredTurn`
  - `turnId: string`
  - `threadId: string`
  - `branchId: string`
  - `parentTurnId: string | null`
  - `startTurnNodeHash: HashString`
  - `headTurnNodeHash: HashString`
  - `createdAtMs: EpochMs`
  - `updatedAtMs: EpochMs`
- `StoredRun`
  - `runId: string`
  - `turnId: string`
  - `branchId: string`
  - `schemaId: string`
  - `startTurnNodeHash: HashString`
  - `status: "running" | "paused" | "completed" | "failed"`
  - `currentStepIndex: number`
  - `stepSequenceCbor: Uint8Array`
  - `createdTurnNodesCbor: Uint8Array`
  - `pendingSignalsCbor?: Uint8Array`
  - `createdAtMs: EpochMs`
  - `updatedAtMs: EpochMs`
  - liveness note: the base 28-operation surface does not by itself claim stale-`running` recovery from process death. Epic AB closed the optional `kernel.run-liveness` extension below as contract-first work, so storage fields, protocol helpers, framework recovery behavior, and conformance now move together only for implementations that advertise that extension.
- `StoredStagedResult`
  - `runId: string`
  - `taskId: string`
  - `objectHash: HashString`
  - `objectType: string`
  - `status: "completed" | "failed" | "interrupted"`
  - `interruptPayloadCbor?: Uint8Array`
  - `createdAtMs: EpochMs`

#### Run Liveness Extension Gate

- **Purpose:** Define the required implementation delta before Tuvren can claim durable recovery of stale `running` Runs.
- **Storage Shape:** Leased Run ownership extends `StoredRun` with backend-neutral fields equivalent to `executionOwnerId`, `leaseExpiresAtMs`, `fencingToken`, and `preemptionReason`. These fields are nullable/absent for non-leased base Runs and mandatory for any implementation claiming `kernel.run-liveness` capability.
- **Constraints / Invariants:**
  - Lease renewal is compare-and-swap by current owner and fencing token.
  - Lease renewal is valid only for `running` Runs.
  - `paused` Runs are approval-owned and are not lease-expiry candidates.
  - Stale-running preemption atomically verifies expiry, preserves verifiable staged work through reactive checkpointing, marks the superseded Run `failed`, and returns recovery state for a replacement Run.
  - Replacement execution creates a new Run; stale Runs are never reopened.
- **Indexes / Access Paths:** Backends implementing the extension must provide active stale-run discovery by status and lease expiry, plus owner/token lookup for renewal.
- **Migration Notes:** This extension is not a SQLite-only change and is not retroactively part of the frozen 28-operation base. Kernel protocol extension types, framework recovery behavior, runtime configuration, backend repositories, validators, conformance tests, and physical schemas must move together.

```mermaid
erDiagram
  STORED_OBJECT ||--o{ STORED_STAGED_RESULT : referenced_by
  STORED_OBJECT ||--o{ STORED_TURN_NODE : event_hash
  STORED_RUN ||--o{ STORED_OBSERVE_ANNOTATION : records
  STORED_SCHEMA ||--o{ STORED_TURN_TREE : constrains
  STORED_TURN_TREE ||--o{ STORED_TURN_TREE_PATH : contains
  STORED_ORDERED_PATH_CHUNK ||--o{ STORED_TURN_TREE_PATH : referenced_by
  STORED_TURN_TREE ||--o{ STORED_TURN_NODE : captured_by
  STORED_THREAD ||--o{ STORED_BRANCH : contains
  STORED_THREAD ||--o{ STORED_TURN : owns
  STORED_BRANCH ||--o{ STORED_TURN : hosts
  STORED_TURN ||--o{ STORED_RUN : served_by
  STORED_RUN ||--o{ STORED_STAGED_RESULT : stages
```

### 3.3 TurnTree Physical Realization

- **Purpose:** Concretize how the first implementation realizes path-granular TurnTrees without changing the frozen protocol.
- **Storage Shape:** Path-granular manifests plus internal ordered-path chunk storage where needed.
- **Constraints / Invariants:**
  - The protocol-facing meaning of an ordered path is always `Hash[]`.
  - The protocol-facing meaning of a single path is always `Hash | null`.
  - Ordered paths begin as flat inline sequences.
  - Ordered paths may promote to chunked storage after crossing an implementation-defined threshold.
  - Promotion is invisible to callers of `tree.resolve()` and `tree.manifest()`.
  - Chunk storage is append-optimized, fixed-size, and uses whole-chunk structural sharing.
  - Threshold and chunk-size numeric values are implementation constants, not protocol constants.
- **Indexes / Access Paths:**
  - by `(turnTreeHash, path)` for path lookup
  - by `chunkHash` for chunk reuse
  - by `turnTreeHash` for manifest reconstruction
- **Migration Notes:** Physical chunk policy may evolve without changing the protocol so long as `tree.create`, `tree.incorporate`, `tree.resolve`, `tree.diff`, and `tree.manifest` preserve the same behavior.

### 3.4 Backend Adapter Model

- **Purpose:** Define what it means for a backend package to be an official Tuvren backend.
- **Storage Shape:** Each backend package is a concrete implementation of the kernel storage contract. Physical schema is backend-specific.
- **Constraints / Invariants:**
  - Official backends implement the required contract and the optional operations they advertise. The [Scope removal profile](../../../spec/conformance/kernel/profiles.json) requires inspection, closure, retirement and content removal on the bound Scope.
  - Serialize lifecycle changes with application writes across attachments. Once closure commits, reject even idempotent writes with `scope_write_closed`. Preserve reads, supported reclamation and lifecycle maintenance. Retirement preserves content. Calling `purgeScope()` directly retires the Scope from any state.
  - No official backend may weaken the kernel’s required atomicity, lineage, or recovery guarantees.
  - Backends may optimize internally, but optimization must not change semantics.
- The [kernel packet](../../../spec/kernel/authority-packet.json) selects the shared conformance plans. Native tests supplement their observations.
- **Product note:** `@tuvren/backend-memory` is intentionally non-persistent and must not be described as satisfying the durable-runtime guarantees of the PRD or kernel spec.
- **Indexes / Access Paths:** Backend-specific, but all must satisfy the canonical access patterns named in §§3.1-3.3.
- **Migration Notes:** Each backend package owns its own migration mechanism and version history.

### 3.5 Official Persistent Backend Schemas

Both SQL backends use a fresh Turn format. Opening an older relational `turns` table without `creation_ordinal` fails without modifying history, with `sqlite_backend_turn_order_incompatible` or `postgres_backend_turn_order_incompatible`. Neither backend guesses an order. In both stores an absent lifecycle row means open. `purgeScope()` atomically records retirement outside the 13 content and support tables and clears their scoped data. Retirement survives reopen and prevents reuse.

#### SQLite Backend Schema

- **Purpose:** Specify the first official persistent backend package concretely enough to implement without guesswork.
- **Storage Shape:** Embedded in-process SQLite database using WAL mode and `BEGIN IMMEDIATE` transactions for kernel writes.
- **Constraints / Invariants:**
  - Foreign keys enabled.
  - WAL mode enabled.
  - Kernel write transactions use `BEGIN IMMEDIATE` and commit atomically.
  - Normal kernel write transactions validate touched records, referenced records, active Branch/Run constraints, and required lineage proofs without reloading and validating the full database.
  - Full persisted-state validation belongs to an explicit maintenance path
    (each backend's `fsck()`), not the hot read path. `health()` is a
    lightweight liveness/coherence probe (connectivity plus schema/migration
    checks) with no whole-state load or validation, per issue #108/ADR-0066;
    the full load-and-validate pass it used to run on every call is one
    `fsck()` call away.
  - SQLite may maintain backend-local validation indexes such as TurnNode lineage root/depth metadata; those indexes do not change canonical kernel record shapes.
  - The first SQLite backend implementation uses `better-sqlite3@12.8.0`.
  - Because of that binding choice, the first SQLite backend implementation targets Node.js runtimes with local filesystem access and native addon support.
  - SQLite backend is not an edge/serverless target in v0.1.
  - SQLite is the first official persistent backend, not the canonical physical model for all future backends.
- **Indexes / Access Paths:** Defined in the SQLite migration ledger below.
- **Migration Notes:** Forward-only SQL migrations owned by `@tuvren/backend-sqlite`.

##### SQLite Tables

The forward-only migration ledger in [typescript/kernel/backends/sqlite/migrations/](../../../typescript/kernel/backends/sqlite/migrations/) defines the SQLite tables, columns, keys, and indexes. Read the migrations in order for the current schema.

[0001_initial_schema.sql](../../../typescript/kernel/backends/sqlite/migrations/0001_initial_schema.sql) enforces uniqueness of `(thread_id, creation_ordinal)` within the scoped file. [0007_scope_lifecycle.sql](../../../typescript/kernel/backends/sqlite/migrations/0007_scope_lifecycle.sql) adds a singleton `scope_lifecycle` row for closure or retirement. The [SQLite backend](../../../typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts) serializes transitions and writes through the scoped file queue and `BEGIN IMMEDIATE`.

#### PostgreSQL Backend Schema

- **Purpose:** Specify the service-backed PostgreSQL backend concretely enough to implement, verify, and operate without weakening the shared kernel contract.
- **Storage Shape:** PostgreSQL schema-local storage using Postgres.js, a host-chosen `schemaName` shared by every backend instance constructed against that schema, a forward-only migration ledger, and a relational row-per-record family schema (ADR-0067 / issue #110). Multiple backend instances bound to different Scopes routinely share one schema; the host-supplied Scope is bound at construction (ADR-0048) and realized as row-level isolation (ADR-0049), not schema-per-instance: every family table includes `scope` in its primary key and foreign keys so backends sharing one schema never observe each other's rows. Leaf record values remain deterministic-CBOR-encoded per row (ADR-0008/ADR-0010/ADR-0011); there is no live whole-Scope `snapshot_cbor` cell after the open-time blob→relational migrator has run.
- **Constraints / Invariants:**
  - Development and CI standardize on `devenv`-managed `services.postgres`; the backend itself accepts normal PostgreSQL connection settings such as `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, and `PGDATABASE`.
  - The [PostgreSQL backend](../../../typescript/kernel/backends/postgres/src/lib/postgres-backend.ts) serializes lifecycle transitions with application writes across attachments using the transaction-scoped `pg_advisory_xact_lock` keyed by schema and Scope.
  - The PostgreSQL backend implementation issues targeted per-record SQL against only the touched family tables and re-validates the write set against the shared kernel-visible invariants before `COMMIT` (ADR-0067 decision 3); there is no in-memory whole-state clone per transaction, no whole-Scope re-encode, and no atomic snapshot-row rewrite.
  - Scope isolation is row-level: `scope` is part of the primary key and every foreign key on every family table, so two backends sharing a schema but bound to different Scopes never observe each other's rows, with no cross-scope dedup. There is no snapshot row to provision, so a first-seen Scope needs no initialization step at all — its rows simply do not exist until the first write creates them. The kernel syscall surface carries no scope argument; the discriminator is supplied at construction only.
  - Nested backend transactions are forbidden.
  - Backend-owned PostgreSQL schema names are validated and may be disposable per proving-host or conformance run.
  - When a host omits `schemaName`, the backend defaults to the backend-owned name `"tuvren_kernel"`, never `"public"` — the generic, unprefixed family table names above would otherwise risk colliding with or colonizing an adopter's default schema, and `destroyPostgresBackend`'s `CASCADE` drop would risk taking the adopter's own tables with it.
  - PostgreSQL keeps its storage and locking choices behind the shared backend interface.
  - PostgreSQL is an official persistent backend, not the canonical physical model for all future service-backed backends.
- **Indexes / Access Paths:**
  - `backend_postgres_migrations(name)` primary key for forward-only backend migration tracking
  - Family tables (`objects`, `schemas`, `turn_trees`, `turn_tree_paths`, `ordered_path_chunks`, `turn_nodes`, `threads`, `branches`, `turns`, `runs`, `staged_results`, `observe_annotations`, `turn_node_lineage_roots`) each keyed by `(scope, …)` with deferred foreign keys
- `@tuvren/backend-postgres` owns the forward-only ledger. [0001_relational_schema.sql](../../../typescript/kernel/backends/postgres/migrations/0001_relational_schema.sql) creates the family schema with a unique index on `(scope, thread_id, creation_ordinal)`. [0002_scope_lifecycle.sql](../../../typescript/kernel/backends/postgres/migrations/0002_scope_lifecycle.sql) adds `scope_lifecycle` keyed by Scope. Downgrade is unsupported.

##### PostgreSQL Tables

The [schema roster](../../../typescript/kernel/backends/postgres/src/lib/postgres-schema.ts) separates the 13 tables in `RELATIONAL_CONTENT_TABLES` from the additional `scope_lifecycle` table in `RELATIONAL_REQUIRED_TABLES`. The [roster test](../../../typescript/kernel/backends/postgres/test/backend-postgres.schema-roster-agreement.test.ts) compares required tables against both migrations. `purgeScope()` deletes only the bound Scope’s content and support rows.

- **Family + support tables (13):** `objects`, `schemas`, `turn_trees`, `turn_tree_paths`, `ordered_path_chunks`, `turn_nodes`, `threads`, `branches`, `turns`, `runs`, `staged_results`, `observe_annotations`, `turn_node_lineage_roots` (the last is a backend-local validation index, not a canonical kernel record, mirroring the SQLite table of the same name). Each mirrors its SQLite family shape (§ SQLite Tables above) with four systematic differences from that shape:
  - Every table carries a leading `scope TEXT COLLATE "C" NOT NULL` column that is part of its primary key and part of every foreign key (ADR-0048/ADR-0049 row-level isolation in a shared schema).
  - Every TEXT column uses `COLLATE "C"` for byte-wise ordering and range comparisons consistent with SQLite’s BINARY collation. This matters for SQL keyset pagination by `created_at_ms, thread_id` in `thread.list` and for index usability across deployments. Turn lists use numeric `creation_ordinal`. Other repositories may sort in JavaScript, including `turnTreePaths.listByTurnTree` with `localeCompare`.
  - Every foreign key is declared `DEFERRABLE INITIALLY DEFERRED` (the Postgres equivalent of SQLite's `defer_foreign_keys` pragma), letting batched writes and reclamation deletes run in any table order within one transaction and be checked only at `COMMIT`.
  - The greenfield Postgres `runs` table omits `last_step_annotations_cbor`, a column SQLite's `runs` table still carries from its migration history (`typescript/kernel/backends/sqlite/migrations/0003_pending_signals_and_annotations.sql`) but never writes to on any live path; the relational Postgres schema simply never introduced that residue column.
- A fresh `backend_postgres_migrations` ledger records `0001_relational_schema.sql` and `0002_scope_lifecycle.sql`. A migrated database retains its legacy entries `0001_initial_schema.sql` and `0002_scope_partition.sql`. The constants `LEGACY_BLOB_INITIAL_MIGRATION_NAME` and `LEGACY_BLOB_SCOPE_PARTITION_MIGRATION_NAME` identify those entries for health checks.
- For pre-#110 stores, [schema initialization](../../../typescript/kernel/backends/postgres/src/lib/postgres-schema-init.ts) detects `backend_postgres_snapshots` by table existence independently of the ledger. The [blob migration](../../../typescript/kernel/backends/postgres/src/lib/postgres-blob-migration.ts) may import only snapshots [without Turns](../../../typescript/kernel/backends/postgres/src/lib/postgres-state-persist.ts). It decodes each `snapshot_cbor` into that Scope’s rows, preserves leaf hashes and drops the snapshot table in the same advisory-locked transaction. A snapshot containing Turns triggers `postgres_backend_turn_order_incompatible` and rolls back the import. Fresh stores never create that table.

### 3.6 Boundary-Owned Contract, Conformance, and Compatibility Assets

- **Purpose:** Define the machine-readable assets that preserve one semantic system across TypeScript and future implementation lines.
- **Storage Shape:** Boundary-owned authored sources under `spec/<port>/` (TypeSpec, CDDL, proto), `spec/conformance/<port>/`, and `spec/conformance/interop/`; reviewed generated artifacts under `spec/<port>/artifacts/`; generated compatibility output under `reports/compatibility/`; and observability conventions under `spec/telemetry/`.
- **Constraints / Invariants:**
  - Authored sources are primary. This includes `.tsp`, `.cddl`, `.proto`, JSON conformance fixtures, and conformance fixture schemas.
  - Framework- and provider-facing shape contracts may promote TypeSpec to the authored source and emit JSON Schema 2020-12 plus OpenAPI artifacts under the owning contract package.
  - Kernel record grammar is authored under boundary-owned CDDL and does not replace the human semantic authority of `docs/KrakenKernelSpecification.md`.
  - Boundary-owned conformance suites contain language-neutral schemas, fixtures, and scenarios with stable identity and explicit versioning.
  - Boundary-owned conformance assets are the behavioral source of truth for implementation parity. TypeScript runners consume them as one peer implementation path and do not retain special semantic authority after the split.
  - Mature conformance suites must identify named semantic checks, not only fixture files or smoke commands. A compatibility `pass` must be traceable to the exact check set that ran.
  - Promoted conformance checks are decided only by runner-observed domains (`result`, `events`, `state`) and decisive assertions over those domains, schema validity, error-envelope shape, event ordering, terminality, or explicit absence of events. Adapter `evidence` is diagnostic/provenance only and cannot be the sole proof of promoted check success.
  - Compatibility status is authoritative only as `pass`, `fail`, `unsupported`, or `not_applicable`; `pass` requires `applicableChecks > 0`, `failedChecks === 0`, and `passedChecks === applicableChecks`. `status: "pass"` with `applicableChecks === 0` is invalid.
  - Implementation-local tests may continue to exist for package internals, regressions, and convenience harnessing, but normative semantics that future implementations must share must be promoted into boundary-owned suites or explicitly marked implementation-specific.
  - A semantic coverage matrix must map the human specifications and high-value TypeScript implementation tests to boundary-owned suites, implementation runners, compatibility evidence, and documented gaps before any new implementation line is activated.
  - A docs-to-authority coverage matrix must classify every normative claim in `docs/KrakenFrameworkSpecification.md` and `docs/KrakenKernelSpecification.md` before any new framework implementation line is activated.
  - Freeze-gate reporting must name which claims are authority-backed and shared-conformance-covered, which remain implementation-local or implementation-defined, which are explicitly deferred, and which stale claims require docs cleanup before a future implementation line is authorized.
  - Checked-in generated language bindings, if they exist, must live under the consuming implementation tree rather than a shared root generated directory.
  - `reports/compatibility/compatibility-matrix.json` is generated from actual suite and interop results, is never hand-authored as a semantic claim, and should be suitable for near-public readiness scrutiny once the measured evidence exists.
  - `spec/telemetry/semconv/tuvren-runtime.yaml` is the authored observability source for current and future implementation lines; reviewed summaries and generated language helpers are downstream outputs of that source.
- **Indexes / Access Paths:**
  - by boundary ownership: `spec/<port>/` (language-neutral authority), `spec/conformance/<port>/...`, `spec/interop/...` or `spec/conformance/interop/<channel>/...`
  - by repo-global generated outputs: `reports/compatibility/...`
  - by repo-global observability conventions: `spec/telemetry/semconv/...` and `typescript/telemetry/...`
- **Migration Notes:** Existing TypeScript testkit packages remain implementation-local helper/facade packages under `typescript/<area>/testkit/` (there is also a shared top-level `typescript/testkit/` for the framework-wide testkit). Promoted compatibility evidence now flows through the shared semantic runner and implementation adapter hosts, not implementation-specific semantic runners. Epics AD through AG are archived historical context only; the live readiness baseline is the current staged-gate model plus fresh build-sequence evidence. Historical closure inventories may inform future maintenance, but current readiness claims must be generated from live checks or removed.
- **Authority packet membership (Epic Y):** Per ADR-0026, every cross-implementation semantic surface owns exactly one Authority Packet manifest at the surface's `spec/<port>/authority-packet.json`. The manifest names which boundary-owned contract sources, conformance plans, transport projections, and binding projections together carry that surface and which sources are forbidden authority for it. A cross-implementation semantic claim that is not declared in such a manifest is not authoritative. Epic Y has completed: every cross-implementation semantic surface now owns an authority packet, including the surfaces formerly tracked as `runtime-api`, `event-stream`, and callable seams (absorbed into `@tuvren/core`'s authority packet at `spec/core/authority-packet.json`) and the runner surface formerly named `driver-api` (now `@tuvren/core/runner`, also carried by `spec/core/authority-packet.json`). The `core-types` re-export shim completed its deprecation window and was removed (KRT-BM006); its surface is fully carried by `@tuvren/core` under the same packet.

### 3.7 BackendCapability Descriptor

- **Purpose:** Per ADR-0034, each `RuntimeBackend` advertises which optional kernel-level structural enumerations it supports efficiently so the kernel can reject unsupported syscalls with a typed error rather than degrading silently.
- **Storage Shape:** Static descriptor returned synchronously by `backend.capabilities()`. Not persisted; recomputed on backend construction. Carried into the kernel by `createRuntimeKernel({ backend })` and consulted on the dispatch path of capability-gated syscalls.
- **Constraints / Invariants:**
  - The descriptor must be honest. A backend that advertises `thread.enumeration: true` must implement `ThreadRepository.list(options?)` with consistent ordering, durable cursor stability under concurrent inserts, and read-after-write consistency for newly-created threads.
  - A backend that advertises `thread.enumeration: false` does not implement `ThreadRepository.list`; the kernel never invokes it on that backend.
  - Adding a new capability bit is semver-minor for the backend contract. Removing or repurposing a capability bit is semver-major.
  - Conformance plans evaluate capability-gated checks per-backend: a backend that does not advertise a capability is `not_applicable` for that check set, not `unsupported` (per ADR-0031's truthful-states rule, where `not_applicable` means the check set does not target the backend's advertised capability surface).
- **Indexes / Access Paths:** Direct accessor on `RuntimeBackend.capabilities()`; surfaced in `health()` output for diagnostics.
- **Migration Notes:** Existing backends (`memory`, `sqlite`, `postgres`) all advertise `thread.enumeration: true` in their initial implementation of this descriptor; the capability machinery exists to keep the kernel contract honest for future object-store-style backends.

```ts
export interface BackendCapability {
  /**
   * Backend supports efficient enumeration of threads via
   * ThreadRepository.list(options?). Required for hosts that consume
   * TuvrenRuntime.listThreads.
   */
  readonly "thread.enumeration": boolean;

  /**
   * Reserved for future capability bits. Backends may safely return
   * any boolean for unknown keys; the kernel ignores them.
   */
  readonly [extraCapability: string]: boolean | undefined;
}

export interface RuntimeBackend {
  transact<T>(work: (tx: RuntimeBackendTx) => Promise<T>): Promise<T>;
  health(): Promise<{ ok: true } | { ok: false; reason: string }>;
  capabilities(): BackendCapability;
}
```

### 3.8 Durable-Read Cursor Shapes

[ADR-0086](../adrs/ADR-0086-sdk-access-and-provider-continuity.md) requires the host to preserve the actual kernel continuation. A remote continuation can carry information absent from the last row. The v1 sketches below cannot reconstruct a discarded token. For the pre-1.0 correction, reject a remote token that cannot be faithfully resumed. A malformed token must never silently restart the listing. Bind the original filter and preserve compatible local continuations. List Threads by ascending creation timestamp, comparing ties by the exact UTF-8 bytes of each identifier. Use the same strict order to seek. Reject a cursor if its previous order cannot be preserved, so the caller chooses whether to restart.

Turn history needs an SDK-issued continuation with the iterator. Validate the Thread, Branch and current reachability of the anchor before walking its predecessor. Continue across reopen and head advance, and reject a rewind that invalidates the anchor. This is separate from thread pagination and from the stream replay cursor in §3.15.

- **Purpose:** Per ADR-0036, the `TuvrenRuntime` durable-read surface uses cursor-based pagination. Cursors are opaque to host developers, but their internal shape must be specified for runtime implementers and for conformance.
- **Storage Shape:** Cursors are URL-safe base64-encoded JSON strings carrying a stable structure per cursor kind. Hosts treat them as opaque tokens and pass them back unchanged. The runtime decodes, validates, and uses the structured payload to resume enumeration.
- **Constraints / Invariants:**
  - Cursors are stable across process restarts when the underlying durable state has not changed.
  - Cursors do not embed authentication or tenancy data; tenancy is implicit in the runtime instance the host is operating.
  - Respect the stability policy of the owning interface. Intentional format breaks require versioning and explicit rejection of incompatible cursors. No migration of unused pre-1.0 histories is required.
  - Decoding a malformed or unrecognized cursor produces `TuvrenValidationError` with code `invalid_durable_read_cursor`.
  - Cursors must not embed sensitive state; their decoded contents must be safe to log.
- **Cursor Shapes:**

```ts
// ListThreadsCursor: collection enumeration over threads
interface ListThreadsCursorPayload {
  v: 1;
  kind: "list-threads";
  // Last threadId returned, plus its creation timestamp. Backends
  // sort by (createdAtMs, threadId) ascending; the cursor resumes
  // strictly after the named thread.
  lastThreadId: string;
  lastCreatedAtMs: EpochMs;
  // Echoed filter so the runtime can detect a host paging with
  // mismatched filters between calls (TuvrenValidationError code
  // "durable_read_cursor_filter_mismatch").
  filter?: { schemaId?: string };
}

// TurnHistoryCursor: lineage walk over a branch's turn history
interface TurnHistoryCursorPayload {
  v: 1;
  kind: "turn-history";
  branchId: string;
  // The hash of the TurnNode whose previousTurnNodeHash defines the
  // next yield. Newest-first iteration; the cursor resumes strictly
  // before (older than) the named TurnNode.
  lastTurnNodeHash: HashString;
}

// BranchMessagesCursor: collection enumeration over a branch's
// durable conversational messages
interface BranchMessagesCursorPayload {
  v: 1;
  kind: "branch-messages";
  branchId: string;
  // Ordinal position in the messages path (TurnTree-resolved order
  // for the branch's current head at the time the cursor was issued).
  // The runtime detects head movement between paged calls and
  // re-resolves the messages path from the new head; if the prefix
  // up to the cursor position has diverged, the runtime returns
  // TuvrenValidationError code "durable_read_cursor_head_drift" so
  // the host can restart pagination from the new head.
  positionFromOldest: number;
  branchHeadAtCursorIssuance: HashString;
}
```

### 3.9 Reference Host Transcript File Format

The record types in `typescript/host/repl/src/lib/repl-transcript.ts` are the definition. This sketch has drifted from that module: it still shows `config.backend.credentialSource`, which the module does not have, and it omits `config.scope`, which the module records.

- **Purpose:** Per ADR-0041, the Reference Host can capture a session transcript to durable on-disk storage and replay it against a fresh runtime instance.
- **Storage Shape:** JSON Lines (JSONL) file: UTF-8 encoded, newline-terminated, one JSON object per line. The first line is always a `header` record; all subsequent lines are `entry` records. The file is append-only during recording.
- **Constraints / Invariants:**
  - Field ordering within each record is alphabetical to support deterministic textual comparison across recordings.
  - Timestamps use `EpochMs` (signed safe-integer Unix epoch milliseconds).
  - Streaming event payloads are captured as canonical `TuvrenStreamEvent` records, not protocol-projected (SSE or AG-UI) forms.
  - The header records the backend kind plus a non-secret replay descriptor in `config.backend.options` so replay can construct a matching fresh runtime. Credential-bearing backend fields are redacted or omitted; when replay needs credentials (for example PostgreSQL passwords), it rehydrates them from environment-supplied or equivalently host-supplied secrets rather than from transcript contents. Provider mode and scenario are captured as well, but a transcript recorded against a real provider may produce non-deterministic replay output; the replay report distinguishes deterministic-asserted from non-deterministic-recorded records.
  - A transcript file is forward-compatible across runtime minor versions: header `runtimeVersion` is informational; replay does not fail on version mismatch but emits a warning.
- **File format:**

```ts
type TranscriptHeader = {
  recordKind: "header";
  v: 1;
  recordedAtMs: EpochMs;
  runtimeVersion: string;             // e.g. "@tuvren/runtime@0.27.0"
  config: {
    backend: {
      kind: BackendKind;
      options?: unknown;             // redacted non-secret replay descriptor only
      credentialSource?: "env";     // when replay must rehydrate secrets outside the transcript
    };
    providerMode: string;             // e.g. "aimock-openai" | "ai-sdk-google"
    scenario?: string;                // defaults to "streaming" for older transcripts
    modelId?: string;
    systemPrompt?: string;
  };
};

type TranscriptInputRecord = {
  recordKind: "input";
  v: 1;
  recordedAtMs: EpochMs;
  ordinal: number;                    // 0-based, monotonic per file
  // The raw stdin / readline line as the operator entered it.
  input: string;
};

type TranscriptOutputRecord = {
  recordKind: "output";
  v: 1;
  recordedAtMs: EpochMs;
  ordinal: number;                    // matches the preceding input record
  // The structured ReplCommandResult.output (string) and exit flag.
  output: string | null;
  exit?: boolean;
};

type TranscriptStreamEventRecord = {
  recordKind: "stream-event";
  v: 1;
  recordedAtMs: EpochMs;
  ordinal: number;                    // matches the input record this stream belongs to
  // The canonical event as emitted by the runtime.
  event: TuvrenStreamEvent;
};

type TranscriptDurableReadRecord = {
  recordKind: "durable-read";
  v: 1;
  recordedAtMs: EpochMs;
  ordinal: number;                    // matches the input record this read belongs to
  // Which durable-read operation was invoked.
  operation: "listThreads" | "listBranches" | "getTurnState" | "getTurnHistory" | "readBranchMessages";
  // The structured result. For getTurnHistory, this is the array of
  // snapshots produced by full iterator consumption during the
  // recorded session.
  result: unknown;
};

type TranscriptEntry =
  | TranscriptInputRecord
  | TranscriptOutputRecord
  | TranscriptStreamEventRecord
  | TranscriptDurableReadRecord;

type TranscriptFile = [TranscriptHeader, ...TranscriptEntry[]];
```

### 3.10 Operational Telemetry Record Model

- **Purpose:** Per ADR-0042, the operational telemetry surface emits structured, lineage-correlated records an operator can use to reconstruct what a turn did. The vocabulary is the authored OpenTelemetry semantic convention at `spec/telemetry/semconv/tuvren-runtime.yaml`; this section defines the TypeScript record shape the sink receives.
- **Storage Shape:** Not persisted by the runtime; handed to the configured `TuvrenTelemetrySink` (§4.18) for the sink to export, buffer, or drop. Records are plain serializable objects keyed by runtime lineage.
- **Constraints / Invariants:**
  - Every record carries the lineage correlation keys it can know: `threadId`, `branchId`, `turnId`, `runId`, and where relevant `turnNodeHash`. Attribute keys come from the semconv source (run id, turn id, branch id, runner id, tool call id, checkpoint hash, parent checkpoint hash, resumed-from hash, backend id, provider id).
  - Records carry no secret material (ADR-0044); attributes pass through the allowlist before reaching the sink, and any telemetry error summary is sanitized before emission.
  - Timestamps are `EpochMs`; durations are integer milliseconds.
  - A telemetry record is informative, never authoritative: dropping all telemetry must not change durable execution outcomes.
- **Record shape:**

```ts
export type TelemetryLineage = {
  threadId: string;
  branchId: string;
  turnId: string;
  runId?: string;
  turnNodeHash?: HashString;
};

export type TelemetrySpanKind =
  | "turn" | "run" | "iteration" | "model_call" | "tool_call" | "checkpoint" | "recovery";

export interface TelemetrySpan {
  kind: TelemetrySpanKind;
  name: string;                 // semconv span name
  lineage: TelemetryLineage;
  startMs: EpochMs;
  endMs: EpochMs;
  status: "ok" | "error";
  attributes: Record<string, string | number | boolean>; // semconv-allowlisted
  error?: {
    code: TuvrenErrorCode;
    message: string; // sanitized runtime summary; no raw provider/MCP/backend secret-bearing text
  };
}

export type TelemetryEventKind =
  | "turn.start" | "turn.end" | "approval.requested" | "approval.resolved"
  | "state.checkpoint" | "recovery.resumed" | "recovery.failed"
  | "execution.bounded" | "error";

export interface TelemetryEvent {
  kind: TelemetryEventKind;
  lineage: TelemetryLineage;
  atMs: EpochMs;
  attributes: Record<string, string | number | boolean>;
}
```

### 3.11 Execution Bounds and Bounded-Execution Result

- **Purpose:** Per ADR-0043, the framework enforces hard per-turn bounds above runner discretion and surfaces a typed terminal outcome when a bound is reached.
- **Storage Shape:** `ExecutionBounds` is runtime configuration (not persisted as kernel record state); the bounded-execution outcome is surfaced as a `failed` `ExecutionResult` (ADR-0035), as a fatal canonical `error` event followed by a failed `turn.end` event on the canonical stream, and as a bounded-execution telemetry event. The bound metadata itself lives on the `ExecutionResult`, the canonical `error` event details, and the telemetry record, not on the canonical `turn.end` event shape.
- **Host-visible result rule:** The framework reuses ADR-0035's normal terminal-result channel for bounded stops: `ExecutionHandle.awaitResult()` (and `OrchestrationHandle.awaitResult()` for orchestration) resolves to that failed `ExecutionResult`, while live stream consumers observe the fatal `error` event plus the failed `turn.end`; there is no separate bounded-only result variant.
- **Constraints / Invariants:**
  - Unset bound fields take the documented safe defaults; the guard is always active and there is no "disable all bounds" mode.
  - Each configured bound must be a finite positive integer; `Infinity`, `NaN`, zero, and negative values are invalid configuration.
  - `maxIterations` and `maxToolCalls` are evaluated by the framework at iteration and tool-batch boundaries, never delegated to the runner. When `AgentConfig.maxIterations` is present, the effective iteration limit is `min(AgentConfig.maxIterations, bounds.maxIterations)`.
  - [ADR-0085](../adrs/ADR-0085-durable-turn-order-and-recovery.md) requires one durable execution deadline. Handing off, pausing or replacing a worker cannot replenish it. A separate bound governs hooks and finalization. Preserve uncertain completion until durable reconciliation.
  - `maxConcurrentToolCalls` is enforced by throttling parallel tool execution to the configured cap.
  - Reaching a hard-stop bound produces a `failed` result with code `execution_bound_exceeded`; it is not a crash and not a silent stop.
- **Shapes:**

```ts
export interface ExecutionBounds {
  maxIterations?: number;          // default 64
  maxToolCalls?: number;           // default 256, cumulative per turn
  maxWallClockMs?: number;         // default 600_000 (10 minutes per turn)
  maxConcurrentToolCalls?: number; // default 16
}

// Surfaced via TuvrenRuntimeError.details when a bound is hit:
export interface ExecutionBoundExceededDetails {
  bound: "maxIterations" | "maxToolCalls" | "maxWallClockMs";
  limit: number;
  observed: number;
}
```

### 3.12 Fault-Injection Plan (Test-Only)

- **Purpose:** Per ADR-0045, a test-only seam interrupts persistence at controlled points so crash-recovery and concurrency invariants can be verified. This shape lives in `@tuvren/backend-testkit` (renamed from `@tuvren/kernel-testkit`) and is never reachable from production packages.
- **Storage Shape:** In-memory test configuration consumed by `createFaultInjectingBackend`; never persisted.
- **Constraints / Invariants:**
  - The seam is testkit-only: no production package, backend, runtime, host, or runner may import or expose it.
  - Injection points are defined relative to the durable commit so atomicity can be probed on both atomic and non-atomic substrates.
  - For TypeScript backends, the testkit transaction seam injects fault points around `RuntimeBackend.transact` (ADR-0082 decision 8, amending ADR-0076).
  - A fault is reproducible: the same `FaultPlan` against the same scenario produces the same interruption.
  - ADR-0076 retires `mid-commit` and redefines certification fault points by storage boundary; the testkit names below remain until that migration lands.
- **Shape:**

```ts
export type FaultPoint = "before-commit" | "mid-commit" | "after-commit-before-ack";

export interface FaultPlan {
  point: FaultPoint;
  // Restrict injection to matching checkpoint commits and/or a specific branch.
  match?: { operation?: "checkpoint"; branchId?: string };
  // "once" injects on first match then passes through; "always" repeats.
  policy: "once" | "always";
  // Optionally simulate a concurrent writer racing the same branch head
  // after the matched commit is interrupted.
  concurrentWriter?: { branchId: string };
}

export declare function createFaultInjectingBackend(
  inner: RuntimeBackend,
  plan: FaultPlan,
): RuntimeBackend;
```

### 3.13 Capability Orchestration Concept Shapes

- **Purpose:** Per ADR-0046, the runtime represents tools as a composition of Tool Surface, Capability, Execution Class, Binding, Endpoint, Policy, and Observation rather than a single `execute`-shaped tool. These shapes are owned by `@tuvren/core/capabilities`; they are runtime/configuration types, not new kernel record state.
- **Storage Shape:** Not persisted as kernel records. Capability invocations are observed on the canonical event stream (§4.5) and operational telemetry (§3.10) with an execution-class attribution; durable lineage records the invocation result the way it already records tool results, with no secret material and no provider/client-owned execution internals.
- **Constraints / Invariants:**
  - Every model-visible tool call resolves to exactly one Capability invocation against exactly one Execution Class (the conceptual invariant); there is no unclassified tool call.
  - A configured Tool Surface presents exactly one Capability. Multiple names may refer to the same Capability.
  - One effective Binding names one Execution Class and Endpoint per configured Capability. Explicit registration can replace a Binding. A denied or unavailable route cannot select a different execution owner. [ADR-0086](../adrs/ADR-0086-sdk-access-and-provider-continuity.md) records the owner’s ruling.
  - `ExecutionClass` is a closed set: `provider-native | provider-mediated | tuvren-server | tuvren-client`. MCP is never an execution class; it is an Endpoint/binding mechanism classified by who invokes or runs the server (`endpoint.kind === "mcp-server"`).
  - Observation limits are per class and the runtime must not claim control it lacks: only `tuvren-server` has full lifecycle control; `provider-native`/`provider-mediated` are observed from provider-exposed events/results; `tuvren-client` is observed through the dispatch/result envelope plus client-reported details.
  - A `TuvrenToolDefinition` with `execute` (ADR-0038) is exactly a Capability with a `tuvren-server` Binding to the in-process Endpoint (back-compat; no host change).
- **Shapes:**

```ts
export type ExecutionClass =
  | "provider-native"
  | "provider-mediated"
  | "tuvren-server"
  | "tuvren-client";

export type EndpointKind =
  | "provider-runtime"
  | "tuvren-in-process"
  | "tuvren-server"
  | "tuvren-worker"
  | "tuvren-sandbox"
  | "client-endpoint"
  | "mcp-server";

export interface Capability {
  id: string;                    // e.g. "web.search", "mcp.shopify.search_products"
  title?: string;
  riskClass?: "low" | "medium" | "high";
}

export interface ToolSurface {
  name: string;                  // model-facing name
  description: string;
  inputSchema: TuvrenJsonSchema;  // provider-wire shape (CustomSchema-normalized upstream)
  capabilityId: string;          // the Capability this surface presents
  providerRendering?: Record<string, unknown>; // provider-specific rendering constraints
}

export interface Endpoint {
  kind: EndpointKind;
  id: string;                    // stable, non-secret endpoint identifier
  // Concrete connection/transport detail (URL, command, lease handle) is owned by the
  // execution-class endpoint container, not stored here; credentials never appear.
}

export interface Binding {
  capabilityId: string;
  executionClass: ExecutionClass;
  endpoint: Endpoint;
  // MCP appears here as endpoint.kind === "mcp-server" under provider-mediated,
  // tuvren-server, or tuvren-client — never as its own execution class.
}

export interface CapabilityObservation {
  executionClass: ExecutionClass;
  canObserveIntermediate: boolean;
  canPersistResult: boolean;
  canResume: boolean;
  canCancel: boolean;
  canRetry: boolean;
  canAudit: boolean;
}

// Two distinct policy decision points (§4.21).
export interface ExposureDecision {
  surfaceName: string;
  exposed: boolean;
  reason?: string;               // non-secret denial reason
}

export interface InvocationDecision {
  capabilityId: string;
  executionClass: ExecutionClass;
  admitted: boolean;
  requiresApproval?: boolean;
  reason?: string;
}

// Canonical event-stream / telemetry attribution for an invocation (§4.5, §3.10).
export type InvocationOwner = "provider" | "tuvren";
export interface CapabilityInvocationAttribution {
  capabilityId: string;
  executionClass: ExecutionClass;
  owner: InvocationOwner;        // "provider" for provider-native/mediated; "tuvren" otherwise
  observation: CapabilityObservation;
}
```

### 3.14 Duplex Session Frame Shapes

- **Purpose:** Per ADR-0060, a remote session peer that cannot hold an in-process `ExecutionHandle` needs a framework-owned wire vocabulary for the same four client-to-agent interactions the handle already exposes in-process (`resolveApproval`, `steer`, `cancel`) plus a Tuvren-client capability's dispatch/result exchange (§3.13, §4.21). These shapes are owned by `spec/host/session/` (packet `tuvren.framework.host-session`); `ClientInvocationEnvelope` and `ClientReportedResult` are owned by `@tuvren/core/capabilities` and are documented here because §3.13's prose references them without ever spelling out their fields.
- **Storage Shape:** Not persisted. Frames are transport ephemera that exist only on the wire between a session binding and a remote session peer; durable meaning enters the system only through the existing handle/boundary paths a frame is routed to (a `client_result` frame becomes a canonical capability result through the Client Endpoint Boundary exactly as an in-process `AttachedClientEndpoint` result would; an `approval_response` frame becomes a `resolveApproval` call with the same kernel checkpoint/replacement-Run consequences as §4.2).
- **Constraints / Invariants:**
  - `sessionId` is stable across a `resolveApproval` handle replacement — it identifies the session, not the current internal `ExecutionHandle` instance, so a remote peer never needs to detect or react to handle churn.
  - `correlationId` is always client-generated on an inbound frame and always echoed back on any resulting `session_rejection`, so a client can match a rejection to the frame that caused it without a server-assigned identity round trip.
  - No inbound frame is ever silently dropped: every inbound frame produces either a routed effect on the held handle or exactly one `session_rejection` naming a `SessionRejectionCode`.
  - `leaseToken` on `ClientInvocationEnvelope`/`ClientReportedResult` is confined to the session channel between the runtime and the executing client endpoint; it is never broadcast on the canonical event stream (§4.5), which is the rationale ADR-0060 records for session-frame-only promotion rather than extending `TuvrenStreamEvent`.
  - `idempotencyKey` and `leaseToken` are distinct on `ClientInvocationEnvelope`: `leaseToken` guards staleness of *this* dispatch and is echoed back by the client; `idempotencyKey` (ADR-0052, amended by ADR-0065) dedupes the *external side effect* the client environment may re-issue after a preemption recovery or an ADR-0063 redelivery, is derived from `(turnId, callId)` so it is stable across those recoveries, and is not echoed.
- **Shapes:**

```ts
export type SessionRejectionCode =
  | "session_frame_invalid"
  | "session_frame_wrong_state"
  | "capability_result_stale";

export interface SessionInboundRejection {
  correlationId: string;
  code: SessionRejectionCode;
  message: string;
  details?: { runtimeErrorCode?: string; [key: string]: unknown };
}

export type SessionOutboundFrame =
  | { protocolVersion: "1"; sessionId: string; kind: "event"; event: TuvrenStreamEvent }
  | {
      protocolVersion: "1";
      sessionId: string;
      kind: "client_invocation";
      invocation: ClientInvocationEnvelope;
    }
  | {
      protocolVersion: "1";
      sessionId: string;
      kind: "session_rejection";
      rejection: SessionInboundRejection;
    };

export type SessionInboundFrame =
  | {
      protocolVersion: "1";
      sessionId: string;
      kind: "client_result";
      correlationId: string;
      result: ClientReportedResult;
    }
  | {
      protocolVersion: "1";
      sessionId: string;
      kind: "approval_response";
      correlationId: string;
      response: ApprovalResponse;
    }
  | {
      protocolVersion: "1";
      sessionId: string;
      kind: "steer";
      correlationId: string;
      signal: InputSignal;
    }
  | { protocolVersion: "1"; sessionId: string; kind: "cancel"; correlationId: string };

/**
 * The invocation envelope the runtime dispatches to an attached client endpoint.
 * Contains everything the client needs to execute the capability. Credentials
 * and environment secrets are never included — they are owned by the client edge.
 */
export interface ClientInvocationEnvelope {
  callId: string;
  capabilityId: string;
  /**
   * Side-effect-once idempotency identity for this invocation (ADR-0052, as
   * amended by ADR-0065).
   *
   * A deterministic identity derived from the turn id and call id — the logical
   * call identity. The client environment can present it to the external system
   * it drives so a dispatch retried, re-issued after an approval resume or a
   * preemption recovery, or redelivered after a reconnect (ADR-0063) is
   * deduplicated; every such dispatch of one logical call presents an identical
   * key. Distinct from `leaseToken`: the lease token guards staleness of *this*
   * dispatch (and is echoed back), while the idempotency key dedupes the
   * *external effect* and is not echoed. The `runId` and the run fencing token
   * are deliberately absent — a Run is one execution attempt (freshly minted per
   * iteration, per resume, and per recovery) and the fencing token rotates on
   * every lease renewal, so either would make the identity unstable across
   * exactly the retries and recoveries it exists to survive; fencing remains
   * write authority only (ADR-0052 §3).
   */
  idempotencyKey?: string;
  input: unknown;
  /** Opaque non-secret lease token. The client must echo it in ClientReportedResult. Mismatches are stale. */
  leaseToken: string;
}

/**
 * The result a client endpoint reports back after executing a capability.
 * The client owns environmental execution; Tuvren records this result as a
 * canonical capability result with partial-observability limits.
 *
 * The leaseToken must match the envelope's leaseToken. A mismatch signals a
 * stale late-completion that the runtime will ignore rather than accept.
 *
 * No secret material (credentials, environment tokens, internal state) should
 * appear in content — this value enters durable lineage.
 */
export interface ClientReportedResult {
  callId: string;
  content: unknown;
  isError?: boolean;
  /** Must echo the envelope's leaseToken. Mismatches are treated as stale. */
  leaseToken: string;
}
```

### 3.15 Event-Stream Resume Shapes

- **Purpose:** Per ADR-0061, a reconnecting stream client needs a position vocabulary the framework owns: a monotonic per-turn sequence and an opaque resume cursor anchored to kernel history. Owned by `spec/streaming/resume/` (packet `tuvren.framework.event-stream-resume`); projected by `@tuvren/stream-core`.
- **Storage Shape:** Not persisted. Sequencing envelopes and cursors are wire ephemera; the bounded replay window is an in-memory host-owned ring buffer. Durable truth stays in kernel history — `turnNodeHash` in the cursor references it but the kernel never stores or re-projects fine-grained stream events.
- **Constraints / Invariants:**
  - `sequence` starts at 0 at each `turn.start` and increments by exactly 1 per sequenced event within the turn.
  - The cursor token is opaque base64url JSON; only its minting side decodes it. Malformed tokens and unknown `v` decode to out-of-window.
  - `turnNodeHash` is supplementary validation, present only when state observability emitted a `state.checkpoint`; a window that no longer retains the anchor lineage reports out-of-window rather than serving a different lineage.
  - Record and live-forward share one sequencer instance (normative wiring rule — two sequencers double-count).
- **Shapes:**

```ts
export interface SequencedTuvrenStreamEvent {
  event: TuvrenStreamEvent; // canonical event, never mutated
  turnId: string;
  sequence: number;         // monotonic intra-turn, resets at turn.start
  cursor: string;           // opaque token; decoded shape below
}

// Decoded cursor payload (implementation detail documented for
// cross-implementation agreement, not a client-constructable surface):
export interface ResumeCursorPayload {
  v: 1;
  turnId: string;
  turnNodeHash?: string; // kernel checkpoint anchor when observability is on
  sequence: number;
}

export type ReplayResult =
  | { status: "resumed"; events: SequencedTuvrenStreamEvent[] }
  | { status: "out-of-window" }
  | { status: "unknown-turn" };
```

### 3.16 WebSocket Carriage Shapes

- **Purpose:** Per ADR-0062, a WebSocket transport carrying the §3.14 duplex session frames and the §3.15 resume cursor over one bidirectional connection needs its own carriage-level wire vocabulary: a handshake pair, an outer frame envelope, a heartbeat ping/pong pair, and a connection-level close-code vocabulary. Owned by `spec/streaming/ws/` (packet `tuvren.framework.event-stream-ws`); projected by `@tuvren/stream-ws`. This module validates only the carriage fields it reads — the `kind` discriminator, handshake fields, and the `cursor` string — and never the inner `frame` payload, which stays owned and validated by the `tuvren.framework.host-session` binding.
- **Storage Shape:** Not persisted. Every shape below is wire ephemera exchanged between a session binding and a remote session peer over a single socket; no shape here is written to durable state.
- **Constraints / Invariants:**
  - Handshake-first: the first message a client sends must be a schema-valid `WsHandshakeRequest`, and the first message a server sends must be a `WsHandshakeAck`; anything else on the first exchange is `handshake_invalid` (close `4000`).
  - `cursor` appears only on a `WsOutboundFrameEnvelope` wrapping a `kind: "event"` session frame — the canonical event stream is the only sequenced, replayable surface, so `client_invocation` and `session_rejection` frames never carry a cursor.
  - An inbound message with an unrecognized or malformed `kind` parses to `parseWsMessage`'s `"unparseable"` variant at the carriage layer; a well-formed `{kind: "frame", frame}` envelope whose inner `frame` the session binding cannot route dispatches to `dispatchInbound` and surfaces as a `session_rejection` frame (§3.14) rather than closing the socket.
  - Single outbound claim: `WsResumeStatus` projects the §3.15 `ReplayResult` vocabulary (`"resumed"`, `"out-of-window"`, `"unknown-turn"`) plus `"none"` for a fresh connection presenting no cursor — exactly one of these four values is ever returned per handshake.
- **Shapes:**

```ts
export interface WsHandshakeRequest {
  authToken?: string;
  cursor?: string;
  kind: "handshake";
  protocolVersion: string;
  sessionId?: string;
}

export interface WsHandshakeAck {
  kind: "handshake_ack";
  protocolVersion: string;
  resumeStatus: WsResumeStatus;
  sessionId: string;
}

export type WsResumeStatus =
  | "resumed"
  | "out-of-window"
  | "unknown-turn"
  | "none";

export interface WsOutboundFrameEnvelope {
  /** Present exactly when the wrapped session frame has `kind: "event"`. */
  cursor?: string;
  frame: unknown;
  kind: "frame";
}

export interface WsInboundFrameEnvelope {
  frame: unknown;
  kind: "frame";
}

export interface WsPing {
  kind: "ping";
}

export interface WsPong {
  kind: "pong";
}

export type WsClientMessage =
  | WsHandshakeRequest
  | WsInboundFrameEnvelope
  | WsPing
  | WsPong;

export type WsServerMessage =
  | WsHandshakeAck
  | WsOutboundFrameEnvelope
  | WsPing
  | WsPong;

/**
 * Connection-level close codes in the WebSocket application range
 * (4000-4999). Frame-level problems never close the socket — they surface
 * as `session_rejection` frames instead. `1000` (normal closure) is not
 * modeled here; it carries no transport-specific meaning.
 */
export type WsCloseCode =
  | typeof WS_CLOSE_CODE_HANDSHAKE_INVALID              // 4000
  | typeof WS_CLOSE_CODE_PROTOCOL_VERSION_UNSUPPORTED   // 4001
  | typeof WS_CLOSE_CODE_SESSION_NOT_FOUND              // 4002
  | typeof WS_CLOSE_CODE_AUTH_REJECTED                  // 4003
  | typeof WS_CLOSE_CODE_HEARTBEAT_TIMEOUT              // 4004
  | typeof WS_CLOSE_CODE_BACKPRESSURE_EXCEEDED;         // 4005
```

