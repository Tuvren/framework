---
"@tuvren/sdk": minor
"@tuvren/kernel-protocol": minor
"@tuvren/kernel-runtime": minor
"@tuvren/backend-testkit": minor
"@tuvren/backend-memory": minor
"@tuvren/backend-shared": minor
"@tuvren/backend-sqlite": minor
"@tuvren/backend-postgres": minor
---

Upgrade all writers together. The optional `kernel.backend-spi.scope-removal` profile now requires `getScopeState()`, `beginScopeClosure()`, `retireScope()` and `purgeScope()` on the bound backend. Closure rejects later application writes, including duplicate Object and tree writes and unchanged Branch Head requests, with `scope_write_closed`. Retirement without closure fails with `scope_not_closing`. Reads and lifecycle maintenance remain available.

The SDK’s `RuntimeBackend` type adds `getScopeState()`, `beginScopeClosure()` and `retireScope()` as optional methods for the bound Scope. The `backend` field in `CreateTuvrenOptions` and the `createTuvren()` signature reflect this change. Keep passing a constructed backend instance. The host still manages retention policy and keys.

Direct purge still accepts no arguments. It now permanently retires the Scope on this substrate and removes application content atomically. SQLite retains the database file for the retirement marker. Release its handle after use. Reattach and retry an unconfirmed purge. Use a different Scope for new work.

Await each repository write before returning from `transact`. The first-party stores drain pending mutations before releasing the lock and roll back with `scope_write_pending` if an otherwise successful callback leaves a write outstanding.
