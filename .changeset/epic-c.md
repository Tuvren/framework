---
"@tuvren/kernel-runtime": patch
"@tuvren/backend-sqlite": patch
"@tuvren/backend-postgres": patch
---

Moving a branch backward now succeeds when the abandoned part of the branch has a leased run: the run is marked failed, and its lease and pending signals are removed in the same transaction. `run.completeStep` now returns only `fencingToken` and `leaseExpiresAtMs` in `lease`, as its type declares; it no longer includes `executionOwnerId`. When a checkpoint adds staged results to ordered paths, it now copies each path it touches once instead of once per result; the resulting contents are unchanged. The SQLite and PostgreSQL packages change only their tests.
