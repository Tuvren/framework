---
"@tuvren/backend-memory": minor
"@tuvren/backend-postgres": patch
"@tuvren/backend-shared": minor
"@tuvren/backend-sqlite": patch
"@tuvren/kernel-protocol": patch
"@tuvren/kernel-runtime": patch
"@tuvren/backend-testkit": patch
---

The kernel backend testkit import path is now free of Node-only APIs. Importing the kernel protocol, runtime, testkit, shared backend and memory backend entries pulls in no `node:` or `bun` specifiers and uses no Node or Bun globals.

`@tuvren/backend-shared` adds `createBackendTransactionGuard`, the transaction reentrancy guard the kernel backends now share. It also adds the experimental `@tuvren/backend-shared/bench` subpath: the benchmark helpers moved there, and `readSampleCount` now takes its value as an argument.

The memory backend gains an optional `asyncContext` option. Without it, a transaction that is nested after the outer work's first await is no longer rejected: it waits on the scope and never completes. A transaction handle used from an unrelated task while its transaction is active is also accepted. Passing an async context such as `new AsyncLocalStorage()` restores both rejections. `reclaim` and `purgeScope` on the memory backend are now guarded against nesting as well.

The runtime kernel's cursor decoding now rejects padded or out-of-alphabet cursors.
