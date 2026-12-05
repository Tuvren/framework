# @tuvren/backend-postgres

## 0.5.0

### Minor Changes

- 2a84b80: Make `@tuvren/backend-testkit` available to Tuvren backend authors. Use `createBackendCertification` or `certify` to run the shared conformance plans against your backend. You can register applicable checks with your test runner or inspect the evidence directly. Use `@tuvren/backend-testkit/node` to run process-crash checks against a supervised Node.js child process.
  
  Memory, SQLite, and PostgreSQL use the backend invariant codes defined in the kernel operation catalogue. The codes are stable across implementations, and backend errors retain their diagnostic messages and context.
  
  Workspace tests and source aliases use the public package name.

### Patch Changes

- 91daccc: Hold checkpoint before-commit faults after the final transactional write, scoped to the armed checkpoint transaction.
  
  Recognize harness-owned process lifecycle controls and add a test-only durable checkpoint fault seam with correlated blocking receipts.
  
  Remove the legacy symbol-keyed fault injection control from publicly constructed SQLite and PostgreSQL backends. Use the kernel testkit fault seam to inject commit faults.
- b614032: Use the backend transaction clock for all kernel-stamped durable records on shared-clock backends, keeping lease rebasing and checkpoints in the same time domain. Embedded backends continue to use the injected kernel clock. Add PostgreSQL clock-skew and SQLite clock regression coverage.
- 5ce5ef7: The kernel backend testkit import path is now free of Node-only APIs. Importing the kernel protocol, runtime, testkit, shared backend and memory backend entries pulls in no `node:` or `bun` specifiers and uses no Node or Bun globals.
  
  `@tuvren/backend-shared` adds `createBackendTransactionGuard`, the transaction reentrancy guard the kernel backends now share. It also adds the experimental `@tuvren/backend-shared/bench` subpath: the benchmark helpers moved there, and `readSampleCount` now takes its value as an argument.
  
  The memory backend gains an optional `asyncContext` option. Without it, a transaction that is nested after the outer work's first await is no longer rejected: it waits on the scope and never completes. A transaction handle used from an unrelated task while its transaction is active is also accepted. Passing an async context such as `new AsyncLocalStorage()` restores both rejections. `reclaim` and `purgeScope` on the memory backend are now guarded against nesting as well.
  
  The runtime kernel's cursor decoding now rejects padded or out-of-alphabet cursors.
- 8d9af8c: Use the shared backend clock for the default reclamation horizon and document the transaction clock contract.
- 5ea0784: Refresh the dependency and development toolchain versions used to build and verify these packages. Preserve the existing Tuvren APIs, kernel protocol, and durable data formats.
- Updated dependencies [91daccc]
- Updated dependencies [5ce5ef7]
- Updated dependencies [2a84b80]
- Updated dependencies [dc18ffb]
- Updated dependencies [8d9af8c]
- Updated dependencies [9664e6f]
- Updated dependencies [5ea0784]
  - @tuvren/kernel-protocol@0.5.0
  - @tuvren/backend-shared@0.5.0
  - @tuvren/core@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [8a76b87]
- Updated dependencies [104052b]
- Updated dependencies [8c5da7a]
- Updated dependencies [1b2e3a9]
- Updated dependencies [98d14f4]
  - @tuvren/kernel-protocol@0.4.0
  - @tuvren/core@0.4.0
  - @tuvren/backend-shared@0.4.0

## 0.3.0

### Patch Changes

- 29de200: Internal tooling update for the Biome 2.5 upgrade with no change to published behavior. `@tuvren/core` replaces six `biome-ignore` comments that Biome 2.5 reports as unused with plain comments, and the `@tuvren/runtime` and `@tuvren/backend-postgres` test suites pick up a lint fix and formatter output.
- 8639023: Toolchain preparation moves TypeScript and JSON formatting and import organization to native Oxfmt and prepares the OXC toolchain (ADR-0070, KRT-BP003/KRT-BP004). These public packages receive the mechanical reformat and import-organization output and the supporting configuration edits. Parsed authority, public APIs, signatures, stored encodings, and runtime behavior are unchanged.
  
  Telemetry codegen passes the JSON attribute artifact and the TypeScript helper to Oxfmt in one invocation. The shipped preset ignores generated directories, so only the JSON artifact matches and Oxfmt normalizes its layout. The JSON path stays in the invocation as the required matched file. The ignored TypeScript helper, parsed values, and runtime behavior remain unchanged. A second generator and formatter pass produces no diff.
- 31a8ddc: Apply lint cleanup to the kernel backends while preserving their public APIs and runtime behavior.
- Updated dependencies [29de200]
- Updated dependencies [0f3e64f]
- Updated dependencies [8639023]
- Updated dependencies [f13a6fe]
- Updated dependencies [31a8ddc]
  - @tuvren/core@0.3.0
  - @tuvren/backend-shared@0.3.0
  - @tuvren/kernel-protocol@0.3.0

## 0.2.0

### Minor Changes

- 915ece5: Record public package changes since 0.1.0. `@tuvren/core` and `@tuvren/sdk`
  add the optional `AgentConfig` sanitization hook and error codes.
  `@tuvren/backend-postgres` replaces blob-per-scope persistence with
  relational row-per-record storage and changes the default schema from
  `public` to `tuvren_kernel`. Existing default-schema hosts must pass
  `schemaName: "public"`; a selected legacy schema migrates on first open.
  Downgrades aren't supported. The remaining package entries cover additions,
  fixes, and internal updates.

### Patch Changes

- Updated dependencies [915ece5]
  - @tuvren/core@0.2.0
  - @tuvren/backend-shared@0.2.0
  - @tuvren/kernel-protocol@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies
  - @tuvren/core@0.1.0
  - @tuvren/backend-shared@0.1.0
  - @tuvren/kernel-protocol@0.1.0
