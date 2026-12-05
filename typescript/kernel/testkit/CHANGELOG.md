# @tuvren/kernel-testkit

## 0.5.0

### Minor Changes

- 2a84b80: Make `@tuvren/backend-testkit` available to Tuvren backend authors. Use `createBackendCertification` or `certify` to run the shared conformance plans against your backend. You can register applicable checks with your test runner or inspect the evidence directly. Use `@tuvren/backend-testkit/node` to run process-crash checks against a supervised Node.js child process.
  
  Memory, SQLite, and PostgreSQL use the backend invariant codes defined in the kernel operation catalogue. The codes are stable across implementations, and backend errors retain their diagnostic messages and context.
  
  Workspace tests and source aliases use the public package name.
- 9664e6f: Support per-process barrier participants and add a worker-clock expiry negative control for shared-backend conformance. Add test-only coverage for `@tuvren/kernel-protocol`; its public surface is unchanged.

### Patch Changes

- 91daccc: Hold checkpoint before-commit faults after the final transactional write, scoped to the armed checkpoint transaction.
  
  Recognize harness-owned process lifecycle controls and add a test-only durable checkpoint fault seam with correlated blocking receipts.
  
  Remove the legacy symbol-keyed fault injection control from publicly constructed SQLite and PostgreSQL backends. Use the kernel testkit fault seam to inject commit faults.
- 69c8317: Add a durable incomplete-checkpoint negative control for process-crash recovery certification.
- 5ce5ef7: The kernel backend testkit import path is now free of Node-only APIs. Importing the kernel protocol, runtime, testkit, shared backend and memory backend entries pulls in no `node:` or `bun` specifiers and uses no Node or Bun globals.
  
  `@tuvren/backend-shared` adds `createBackendTransactionGuard`, the transaction reentrancy guard the kernel backends now share. It also adds the experimental `@tuvren/backend-shared/bench` subpath: the benchmark helpers moved there, and `readSampleCount` now takes its value as an argument.
  
  The memory backend gains an optional `asyncContext` option. Without it, a transaction that is nested after the outer work's first await is no longer rejected: it waits on the scope and never completes. A transaction handle used from an unrelated task while its transaction is active is also accepted. Passing an async context such as `new AsyncLocalStorage()` restores both rejections. `reclaim` and `purgeScope` on the memory backend are now guarded against nesting as well.
  
  The runtime kernel's cursor decoding now rejects padded or out-of-alphabet cursors.
- Updated dependencies [91daccc]
- Updated dependencies [146a2c6]
- Updated dependencies [b614032]
- Updated dependencies [5ce5ef7]
- Updated dependencies [2a84b80]
- Updated dependencies [dc18ffb]
- Updated dependencies [8d9af8c]
- Updated dependencies [9664e6f]
- Updated dependencies [5ea0784]
  - @tuvren/kernel-protocol@0.5.0
  - @tuvren/backend-memory@0.5.0
  - @tuvren/kernel-runtime@0.5.0
  - @tuvren/backend-shared@0.5.0
  - @tuvren/core@0.5.0

## 0.4.0

### Minor Changes

- f202e30: Add `createKernelBarrierControl` to coordinate started operations at transaction-entry barriers by operation handle. The Rust kernel's `conformance` feature provides the corresponding `BarrierControl`.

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

- Updated dependencies [29de200]
- Updated dependencies [0f3e64f]
- Updated dependencies [8639023]
- Updated dependencies [f13a6fe]
- Updated dependencies [31a8ddc]
  - @tuvren/core@0.3.0
  - @tuvren/backend-shared@0.3.0
  - @tuvren/kernel-protocol@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [915ece5]
  - @tuvren/core@0.2.0
  - @tuvren/backend-shared@0.2.0
  - @tuvren/kernel-protocol@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies
  - @tuvren/core@0.1.0
  - @tuvren/core-types@0.1.0
  - @tuvren/kernel-protocol@0.1.0
