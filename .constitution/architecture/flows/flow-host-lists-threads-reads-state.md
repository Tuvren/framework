---
job: JOB-03
capabilities: [CAP-039, CAP-043, CAP-044, CAP-045, CAP-046, CAP-047]
boundaries: [BND-01, BND-03, BND-17, BND-18]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.8 Host Lists Threads and Reads State at a Chosen TurnNode

- **Maps to PRD capability:** CAP-P0-039, CAP-P0-043, CAP-P0-044, CAP-P0-045, CAP-P0-046, CAP-P0-047

```mermaid
sequenceDiagram
participant Host as Host Integration Boundary
participant Framework as Framework Shared Services
participant Kernel as Kernel Boundary
participant State as Durable State Boundary

Host->>Framework: listThreads(cursor?, filter?)
Framework->>Kernel: thread.list(options)
Kernel->>State: enumerate threads within advertised capability
State-->>Kernel: Thread identifiers in creation-time order with one deterministic tie order for listing and seeking
Kernel-->>Framework: enumerated threads and the kernel’s opaque continuation
Framework-->>Host: thread page and a filter-bound cursor preserving that continuation
Host->>Framework: listBranches(threadId)
Framework->>Kernel: branch.list(threadId)
Kernel-->>Framework: branch identifiers and head TurnNode hashes
Framework-->>Host: branches
Host->>Framework: getTurnHistory(threadId, branchId, beforeCursor?, limit?)
Framework->>Kernel: Validate the requested Branch and locate the resume anchor on its current lineage
Kernel-->>Framework: Walk backward from the head or from the predecessor of the validated anchor
Framework-->>Host: Yield snapshots lazily and expose an SDK-issued opaque continuation
Host->>Framework: getTurnState(threadId, branchId, turnNodeHash)
Framework->>Kernel: node.get + tree.resolve + store.get for required paths
Kernel-->>Framework: state at TurnNode composed from kernel primitives
Framework-->>Host: TurnSnapshot (state values, manifest, lineage)
Host->>Framework: readBranchMessages(branchId)
Framework->>Kernel: branch.get + tree.resolve(messages) + store.get(each message)
Kernel-->>Framework: ordered durable messages
Framework-->>Host: TuvrenMessage[] for the branch
```

A Thread listing binds its cursor to the original filter. Use the exact UTF-8 bytes of the Thread ID to break timestamp ties in both sorting and seeking. Reject incompatible cursors or changed filters.

A history cursor belongs to its Thread and Branch across reopening. Reject malformed continuations and anchors removed by a rewind. Never silently start over or treat a different lineage as a continuation.
