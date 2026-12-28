---
job: JOB-09
capabilities: [CAP-057, CAP-058, CAP-061, CAP-062]
boundaries: [BND-07, BND-04, BND-13, BND-14, BND-08]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.15 Invocation-Time Binding, Policy, and Provider-Native Attribution

- **Maps to PRD capability:** CAP-P0-057, CAP-P0-058, CAP-P0-061, CAP-P1-062

```mermaid
sequenceDiagram
  participant Model as Model (via Provider Gateway)
  participant Runner as Runner Runtime
  participant Resolver as Binding & Endpoint Resolver
  participant Pol as Capability Policy Engine
  participant Server as Tool Execution Gateway (Tuvren-server)
  participant Prov as Provider Gateway (provider-native/mediated)
  participant Events as Event Stream / Telemetry
  Model-->>Runner: Model-visible tool call against an exposed surface
  Runner->>Resolver: Resolve the admitted tool to its configured capability, class and endpoint
  Resolver->>Pol: Invocation-time policy (approval, credential boundary, idempotency, risk)
  Pol-->>Resolver: Admit or deny
  alt Tuvren-server binding
    Resolver->>Server: Dispatch; full lifecycle owned by Tuvren
    Server-->>Events: Tuvren-owned invocation events (full lifecycle)
  else Provider-native or provider-mediated binding
    Resolver->>Prov: Enable/configure; provider owns execution
    Prov-->>Events: Provider-attributed events from provider-exposed results only
  end
  Note over Resolver,Events: Every model-visible call resolves to a policy-checked capability invocation against a known execution class
```

A denied or unavailable route ends in a typed outcome. Preserve the admitted identity even when the provider uses an alias. For provider-controlled execution the host can gate the declaration and observe reported results only.
