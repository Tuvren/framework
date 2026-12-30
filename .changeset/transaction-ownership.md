---
"@tuvren/backend-memory": minor
"@tuvren/backend-shared": minor
"@tuvren/backend-testkit": patch
"@tuvren/runtime": patch
"@tuvren/sdk": patch
---

Memory construction and the shared transaction guard now require an explicit context. On Node.js and Bun, import `AsyncLocalStorage` from `node:async_hooks` and use `createMemoryBackend({ asyncContext: new AsyncLocalStorage() })`. The REPL supplies this context. Runtime and SDK tests and the SDK example now supply this context when constructing the memory backend. The SDK continues to accept a constructed backend. Each transaction now expires its own context marker so descendants cannot use a later transaction's handle.

Portable hosts without causal tracking must pass `asyncContext: "limited"` or pass `"limited"` directly to `createBackendTransactionGuard`. This mode rejects synchronous nesting and invalidates settled handles. It cannot reject unrelated access to live handles or distinguish nested work after suspension. Never share live handles or await nested work in this mode.
