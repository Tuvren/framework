# Spike report: KRT-C004 turn-parent validation at commit and during maintenance

## Effort budget

- **Budget:** 3 story points. Stop when the question is answered or the budget is spent, whichever comes first.
- **Spent:** To be filled during execution. Record any omitted cases if the budget runs out.

## Question

- **Owner:** KRT-C004 (`.constitution/tasks/epics/EPIC-C-kernel-lineage-and-backend-certification.yaml`).
- **Decision this spike must produce:** Under the OD-20 interim clocks, does SQL commit-time turn-parent validation agree with full lineage validation closely enough for KRT-C005 to preserve the existing predecessor rule?
- **Enough evidence:** Identify the smallest shared-head history that separates the checks, or show agreement for both witnesses and their controls on memory, SQLite and PostgreSQL. Record the first differing operation, committed state and maintenance consequences, identify which existing histories are exposed and recommend whether the optimization can proceed. Missing observations are inconclusive, not agreement.

## Context and objective

- **Trigger:** Finding A-04 in `.constitution/reports/audit-2026-12-26-162357-agent-ready-codebases.md` narrows the unreproduced three-turn case in `EPIC-DL#follow-up:c3137867cb27`.
- **Target:** Compare the parent check on a newly written turn with the check on earlier turns that share its start node. Distinguish a clean rejection before commit from a committed history that later fails full validation.
- **Surface:** TypeScript kernel lineage and storage (BND-17 and BND-18), including durable reopen, integrity checks and reclamation. Commit only this report; use disposable scopes and temporary probes, never user histories.

## Codebase baseline

- **State today:** `typescript/kernel/runtime/src/lib/runtime-kernel.ts` and `runtime-kernel-lineage.ts` validate `turn.create` against turns already present. Under `typescript/kernel/backends/`, `sqlite-write-tracker.ts` and `postgres-write-tracker.ts` track written turns and changes to existing heads. `sqlite-transaction-validation.ts` and `postgres-transaction-validation.ts` check those writes and affected dependents, not necessarily an earlier turn whose start matches a new head.
- **Full validation:** `memory-backend.ts` validates the draft before publication. `memory-backend-state.ts` and `memory-backend-lineage.ts` revisit each turn, excluding itself but not necessarily later candidates. The shared `backend-invariant-state-validation.ts` and `backend-invariant-integrity-assertions.ts` likewise revisit earlier turns during full checks in `sqlite-backend.ts` and `postgres-backend.ts`. The audit predicts `turn_parent_required` for the shorter case and the archived follow-up predicts `turn_parent_not_immediate_predecessor` for the longer one. Neither prediction is a database observation.
- **Discovered constraints:** OD-20 is proposed. Retain its interim `tx.now` on shared-lease-clock backends and the injected kernel clock otherwise, with strict timestamp checks, no clamping and no migration. An eligibility or tie change could reject existing histories or admit invalid ones; this spike cannot choose that policy.

## Decisive pilot or probe

- **Revision and environment:** To be filled during execution. Record the revision, runtime and database versions, isolated memory scope, disposable SQLite file and disposable PostgreSQL scope. Use the existing PostgreSQL backend clock injection for `tx.now`. Record actual turn timestamps and identifiers for each trace.
- **Public interface and command:** Use temporary package probes through `RuntimeKernel.turn.create` and `turn.get` with the runtime and backend test targets covered by `bun run nx run-many -t test`. Record the focused invocations during execution. Reuse the advancing head, valid fork and stale same-branch parent controls in `typescript/kernel/runtime/test/runtime-kernel-turn-lineage.test.ts`. Remove temporary probes and disposable state after collecting observations.
- **Two-turn witness:** In separate transactions create parentless A at root R, then create B at R naming A on the same branch before either advances. Read both turns after each attempt. On rejection compare against the preceding committed state.
- **Three-turn witness:** In a fresh scope advance the first turn to a checkpoint, create a second there naming the first, then create a third naming the second at the same start and head before the second advances. Check whether revisiting the second turn changes its apparent immediate predecessor.
- **Comparison:** Run both traces and controls with increasing then equal transaction clocks on each backend. For ties vary identifier order independently of insertion order. At each prefix record creation, readback and any error identifier or reason. Check durable `fsck()` and fresh reopen with repeated reads, and exercise `maintenance.reclaim` on separate disposable copies so a sweep cannot affect later observations. Record the first failure even if reopen prevents further checks.
- **Expected observation:** Separate atomic rejection with unchanged state, a valid round trip, and a successful commit followed by failed full validation. Identify the smallest differing prefix or the limits of demonstrated agreement, the consequence for existing histories and whether affected scopes need assessment before any repair.
- **Observed result:** To be filled during execution.

## Options and trade-offs

- To be filled during execution. Compare preserving the existing rule with routing any disagreement in eligibility, ties or affected-turn coverage for separate correction, using only the observed traces.

## Recommendation

- **Chosen option:** To be filled during execution.
- **Why it fits:** To be filled during execution.
- **Rejected options:** To be filled during execution.

## Downstream impact

- **ADRs to write or update:** To be determined by the kernel owner if the evidence exposes a contract gap.
- **Tickets unblocked:** KRT-C005 only if predecessor eligibility and tie handling are clear and no required correction remains outstanding. The report alone does not authorize the optimization.
- **Work still held:** Hold KRT-C005 if the rule must change. Hold any semantic change, affected-scope scan or data repair for the kernel owner. The separate archive-head versus rewind-without-archive check ordering is not settled by these traces. Replacement ownership does not close the EPIC-DL obligation.
- **Register entry closed:** None. OD-20 remains outside this spike.
- **Tickets to add or split:** To be filled during execution. If reproduced, propose a separate correction covering commit, full validation and maintenance, with assessment of affected histories before any repair.
- **Spec edits required:** Route any required contract change to the kernel owner and Stage 3. This spike changes no production code, conformance plans, tracked compatibility evidence or active specification.
