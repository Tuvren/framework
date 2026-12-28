---
job: JOB-11
capabilities: [CAP-054]
boundaries: [BND-03, BND-04, BND-08, BND-17, BND-20, BND-01]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.13 Bounded Execution Stops a Runaway Turn Safely

- **Maps to PRD capability:** CAP-P0-054 (and the Security / Reliability NFRs on bounded execution)

```mermaid
sequenceDiagram
participant Framework as Framework Shared Services
participant Runner as Runner Runtime
participant Tooling as Tool Execution Gateway
participant Kernel as Kernel Boundary
participant Telemetry as Telemetry & Observability Boundary
participant Host as Host Integration Boundary

Framework->>Kernel: Persist the original Turn deadline before admitting work
opt Recovery or approval resume
  Kernel-->>Framework: Original deadline, active window and admitted calls
  Framework->>Framework: Check remaining authority and time before dispatch
end
loop each iteration
  Framework->>Framework: check iteration / tool-call / resource budget against configured bounds
  Framework->>Runner: run iteration (within bounds)
  Runner->>Tooling: tool batch
  Tooling-->>Runner: tool results
  Runner-->>Framework: loop decision (continue requested)
end
Framework->>Framework: configured execution bound reached
Framework->>Kernel: Stop new admissions and request a safe terminal outcome
Kernel-->>Framework: Confirm the durable result or leave completion unconfirmed
Framework->>Telemetry: emit bounded-execution telemetry
Framework-->>Host: Return the confirmed outcome or an explicit uncertainty within the finalization bound
```

A handoff or takeover retains the initiating agent’s fixed-window limit and spent slots. A genuine approval resume starts a new segment. Count each admitted server call once, including a middleware-added sibling. An edit or retry of that call consumes no extra slot. Neither segment changes nor an expired rate window reset the Turn deadline or total call limit. Bound finalization and hooks separately. If persistence is uncertain, reconcile the durable status before allowing further execution.
