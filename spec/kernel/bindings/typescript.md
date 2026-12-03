# Kernel TypeScript binding

## Backend SPI

The `kernel.backend-spi` capability exposes the backend service provider interface (SPI) on a constructed `RuntimeBackend` instance. The kernel operation catalogue defines the arguments and closed observations.

A transaction handle is an opaque string in the shared observation encoding. Capture `result.transactionHandle` from `transaction.open` and pass it as `transactionHandle` on subsequent calls on the same instance. Each instance allows one open transaction at a time. The handle remains valid until commit, abort, or instance destruction. Repository calls run in the callback that opened the transaction. Backend health, reclamation, and purge run outside an open transaction.

A successful void repository call returns an empty object. Reads return the stored fields, with bytes and nullable or optional fields represented by the catalogue. A missing optional SPI member returns `{"outcome":"unsupported"}`. Health exposes the native `ok` flag. Reclamation returns the native summary. To verify release or retention, read the affected records after the sweep. A successful scope purge invalidates the adapter instance for subsequent calls. The harness still destroys the instance and releases storage through its lifecycle.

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
