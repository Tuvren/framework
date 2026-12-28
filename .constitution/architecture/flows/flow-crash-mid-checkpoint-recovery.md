---
job: JOB-01
capabilities: [CAP-002, CAP-005, CAP-006]
boundaries: [BND-03, BND-17, BND-18]
view: sequence
certainty: assumed
assumption: "Existing checkpoint tests cover interruption around commit. The compound hard-failure transition and durable predecessor order still require shared recovery evidence."
---
### 4.11 Crash Mid-Checkpoint and Clean Recovery (Fault-Injection-Verified)

- **Maps to PRD capability:** CAP-P0-005, CAP-P0-006 (and the sharpened Reliability NFR: resume-or-fail-clean under fault injection)

```mermaid
sequenceDiagram
participant Verify as Recovery Verification Harness
participant Framework as Framework Shared Services
participant Kernel as Kernel Boundary
participant Fault as Fault-Injection Seam
participant State as Durable State Boundary
participant NewProc as Recovered Runtime Instance

Framework->>Kernel: checkpoint iteration (stage results + manifest + status)
Kernel->>Fault: begin atomic checkpoint commit
Verify->>Fault: inject crash mid-commit
Fault--xState: commit interrupted before durable completion
Note over Fault,State: atomic commit either fully lands or does not land; no torn TurnNode
NewProc->>Kernel: restart and open the same branch
Kernel->>State: read last durable committed TurnNode + recoverable staged work
State-->>Kernel: committed head + any recoverable staged results
Kernel-->>NewProc: distinguish committed progress from incomplete work
NewProc->>Framework: resume only unfinished work, or fail the run cleanly
Framework-->>Verify: recovered head is consistent; no partial or corrupt lineage
Note over Verify,NewProc: conformance asserts resume-or-fail-clean across every supported backend capability
```

### Hard failure and lineage

A checkpoint advances both the Branch and Turn positions atomically. On a hard iteration failure, the kernel checks ownership and the expected positions, fails the Run and restores both positions to the last stable state in one transaction. Retain the original cause and call identifiers. Partial failed work must never become a readable live or archived Branch. A deliberate rewind of committed work retains ordinary archival behavior.

After a lost acknowledgement, consult durable state before retrying. A stale worker cannot overwrite a successor’s progress. Ordinary interruption of a checkpoint still follows its own rollback or recovery rule.

Predecessors must have been created earlier. Use the same durable order for admission, reopen, full integrity checks and reclamation, even when timestamps tie. Shared stores supply transaction time for all kernel-stamped writes. Embedded stores use the injected clock. Reject a timestamp regression without manufacturing a later timestamp.
