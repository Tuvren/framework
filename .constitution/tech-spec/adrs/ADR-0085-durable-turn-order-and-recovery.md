---
id: ADR-0085
status: accepted
date: 2026-12-28
certainty: settled
evidence:
  kind: ruling
  ref: .constitution/reports/2026-12-28-interview-realign.md
  date: 2026-12-28
  note: "OD-20, OD-24, OD-29 and OD-30, OD-34 and OD-45 through OD-47. Implementation and cross-language evidence remain separate."
---

# Durable Turn ordering and recovery

## Context

Two Turns at the same starting node were enough for SQLite and PostgreSQL to commit history that later failed validation and reclamation. The [lineage investigation](../../spikes/SPK-KRT-C004.md) also found that identifier order can change which links survive a tied timestamp. The [failure investigation](../../spikes/SPK-KRT-DM001.md) found no single operation for failing a Run and restoring both positions. [EPIC-B](../../tasks/completed/EPIC-B-bounded-resumable-turns.yaml) closed several live recovery paths while identifying gaps in grouped decisions, handoffs and replacement workers.

This decision refines ADR-0043, ADR-0050, ADR-0052, ADR-0082 decision 13 and ADR-0083 decision 4. It preserves the distinction between an attempted call, a durable decision and an externally deduplicated effect.

## Storage responsibility

1. **OD-34.** Within the relevant Thread, record a durable order of successfully created Turns. Only earlier Turns may be predecessors. Use the same order for admission, reopen, integrity checks and reclamation. Preserve ordinary lineage eligibility, fork rules and stale-parent rejection. An identifier, insertion order of a returned collection or timestamp cannot substitute for the recorded order. Rollback must not leave a phantom predecessor. This rule is independent of the display order for listing Threads.
2. **OD-20.** Use one clock source for kernel-stamped durable values in a transaction. A backend offering the shared lease clock supplies its transaction clock. Otherwise use the injected kernel clock. Reject regressing updates without clamping or partial writes. The [PostgreSQL clock tests](../../../typescript/kernel/backends/postgres/test/backend-postgres.lease-clock.test.ts) exercise skew and regression. Neither a clock reading nor a lease establishes creation order.
3. **OD-29 and OD-30.** Preserve rejection of nested transactions across suspension and unrelated access to a live transaction handle. Independent callers still queue. Supply causal context in first-party hosts where available, keeping platform imports outside portable modules. Default construction requires the full protections. Without support, fail configuration unless the host explicitly selects limited portable mode. That mode protects synchronous entry and invalidates handles at settlement. It cannot distinguish unrelated callers from nested work after suspension. Test both modes and disclose their separate guarantees. [Current guard](../../../typescript/kernel/backends/shared/src/lib/backend-transaction-guard.ts)

The owner confirmed that the affected pre-1.0 stores have no deployed data requiring migration. Use a fresh format with an explicit incompatibility outcome for old stores. Do not infer an order for legacy records or silently discard them.

## Run and framework responsibility

- **OD-24.** Specify one kernel operation for failing the Run and restoring the stable Branch and Turn heads in a single transaction. Ordinary checkpoints advance both heads. The failure transition validates ownership, the fencing token, the expected positions and the stable target. It must never roll back a successor. Record the failure cause and call identities without making the abandoned partial iteration available as a live or archived Branch. Preserve explicit archival rewind for valid committed history. Resolve ambiguous replies through durable state. Retain the first fatal cause and attach later diagnostics separately.
- **OD-45.** Metadata-only finalization reads metadata. A hook or another consumer requesting a body must surface the corresponding missing-content or erasure error. A loss after last use may first surface on a later read.
- **OD-46.** Persist the original Turn deadline before admitting work. Enforce it through startup, approval waits, handoff and replacement. Reconstruct only the remaining budget in a trustworthy clock domain. Check it before dispatch. Expiry closes admission and excludes late callbacks. Bound finalization and hooks separately. If commit status is unconfirmed at that bound, expose uncertainty to the caller, reconcile the durable result and prevent premature redispatch. A timeout alone proves neither commit nor rollback.
- **OD-47.** Durably record decisions against the original Turn, batch and logical call before acting on them. Protect edited inputs like other sensitive payloads. Preserve the assistant’s order for a sequential batch even when a decision covers nonadjacent calls. A later gate must see the retained edit. A rejection stays closed and a stored result stays complete. A decision can survive a pause without authorizing a different route. Check policy again at dispatch. Preserve the host and runner’s rejection-only continuation policy.
- **Server admission.** The initiating agent supplies the fixed-window configuration. Carry the window and spent admissions across handoff and takeover. Start fresh on a genuine approval resume or normal window expiry. A newly admitted server call costs one slot, including a middleware-added sibling. Edits, retries and restoration of an existing admission cost no additional slot. Never reset the Turn-wide deadline or total call limit as a side effect.
- **External delivery.** The existing [owner ruling on redispatch](ADR-0052-side-effect-once-under-preemption-idempotency-envelope.md) still applies. A fenced worker stops. A replacement presents the original logical identity for authorized unresolved work. The receiver owns deduplication. New durable approval records determine which calls are still authorized.

## Alternatives considered

Sorting by timestamp and identifier cannot recover creation order. Clamping disguises a backward clock. Relying on an explicit token alone does not distinguish causal reentry from an independent caller. Treating post-suspension protection as optional by default permits a hanging nested call. A second rewind transaction exposes failed work between commits, even when it moves both heads together. Restarting the execution budget permits repeated renewal. Keeping group decisions in memory loses them on takeover. Reading every message at completion adds history-dependent work and leaves the next loss undetected.

## Consequences and acceptance

The decisions are binding. Their implementation remains incomplete. Extend the kernel packet, record grammar, catalog, transport and shared plans before requiring new behavior of a port. Keep host decisions, policy and deadlines above the transport boundary. Specify the record representation, clock conversion, atomic retry outcomes, bounded finalization settings and observable uncertainty in the owning contracts before implementation. Honor the package compatibility process for intentional breaks.

Prove ordered predecessors across the full investigation matrix before resuming KRT-C005 through KRT-J006. Exercise the KRT-DM003 replacement in KRT-K005 against readers, crashes on both sides of commit, lost acknowledgements, stale owners and the next Turn. Cover the ordinary handoff and first approved-result failures from EPIC-B. Remove expectations of the incidental secondary mismatch only when the atomic transition works. Cover takeover during a grouped decision, a second gate after an edit, repeated ownership changes and admission at expiry. Package tests must exercise the transaction guards after suspension and in genuinely unrelated tasks.

## Physical application on 2026-12-30

The [kernel packet](../../../spec/kernel/authority-packet.json) and [record grammar](../../../spec/kernel/cddl/kernel-records.cddl) place creation order beside the Turn. Commit both together and discard draft positions on rollback. Native ordered journals must preserve surviving order through reclamation. Derive transient memory predecessor lookups from authoritative order and recheck affected links on head changes.

For ordinary tracked [checkpoints](../../../go/kernel/kernel_runtime.go), Go, Dart and Python [reserve the validated Turn move](../../../go/kernel/turn.go) and retain its admitted timestamp with the pending operation. They publish conditionally against the expected Branch head and reconcile the reserved move before clearing its marker, without adopting a sibling’s or successor’s work. [TypeScript](../../../typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts) moves the Branch and Turn heads in the enclosing transaction. Atomic hard failure and recovery remain with EPIC-K.

Apply the [transaction guard](../../../typescript/kernel/backends/shared/src/lib/backend-transaction-guard.ts) across suspension except in explicitly limited portable memory mode. The [SQL formats](../data-models/README.md#35-official-persistent-backend-schemas) refuse incompatible Turn history without modification. This limits [ADR-0067](ADR-0067-postgres-relational-row-per-record-storage.md) snapshot import to stores without Turns.

Serialize the [Scope lifecycle](../../../spec/kernel/bindings/typescript.md) with writes. Closure cuts off application writes and retirement is irreversible. Calling `purgeScope()` from any state removes content and retains the retirement record. This storage operation alone does not establish Erasure. This qualifies the removal rule in [ADR-0051](ADR-0051-data-lifecycle-reachability-reclamation-and-crypto-shr.md). EPIC-L owns host policy and keys.
