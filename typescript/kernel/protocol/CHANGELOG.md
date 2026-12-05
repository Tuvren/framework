# @tuvren/kernel-protocol

## 0.5.0

### Patch Changes

- 91daccc: Hold checkpoint before-commit faults after the final transactional write, scoped to the armed checkpoint transaction.
  
  Recognize harness-owned process lifecycle controls and add a test-only durable checkpoint fault seam with correlated blocking receipts.
  
  Remove the legacy symbol-keyed fault injection control from publicly constructed SQLite and PostgreSQL backends. Use the kernel testkit fault seam to inject commit faults.
- 5ce5ef7: The kernel backend testkit import path is now free of Node-only APIs. Importing the kernel protocol, runtime, testkit, shared backend and memory backend entries pulls in no `node:` or `bun` specifiers and uses no Node or Bun globals.
  
  `@tuvren/backend-shared` adds `createBackendTransactionGuard`, the transaction reentrancy guard the kernel backends now share. It also adds the experimental `@tuvren/backend-shared/bench` subpath: the benchmark helpers moved there, and `readSampleCount` now takes its value as an argument.
  
  The memory backend gains an optional `asyncContext` option. Without it, a transaction that is nested after the outer work's first await is no longer rejected: it waits on the scope and never completes. A transaction handle used from an unrelated task while its transaction is active is also accepted. Passing an async context such as `new AsyncLocalStorage()` restores both rejections. `reclaim` and `purgeScope` on the memory backend are now guarded against nesting as well.
  
  The runtime kernel's cursor decoding now rejects padded or out-of-alphabet cursors.
- dc18ffb: Follow the canonical kernel packet in the certification-authority test: assert the `kernel.codec` catalog, move the legacy composites to the temporary legacy packet, and restore the plan error-code guard. No runtime surface of this package changed.
- 8d9af8c: Use the shared backend clock for the default reclamation horizon and document the transaction clock contract.
- 9664e6f: Support per-process barrier participants and add a worker-clock expiry negative control for shared-backend conformance. Add test-only coverage for `@tuvren/kernel-protocol`; its public surface is unchanged.
- 5ea0784: Refresh the dependency and development toolchain versions used to build and verify these packages. Preserve the existing Tuvren APIs, kernel protocol, and durable data formats.
- Updated dependencies [5ea0784]
  - @tuvren/core@0.5.0

## 0.4.0

### Patch Changes

- 8a76b87: Return unique tree.diff changedPaths in ascending unsigned UTF-8 byte order, including paths with supplementary Unicode characters. Document the canonical result order in the kernel protocol and forward native diff results through the TypeScript conformance adapter without sorting.
  
  Emit the canonical turn_node_thread_mismatch, run_lease_owner_mismatch, and run_lease_token_mismatch error codes from @tuvren/kernel-runtime. Native errors now reach conformance unchanged; consumers matching the previous kernel_runtime-prefixed codes must update their handlers.
  
  Recognize canonical lease-fence errors in @tuvren/runtime so execution fails with runtime_execution_lease_lost and discards late runner output. The error-code change requires a minor release under ADR-0069 decision 3.
- 104052b: Cover the syscall concurrent-writer certification plan and its barrier steps in the kernel certification authority test. The published protocol surface is unchanged.
- Updated dependencies [8c5da7a]
- Updated dependencies [1b2e3a9]
- Updated dependencies [98d14f4]
  - @tuvren/core@0.4.0

## 0.3.0

### Minor Changes

- f13a6fe: Apply lint cleanup to the kernel protocol and runtime. Protocol repository and syscall callables use property signatures, which reject implementations with narrower input parameters under strict function checking. Protocol `hashKernelRecord` and `hashTurnTreeIdentity` report invalid inputs through Promise rejection instead of synchronous throws; validation codes, messages, order, and canonical identities are preserved.
  
  The SDK re-exports `RuntimeBackend`, `RuntimeKernel`, and `RuntimeKernelRunLiveness`; their callable properties enforce the same strict input-parameter variance.
  
  Runtime `verdicts.compose` reports malformed-input failures through Promise rejection instead of synchronous throws. Verdict priority, returned values, and error values are preserved. Runtime async iteration remains lazy and sequential, preserving transaction writes and lineage reads.

### Patch Changes

- 8639023: Toolchain preparation moves TypeScript and JSON formatting and import organization to native Oxfmt and prepares the OXC toolchain (ADR-0070, KRT-BP003/KRT-BP004). These public packages receive the mechanical reformat and import-organization output and the supporting configuration edits. Parsed authority, public APIs, signatures, stored encodings, and runtime behavior are unchanged.
  
  Telemetry codegen passes the JSON attribute artifact and the TypeScript helper to Oxfmt in one invocation. The shipped preset ignores generated directories, so only the JSON artifact matches and Oxfmt normalizes its layout. The JSON path stays in the invocation as the required matched file. The ignored TypeScript helper, parsed values, and runtime behavior remain unchanged. A second generator and formatter pass produces no diff.
- Updated dependencies [29de200]
- Updated dependencies [0f3e64f]
- Updated dependencies [8639023]
  - @tuvren/core@0.3.0

## 0.2.0

### Patch Changes

- 915ece5: Record public package changes since 0.1.0. `@tuvren/core` and `@tuvren/sdk`
  add the optional `AgentConfig` sanitization hook and error codes.
  `@tuvren/backend-postgres` replaces blob-per-scope persistence with
  relational row-per-record storage and changes the default schema from
  `public` to `tuvren_kernel`. Existing default-schema hosts must pass
  `schemaName: "public"`; a selected legacy schema migrates on first open.
  Downgrades aren't supported. The remaining package entries cover additions,
  fixes, and internal updates.
- Updated dependencies [915ece5]
  - @tuvren/core@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies
  - @tuvren/core@0.1.0
