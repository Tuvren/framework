---
"@tuvren/backend-testkit": patch
"@tuvren/runtime": patch
"@tuvren/sdk": patch
---

Tests now wait for asynchronous assertions under Bun 1.5, and the backend testkit reruns type checks when the Bun version changes. Public APIs and runtime behavior are unchanged.
