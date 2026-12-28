---
job: JOB-05
capabilities: [CAP-005, CAP-008, CAP-013, CAP-014, CAP-016, CAP-017, CAP-019]
boundaries: [BND-01, BND-03, BND-04, BND-08, BND-06, BND-17, BND-18, BND-19]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.2 Tool Approval Pause and Exact Resume

- **Maps to PRD capability:** CAP-P0-005, CAP-P0-008, CAP-P0-013, CAP-P0-014, CAP-P0-016, CAP-P0-017, CAP-P0-019

```mermaid
sequenceDiagram
participant Host as Host Integration Boundary
participant Framework as Framework Shared Services
participant Runner as Runner Runtime
participant Tooling as Tool Execution Gateway
participant Ext as Extension Runtime
participant Kernel as Kernel Boundary
participant State as Durable State Boundary
participant Events as Event Stream Adapter Layer

Framework->>Runner: submit tool batch from current iteration
Runner->>Tooling: resolve, validate, and classify tools
Tooling->>Ext: evaluate aroundTool and approval policies
Tooling->>Tooling: execute auto-approved tools
Tooling->>Kernel: incrementally stage completed tool results
Kernel->>State: durably record completed staged results
Tooling-->>Runner: partial results + approval request for pending tools
Runner-->>Framework: resolution = pause(approval required)
Framework->>Kernel: stage paused runtime status + manifest, complete paused Run
Kernel->>State: checkpoint partial batch into new TurnNode
Framework->>Events: emit approval.requested then paused turn.end
Host->>Framework: resolveApproval(decisions)
Framework->>Kernel: Record each decision and any edited input under the original call identity
Kernel->>State: Persist accepted decisions before dispatch and close the paused Run
Framework->>Kernel: create replacement Run from pause TurnNode
Framework->>Runner: Resume the original sequential order with decisions and prior results intact
Runner->>Tooling: Skip completed calls, honor rejection, and wait at the next unresolved gate
Tooling->>Kernel: stage resumed tool results
Kernel->>State: commit resumed results and new history point
Framework->>Events: emit approval.resolved and resumed execution events
Framework-->>Host: Continue the same Turn with the original deadline
```

Recovery must preserve a decision on C while B is unresolved, even when A and C were decided together. A later gate sees edited input. If the decision write cannot be confirmed, recover the durable outcome before dispatch. The host and runner still own rejection-only continuation policy.
