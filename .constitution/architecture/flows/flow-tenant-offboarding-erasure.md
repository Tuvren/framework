---
job: JOB-10
capabilities: [CAP-066, CAP-067, CAP-064, CAP-065]
boundaries: [BND-03, BND-17, BND-18]
view: sequence
certainty: assumed
assumption: "OD-03 confirms the Scope boundary. Concurrent closure, key erasure and retirement still need evidence across supported stores."
---
### 4.17 Tenant Offboarding and Right-to-Erasure (Crypto-Shredding + Reclamation)

- **Maps to PRD capability:** CAP-P0-066 (reachability-based reclamation mechanism), CAP-P0-067 (crypto-shredding erasure of sensitive untrusted-edge payloads), in service of CAP-P0-064/CAP-P0-065 (scope + isolation-by-construction)

The host defines the Scope and owns its keys. Tuvren coordinates retirement of the whole Scope. Sensitive payloads become unreadable when the host destroys the corresponding keys. Reclamation separately releases unreachable state. A host that needs independent erasure within one Scope owns that policy and mechanism.

```mermaid
sequenceDiagram
participant Host as Host (owns tenancy + retention policy)
participant Keys as Host Key Store (host-owned)
participant Framework as Framework Shared Services
participant Kernel as Kernel Boundary
participant State as Durable State Boundary (scoped)

Host->>Framework: Begin closing one Scope
Framework->>Kernel: Reject new work and drain or cancel active work under host policy
Kernel->>State: Enforce the write cutoff and record retirement
Host->>Keys: destroy the Scope's payload-encryption key(s)
Note over Keys: sensitive untrusted-edge payloads (provider/client/MCP/tool results, carried continuity artifacts) become unrecoverable ciphertext — lineage hash structure unchanged
Host->>Framework: request reclamation for the Scope (mechanism call; host supplied the retention decision)
Framework->>Kernel: invoke reachability reclamation for the Scope
Kernel->>State: mark state reachable from live roots (non-archived branch heads, thread roots, active-run staged work)
Note over Kernel,State: grace-windowed — never sweeps state a live execution lease may still reference
Kernel->>State: sweep only unreachable durable state within the Scope
State-->>Kernel: reclaimed; reachable lineage and audit shape preserved
Kernel-->>Framework: reclamation summary (released vs retained)
Framework-->>Host: durable state reduced; erased payloads unrecoverable; remaining history still verifiable
Note over Host,State: A retired Scope cannot reopen. The host can request final maintenance.
```

If closure or key destruction cannot be confirmed, surface the incomplete operation. A cleanup failure must never reopen the Scope or affect a different Scope.
