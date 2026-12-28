---
job: JOB-10
capabilities: [CAP-068]
boundaries: [BND-18]
view: sequence
certainty: assumed
assumption: "Migrated from markdown; not yet exercised by an integration test."
---
### 4.18 Stale-Execution Preemption Without a Duplicated Side Effect

- **Maps to PRD capability:** CAP-P0-068 (side-effect-once under preemption), supported by the Backend-Authoritative Lease Clock Model and the Side-Effect-Once Under Preemption Model

The store rejects writes from a worker that lost its lease. The receiving system deduplicates any repeated external delivery using the original logical call identity.

```mermaid
sequenceDiagram
participant A as Worker A (run lease holder)
participant Ext as External Side-Effecting System
participant State as Durable State Boundary (shared; authoritative clock)
participant B as Worker B (recovering worker)

A->>State: hold run lease (owner, fencing token, expiry in backend time)
A->>Ext: dispatch non-idempotent call with idempotency identity (turnId, callId)
Note over A: Worker A pauses (GC / partition) before the call returns
State-->>State: lease expires in backend time (not worker wall clock)
B->>State: observe expired lease (backend clock), preempt
State-->>B: mark A's run failed, install new fencing token, return recovery state
B->>State: create replacement run from recovered durable head
A-->>A: resumes; in-flight call to Ext returns
A->>State: attempt to commit result under old fencing token
State--xA: rejected — stale fencing token (durable write fenced)
Note over A: A cannot retry the call after losing authority
B->>State: Recover the original batch, accepted decisions, remaining budget and deadline
B->>Ext: Dispatch only an authorized unresolved call with its original logical identity
Note over B,Ext: The Turn and call keep their identity when ownership changes
Note over B,Ext: A recorded rejection blocks dispatch. Edits survive recovery and completed results stay closed.
Ext-->>B: Return the existing result when the receiver recognizes the key
B->>State: commit result under valid fencing token
Note over A,State: any late client-reported result from A is a proposal; under a stale token it can never mutate committed history
```

An external receiver that ignores the identity can repeat an effect. A lost reply with an uncertain commit requires reconciliation. An expired deadline, stale owner or missing decision cannot authorize dispatch.
