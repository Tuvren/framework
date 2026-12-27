# Spike report: KRT-C004 turn-parent validation at commit and during maintenance

## Effort budget

- **Budget:** 3 story points. Stop when the question is answered or the budget is spent, whichever comes first.
- **Spent:** About 1 story point of the 3 budgeted (estimate). Completed the requested matrix and stopped at the decision. No existing-scope scan, repair, clock changes, collation survey, concurrency tests or workspace-wide checks.

## Question

- **Owner:** KRT-C004 (`.constitution/tasks/epics/EPIC-C-kernel-lineage-and-lease-results.yaml`).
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

- **Revision and environment:** `379d5ef80969add70e68e1ac47c422c4d98b0cdd`, Bun 1.4.5, Node v26.13.1, SQLite 3.53.2 (`SELECT sqlite_version()` through the package's `better-sqlite3`, not Node's built-in SQLite), PostgreSQL 17.12 (`SHOW server_version` on `tuvren_runtime`). Scope `c004` in a fresh memory store, a fresh `createTempDatabasePath()` directory per SQLite history or a fresh `createPostgresTestBackendOptions()` schema per PostgreSQL history. Reopen reused the exact options, not a newly allocated path or schema. Closed handles, used the SQLite helper's directory teardown and PostgreSQL `afterEach(cleanupAllocatedSchemas)`, and removed probe sources, compiled probes and scratch data.
- **Public interface and command:** Temporary `spike-c004-lineage.test.ts` in each package's `test/` exercised `RuntimeKernel` over unchanged backends. Bun ran memory and PostgreSQL; the compiled SQLite test used `node:test` and imported `../../runtime/dist/index.js` relative to the SQLite package directory. The advancing, fork and stale controls build on `typescript/kernel/runtime/test/runtime-kernel-turn-lineage.test.ts`.
- **Two-turn witness:** In separate transactions create parentless A at root R, then create B at R naming A on the same branch before either advances. Read both turns after each attempt. On rejection compare against the preceding committed state.
- **Three-turn witness:** In a fresh scope advance the first turn to a checkpoint, create a second there naming the first, then create a third naming the second at the same start and head before the second advances. Check whether revisiting the second turn changes its apparent immediate predecessor.
- **Comparison:** Run both traces and controls with increasing then equal transaction clocks on each backend. For ties vary identifier order independently of insertion order. At each prefix record creation, readback and any error identifier or reason. Check durable `fsck()` and fresh reopen with repeated reads, and exercise `maintenance.reclaim` on separate disposable copies so a sweep cannot affect later observations. Record the first failure even if reopen prevents further checks.
- **Expected observation:** Separate atomic rejection with unchanged state, a valid round trip, and a successful commit followed by failed full validation. Identify the smallest differing prefix or the limits of demonstrated agreement, the consequence for existing histories and whether affected scopes need assessment before any repair.
- **Observed result:** Two turns suffice. All three stores committed A. Memory rejected B before publishing it; SQLite and PostgreSQL committed B, returned both turns even after reopen, then failed full validation of **A**. This happened with increasing times and both tied orders. A single turn has no other turn to become its predecessor. The archived case independently reproduced the failure on **B** when C ranked above A and the runtime accepted B as C's parent.

**Focused commands** (worktree root; output redirections omitted). Both builds exited 0. Memory and PostgreSQL exited 0. The first SQLite test invocation exited 1 during compilation of the temporary probe (`TS7034`/`TS7005`, untyped public-read array); after annotating that array the same command exited 0. Each backend produced 19 traces plus 19 independent reclamation replays. The exits reflect probe execution, not a clean integrity result.

```sh
CPU8=/home/oscar/GitHub/Tuvren/framework-worktrees/plans/2026-12-27-audit-waves/wave-tools/cpu8
export C004="$PWD/.cache/roles/scratch/c004"
mkdir -p "$C004"
export TMPDIR="$C004"
"$CPU8" direnv exec . bun run nx run backend-sqlite:build
"$CPU8" direnv exec . bun run nx run kernel-runtime:build
"$CPU8" direnv exec . env TMPDIR="$C004" C004="$C004" bun run nx run kernel-runtime:test --args='./test/spike-c004-lineage.test.ts'
"$CPU8" direnv exec . env TMPDIR="$C004" C004="$C004" bash -c 'cd typescript/kernel/backends/postgres && bun test ./test/spike-c004-lineage.test.ts'
"$CPU8" direnv exec . env TMPDIR="$C004" C004="$C004" bun run nx run backend-sqlite:test
```

**Reading the traces.** A–E denote insertion slots, not literal IDs. `I` = increasing milliseconds, IDs `a,b,c,d,e`; `↑` = tied, same IDs; `↓` = tied, IDs `e,d,c,b,a`; `M` = extra tied three-turn permutation `b,c,a` (C < A < B). All tied `createdAtMs` and `updatedAtMs` were **1000**. The prefix ledger gives both fields for `I`: a create stores its listed time in both fields, an advance changes only the head and `updatedAtMs`. Times on rejected attempts are clock readings only; no rejected row or timestamp was stored.

| Case and last create | Clock | Memory | SQLite | PostgreSQL |
| --- | --- | --- | --- | --- |
| Root B → A | I, ↑, ↓ | R1 | F1 | F1 |
| Archived C → B | I, ↑ | R2 | F2 | F2 |
| Archived C → B | ↓ | R3 | R3 | R3 |
| Archived C → B | M | V | V | V |
| Advancing C → B at Q | I, ↑, ↓ | V | V | V |
| Fork D → C | I, ↑, ↓ | V | V | V |
| Stale fork E → B | I, ↑, ↓ | R3 | R3 | R3 |
| Older main parent C → A | I, ↑ | R3 | R3 | R3 |
| Older main parent C → A | ↓ | V | V | V |

- **V** = committed, valid round trip under the checks run. **R** = last create threw atomically; the preceding turn snapshot was unchanged, including timestamps, and the attempted ID read `null`. R1: `turn_parent_required` on A, candidate B. R2: `memory_backend_turn_parent_not_immediate_predecessor` on B, actual A, expected C. R3: `kernel_runtime_turn_parent_not_immediate_predecessor` on the requested parent, before insertion. For V and R, both durable `fsck()` calls returned `{ok:true}` and each isolated `maintenance.reclaim()` returned all release counts zero, `retainedObjectCount:1`.
- **F** = last create committed and full validation failed. F1: `fsck()` returned `{ok:false}` with reason `turn.parentTurnId must reference the previous semantic turn when one exists`; reclaim **threw** `sqlite_backend_turn_parent_required` or `postgres_backend_turn_parent_required` on A with candidate B. F2: `fsck()` returned `{ok:false}` with reason `turn.parentTurnId must reference the immediately previous semantic turn at record.startTurnNodeHash`; reclaim **threw** `sqlite_backend_turn_parent_not_immediate_predecessor` or `postgres_backend_turn_parent_not_immediate_predecessor` on B, candidates `[a,c]`, stored `a`, expected `c`.
- **All rows:** Every durable reopen succeeded with identical turn reads and timestamps; `fsck()` before close and after reopen matched and never threw. Memory has no durable reopen or SQL `fsck()` observation. Every independent replay matched the original prefixes; after reclaim returned or threw, turn reads still matched the pre-reclaim state. No inference from `health()`.

**Prefix ledger.** Read left to right, appending one turn per successful create. Notation `slot(parent,start→head)@ms` on thread `thread`, branch `main` unless marked `fork`; `–` is null. `P` and `Q` are successive checkpoint hashes. Every nonfinal operation below succeeded on every store. At the last create append the shown row for V or F only; for R retain exactly the prefix. All other IDs read `null` at each step. Public fields matched stored fields at every read.

| Trace | Ordered state changes observed after each call (I times; substitute 1000 for ties) |
| --- | --- |
| All | `A(–,R→R)@1003` |
| Root only | then `B(A,R→R)@1010` |
| All except root | then A head `P` updated `1013` (created `1003`), then `B(A,P→P)@1020` |
| Archived | then `C(B,P→P)@1027` |
| Advancing | then B head `Q` updated `1030` (created `1020`), then `C(B,Q→Q)@1037` |
| Fork and stale fork | then `fork:C(B,P→P)@1028`, then `fork:D(C,P→P)@1035`; stale fork alone then attempted `fork:E(B,P→P)@1042` |
| Older main parent | then `C(A,P→P)@1027` |

**Probe reconstruction** (TypeScript-style pseudocode; each `call` awaits one API invocation, `capture` records a return or the thrown code, message and details without suppressing later reads). Use `TEST_SCHEMA` from `runtime-kernel-test-helpers.ts`. Pass `now` to backend construction; memory and SQLite use the kernel fallback, PostgreSQL captures the injected backend `now` as `tx.now` per transaction. No production clock, lease, validation or sweep behavior changed.

```ts
// For each table row and clock, run twice from empty storage: inspect, then sweep.
let t = 1000
const now = () => t
const call = fn => { if (mode === 'I') ++t; return fn() }
let backend = open() // fresh allocation per run; open() reuses its options
let k = createRuntimeKernel({backend, now})
const schema = await call(() => k.schema.register(TEST_SCHEMA))
const R = (await call(() => k.thread.create('thread', schema, 'main'))).rootTurnNodeHash
async function snapshot() {
  for (const id of ids) record(await call(() => k.turn.get(id))) // five separate calls
  await call(() => backend.transact(async tx => {
    for (const id of ids) record(await tx.turns.get(id)) // includes both times
  }))
}
async function add(id, parent, start, branch = 'main') {
  record(await capture(() => call(() => k.turn.create(id,'thread',branch,parent,start))))
  await snapshot()
}
async function advance(id, start) {
  const run = 'run_' + id
  await call(() => k.run.create(run,id,'main',schema,start,[{id:'checkpoint',deterministic:false,sideEffects:false}]))
  const {turnNodeHash: head} = await call(() => k.run.completeStep(run,'checkpoint'))
  await call(() => k.run.complete(run,'completed'))
  await call(() => k.turn.updateHead(id,head))
  await snapshot()
  return head
}
await add(A,null,R)
if (root) await add(B,A,R)
else {
  const P = await advance(A,R)
  await add(B,A,P)
  if (archived) await add(C,B,P)
  if (advancing) await add(C,B,await advance(B,P))
  if (olderMain) await add(C,A,P)
  if (fork || staleFork) {
    await call(() => k.branch.create('fork','thread',P))
    await add(C,B,P,'fork'); await add(D,C,P,'fork')
    if (staleFork) await add(E,B,P,'fork')
  }
}
if (sweep) {
  record(await capture(() => call(() => k.maintenance.reclaim())))
  await snapshot()
} else if (backend.fsck) {
  record(await capture(() => backend.fsck()))
  await backend.close(); backend = open(); k = createRuntimeKernel({backend,now})
  await snapshot(); record(await capture(() => backend.fsck()))
}
// Close in finally. Compare prefixes across runs and post-maintenance reads to final state.
```

**Why the outcomes differ.** At creation `validateTurnParent` sees only existing turns. Both SQL trackers record the new ID, but queue dependent validation only for an existing head change. The SQL write checks therefore do not revisit A at root or B at P on these inserts. Memory validates the whole draft before publication. Full validation excludes the subject ID, not later turns. At root the presence of B alone makes A's null parent fail. At P, C can displace A when B is checked again. The SQL queries order by `created_at_ms, turn_id`; memory sorts by creation time then `localeCompare`. The ASCII orders tested agreed across backends, not necessarily across all collations.

For `↓`, A=`e` outranks B=`d` at P. The runtime rejects C naming B but accepts C naming A despite B having been inserted later than A. For `M`, B=`c` outranks A=`b` for C's creation, while A still outranks C=`a` on revisiting B. All three stores then accept the archived chain. Thus ties can change both which parent can be named and whether an older link survives. The fork control did not fail merely because several turns shared P.

## Options and trade-offs

- **Preserve the current search and proceed:** avoids delaying the memory work but would encode a choice that rejects histories already readable from both durable stores. Matching today's memory results would not establish that the indexed rule was correct.
- **Hold the index for an owner decision and separate correction:** delays the performance work but allows eligibility, tie semantics, affected-turn coverage and existing-history consequences to be considered together. The observations do not establish which histories should be grandfathered, accepted or rejected.

## Recommendation

- **Chosen option:** Hold KRT-C005 for the kernel owner and Stage 3. When rechecking a turn, may a turn created later whose head equals that start count as its predecessor, including for a parentless turn? When `createdAtMs` ties, what defines “previous” and which ID ordering, if any, governs eligibility and selection across stores? Which earlier links must still be valid at commit?
- **Why it fits:** §5.3 says “immediate previous semantic Turn” and Appendix B requires contiguous same-thread parentage and permits the first fork parent. Neither settles these tie and retrospective eligibility questions. The two durable stores accepted histories that their own full checks rejected even without ties. §9.4 reclamation is not lineage repair.
- **Rejected options:** Do not proceed on the strength of matching point reads, successful reopen or the passing controls. Do not treat either observed validator as the contract.

## Downstream impact

- **ADRs to write or update:** Kernel owner to determine the authority changes for predecessor eligibility and ties; no ADR decision here.
- **Tickets unblocked:** None. KRT-C005 must wait until eligibility, tie handling and the required correction are resolved.
- **Existing histories:** SQLite files and PostgreSQL scopes are exposed to F1 while any other turn in the same thread, on any branch, has its head at a parentless turn's start, whether or not the parentless turn has advanced. For example, parentless A starts at R and advances to P, then a fork at R creates parentless B. Only B's head is at R, yet A fails full validation. In review, memory rejected B's insertion, and the SQLite and PostgreSQL parent-link validators both rejected A without a commit to either SQL store. An ordinary advance of the later turn can clear F1: in the original two-turn witness, both SQL validators accepted A after B advanced away from R. F2 requires a competing head at an earlier turn's start that outranks its recorded parent on recheck. The earlier turn, its recorded parent and the competing head must all be on the same branch. These are state-dependent risks, not a claim that every shared head is invalid. An operator can see normal reads after restart yet receive the F1/F2 reason from `fsck()` and an exception instead of a reclamation summary for the scope. No prevalence estimate or diagnosis of live data was attempted.
- **Work still held:** Hold any semantic change, affected-scope scan or data repair for the kernel owner. The separate archive-head versus rewind-without-archive check ordering is not settled by these traces. Replacement ownership does not close the EPIC-DL obligation.
- **Register entry closed:** None. OD-20 remains outside this spike.
- **Tickets to add or split:** Route a separate correctness ticket covering commit, full validation and maintenance across all three stores, including both witnesses and tie controls. Require an owner-led assessment of affected persisted histories before considering any repair.
- **Spec edits required:** Route any required contract change to the kernel owner and Stage 3. This spike changes no production code, conformance plans, tracked compatibility evidence or active specification.
