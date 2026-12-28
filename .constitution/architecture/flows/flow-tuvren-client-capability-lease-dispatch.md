---
job: JOB-09
capabilities: [CAP-063, CAP-061]
boundaries: [BND-01, BND-13, BND-15]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.16 Tuvren-Client Capability Lease and Dispatch

- **Maps to PRD capability:** CAP-P1-063, CAP-P0-061

```mermaid
sequenceDiagram
  participant Host as Host Integration Boundary
  participant Resolver as Binding & Endpoint Resolver
  participant Client as Client Endpoint Boundary
  participant Endpoint as External Client Endpoint
  participant Events as Event Stream / Telemetry
  Host->>Client: Register endpoint and observe availability through the SDK
  opt Client disconnects
    Host->>Client: Detach endpoint
  end
  Resolver->>Client: Tuvren-client binding for a capability invocation
  Client->>Client: Check lease + endpoint availability
  alt Endpoint available
    Client->>Endpoint: Dispatch invocation envelope (orchestration owned by Tuvren)
    Endpoint-->>Client: Client-reported result (partial observability)
    Client-->>Events: Tuvren-orchestrated, client-executed invocation event
  else Endpoint unavailable
    Client-->>Resolver: Typed unavailable-binding outcome (no block, no double-dispatch)
  end
  Note over Client,Endpoint: Late or stale results after lease expiry are ignored and cannot mutate the invocation
```

Registration determines which tools can be advertised. Availability determines whether a registered call can be dispatched. A detached client receives no further dispatches. Tuvren owns lease checks and stale replies, while the host supplies the actual connection.
