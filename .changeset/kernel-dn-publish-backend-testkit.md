---
"@tuvren/backend-memory": minor
"@tuvren/backend-postgres": minor
"@tuvren/backend-shared": minor
"@tuvren/backend-sqlite": minor
"@tuvren/backend-testkit": minor
"@tuvren/provider-bridge-ai-sdk": patch
"@tuvren/runner-react": patch
"@tuvren/runtime": patch
"@tuvren/sdk": patch
---

Make `@tuvren/backend-testkit` available to Tuvren backend authors. The package provides backend fixtures, fault controls, and conformance bindings under a public package name.

Memory, SQLite, and PostgreSQL use the backend invariant codes defined in the kernel operation catalogue. The codes are stable across implementations, and backend errors retain their diagnostic messages and context.

Workspace tests and source aliases use the public package name.
