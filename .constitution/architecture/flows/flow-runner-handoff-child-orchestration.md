---
job: JOB-06
capabilities: [CAP-023, CAP-026, CAP-027, CAP-029, CAP-033]
boundaries: [BND-03, BND-04, BND-16, BND-05, BND-17, BND-19]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.4 Runner Handoff and Documented Child Orchestration

- **Maps to PRD capability:** CAP-P0-023, CAP-P0-026, CAP-P0-027, CAP-P1-029, CAP-P0-033

```mermaid
sequenceDiagram
participant Framework as Framework Shared Services
participant Runner as Runner Runtime
participant Orch as Orchestration Runtime
participant Context as Context Assembly and Engineering
participant Kernel as Kernel Boundary
participant Events as Event Stream Adapter Layer

Framework->>Runner: evaluate current iteration outcome
Runner-->>Framework: resolution = handoff or child delegation
Framework->>Context: build replacement active context for handoff
Context->>Kernel: create new TurnTree with rewritten message set and rebuilt manifest
Kernel-->>Framework: committed handoff checkpoint
Framework->>Orch: spawn child execution handle when delegation is requested
Orch->>Events: emit descendant-attributed orchestration events
Orch-->>Framework: child execution handle, individual result and attributed subtree events
Framework-->>Runner: continue with updated control ownership or child coordination primitives, preserving handoff and nested attribution semantics
```

A handoff transfers control. A delegated worker returns its individual result. The host combines results and decides how a child failure affects sibling work. Observing all descendant events does not make aggregation a durable Step.
