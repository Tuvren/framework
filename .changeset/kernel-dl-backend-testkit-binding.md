---
"@tuvren/backend-memory": patch
"@tuvren/backend-postgres": patch
"@tuvren/backend-shared": patch
"@tuvren/backend-sqlite": patch
"@tuvren/kernel-protocol": patch
"@tuvren/kernel-runtime": patch
"@tuvren/kernel-testkit": patch
---

Move the kernel backend testkit import path to web-standard APIs, share the transaction reentrancy guard across kernel backends, compose conformance control views explicitly at dispatch, and expose benchmark helpers through `@tuvren/backend-shared/bench`.
