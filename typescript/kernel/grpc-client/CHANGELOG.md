# @tuvren/kernel-grpc-client

## 0.5.0

### Patch Changes

- 5ea0784: Refresh the dependency and development toolchain versions used to build and verify these packages. Preserve the existing Tuvren APIs, kernel protocol, and durable data formats.
- Updated dependencies [91daccc]
- Updated dependencies [5ce5ef7]
- Updated dependencies [dc18ffb]
- Updated dependencies [8d9af8c]
- Updated dependencies [9664e6f]
- Updated dependencies [5ea0784]
  - @tuvren/kernel-protocol@0.5.0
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

## 0.3.0

### Patch Changes

- 8639023: Toolchain preparation moves TypeScript and JSON formatting and import organization to native Oxfmt and prepares the OXC toolchain (ADR-0070, KRT-BP003/KRT-BP004). These public packages receive the mechanical reformat and import-organization output and the supporting configuration edits. Parsed authority, public APIs, signatures, stored encodings, and runtime behavior are unchanged.
  
  Telemetry codegen passes the JSON attribute artifact and the TypeScript helper to Oxfmt in one invocation. The shipped preset ignores generated directories, so only the JSON artifact matches and Oxfmt normalizes its layout. The JSON path stays in the invocation as the required matched file. The ignored TypeScript helper, parsed values, and runtime behavior remain unchanged. A second generator and formatter pass produces no diff.
- a32e1e7: Apply lint fixes to the gRPC kernel client while preserving its public API and runtime behavior.
- Updated dependencies [29de200]
- Updated dependencies [0f3e64f]
- Updated dependencies [8639023]
- Updated dependencies [f13a6fe]
  - @tuvren/core@0.3.0
  - @tuvren/kernel-protocol@0.3.0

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
  - @tuvren/kernel-protocol@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies
  - @tuvren/core@0.1.0
  - @tuvren/kernel-protocol@0.1.0
