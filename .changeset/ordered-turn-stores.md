---
"@tuvren/backend-memory": minor
"@tuvren/backend-shared": minor
"@tuvren/backend-sqlite": minor
"@tuvren/backend-postgres": minor
"@tuvren/kernel-runtime": minor
---

Upgrade the kernel runtime and stores together. Turn admission, checkpoints, head changes and maintenance now use backend-recorded creation order within each Scope and Thread. The shared backend state includes a required `turnOrdinals` map keyed by Turn ID. The Turn and StoredTurn interfaces are unchanged.

Use a fresh SQLite file or PostgreSQL schema. Previous relational formats and PostgreSQL snapshots containing Turns have no trustworthy creation order. Opening them fails with `sqlite_backend_turn_order_incompatible` or `postgres_backend_turn_order_incompatible` and preserves the original data. Keep the prior reader for those histories. Supported PostgreSQL snapshots without Turns can still be imported.

The memory backend uses the shared `createTurnParentValidator` helper to index earlier Turn heads once per validation pass. Point reads still validate the full Scope and return isolated bytes.
