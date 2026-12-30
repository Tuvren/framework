# Kernel TypeScript binding

## Backend SPI

The `kernel.backend-spi` capability exposes the backend service provider interface (SPI) on a constructed `RuntimeBackend` instance. The kernel operation catalogue defines the arguments and closed observations.

First-party TypeScript backends with causal tracking reject nested `transact`, `reclaim`, `getScopeState`, `beginScopeClosure`, `retireScope` and `purgeScope` calls on the same store and Scope, including through another attachment after suspension. Memory uses the owning attachment’s causal context. SQLite serializes by scoped file and PostgreSQL by database and advisory lock key. On SQLite and PostgreSQL, nested `health` and `fsck` calls return `{ ok: false, reason }` without waiting for the connection. Independent callers queue and cannot use a live transaction handle.

Use the transaction handle only within `work`. Await every repository write. The first-party stores roll back an otherwise successful callback that leaves a write pending, reporting `scope_write_pending`. They retain the lock until issued mutations settle. The backend invalidates it before commit or rollback completes. Once the transaction settles, the handle cannot be reused, even on failure.

SQLite and PostgreSQL supply causal tracking internally. The memory factory requires `asyncContext` with a host-provided `run` and `getStore` that isolate callers and propagate the store through asynchronous continuations.

Only a host lacking causal tracking may opt into `asyncContext: "limited"` explicitly. This preserves rejection during synchronous callback entry and handle expiry at transaction settlement. It allows unrelated live handle access and queues post-suspension nested entry. Awaiting such work inside its owner can deadlock. The synchronous SPI reentrancy probe alone does not establish full causal tracking.

The backend assigns the [stored Turn order](../cddl/kernel-records.cddl) when `turns.set` first inserts a Turn. Callers supply only the existing `StoredTurn` fields. Within the transaction, `turns.listByThread` returns the current Scope’s Turns for that Thread in ascending creation order, including prior inserts in the draft. Rewriting a record keeps its position. Aborting the transaction removes the draft’s allocations. Point reads and ordered reads return the same logical fields. A store without trustworthy order metadata must refuse incompatible history without modifying it.

A transaction handle is an opaque string in the shared observation encoding. Capture `result.transactionHandle` from `transaction.open` and pass it as `transactionHandle` on subsequent calls on the same instance. Each instance allows one open transaction at a time. The handle remains valid until commit, abort, or instance destruction. Repository calls run in the callback that opened the transaction. A second open, an unknown or finished handle, and calls to kernel syscalls (including the codec operations), clock controls, fault controls, or backend-level SPI operations during the open transaction produce the branded protocol error `backend_transaction_state`. Only the control paths that do not dispatch an instance operation (cancelling or awaiting a started operation, and destroying the instance) remain available. While a switch to the backend server clock source drains and closes the opened backend, the instance rejects every other dispatch with the protocol error `adapter_instance_busy`. If a drained dispatch leaves a transaction open, the switch rejects with `backend_transaction_state` and leaves the backend open. The binding releases the transaction before closing the backend during teardown, including when rollback fails.

A native repository write error returns the closed result `outcome: "rejected"` with the native error code and diagnostic message. A native read error follows the backend error path. Either error leaves the handle available for settlement. The binding rejects further repository calls on that handle with `backend_transaction_state`. Explicit abort rolls back. Commit on a handle with a repository error rolls back and reports `outcome: "rolledBack"` with the code and diagnostic message from the first native repository error. A native commit rejection reports `outcome: "rejected"` with the native error code and diagnostic message. If the backend returns a distinct rollback failure, the binding forwards that failure. A backend may wrap the private rollback signal in an error cause chain. The binding reports a successful abort as `{"outcome":"aborted"}` and keeps the rollback signal out of observations.

When a write or commit rejects a catalogued invariant, the `RuntimeBackend` error's `code` must exactly match the identifier in the operation's `invariantRejections` list. The binding forwards it in `result.error.code` with the native diagnostic message in `result.error.message`. A rejection during commit carries the invariant code for that commit. A rollback after a rejected write carries the original write's code, even if that identifier appears only on the write operation. Negative controls match the exact invariant identifier. The catalogue's `errors` field governs `kind: error` operation envelopes and `state.adapterError` assertions.

A successful void repository call returns an empty object. Reads return the stored fields, with bytes and nullable or optional fields represented by the catalogue. A missing optional SPI member returns `{"outcome":"unsupported"}`. Health exposes the native `ok` flag. Reclamation returns the native summary. To verify release or retention, read the affected records after the sweep. A successful scope removal invalidates the adapter instance for subsequent calls. Read from a second attachment to the same storage reference to verify the effect. The harness still destroys the instance and releases storage through its lifecycle.

The [Scope retirement contract](../../../docs/KrakenKernelSpecification.md#scope-retirement) binds inspection, closure and retirement to native string results `open`, `closing` and `retired`. The binding forwards premature retirement as a native error with code `scope_not_closing`. The repository write rejection code after closure is `scope_write_closed`. After an unconfirmed purge, attach to the same substrate and retry.

The optional SPI profiles each require the plan capability, `kernel.backend-spi`, and the substrate capability in the table. If the binding advertises a listed capability, it checks the corresponding member on the opened backend, once per instance, when the first SPI operation is dispatched on that instance. An absent member produces the typed configuration error `kernel_binding_configuration_invalid` in that case, and every later SPI operation on the instance reports the same error. The binding never runs the check for an instance that only receives kernel syscalls, so those lanes perform no extra backend transaction. A backend can expose an optional member without declaring its capability.

| Profile | Substrate capability | Member |
| --- | --- | --- |
| `kernel.backend-spi.transaction-clock` | `kernel.backend-spi.transaction-clock` | `RuntimeBackendTx.now` |
| `kernel.backend-spi.scope-removal` | `kernel.backend-spi.scope-removal` | `RuntimeBackend.getScopeState`, `beginScopeClosure`, `retireScope` and `purgeScope` |
| `kernel.backend-spi.reclamation` | `kernel.reclamation` | `RuntimeBackend.reclaim` |
| `kernel.backend-spi.thread-enumeration` | `kernel-protocol.thread.enumeration` | `ThreadRepository.list` |

The reentrancy probe calls the selected member at the start of the native transaction callback, before its first suspension. A rejection from the selected member within the 100 ms wait maps to `{"outcome":"rejected"}` regardless of native error type or code. A call still pending at the deadline maps to `{"outcome":"blocked"}`. The outer callback can then finish and release the transaction lock. The binding does not cancel or await the abandoned nested call. A nested call that never settles can keep a native resource, such as a PostgreSQL pool client, that the substrate close would wait for. After a `blocked` observation, instance teardown bounds the substrate close at 1000 ms, the same deadline as the in-flight dispatch drain, and then continues to release owned storage. The abandoned call remains pending until the host process exits. A fulfilled invocation maps to `{"outcome":"returned"}`. An absent member maps to `{"outcome":"unsupported"}`. Failures in the enclosing transaction follow the native backend error path.

The serialized SPI operations construct fresh arguments from wire values and serialize returned records. The backend suite obligation map records package-local evidence for native reference ownership.

The table maps each operation to its TypeScript action. Each operation ID has the `kernel.backend.` prefix.

| Operation | TypeScript action |
| --- | --- |
| `branches.get` | `RuntimeBackendTx.branches.get(branchId)` |
| `branches.listByThread` | `RuntimeBackendTx.branches.listByThread(threadId)` |
| `branches.set` | `RuntimeBackendTx.branches.set(record)` |
| `health` | `RuntimeBackend.health()` |
| `objects.get` | `RuntimeBackendTx.objects.get(hash)` |
| `objects.has` | `RuntimeBackendTx.objects.has(hash)` |
| `objects.put` | `RuntimeBackendTx.objects.put(record)` |
| `observeAnnotations.listByRun` | `RuntimeBackendTx.observeAnnotations.listByRun(runId)` |
| `observeAnnotations.set` | `RuntimeBackendTx.observeAnnotations.set(record)` |
| `orderedPathChunks.get` | `RuntimeBackendTx.orderedPathChunks.get(chunkHash)` |
| `orderedPathChunks.put` | `RuntimeBackendTx.orderedPathChunks.put(record)` |
| `getScopeState` | `RuntimeBackend.getScopeState()` |
| `beginScopeClosure` | `RuntimeBackend.beginScopeClosure()` |
| `retireScope` | `RuntimeBackend.retireScope()` |
| `purgeScope` | `RuntimeBackend.purgeScope()` |
| `reclaim` | `RuntimeBackend.reclaim(options)` |
| `runs.get` | `RuntimeBackendTx.runs.get(runId)` |
| `runs.listByBranch` | `RuntimeBackendTx.runs.listByBranch(branchId)` |
| `runs.listExpired` | `RuntimeBackendTx.runs.listExpired(nowMs)` |
| `runs.set` | `RuntimeBackendTx.runs.set(record)` |
| `schemas.get` | `RuntimeBackendTx.schemas.get(schemaId)` |
| `schemas.put` | `RuntimeBackendTx.schemas.put(record)` |
| `stagedResults.clearRun` | `RuntimeBackendTx.stagedResults.clearRun(runId)` |
| `stagedResults.get` | `RuntimeBackendTx.stagedResults.get(runId, taskId)` |
| `stagedResults.listByRun` | `RuntimeBackendTx.stagedResults.listByRun(runId)` |
| `stagedResults.set` | `RuntimeBackendTx.stagedResults.set(record)` |
| `threads.get` | `RuntimeBackendTx.threads.get(threadId)` |
| `threads.list` | `RuntimeBackendTx.threads.list(options)` |
| `threads.put` | `RuntimeBackendTx.threads.put(record)` |
| `transaction.abort` | `work` rejects with the binding’s private rollback signal and the binding awaits `RuntimeBackend.transact`. |
| `transaction.commit` | `work` resolves and the binding awaits `RuntimeBackend.transact`. |
| `transaction.now` | `RuntimeBackendTx.now()` |
| `transaction.open` | `RuntimeBackend.transact(work)` starts `work` and returns the live handle. |
| `transaction.probeReentrancy` | `RuntimeBackend.transact(work)` calls the selected `RuntimeBackend` method as the first action in `work`. |
| `turnNodes.get` | `RuntimeBackendTx.turnNodes.get(hash)` |
| `turnNodes.put` | `RuntimeBackendTx.turnNodes.put(record)` |
| `turns.get` | `RuntimeBackendTx.turns.get(turnId)` |
| `turns.listByThread` | `RuntimeBackendTx.turns.listByThread(threadId)` |
| `turns.set` | `RuntimeBackendTx.turns.set(record)` |
| `turnTreePaths.get` | `RuntimeBackendTx.turnTreePaths.get(turnTreeHash, path)` |
| `turnTreePaths.listByTurnTree` | `RuntimeBackendTx.turnTreePaths.listByTurnTree(turnTreeHash)` |
| `turnTreePaths.putMany` | `RuntimeBackendTx.turnTreePaths.putMany(records)` |
| `turnTrees.get` | `RuntimeBackendTx.turnTrees.get(hash)` |
| `turnTrees.put` | `RuntimeBackendTx.turnTrees.put(record)` |

## Persisted field round trips

The persisted field inventory links the TypeScript stored record declarations to their plan assertions. Syscall plans compare portable record projections under `kernel.memory` and `kernel.persistent-reopen`. The SPI plans compare repository records, including representations hidden by those projections. The `kernel.backend-spi.persistent-reopen` profile requires `kernel.backend-spi` and `kernel.persistence.durable`. It commits the setup transaction and reads through a fresh attachment to the same storage after a supervised restart. SQLite and PostgreSQL claim the profile.

The opaque object fixture contains 16,384 bytes. The layout fixture uses a 34-item ordered path with two distinct chunks spanning 32 and two items. The syscall reads the ordered value through the tree manifest. The SPI reads the ordered chunk references and verifies each chunk against its content address.
