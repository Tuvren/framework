---
id: ADR-0087
status: accepted
date: 2026-12-28
certainty: settled
evidence:
  kind: ruling
  ref: .constitution/reports/2026-12-28-interview-realign.md
  date: 2026-12-28
  note: "OD-15, OD-17 through OD-19, OD-22, OD-26, OD-27, OD-32, OD-33, OD-48 and OD-49. Independent authentication of stored measurements remains open under OD-50."
---

# Version policy and the evidence a certificate supports

## Context

[The December decisions](../../reports/2026-12-28-interview-realign.md) resolve the provisional version, selection, concurrency and evidence rules applied during the kernel migration and EPIC-E. They refine ADR-0076 through ADR-0079 and ADR-0081, ADR-0082 and ADR-0084. The [owner’s scope decision](../../reports/2026-12-28-interview-realign.md#od-27) also governs subsequent release planning under ADR-0069.

## Owner-controlled stabilization

Keep Tuvren-owned semantic versions on `0.y.z` until the owner verifies stability and explicitly approves 1.0. A breaking change on that line increments the minor and resets the patch. Follow the owning artifact’s existing rule for other changes. Public package releases follow ADR-0069. A packet, catalog or plan changes independently of an implementation version. A prior rule calling a change major classifies its compatibility impact and cannot itself authorize 1.0.

The five current artifacts below had already used a 1.x label. Continue their pre-stability series without reusing the previous 0.x version. Count each provisional 1.x minor line, including 1.0, from the last 0.x minor. The merged core packet began on the provisional line.

| Authority | Last earlier 0.x | Provisional label | Corrected label |
|---|---|---|---|
| [Shared core packet](../../../spec/core/authority-packet.json) | No earlier minor | 1.8.0 | 0.9.0 |
| [Kernel packet](../../../spec/kernel/authority-packet.json) | 0.16.0 | 1.3.0 | 0.20.0 |
| [Kernel operation catalog](../../../spec/conformance/kernel/operations.json) | 0.4.0 | 1.2.0 | 0.7.0 |
| [Extended lifecycle plan](../../../spec/conformance/engine/plans/runtime-api-lifecycle-extended.json) | 0.5.0 | 1.0.0 | 0.6.0 |
| [Orchestration plan](../../../spec/conformance/engine/plans/runtime-api-orchestration.json) | 0.3.0 | 1.0.0 | 0.4.0 |

Regenerate all dependent modules and compatibility evidence. The [machine authority guard](../../../tools/scripts/authority-guardrails/authority-guardrails.ts) checks versioned packet, catalog, plan, suite, identity recipe and fixture set documents under `spec/`. The guard concerns repository authority. Preserve external standards, dependency versions, on-wire field names, published tags and historical evidence.

## Selection and concurrency

- **OD-15.** Use the canonical kernel catalog’s closed `kernel.mutant.activation` control. An activation report cannot replace a designated behavioral failure.
- **OD-18 and OD-19.** Protocol 0.2.0 defines the wire vocabulary. Require method families according to declared capabilities and storage. Reject unsupported operations with the proper protocol error. A missing claimed method is a failure. The seven legacy edge cases use `kernel.edge-validation.composite` until EPIC-DJ can remove them. Keep transitional evidence separate from certification.
- **OD-17 and OD-22.** Require both native transaction-entry receipts before releasing either writer. Inside one process, test both release orders and require the matching winner at the reviewed serialization point. Across processes, require one successful commit, one safe conflict and a consistent final head regardless of winner. Keep the missing observed reverse winner visible without making an uncontrolled schedule a pass condition. The runner owns process routing, collection, server-clock comparisons and per-profile bundles. A real server-clock observation must be distinguished from a worker clock by controlled skew.
- **OD-26.** For each intermediate crash point on SQLite and PostgreSQL, require activation at the genuine seam, matching receipts, passing baselines and failure of the designated pending-node assertion. The leaked node proves sensitivity to one rollback defect per claim. The attempted separate head commit failed native validation. Independent sensitivity of the head, lineage and visibility assertions remains unproved. Preserve those limits in the obligation record.
- **OD-32 and OD-33.** Keep the cross-language persistent-reopen profile minimal. SQLite and PostgreSQL cover reopened lease, run-liveness and thread-time fields at the backend interface. Introduce an optional shared profile when another durable port needs it. Keep native mutation isolation in package tests for both durable backends and point to them from the obligation map once delivered. Serializing observations cannot preserve caller references.

## Recording results

**OD-48.** A harness or interop process that produces unusable output stops publication, including during an intentional failing-evidence refresh. This includes malformed output, an absent report and a nonzero exit contradicting a passing report. Preserve the previous complete generation and local diagnostic logs. A list of scheduled checks cannot establish that any of them ran. A usable structured failure remains a measured result under the existing refresh rules.

Keep the [staged publication protocol](../../../tools/scripts/compatibility-report.ts). Validate the generation before promotion, serialize cooperating publishers and keep checking read-only. Recovery recognizes the layouts that interrupted publication can leave. It assumes cooperating writers and atomic renames. It provides neither a provenance guarantee nor power-loss recovery. Keep bounded failure descriptors and replay commands in tracked reports and raw streams in ignored logs. Keep plan-backed results attributable to their adapter, packet, plan and version. The README support table derives from selections and evidence. Projection checks must run both before and after references are resolved.

**OD-49.** A verification invocation may share only complete passing control groups whose certificate inputs, working directory and child environment agree. The pre- and post-run host checks may force another execution. A difference in those host checks alone cannot fail a valid run. The host is assumed stable during the invocation. There is no cross-invocation reuse. [KRT-E008](../../evidence/KRT-E008/contract-run-summary.json) measured reuse across two real consumers. Equality across all three consumers is a separate measurement.

**OD-50 remains open.** Check consistency with authorities outside the generation, including verdicts, selected plans, inventories and summaries. Do not represent that check as independent authentication of a measured value. Decide whether stronger evidence is needed through the [register](../../reports/open-decisions.yaml) before adding an attestation or a second release gate.

## Alternatives and consequences

Treating a protocol revision as universal support forces meaningless operations on narrower stores. Removing legacy checks today would discard coverage while three ports still depend on them. Equating process release order with the database winner would make correct behavior fail under legitimate scheduling. Requiring every assertion to detect a separate injected fault would change the certification threshold. Inferring failures for planned checks would invent outcomes. Sharing solely by certificate input ignores host differences, while rerunning all eligible controls repeats expensive work.

The recorded rulings establish requirements. Existing reports and the source code remain the evidence of which changes have landed. In particular, the interop capture path, the durable mutation tests and the full control-reuse comparison require follow-up work.
