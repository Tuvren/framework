# Codebase Constitutional Audit Report: agent-ready-codebases

- **Timestamp** 2026-12-26-162357, America/Santiago (UTC−03), generated with `date +"%Y-%m-%d-%H%M%S"` at audit start
- **Target commit** `32fe18d86bcafd73adb240083ee68d85340aa72a` on `master`, also the commit of annotated tag `v0.5.0`
- **Audit depth** deep, recursive, read-only on code and active specifications
- **Validate summary** 1 error, 0 warnings, 0 informational findings. STR-008 stopped normal validation before content checks. A separate layout preview returned 0 errors, 4 warnings and 113 informational findings. The working layout remains unchanged.
- **Lens** The supplied *Designing Agent-Ready Codebases* guide, the repository’s operating rules and the audit-improvements skill

## Executive summary

**A turn can report a timeout after the tool has already run.** The existing approval test advances the clock past expiry and checks the failed result. It checks the execution flag only before approval. The resumed handle carries the old deadline, yet the runtime can dispatch the approved call before checking it. Start with [A-06](#a-06). Require zero invocations, no durable tool result and a branch ready for a new turn. Include a just-in-time approval to prove the correction still permits valid work.

This is the central agent-readiness problem in Tuvren. A local success can hide a different result at the next boundary. An SDK can return a first page while losing the server continuation. A stream can emit a valid event with an ambiguous resume position. A checker can report success from an old executable or a partial result. The most useful change is to make the correct state easy to construct and the wrong outcome visible in the first relevant check.

**84 ranked findings** cover 28 high, 51 medium and five low impact cases. Each has evidence, an owner or proposed route, a change risk and a test that distinguishes success from the suspected failure. Of these, 82 have high confidence in the observed code path or inventory. Two consequences still need a discriminating trace, [A-04](#a-04) and [A-21](#a-21). The ranking includes proof gaps, known work and operating guidance. It does not represent 84 reproduced incidents.

**Keep the existing strengths.** Thirteen authority packets, 53 plans and 894 distinct checks give the five language lines a common basis. All 1,624 compact check rows map to a current plan and check. Of 10,678 nested rows marked pass, eight were conditional branches that did not apply. All 20 public package records match 0.5.0. These are stored results and registry observations. No fresh runtime or release gate was run.

**Strengthen the feedback loop alongside the fixes.** The installed Bun and TypeScript checkers agree on a clean source baseline. Two additional checks can start with zero diagnostics at this revision. A broader six-option trial yields 792 distinct diagnostic sites in 166 files. One points directly to the discrepancy between a fresh in-memory event and its SSE projection in [A-31](#a-31). The [compiler measurements](#compiler) distinguish test assumptions, type precision and real behavior. The [boundary audit](#boundaries) finds zero product-source project crossings alongside specific gaps in the rules that should keep them out.

**123 primary assumed records were checked individually.** Repository evidence settles 67 at the stated scope, contradicts 24, and leaves 32 partial or pending. The [register](#assumptions) accounts for 291 other assumed records, bringing the total to 414. No certainty field changed. A test can establish implementation behavior while a decision, transition or broader guarantee remains open.

### Where to start

| Responsible area | Findings to read together | First proof and permanent protection |
|---|---|---|
| Runtime and SDK | [A-06](#a-06), [A-07](#a-07), [A-08](#a-08), [A-32](#a-32) | Observe actual invocations across a pause, hold an asynchronous operation through cancellation and resume an untouched batch tail. Give deadlines, admission and budget accounting explicit owners. |
| Storage and interop | [A-01](#a-01), [A-02](#a-02), [A-03](#a-03), [A-24](#a-24), [A-29](#a-29) | Read two real remote pages. Compare equal-time pages and complete listings. Observe both durable heads, ownership, staging and reopened state after failure. |
| Streaming, hosts and providers | [A-11](#a-11), [A-12](#a-12), [A-17](#a-17), [A-18](#a-18), [A-31](#a-31) | Compare the exact resumed suffix and the presence of event fields through projection. Exercise the real pinned provider with offline I/O. |
| Contracts and verification | [E-01](#e-01), [D-03](#d-03), [D-04](#d-04), [D-06](#d-06), [D-18](#d-18) | Validate emitted objects and reject a contradictory verdict, a truncated replay and a plan linked to the wrong packet through the intended assertion. |
| Developer workflow | [G-01](#g-01), [G-03](#g-03), [D-02](#d-02), [G-04](#g-04), [G-08](#g-08), [H-05](#h-05) | Begin without ignored outputs. Change a single selected packet, a secondary test route, a tooling type and one adapter’s formatting. Require early, specific feedback. |
| Architecture and releases | [D-08](#d-08), [D-09](#d-09), [D-16](#d-16), [D-17](#d-17), [F-03](#f-03) | Change a reachable alias, compile an installed consumer and check imports, exports and workflow revisions at their actual boundaries. |
| Native ports | [A-27](#a-27), [A-28](#a-28), [A-30](#a-30), [D-11](#d-11), [I-04](#i-04) | Exercise the native API before the new binding. Check atomic creation, caller-owned data, typed fields, unrepaired recovery and ordered ancestry. |
| Product and planning | [H-03](#h-03), [G-07](#g-07), [J-02](#j-02), [owner handoff](#handoff) | Correct public assurance, restore validation and link delivered obligations. Keep OD-23 and OD-24 with the owners of validation and the two-head failure transition. |

[Guide assessment](#guide) · [Ranked findings](#findings-table) · [Detailed cases](#detailed-findings) · [Measurements](#method) · [Native ports](#native-ports) · [Proof map](#proof) · [Assumptions](#assumptions) · [Obligations](#obligations) · [Direction and handoff](#handoff)

<a id="guide"></a>

## How the supplied guide applies here

The supplied guide places architecture first, then deterministic checks, runtime or formal verification, targeted prose and human review (`Agent_Ready_Codebases_Guide.md:18-51`). The practical question is what still depends on a contributor remembering context. The seven layers below identify the protection already present and the next failure each should prevent. The checklist then applies them to actual changes.

### Seven layers of enforcement

| Guide layer | Existing protection | Highest-value change and observable failure |
|---|---|---|
| 1. Codebase shape | Port-owned specifications, 30 TypeScript workspace manifests, explicit exports, typed runtime results and narrow transport. | Separate terminal states, opaque resume positions and admitted capability IDs at construction. Require nonzero page sizes at native entry. A-01, A-11, A-22, A-29. |
| 2. Static analysis | Source-only checks, native lints, AST-based host import checks, schema generation and a curated public snapshot. | Resolve type queries and wildcard exports, follow reachable public declarations and check every tools file. Start missing-field checks at the Python step record and fresh event. A-30, A-31, D-08, D-16, D-17, G-03. |
| 3. Testing | Shared plans, native tests, negative controls, foreign backend and packed-consumer evidence. | Move the decisive assertion across the boundary. Count invocations after approval, cross gRPC for paging and require a deliberately wrong observation to fail the designated assertion. A-06, A-02, D-15, D-18. |
| 4. Formal methods | Existing structured plans and state transitions give a small, concrete starting point. No tracked Lean, TLA+, Alloy or SMT model was identified by extension. | Enumerate bounded traces for A-24 and A-11 first. Require the known counterexample to fail before using a model as evidence. No general formal-methods rollout is justified. |
| 5. Runtime | Receipts, process epochs, backend clock brackets, reusable CLI probes, transcript replay and typed terminal results. | Separate an attempted operation from a completed effect. Observe handle settlement, the pre-pause budget, both durable heads, late events and the operation actually timed. A-07, A-32, D-01, D-13. |
| 6. Feedback loop | `bun run check`, kernel lanes, phased release verification, logs, two CI jobs and an owner-triggered registry workflow. | Prove clean builds, cache invalidation and complete routing. Keep success output compact while retaining failure evidence. Test reproducible workflow inputs. G-01, D-02, G-04, G-09, F-03. |
| 7. Agent judgment | The repository has deliberate authority, service and evidence rules. Several gates already teach valid alternatives. | Keep decisions about protocol compatibility and launch scope with owners. Derive volatile facts, test the remaining instructions and retire proven stale guidance. H-04 through H-06, G-06, J-02. |

### Nine checklist decisions

| Question from the guide | Judgment | Evidence and smallest durable intervention |
|---|---|---|
| Boundaries | Strong physical ownership, selective enforcement | Keep the port model. All 58 projects have layer and boundary tags. Discovery enforces a subset. Of 94 cross-project source imports, every one is in adapters or the kernel testkit. Start with resolved host imports in D-16. Preserve shared verification. See the [scope counts](#boundaries). |
| Public surfaces | Real export maps, incomplete freeze | Public archives contain their declared targets. D-08 demonstrates a different gap inside the stable type graph. Require a reachable-alias mutation to fail before trusting a green snapshot. |
| Teaching errors | Useful precedents | `tools/scripts/host-boundary-gate.ts:267-277` points to SDK imports. `tools/scripts/api-freeze-gate.ts:469-499` distinguishes drift classes. Name the missing producer, approved fixture directory or explicit alias in G-01, G-05 and D-17. |
| High-judgment primitives | Inconsistent timer ownership | `typescript/host/remote-session/src/lib/remote-client-session.ts:83-100` exposes a clock. The runtime combines injected time with separate ambient timers. Put deadline, remaining budget and cancellable waits under one owner. Preserve the backend clock for shared leases. Avoid global bans on clocks in bindings, tests and telemetry. |
| Pattern hygiene | Mixed guidance during planned transitions | DQ separated six temporary plans. D-06 shows the active documentation generator still teaches them. Correct the generator before DJ retires the old examples. H-06 covers misleading new-project instructions. Keep the [lint transition](#lint-policy) explicit. |
| Hermetic feedback | Multiple protections, incomplete prerequisite and input closure | Use clean-output and warm-cache checks in G-01, G-04 and G-08. Require reviewed action revisions in F-03. Use the session helper in H-05. Keep startup out of runners. |
| Runtime proof | Strong drivers with uneven feature coverage | Index existing commands by user outcome and required evidence. The [proof map](#proof) shows missing end-to-end observations, including four host reads and the installed declaration check. |
| Regression locks | Substantial control suite with blind spots | D-04, D-05 and D-13 identify empty, self-graded or instrumentation-only outcomes. Use a wrong but plausible result as a negative control and require the intended assertion to fail. |
| Evaluated prose | No tracked blinded instruction evaluation was found | `AGENTS.md` is 106 lines, including 75 bullet lines. `CLAUDE.md` is a symlink. Length alone cannot predict task success. Compare the current guidance with a version that links to tested commands and keeps only irreducible judgment. Use the evaluation below. |

### What should be hard to get wrong

**Keep the deep boundaries.** Deleting the shared verifier would disperse selection, comparison, receipt handling and evidence grading across five implementations. Deleting `createTuvren` would expose runner registration, precedence and disposal to every host. Both pass the deletion test. A wrapper that recreates a transport cursor, a second decision table for fault reachability or a second computation of expected replay length adds a competing interpretation. Remove that interpretation at its source. See A-02, A-26 and D-04 for the exact call paths.

**Prefer narrow types and constructors.** Use a lease-bearing running variant with terminal transitions that erase ownership, an opaque kernel continuation kept distinct from the host envelope, and separate admitted capability and display name fields. Preserve the vendor-specific translation inside the provider bridge. Runtime validation still matters at data-only boundaries. Enforce the wire representation by validating emitted values at the consuming boundary.

**Give each clock a defined job.** Turn deadlines, rate windows and backend leases have different owners. The runtime passes an injected `now` for timestamps, deadlines and telemetry, yet server admission calls `tryAcquire()` without a timestamp. The limiter uses `Date.now()`. Decide explicitly whether the injected clock should govern that window. Preserve the separate backend lease clock. If the limiter receives explicit times, its initial `windowStart = 0` matters. With one call per 100 ms, a first use at 90 followed by 100 currently resets the window after only 10 ms. Exercise 90, 100, 189 and 190 against the documented first-call rule. This is an internal explicit-time case. The normal wall-clock path does not start at epoch zero. Also correct the invalid negative-budget example. An initial zero count already meets a negative cap. See `typescript/runtime/src/lib/server-rate-limiter.ts:18-58`, `typescript/runtime/src/lib/runtime-core-options.ts:144-148`, `typescript/runtime/src/lib/runtime-core-runner-support.ts:191-219`, `typescript/runtime/src/lib/tool-execution-resolution.ts:171-175`, `typescript/core/src/lib/runtime-contract-shapes.ts:648-667` and `typescript/runtime/src/lib/runtime-core-liveness.ts:236-257`.

**Reuse a test clock only for the behavior it models.** The identical FIFO helpers in `typescript/host/remote-session/test/remote-client-session-failures.test.ts:72-109` and `typescript/host/remote-session/test/remote-client-session.test.ts:128-165` could share one local implementation. They ignore delay length. A-12 needs controlled reader progress and D-15 needs a dispatch barrier. Neither can be proved by advancing that FIFO. Publish helpers through `@tuvren/framework-testkit` only when the same semantics recur across packages.

**Teach the correction when a check fails.** Examples of actionable diagnostics are “The durable crash suite needs `kernel-typescript-conformance-adapter:build` before it launches `dist/host.mjs`”, “This replay expectation was derived from the receiving socket. Compare against the retained frames from the first socket” and “The stable export `InputSignal.parts` reaches the changed alias `NonEmptyArray`. Review the public type change.” Keep rule text near the checker. Use the repository’s approved OXC preset unchanged.

**Use a small deterministic model where interleaving matters.** For A-24 enumerate one active run, two heads, a staged result, a reader and a crash before and after each commit. Compare each observable projection with the owner-approved stable state. For A-11 use two starts of one turn, an approval, zero or one checkpoint and a bounded queue. A retained cursor must return the exact later suffix. An evicted or ambiguous cursor must take the specified fallback. For A-12 enumerate staggered pulls and closes on three consumers, requiring progress once all claimed open queues have capacity. A model validates an invariant only after the authority owner chooses the permitted outcomes. Preserve the shortest failing traces as shared scenarios where portable, otherwise as native tests.

**Generate small histories and keep the shortest disagreement.** A discarded prototype compared 70 states and caught a missed ordered-path chunk at the promotion threshold (`.constitution/research/108-git-faithful-blob-persistence.md:1104-1120,1242-1247`). The prototype was reverted. Current PostgreSQL persistence uses relational rows under ADR-0067. Carry forward the invariant. Compare a sequence of deltas with full construction of the same tree in independent stores. A matching key in one store can skip the second write (`typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:838-856`). Exercise flat-to-chunked promotion, repeated keys, rollback and equal timestamps. Reopen durable stores. Compare memory, SQLite and PostgreSQL by observable results, respecting declared variation in opaque cursors, generated identifiers and clock authority. Also read the referenced chunks through the SPI where supported (`spec/kernel/bindings/typescript.md:41,68-69`). `tree.manifest` and `tree.resolve` both use the stored manifest (`typescript/kernel/runtime/src/lib/runtime-kernel.ts:748-768` and `typescript/kernel/runtime/src/lib/runtime-kernel-storage.ts:459-465`), so agreement alone can hide a missing chunk. Record the seed and operation sequence, reduce a failure to a minimal trace and keep the portable expectation in its owning conformance plan. A-03, A-04, A-28 and C-01 are concrete seeds.

**Check codecs in their own languages.** Existing positive and rejection vectors are valuable. Extend them with deterministic generated round trips over supported values and rejection cases at representation boundaries. Keep ordinary local tests for aliasing that cannot survive transport. Retain shared fixtures as the authority and require independent implementation agreement for any promoted canonical vector. Reuse `rust/kernel/tests/identity_vectors.rs:325-337`, `go/kernel/fixtures_test.go:195-228`, `python/kernel/tests/test_cbor.py:122-198` and `dart/kernel/test/cbor_test.dart:97-153`. A named testing library is optional. The evidence to preserve is the failing input, expected observation and minimal reproduction.

**Evaluate remaining prose without changing code in this audit.** On isolated, equivalent checkouts compare current and shortened guidance for four tasks drawn from real changes. Use a host import correction, an added tool suite, an altered adapter binding and a fresh kernel check. Randomize instruction assignment and blind the reviewer to the variant. Score the presence of the required proof, correct authority placement, attempts to edit generated evidence directly, first actionable diagnostic and time to a valid result. Keep essential safety and owner rules in both variants. Retain extra prose only if it improves repeated outcomes. No evaluation result is claimed.

**Scale after the evidence is trustworthy.** Block new instances with the narrow checks first. Repair current examples and reachability second. Prove a full single-change path with stored observations third. Expand parallel work last. Independent read-only investigations can run concurrently now. Mutating generation, shared Cargo outputs and service-dependent runs still need the repository’s isolation rules.

## Findings table

Rank reflects impact, effort, confidence and change risk together. IDs stay stable for discussion. Small checks that prevent a repeat can precede larger high-impact corrections. Start the decisions for A-23 and A-24 early. The ranking guides attention while the approved execution sequence remains in force. Each title links to the detailed case. The first location is an entry point into the evidence.

**Impact** is high for an integrity problem, a blocked supported workflow or a gate that can materially misstate readiness. Medium means a narrower path, a diagnosability or cost issue, or incomplete proof. Low means limited scope and a compensating check or clear workaround. **Effort** is S, M or L, roughly one, two to three, or five-plus Stage 4 points. **Risk** rates what a repair could break. **Confidence** is HIGH for a checked source path or direct inventory and MED for a consequence needing a discriminating runtime trace. No LOW-confidence suspicion is ranked.

| # | Finding | Category | Impact | Effort | Risk | Confidence | Evidence |
|---|---|---|---|---|---|---|---|
| 1 | [A-06 · An approval can dispatch work after the turn has expired](#a-06) | A · Correctness | HIGH | S | MED | HIGH | `typescript/runtime/src/lib/runtime-core.ts:682-690` |
| 2 | [A-01 · Rewinding a branch with an active lease rejects the failed run](#a-01) | A · Correctness | HIGH | S | LOW | HIGH | `typescript/runtime/src/lib/runtime-core.ts:657-668` |
| 3 | [G-01 · Kernel verification consumes an adapter it no longer builds](#g-01) | G · Developer tooling | HIGH | S | LOW | HIGH | `tools/scripts/verify-kernel.ts:98-185` |
| 4 | [D-03 · The compact evidence checker can accept a contradictory assertion](#d-03) | D · Behavior verification | HIGH | S | LOW | HIGH | `tools/scripts/compatibility-report.ts:1129-1174` |
| 5 | [A-03 · Memory pagination compares equal-time IDs two ways](#a-03) | A · Correctness | HIGH | S | LOW | HIGH | `typescript/kernel/backends/memory/src/lib/memory-backend.ts:631-645` |
| 6 | [H-03 · The README equates legacy passes with present certification](#h-03) | H · Documentation | HIGH | S | LOW | HIGH | `README.md:16` |
| 7 | [G-07 · The current validator stops before checking the constitution](#g-07) | G · Developer tooling | HIGH | S | LOW | HIGH | `.constitution/constitution.yaml:1` |
| 8 | [A-12 · Three staggered stream readers can stall despite free capacity](#a-12) | A · Correctness | HIGH | S | MED | HIGH | `typescript/streaming/core/src/lib/stream-core.ts:204-222` |
| 9 | [A-28 · Caller-owned ordered lists remain mutable inside stored trees](#a-28) | A · Correctness | HIGH | S | LOW | HIGH | `go/kernel/kernel_runtime.go:125-150` |
| 10 | [G-03 · A type error confined to a tooling script can miss both standard gates](#g-03) | G · Developer tooling | HIGH | M | LOW | HIGH | `package.json:20` |
| 11 | [D-02 · Project coverage hides six unrouted tooling suites](#d-02) | D · Behavior verification | HIGH | M | LOW | HIGH | `tools/scripts/verify.ts:355-478` |
| 12 | [D-15 · Lease loss can precede dispatch in the late-result test](#d-15) | D · Behavior verification | MED | S | LOW | HIGH | `typescript/conformance-adapter/src/framework-adapter-recovery-scenarios.ts:809-825` |
| 13 | [A-31 · A fresh turn has different resume markers in memory and over SSE](#a-31) | A · Correctness | MED | S | LOW | HIGH | `typescript/runtime/src/lib/runtime-core-startup.ts:264-278` |
| 14 | [G-04 · Cached conformance omits inputs read by the harness](#g-04) | G · Developer tooling | MED | S | LOW | HIGH | `nx.json:16-19` |
| 15 | [D-14 · The MCP smoke can pass on its own missing-tool diagnostic](#d-14) | D · Behavior verification | MED | S | LOW | HIGH | `tools/scripts/repl-host-interop-smoke.ts:297-351` |
| 16 | [G-08 · An adapter-only Rust edit can miss formatting until full verification](#g-08) | G · Developer tooling | MED | S | LOW | HIGH | `tools/scripts/check.ts:102-145` |
| 17 | [G-02 · The serial diagnostic setting breaks the parallel cancellation fixture](#g-02) | G · Developer tooling | MED | S | LOW | HIGH | `AGENTS.md:48` |
| 18 | [D-17 · The public naming check misclassifies type-only exports and comments](#d-17) | D · Behavior verification | MED | S | LOW | HIGH | `tools/scripts/kraken-surface-gate.ts:17-30` |
| 19 | [F-03 · Workflow actions can change between rehearsal and release](#f-03) | F · Dependencies | MED | S | LOW | HIGH | `.github/workflows/release.yml:31-41` |
| 20 | [H-05 · Two startup instructions expose different database readiness behavior](#h-05) | H · Documentation | MED | S | LOW | HIGH | `AGENTS.md:51` |
| 21 | [A-08 · Sequential approval drops the unvisited tail of a batch](#a-08) | A · Correctness | HIGH | M | MED | HIGH | `typescript/runtime/src/lib/tool-execution-batch.ts:76-95` |
| 22 | [A-02 · The SDK loses the Rust service’s continuation token](#a-02) | A · Correctness | HIGH | M | MED | HIGH | `typescript/runtime/src/lib/durable-reads.ts:163-227` |
| 23 | [E-01 · Closed schemas omit scope, tool attribution and the audit event](#e-01) | E · Architecture | HIGH | M | MED | HIGH | `spec/core/typespec/main.tsp:150-156` |
| 24 | [A-17 · The pinned Responses model cannot use the advertised mediated MCP path](#a-17) | A · Correctness | HIGH | M | MED | HIGH | `bun.lock:440` |
| 25 | [A-18 · A streamed continuity value can be replaced by its diagnostic copy](#a-18) | A · Correctness | HIGH | M | MED | HIGH | `spec/providers/authority-packet.json:91` |
| 26 | [C-03 · A schema reused on a later turn can be compiled again and rejected](#c-03) | C · Performance | HIGH | M | MED | HIGH | `typescript/runtime/src/lib/runtime-core-startup.ts:203-209` |
| 27 | [A-09 · A parent stops forwarding a grandchild when the middle worker ends](#a-09) | A · Correctness | HIGH | M | MED | HIGH | `typescript/runtime/src/lib/orchestration-runtime-node.ts:567-600` |
| 28 | [E-02 · Testkit wrappers assume native repositories are plain objects](#e-02) | E · Architecture | HIGH | M | MED | HIGH | `typescript/kernel/protocol/src/lib/kernel-types.ts:846-883` |
| 29 | [D-08 · The API freeze misses types reachable through stable exports](#d-08) | D · Behavior verification | HIGH | M | MED | HIGH | `tools/scripts/api-freeze-gate.ts:34-54` |
| 30 | [D-06 · Documentation coverage cites the wrong packet for 91 claims](#d-06) | D · Behavior verification | HIGH | M | MED | HIGH | `.constitution/reports/epic-ad-docs-to-authority-coverage-matrix.json:6821-6828` |
| 31 | [A-07 · A deadline signals cancellation but can leave the handle pending](#a-07) | A · Correctness | HIGH | M | HIGH | HIGH | `typescript/runtime/src/lib/runtime-core.ts:719-734` |
| 32 | [A-11 · A resumed turn reuses the original stream position](#a-11) | A · Correctness | HIGH | M | HIGH | HIGH | `spec/conformance/engine/plans/runtime-api-callables-extended.json:526-540` |
| 33 | [A-24 · Hard iteration failure can expose a checkpoint and leave two heads apart](#a-24) | A · Correctness | HIGH | L | HIGH | HIGH | `typescript/runtime/src/lib/runtime-core-runner.ts:383-407` |
| 34 | [A-23 · The SDK and direct runtime disagree on plain tool schemas](#a-23) | A · Correctness | HIGH | L | HIGH | HIGH | `typescript/sdk/src/lib/schema-authoring.ts:296-326` |
| 35 | [A-04 · SQL commit checks and full lineage checks can disagree](#a-04) | A · Correctness | HIGH | L | HIGH | MED | `typescript/kernel/runtime/src/lib/runtime-kernel.ts:773-815` |
| 36 | [I-04 · Three scheduled bindings lack the required ordered ancestor walk](#i-04) | I · Product direction | HIGH | M | MED | HIGH | `spec/conformance/kernel/profiles.json:59` |
| 37 | [A-27 · A branch collision leaves a new thread behind in Go and Dart](#a-27) | A · Correctness | HIGH | M | MED | HIGH | `go/kernel/kernel_runtime.go:309-357` |
| 38 | [H-01 · The kernel packet teaches the retired effect identity](#h-01) | H · Documentation | MED | S | LOW | HIGH | `spec/kernel/authority-packet.json:229` |
| 39 | [A-05 · Step completion returns a storage-only lease field](#a-05) | A · Correctness | MED | S | LOW | HIGH | `typescript/kernel/runtime/src/lib/runtime-kernel-storage.ts:792-836` |
| 40 | [A-29 · A zero page size reaches Rust without a defined rejection](#a-29) | A · Correctness | MED | S | LOW | HIGH | `rust/kernel/src/memory.rs:588-600` |
| 41 | [G-05 · A read-only adapter check waits behind artifact regeneration](#g-05) | G · Developer tooling | MED | S | LOW | HIGH | `tools/scripts/check.ts:47-75` |
| 42 | [A-20 · The first-party MCP client drops cooperative cancellation](#a-20) | A · Correctness | MED | S | LOW | HIGH | `typescript/runtime/src/lib/tool-execution-single.ts:240-265` |
| 43 | [A-26 · The process-only testkit inventory advertises unreachable faults](#a-26) | A · Correctness | MED | S | LOW | HIGH | `typescript/kernel/certification/memory.ts:26-46` |
| 44 | [F-01 · The validator trial is still listed as pending after a measured failure](#f-01) | F · Dependencies | MED | S | LOW | HIGH | `.constitution/tech-spec/stack.yaml:62-69` |
| 45 | [B-01 · Fallback diagnostics can enter tracked compatibility evidence](#b-01) | B · Defensive handling | MED | S | LOW | HIGH | `tools/scripts/compatibility-report.ts:2043-2048` |
| 46 | [A-10 · A first late claim on a completed worker’s own stream can hang](#a-10) | A · Correctness | MED | S | LOW | HIGH | `typescript/runtime/src/lib/orchestration-runtime.ts:139-142` |
| 47 | [A-16 · A routine status command can make a valid transcript fail replay](#a-16) | A · Correctness | MED | S | LOW | HIGH | `typescript/host/repl/src/lib/repl-shell.ts:408-419` |
| 48 | [F-02 · The planned Bazel bootstrap mirrors an obsolete native toolchain](#f-02) | F · Dependencies | MED | S | LOW | HIGH | `.constitution/tasks/epics/EPIC-CC-bazel-bootstrap.yaml:71-77` |
| 49 | [G-06 · Fixed Bazel acceptance counts omit a project and two Rust tests](#g-06) | G · Developer tooling | MED | S | LOW | HIGH | `.constitution/tasks/epics/EPIC-CL-bazel-project-discovery.yaml:35-38` |
| 50 | [D-09 · The packed probe leaves installed declarations unchecked](#d-09) | D · Behavior verification | MED | S | LOW | HIGH | `.constitution/tasks/completed/EPIC-DN-publish-backend-testkit.yaml:267-274` |
| 51 | [I-03 · The backend guide needs to distinguish opt-outs from certification](#i-03) | I · Product direction | MED | S | LOW | HIGH | `.constitution/prd/capabilities.yaml:32-42` |
| 52 | [C-01 · Each ordered append copies the accumulated path again](#c-01) | C · Performance | MED | S | LOW | HIGH | `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:789-806` |
| 53 | [A-22 · Provider invocation events can lose the declared capability ID](#a-22) | A · Correctness | MED | S | MED | HIGH | `spec/providers/typespec/main.tsp:166-189` |
| 54 | [A-14 · A thrown socket send can defeat session reattachment](#a-14) | A · Correctness | MED | S | MED | HIGH | `typescript/streaming/ws/src/lib/ws-session-transport.ts:169-180` |
| 55 | [A-15 · Binary file events change shape on WebSocket delivery](#a-15) | A · Correctness | MED | S | MED | HIGH | `typescript/runtime/src/lib/runtime-core-events.ts:198-207` |
| 56 | [D-04 · A WebSocket reconnect check accepts a truncated replay](#d-04) | D · Behavior verification | MED | M | LOW | HIGH | `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:721-745` |
| 57 | [D-05 · Frame fixture agreement is counted as an implementation result](#d-05) | D · Behavior verification | MED | M | LOW | HIGH | `typescript/conformance-adapter/src/framework-adapter-session.ts:538-576` |
| 58 | [D-18 · Recorded framework passes leave assertion sensitivity unmeasured](#d-18) | D · Behavior verification | MED | M | LOW | HIGH | `tools/conformance/meta-conformance/negative-control-config.ts:15-61` |
| 59 | [D-07 · Individual results omit packet identity and plan version](#d-07) | D · Behavior verification | MED | M | LOW | HIGH | `.constitution/architecture/boundaries.yaml:873-876` |
| 60 | [D-10 · Two registration passes prove only that a decoder rejects duplicates](#d-10) | D · Behavior verification | MED | M | LOW | HIGH | `go/kernel-conformance-adapter/operations_runtime.go:383-399` |
| 61 | [D-16 · The host import guard checks names without resolving all engine references](#d-16) | D · Behavior verification | MED | M | LOW | HIGH | `tools/scripts/host-boundary-gate.ts:86-103` |
| 62 | [I-05 · The proving host exposes one of its five declared durable reads](#i-05) | I · Product direction | MED | M | LOW | HIGH | `.constitution/architecture/flows/flow-reference-host-proves-sdk.md:3` |
| 63 | [G-09 · Verification replays all successful output before the final summary](#g-09) | G · Developer tooling | MED | M | LOW | HIGH | `tools/scripts/verify.ts:848-855` |
| 64 | [A-32 · Server call accounting depends on approval and handoff order](#a-32) | A · Correctness | MED | M | MED | HIGH | `typescript/core/src/lib/runtime-contract-shapes.ts:645-691` |
| 65 | [A-19 · MCP invalid output can be reported as a transport error](#a-19) | A · Correctness | MED | M | MED | HIGH | `bun.lock:638` |
| 66 | [E-03 · The proving host and client setup examples teach unsupported imports](#e-03) | E · Architecture | MED | M | MED | HIGH | `tools/scripts/host-boundary-gate.ts:51-55` |
| 67 | [D-12 · Ordinary syscall steps do not get the same input checks as starts](#d-12) | D · Behavior verification | MED | M | MED | HIGH | `tools/conformance/harness/core/certification-rules.ts:1360-1381` |
| 68 | [A-30 · The Python kernel can store a step missing a required field](#a-30) | A · Correctness | MED | M | MED | HIGH | `python/kernel/src/tuvren_kernel/runtime.py:638-675` |
| 69 | [D-13 · The post-commit memory recovery claim has only an activation control](#d-13) | D · Behavior verification | MED | M | MED | HIGH | `spec/conformance/kernel/negative-controls.json:431-482` |
| 70 | [D-11 · Legacy recovery probes repair progress before they observe it](#d-11) | D · Behavior verification | MED | M | MED | HIGH | `python/kernel/src/tuvren_kernel/fault_injection.py:226-228` |
| 71 | [A-25 · A failed refresh can leave evidence and matrix from different runs](#a-25) | A · Correctness | MED | M | MED | HIGH | `tools/scripts/compatibility-report.ts:2731-2752` |
| 72 | [A-13 · Returning an unstarted adapter leaves its upstream branch claimed](#a-13) | A · Correctness | MED | M | MED | HIGH | `typescript/streaming/sse/src/lib/stream-sse.ts:110-145` |
| 73 | [I-01 · A new history iterator cannot obtain an opaque resume cursor](#i-01) | I · Product direction | MED | M | MED | HIGH | `typescript/core/src/lib/runtime-execution-contract-shapes.ts:214-229` |
| 74 | [D-01 · Run and model spans measure different operations from their labels](#d-01) | D · Behavior verification | MED | M | MED | HIGH | `typescript/runtime/src/lib/runtime-core-telemetry.ts:396-446` |
| 75 | [C-04 · Finalization rereads the active conversation for metadata](#c-04) | C · Performance | MED | M | MED | HIGH | `typescript/runtime/src/lib/runtime-core-head-state.ts:140-162` |
| 76 | [C-02 · A point read can rescan every pair of turns in memory](#c-02) | C · Performance | MED | M | MED | HIGH | `typescript/kernel/runtime/src/lib/runtime-kernel.ts:531-536` |
| 77 | [C-05 · Verification repeats six overlapping negative-control profiles](#c-05) | C · Performance | MED | M | MED | HIGH | `tools/scripts/verify-kernel.ts:198-216` |
| 78 | [J-02 · Three completed replacements still lack source-level resolution evidence](#j-02) | J · Assumptions | MED | M | MED | HIGH | `.constitution/tasks/critical-path.md:126-139` |
| 79 | [I-02 · Current binding selection is narrower than the capability model](#i-02) | I · Product direction | MED | L | HIGH | HIGH | `typescript/core/src/lib/capability-shapes.ts:128-137` |
| 80 | [H-06 · Authoring guides prescribe retired lint steps and omit a live generator output](#h-06) | H · Documentation | LOW | S | LOW | HIGH | `docs/guides/add-a-driver.md:50` |
| 81 | [A-21 · Structured stream validation treats a provider-only prelude as a client call](#a-21) | A · Correctness | LOW | S | LOW | MED | `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:380-403` |
| 82 | [H-02 · The composition guide promises a live MCP registry refresh](#h-02) | H · Documentation | LOW | S | LOW | HIGH | `.constitution/tech-spec/contracts/README.md:1797` |
| 83 | [H-04 · Agent guidance and contract companions still carry stale facts](#h-04) | H · Documentation | LOW | S | LOW | HIGH | `AGENTS.md:19` |
| 84 | [J-01 · The raw status definition predates explicit unsupported checks](#j-01) | J · Assumptions | LOW | S | LOW | HIGH | `.constitution/tech-spec/adrs/ADR-0031-raw-compatibility-status-uses-four-truthful-states.md:5-12` |

## Detailed findings

Each decisive check describes future work. Direct measurements appear in the [evidence section](#method). A historical decision explains intent. Where no ticket is scheduled, the named owner is a recommended route.

**Ranks 1–11 · Start with observable failures and misleading checks** · [Back to the ranking](#findings-table)

<a id="a-06"></a>

### [A-06] An approval can dispatch work after the turn has expired

The replacement handle inherits the old deadline. Its startup path checks cancellation, then executes approved tools before entering the loop that arms and checks the deadline. A tool can perform an external action and the host can still receive a timeout. The existing test checks its execution flag only before resuming. Fresh execution also publishes the start and enters the asynchronous `beforeTurn` hook before the normal loop arms the bound. The hook can finish the turn without reaching the loop. An extension’s own timeout does not establish the turn deadline.

- **Evidence** `typescript/runtime/src/lib/runtime-core.ts:682-690`, `typescript/runtime/src/lib/runtime-core-execution-controller.ts:218-230`, `typescript/runtime/src/lib/runtime-core-execution-controller.ts:399-411`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:366-375`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:462-466`, `typescript/runtime/src/lib/runtime-core-startup.ts:478-497`, `typescript/runtime/src/lib/runtime-core-tool-resume.ts:345-357`, `typescript/runtime/src/lib/runtime-core-loop.ts:548-554`, `typescript/runtime/test/runtime-core.execution-bounds.test.ts:503-534`, `.constitution/tasks/completed/EPIC-BD-trust-boundary-security-hardening.md:100-112`, `typescript/runtime/src/lib/runtime-core.ts:694-709`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:346-355`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:389-411`, `typescript/runtime/src/lib/runtime-core-startup.ts:328-386`, `.constitution/tech-spec/adrs/ADR-0043-framework-enforced-execution-bounds.md:14`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1693-1726`, `typescript/runtime/test/runtime-core.hooks.test.ts:170-225`, `typescript/runtime/src/lib/extension-runtime.ts:340-378`
- **Impact HIGH · Effort S · Change risk MED · Confidence HIGH** Incorrect placement could leave a paused run holding the branch.
- **Fix sketch** Use one deadline guard for startup, resumption and iteration. Check it synchronously before dispatch and cover asynchronous prelude work while still closing the paused run correctly.
- **Decisive check** Extend the existing fake-clock test past `resolveApproval`. Require zero tool invocations after expiry, no durable tool result, the typed failure and a branch that can start a new turn. Add a just-in-budget control. On a fresh turn advance the injected clock past the same budget inside `beforeTurn`. Check that an expired turn cannot enter the runner. For a terminal hook compare `execution_bound_exceeded` after expiry with ordinary completion inside the budget. Both controls can legitimately skip the runner.
- **Ownership and disposition** CAP-054 and BND-03. Revisit the implementation behind KRT-BD006 and KRT-BD007 and ADR-0043. This is ordinary approval handling, independent of the pending atomic rewind in OD-24.

<a id="a-01"></a>

### [A-01] Rewinding a branch with an active lease rejects the failed run

After a leased run checkpoints on the segment being abandoned, a backward head move stages an archive, clears staging and copies the whole running record into a failed record. All three stores reject its retained ownership fields with `invalid_run_liveness_status`. The transaction aborts, leaving the requested rewind unapplied. The adjacent regression starts an unleased run.

- **Evidence** `typescript/runtime/src/lib/runtime-core.ts:657-668`, `typescript/kernel/runtime/src/lib/runtime-kernel.ts:343-397`, `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:284-298`, `typescript/kernel/protocol/src/lib/kernel-validation-stored.ts:385-406`, `typescript/kernel/protocol/src/lib/kernel-validation-stored.ts:611-618`, `typescript/kernel/backends/memory/src/lib/memory-backend.ts:432-435`, `typescript/kernel/backends/sqlite/src/lib/sqlite-repositories-core.ts:353-355`, `typescript/kernel/backends/postgres/src/lib/postgres-repositories-core.ts:454-456`, `typescript/kernel/runtime/src/lib/runtime-kernel-runs.ts:175-185`, `typescript/kernel/runtime/test/runtime-kernel-rollback.test.ts:217-272`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** Preserve the current transaction and the unleased path.
- **Fix sketch** Centralize the terminal transition with the ordinary completion path. Make a running lease impossible on a failed record and clear any running-only fields before storage.
- **Decisive check** Repeat the staged rewind with `createLeasedRun`. Check the archive at the old head, original branch at the target, failed run with no ownership and empty staging. Reopen the durable stores and repeat the reads.
- **Ownership and disposition** Kernel lineage and liveness, BND-17 and BND-18. The archival rule is in `docs/KrakenKernelSpecification.md:812-818` and the SPI case in `spec/conformance/kernel/plans/kernel-backend-spi-invariants.json:9474`. OD-24 concerns a separate compound rewind after iteration failure.

<a id="g-01"></a>

### [G-01] Kernel verification consumes an adapter it no longer builds

Commit `fdcea71` correctly moved first-party certification to the public testkit. Direct barrier and crash suites still launch the private `dist/host.mjs`. Their kernel lane no longer builds that ignored output. The compatibility check returns before the rebuild. A clean checkout can have no executable and a reused checkout can have an old one. The full lane explicitly builds it.

- **Evidence** `tools/scripts/verify-kernel.ts:98-185`, `tools/scripts/lib/generated-prerequisites.ts:31-47`, `typescript/kernel/certification-sqlite/project.json:19-28`, `typescript/kernel/certification-postgres/project.json:19-28`, `typescript/kernel/testkit/project.json:9-27`, `tools/conformance/harness/test/durable-barrier.test.ts:13-46`, `tools/conformance/harness/test/durable-crash.test.ts:26-51`, `typescript/kernel/conformance-adapter/adapter-sqlite.json:7-14`, `typescript/kernel/conformance-adapter/project.json:13-32`, `tools/scripts/verify.ts:636-647`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** The adapter already has a dedicated producer.
- **Fix sketch** Add the adapter build as a prerequisite of the direct harness tests and propagate fresh mode. Leave public certification on its intended entrypoint.
- **Decisive check** Run each kernel lane independently with no previous build output. Change host source, then verify that the launched artifact changes. Confirm the public wrapper remains the path for its own certification.
- **Ownership and disposition** DN’s public-entry switch is intentional. Restore the test-only dependency in the current lane and carry it into KRT-CK001 and KRT-CO003. See `tools/scripts/compatibility-report.ts:2786-2793`.

<a id="d-03"></a>

### [D-03] The compact evidence checker can accept a contradictory assertion

The stored-evidence check compares IDs, summaries and outer statuses. Its failure-shape check skips a row without a failure block. Changing only a nested assertion from pass to fail can leave all those comparisons unchanged. Live capture derives verdicts from assertions. The current corpus has no such failed assertion. Eight conditional branches are legitimately recorded as `pass` with `when: "not_applied"`. They should remain distinguishable from evaluated assertions.

- **Evidence** `tools/scripts/compatibility-report.ts:1129-1174`, `tools/scripts/compatibility-report.ts:1274-1303`, `tools/scripts/compatibility-report.ts:1541-1565`, `tools/conformance/harness/core/evidence.ts:829-839`, `tools/scripts/compatibility-report.ts:1830-1845`, `tools/conformance/harness/core/evidence.ts:498-508`, `tools/conformance/harness/core/evidence.ts:650-685`, `tools/conformance/certification/validate-certification-discovery.ts:347-356`, `tools/conformance/harness/core/assertion-evaluation.ts:1043-1052`, `tools/conformance/harness/core/assertion-evaluation.ts:1105-1116`, `reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json:7198-7207`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** The live checker already expresses the core invariant. Keep compact and interop record shapes distinct.
- **Fix sketch** Share status derivation at both read edges, adapting compact records without requiring discarded diagnostics. Compare assertion identities against the selected plan, including conditionals and required evidence. Check non-applicability separately.
- **Decisive check** In a disposable evidence copy, flip one nested result while leaving its check and summary green. Then flip just the check or remove one assertion. Require a precise mismatch and preserve the valid unsupported lane. Include a valid non-applied branch so the check preserves the conditional semantics.
- **Ownership and disposition** BND-25 and KRT-CZ001. KRT-DP004 governs the adjacent certificate gap registers. Certificate identity and profile matching are additional checks. This finding concerns accepting a stored record, independent of a fresh run.

<a id="a-03"></a>

### [A-03] Memory pagination compares equal-time IDs two ways

Sorting uses locale collation while seeking uses the JavaScript relational operator. In a locale ordering `a` before `Z`, a page ending at `a` skips `Z` because `Z > a` is false. Lowercase examples exercise only agreeing orders.

- **Evidence** `typescript/kernel/backends/memory/src/lib/memory-backend.ts:631-645`, `typescript/kernel/protocol/src/lib/kernel-types.ts:791-795`, `typescript/kernel/runtime/test/runtime-kernel-cursor.test.ts:8-25`, `spec/conformance/kernel/plans/kernel-protocol-extended-syscall.json:4733-4755`, `spec/conformance/kernel/plans/kernel-protocol-extended-syscall.json:4791-4847`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** Preserve ordinary timestamp order and document compatibility for old tie cursors.
- **Fix sketch** Specify a deterministic total order for ID ties in the thread enumeration authority. Use the same comparison for ordering and continuation, including the equality case.
- **Decisive check** Freeze the clock and compare a complete listing with concatenated one-row pages over mixed case, non-ASCII and distinct canonically equivalent IDs. Check the same authority vector on every advertising backend.
- **Ownership and disposition** CAP-039 and CAP-043, memory implementation of ADR-0034. This defect reproduces without the transport in A-02.

<a id="h-03"></a>

### [H-03] The README equates legacy passes with present certification

The README says Go, Python and Dart are certified at eight-capability parity with 68 of 72 checks. Each current row has 68 passes and 241 non-applicable checks across the combined 309-check inventory. All 68 passes per port come from the legacy plans. Rust’s kernel has 146 passes and no current profile certificate. The 25 kernel certificate rows all identify TypeScript backends. A reader can choose a port on the wrong assurance level.

- **Evidence** `README.md:16`, `README.md:53-54`, `README.md:87-89`, `tools/conformance/certification/certified-projects.json:2`, `tools/conformance/certification/certified-projects.json:32-51`, `spec/kernel/legacy/authority-packet.json:42-78`, `reports/compatibility/compatibility-matrix.json:2117-2140`, `reports/compatibility/compatibility-matrix.json:2222-2245`, `.constitution/tasks/epics/EPIC-DS-rust-implementation-matched-controls.yaml:63-86`, `.constitution/tasks/epics/EPIC-DJ-retire-legacy-kernel-plans.yaml:58-64`, `reports/compatibility/compatibility-matrix.json:2325-2348`, `reports/compatibility/compatibility-matrix.json:2428-2451`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** The evidence already distinguishes the states.
- **Fix sketch** Project a short support table from discovery, profile status and the measured ledger. State implementation, selected scope, raw outcome and certificate separately. Link to the generated matrix instead of maintaining counts in prose.
- **Decisive check** Withhold one profile while keeping the raw lane passing. The public summary must change, keep the raw count and never substitute another backend’s controls.
- **Ownership and disposition** Respect KRT-DQ003 and ADR-0084. DS003 owns restoring Rust. DG004, DH004 and DI004 own the other promotions before DJ001. Correcting the claim is independent of the port work.

<a id="g-07"></a>

### [G-07] The current validator stops before checking the constitution

The installed constitution-tooling 0.5.0 refuses the schema-1 `prd/` layout with STR-008. Normal validation stops there. The non-writing preview finds no subsequent errors. Three OD-004 warnings are dotted OD-28 claim IDs treated as paths. All three claims and their registered reasons exist. The fourth warning is F-01. The broad STR-002 exception also demotes an unrelated interview-filename issue.

- **Evidence** `.constitution/constitution.yaml:1`, `.constitution/constitution.yaml:55-57`, `AGENTS.md:19`, `README.md:3`, `.constitution/reports/open-decisions.yaml:923-953`, `spec/conformance/kernel/profiles.json:27-34`, `spec/conformance/kernel/kernel-memory-undetected.json:1-5`, `.constitution/prd/changelog.yaml:7-15`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** Mechanical renames are bounded but must preserve live links and historical evidence.
- **Fix sketch** Use the separate layout transition with the official preview inventory, review its historical exclusions, update the two external references and check the four actual `changelog.yaml` names. Give decision references a representation the validator can resolve. Limit the report exception to the generator-owned artifacts when supported.
- **Decisive check** Require a clean normal validation of the resulting layout or a separately justified warning for every remainder. Trace each OD-28 reference back to its live claim. Preserve all seven resolution records and rerun the authority consumers of the existing report paths.
- **Ownership and disposition** Constitution maintainers and tooling owner. The earlier migration commit `e895dcc` reported a then-clean validation. The installed validator now requires the newer layout. OD-28 remains closed. No migration was applied here.

<a id="a-12"></a>

### [A-12] Three staggered stream readers can stall despite free capacity

Claim A, B and C. Let A request its second event while B and C still hold the first. Read B, allow the pump to register a new wait at C, then read C. That read releases the losing promise from the first race. The live wait remains pending even though every queue now has space. A further read or close at C can hide the stall.

- **Evidence** `typescript/streaming/core/src/lib/stream-core.ts:204-222`, `typescript/streaming/core/src/lib/stream-core.ts:256-275`, `typescript/streaming/core/src/lib/stream-core.ts:468-490`, `typescript/streaming/core/src/lib/stream-core.ts:504-531`, `typescript/streaming/core/test/stream-core.test.ts:280-305`, `typescript/host/repl/src/lib/repl-host.ts:108-119`
- **Impact HIGH · Effort S · Change risk MED · Confidence HIGH** Preserve bounded buffering and exact delivery to each open subscriber.
- **Fix sketch** Have the producer wait once for each currently full queue or share one capacity notification per queue. Release it on consume, close and failure. Keep the single slot and strict branch-claim order.
- **Decisive check** Use controlled barriers to reproduce the order and require A’s second event before any further B or C operation. Permute which reader moves first and exercise cancellation. The current two-branch test has only one idle reader.
- **Ownership and disposition** BND-19, `teeTuvrenStreamEvents`. The REPL has three consumers. Its concurrent collectors are evidence of relevance, without establishing this schedule in the REPL.

<a id="a-28"></a>

### [A-28] Caller-owned ordered lists remain mutable inside stored trees

Go copies path values containing slice headers. Dart copies the map and retains the ordered lists. A caller changing the original list after tree creation can change what the existing key returns. The tests protect mutation of a retrieved tree, which is the other direction.

- **Evidence** `go/kernel/kernel_runtime.go:125-150`, `go/kernel/memory_backend.go:203-219`, `dart/kernel/lib/src/validate.dart:450-461`, `dart/kernel/lib/src/kernel_runtime.dart:179-201`, `dart/kernel/lib/src/backend.dart:73-83`, `dart/kernel/lib/src/memory_backend.dart:143-150`, `go/kernel/memory_backend_test.go:24-65`, `dart/kernel/test/memory_backend_test.dart:108-143`, `spec/conformance/kernel/identity-recipes.json:53-56`
- **Impact HIGH · Effort S · Change risk LOW · Confidence HIGH** Keep the extra copy bounded to data entering storage.
- **Fix sketch** Take ownership of nested collections at insertion and retain defensive read copies. Use a native test because serialized adapter arguments cannot preserve object aliases.
- **Decisive check** After creation mutate the original container and a nested element. Retrieve by the original key and compare the manifest with the original values. Repeat with a base tree and verify both histories remain stable.
- **Ownership and disposition** KRT-DG001 and KRT-DI001 native implementation triage. OD-33 concerns the separate SQLite and PostgreSQL SPI test question.

<a id="g-03"></a>

### [G-03] A type error confined to a tooling script can miss both standard gates

The Nx graph has no tools project. The dedicated compiler probe deliberately accepts diagnostics confined to siblings of `tools/conformance`. The discovery test checks membership. Some scripts receive incidental coverage through imports, but there is no unfiltered whole-tools result in these lanes. The DL closeout records 17 errors escaping the inner loop. The current unfiltered `tools/tsconfig.json` baseline was clean under both Bun and TypeScript. The open issue is whether the next script-only error would block a merge.

- **Evidence** `package.json:20`, `tools/tsconfig.json:1-10`, `tools/scripts/check.ts:93-121`, `tools/scripts/verify.ts:408`, `tools/scripts/verify.ts:674-684`, `tools/conformance/harness/test/kernel-integrity.test.ts:797-814`, `tools/conformance/harness/test/kernel-integrity.test.ts:822-832`, `tools/conformance/harness/test/kernel-integrity.test.ts:855-861`, `tools/conformance/harness/test/kernel-integrity.test.ts:891-915`, `tools/scripts/oxc-project-discovery.test.ts:363-376`, `.constitution/tasks/completed/EPIC-DL-published-backend-testkit.yaml:260`, `tools/scripts/typecheck-project.ts:46-65`
- **Impact HIGH · Effort M · Change risk LOW · Confidence HIGH** Keep failures attributable to the source file and avoid declaration-build prerequisites.
- **Fix sketch** Keep the focused harness probe and add a source-only, unfiltered tools check. Give it a direct command and trigger it on its actual inputs in the fast path, with unconditional coverage in the full lane.
- **Decisive check** Make an isolated script-only type error and then an unrelated harness error in disposable test inputs. Each must fail its intended lane. Include a diagnostic-free control and a missing-config case. Recheck the separate [compiler baseline](#compiler) before enabling stricter options.
- **Ownership and disposition** Reuse `EPIC-DL#follow-up:23c7a932876c` at `.constitution/tasks/critical-path.md:236`. CB001 native lint admission is complementary. Preserve the source-only typecheck rule.

<a id="d-02"></a>

### [D-02] Project coverage hides six unrouted tooling suites

Of 86 tracked tooling test files, 77 are named by `verify.ts`, one is imported, one runs through the kernel testkit, and Changesets is separate in CI. Six lack an identified default verification or CI route. The Rust certification target combines Cargo and Bun, and belongs to a four-project exemption list. A single standalone Cargo token in any command is enough to keep that exemption. Its Bun assertions about Rust controls can therefore be skipped.

- **Evidence** `tools/scripts/verify.ts:355-478`, `tools/scripts/validate-workspace-test-coverage.ts:39-58`, `tools/scripts/validate-workspace-test-coverage.ts:105-119`, `rust/kernel-certification/project.json:57-63`, `tools/conformance/meta-conformance/rust-memory.test.ts:54-110`, `tools/scripts/lib/nx-command-callers.test.ts:270`, `tools/scripts/lib/nx-command-options.test.ts:331`, `tools/scripts/lib/api-freeze-model.test.ts:46`, `tools/scripts/lib/regenerate-command-argv.test.ts:78`, `tools/conformance/harness/test/secret-absence.test.ts:31`, `tools/conformance/meta-conformance/claim-coverage.test.ts:3`, `typescript/kernel/testkit/project.json:114`, `tools/scripts/changeset-check.test.ts:1127-1139`, `.github/workflows/ci.yml:157-188`
- **Impact HIGH · Effort M · Change risk LOW · Confidence HIGH** Retain the deliberate inventory and avoid running suites twice.
- **Fix sketch** Validate a two-way inventory of suites and routes, including mixed commands, imports, independently invoked CI checks and explicit exclusions. Register the six suites after actual prerequisites. Keep opt-in probes distinct.
- **Decisive check** Use a mixed target where only the secondary suite disappears, an added unregistered suite and one indirectly imported suite. The first two must fail, the last must retain credit. Report the missing path and responsible command. Check Changesets ordering separately. Its test suite runs before services. The pull request’s actual base-SHA coverage check follows full verification. A missing changeset should be diagnosable before service startup.
- **Ownership and disposition** DS owns the Rust expectations. CL002 and CO003 own discovery and suite parity. CO001 owns external service routing. The six suites are `rust-memory`, `nx-command-callers`, `nx-command-options`, `api-freeze-model`, `regenerate-command-argv` and `secret-absence`. The built-in freeze self-test and normal Rust conformance still run.

**Ranks 12–20 · Small checks that prevent repeat failures** · [Back to the ranking](#findings-table)

<a id="d-15"></a>

### [D-15] Lease loss can precede dispatch in the late-result test

The scenario must show that a dispatched client result arrives after the worker loses its lease. Both exercises hold the response until renewal fails. Neither orders the start of dispatch before that failure. A 20 ms renewal lead on a 40 ms lease leaves startup speed in control. The closeout records intermittent failures under load. The shared plan checks dispatch count and committed success only.

- **Evidence** `typescript/conformance-adapter/src/framework-adapter-recovery-scenarios.ts:809-825`, `typescript/conformance-adapter/src/framework-adapter-recovery-scenarios.ts:837-847`, `typescript/conformance-adapter/src/framework-adapter-recovery-scenarios.ts:882-886`, `typescript/conformance-adapter/src/framework-adapter-runtime.ts:200-209`, `typescript/conformance-adapter/src/framework-adapter-runtime.ts:255-271`, `typescript/runtime/test/server-execution-class.bg004-authority-loss.test.ts:177-228`, `typescript/runtime/test/server-execution-class.bg004-authority-loss.test.ts:380-397`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:832-856`, `.constitution/tasks/critical-path.md:231`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** A latch placed at dispatch entry preserves real cancellation. Waiting for dispatch completion would deadlock the fixture.
- **Fix sketch** Observe entry before arming simulated lease loss. Reject renewal, observe cancellation and then release the held response. Report ordering as observations for the shared assertions. Keep a bounded failure path if dispatch never starts.
- **Decisive check** Stall setup beyond the old timer threshold. Require one dispatch, observed loss, late return and no committed success in that order. Retain a valid-lease control that commits. Run the same schedule against package and shared paths.
- **Ownership and disposition** Reuse `EPIC-DL#follow-up:4a269a0b5447` at the cited line. BND-28 and runtime test owners share the schedule. Keep the authoritative backend clock for actual leases.

<a id="a-31"></a>

### [A-31] A fresh turn has different resume markers in memory and over SSE

The public event type uses an absent `resumedFrom` to identify a fresh turn. The producer always writes the key. On a fresh turn its value is `undefined`, which the guard accepts and the in-process clone preserves. JSON serialization drops that key. A host testing property presence can classify the same start differently on the two routes. The REPL checks the value and is unaffected by this distinction. Enabling exact optional fields reports TS2379 here in ten source configurations.

- **Evidence** `typescript/runtime/src/lib/runtime-core-startup.ts:264-278`, `typescript/core/src/lib/runtime-event-contract-shapes.ts:72-84`, `spec/streaming/typespec/main.tsp:78-83`, `spec/streaming/artifacts/json-schema/TurnStartEvent.json:16-20`, `typescript/core/src/lib/runtime-contract-guards.ts:358-365`, `typescript/core/src/lib/runtime-contract-predicates.ts:266-269`, `typescript/runtime/src/lib/runtime-core-events.ts:68-90`, `typescript/runtime/src/lib/runtime-execution-handle.ts:228-230`, `typescript/runtime/src/lib/runtime-core-shared.ts:148`, `typescript/streaming/core/src/lib/stream-core.ts:351-361`, `typescript/streaming/sse/src/lib/stream-sse.ts:157-160`, `typescript/runtime/test/stream-adapters.test.ts:93-116`, `typescript/runtime/test/stream-adapters.test.ts:287-303`, `spec/conformance/streaming/plans/event-stream-extended.json:305-319`, `typescript/host/repl/src/lib/repl-scenarios-support.ts:488-490`, `typescript/runtime/src/lib/runtime-core-loop.ts:446-473`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:211-222`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Omitting the unused key aligns the two representations. Keep a real pause hash on resumed starts.
- **Fix sketch** Construct the fresh variant without the optional property. Check presence before serialization and the projected shape afterward. Preserve the released event signature.
- **Decisive check** Extend the fresh split and add an SSE branch to the resumed split. Check `Object.hasOwn` on the live start and decoded SSE object. Require absence for a fresh turn. After approval compare both values to the pause checkpoint captured before approval. The format match alone cannot establish identity.
- **Ownership and disposition** CAP-020 and BND-03 with BND-19. Keep the optional field in streaming authority. This is a producer discrepancy, independent of the position collision in A-11.

<a id="g-04"></a>

### [G-04] Cached conformance omits inputs read by the harness

The Go target explicitly includes the engine and kernel trees. The harness also reads the certification schema family and imports the verification log helper outside that input set. A schema-only change can reuse a cached pass where a fresh comparison would reject a stale generated validator. Full Go verification skips the cache and regenerated validators do change the key. No stale run was observed. The providers target selects `spec/tools/mcp/authority-packet.json` via the adapter while its direct globs cover the separate conformance trees. A single-level `spec/*/authority-packet.json` glob would miss that nested packet.

- **Evidence** `nx.json:16-19`, `nx.json:34-37`, `go/kernel-certification/project.json:9-24`, `tools/conformance/harness/run.ts:25-30`, `tools/conformance/harness/run.ts:761-788`, `tools/conformance/certification/schema-validation.ts:74-83`, `tools/conformance/certification/schema-validation.ts:143-157`, `tools/conformance/harness/core/certification-schemas.ts:19-30`, `tools/scripts/verify.ts:591-603`, `.constitution/tasks/completed/EPIC-CZ-certification-integrity-floor.yaml:307`, `tools/conformance/certification/schema-validation.ts:39-55`, `tools/conformance/harness/precompiled-validators.ts:128-139`, `typescript/providers/certification/project.json:8-20`, `typescript/providers/conformance-adapter/adapter.json:23-26`, `tools/conformance/harness/core/run-plans.ts:112-124`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** A deliberately scoped input avoids invalidating unrelated areas.
- **Fix sketch** Declare common reads in the shared named input and derive the packet-specific inputs from the selected manifest. Confirm the resolved dependencies using [Nx input semantics](https://nx.dev/docs/reference/inputs).
- **Decisive check** Compare the resolved target inputs for a schema, the log helper and an unrelated document. On a warm cache change each separately. Only semantic inputs should invalidate the target, and fresh and cached results must agree. Change only the nested MCP packet’s selected plan paths. Check that the providers task reruns and names the new selection.
- **Ownership and disposition** Reuse `EPIC-CZ#follow-up:2d5b858807d3` at `.constitution/tasks/critical-path.md:186`. Carry the same input closure into the staged build work. The missing direct schema read is additional to the known packet-selection limitation.

<a id="d-14"></a>

### [D-14] The MCP smoke can pass on its own missing-tool diagnostic

The probe requires a text delta and an output containing `mcp.echo`. The missing-tool message includes that exact name and travels as an ordinary output with no mandatory process failure. The tool list also contains the name when the result is wrong. The Rust-backed scenario matrix is real. This gap concerns the separate local stdio proof.

- **Evidence** `tools/scripts/repl-host-interop-smoke.ts:297-351`, `tools/scripts/repl-host-interop-smoke.ts:401-436`, `typescript/host/repl/src/lib/repl-shell.ts:421-457`, `typescript/host/repl/src/lib/repl-headless-mode.ts:154-179`, `typescript/host/repl/src/lib/repl-headless-mode.ts:207-239`, `typescript/host/repl/src/cli.ts:643-652`, `typescript/providers/testkit/src/lib/mock-mcp-server.ts:87-109`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:222-225`, `.constitution/tech-spec/guidelines.md:233-242`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The fixture and expected reply already exist.
- **Fix sketch** Parse the `.mcp smoke` result for its input ordinal, reject errors and require both the expected advertised name and exact reply. Have the success marker summarize this checked result.
- **Decisive check** With the current command order, check output ordinal 2 for `echo.echoed` equal to `hello from repl`. Require failure on the missing-tool diagnostic, an unrelated output containing the name, an error-shaped response and a wrong echo. Keep a valid reply as the positive control.
- **Ownership and disposition** Use the existing host smoke and `mcp-stdio-smoke` recipe. KRT-CO001 explicitly includes the driver at `.constitution/tasks/epics/EPIC-CO-bazel-service-git-gates.yaml:26-48`. No new service-dependent gate is necessary.

<a id="g-08"></a>

### [G-08] An adapter-only Rust edit can miss formatting until full verification

Affected lint checks package formatting. Each Rust adapter, however, lives beside the wrapper whose lint command names it. Neither adapter has an Nx project root. The wrappers inherit cached lint inputs that omit the sibling source. Even if scheduled, unchanged wrapper inputs can reuse a prior success. The independent Rust phase runs Clippy and tests without workspace formatting. Commit `b5975d0` records an adapter-only blank-line correction caught by the full gate.

- **Evidence** `tools/scripts/check.ts:102-145`, `tools/scripts/check.ts:170-199`, `tools/scripts/verify.ts:516-519`, `Cargo.toml:3-8`, `rust/kernel-certification/project.json:50-55`, `rust/certification/project.json:38-43`, `nx.json:8-14`, `nx.json:69-86`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:243`, `.constitution/tasks/critical-path.md:274`, `.constitution/tasks/epics/EPIC-CE-bazel-rust.yaml:58-77`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The full command already exists. Keep Cargo commands sharing a target directory sequential and avoid charging unrelated changes for this check.
- **Fix sketch** Use the existing workspace format check inside the conditional Rust phase. Include sibling inputs in any retained cached checks that read them and carry exact ownership into the new graph.
- **Decisive check** Warm both wrapper caches. In independent fixtures, make a formatting-only edit to each adapter and expect the inner loop to identify the file. Revert the fixture edit and check that the ordinary non-Rust route still skips the Rust phase.
- **Ownership and disposition** Reuse `EPIC-DQ#follow-up:6a49e101b2dc`. The reachable corrective commit is given above. CE003 owns the Rust target migration, CO002 and CO003 own check routing and parity.

<a id="g-02"></a>

### [G-02] The serial diagnostic setting breaks the parallel cancellation fixture

The child fixture inherits `VERIFY_SERIAL=1`. Its forced serial path stops after the first cancelled result, while the test expects two running and one queued result. The suggested diagnostic command can therefore fail for a reason unrelated to the issue being isolated.

- **Evidence** `AGENTS.md:48`, `tools/scripts/verification-lifecycle.test.ts:37-49`, `tools/scripts/verification-lifecycle.test.ts:125-142`, `tools/scripts/lib/command-runner.ts:153-159`, `tools/scripts/verify.ts:376`, `tools/scripts/verify.ts:882-904`, `tools/scripts/verify.ts:945-953`, `.constitution/tasks/completed/EPIC-DT-durable-backend-core-certification.yaml:73`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The change is local to fixture setup.
- **Fix sketch** Control the fixture’s own mode explicitly. Test parent inheritance separately from the parallel cancellation contract.
- **Decisive check** Run the targeted lifecycle suite under both parent settings. Check result order, signal status, absence of queued work and cleanup of the descendant.
- **Ownership and disposition** Reuse `EPIC-DT#follow-up:66e3519e0b69` at `.constitution/tasks/critical-path.md:286`. The earlier loaded-host workaround in CR makes this a relevant regression.

<a id="d-17"></a>

### [D-17] The public naming check misclassifies type-only exports and comments

The rule rejects wildcard exports because it cannot check individual names. Its expression detects `export *` in raw text. In six isolated syntax examples it missed `export type *` and a wildcard with an intervening comment, while matching a comment and an ordinary string. The named declaration expressions do not recover the type-only star. The installed parser distinguished the forms. No actual wildcard export surfaced in the 713 tracked TypeScript files.

- **Evidence** `tools/scripts/kraken-surface-gate.ts:17-30`, `tools/scripts/kraken-surface-gate.ts:64-82`, `tools/scripts/kraken-surface-gate.ts:261-291`, `tools/scripts/kraken-surface-gate.ts:306-324`, `tools/scripts/biome-lint.ts:570-573`, `tools/scripts/biome-lint.test.ts:313-326`, `.constitution/tasks/completed/EPIC-BM-developer-loop-consolidation-cleanup.yaml:292-324`, `.constitution/tasks/epics/EPIC-CB-biome-retirement.yaml:56-84`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Use the existing compiler interfaces and retain legal aliases and the current package selection.
- **Fix sketch** Read export declarations from parsed entry points. Identify the package, line and unsupported form. Keep the named-export check and suggest an explicit public alias. Keep the shipped lint preset unchanged.
- **Decisive check** Turn the six examples into durable checks. Add a namespace star, a direct export of an internal name and its approved renamed counterpart. Confirm the same outcomes after removal of the temporary lint runner.
- **Ownership and disposition** BM008 verified a temporary example. Preserve the permanent guard across CB002 and the later portability work. ADR-0070 protects the preset. D-08 concerns reachable stable declarations after an export is admitted.

<a id="f-03"></a>

### [F-03] Workflow actions can change between rehearsal and release

Nine external references across two workflows and the local setup action select major tags for five distinct actions. No workflow dependency lockfile is tracked. A fixed checkout can therefore resolve different revisions in two runs. CI and release currently use matching Nix installer tags and the same exact devenv source. Keeping those settings in two places makes drift possible. No current mismatch or changed publication outcome was measured.

- **Evidence** `.github/workflows/release.yml:31-41`, `.github/workflows/release.yml:55-70`, `.github/workflows/release.yml:77-89`, `.github/workflows/ci.yml:124-145`, `.github/workflows/ci.yml:170-177`, `.github/workflows/ci.yml:198-203`, `.github/actions/setup-toolchain/action.yml:22-44`, `.github/dependabot.yml:74-78`, `.constitution/tech-spec/adrs/ADR-0069-public-release-discipline.md:19-21`, `.constitution/tasks/epics/EPIC-CP-bazel-ci-release.yaml:46-85`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Pin updates need a review path. Keep the release workflow name, manual trigger, default rehearsal and owner controls intact.
- **Fix sketch** Record reviewed revisions using [full commit pins](https://docs.github.com/en/actions/reference/security/secure-use) or a supported [workflow dependency lockfile](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles) with verified coverage. Share ownership of the bootstrap pins and keep cache policy explicit per workflow.
- **Decisive check** Inventory external references through the composite. Reject an unreviewed revision change and accept the two local calls. Check that CI still fetches the history required by Buf, setup versions agree and the default release route remains a dry run. Do not publish as a test.
- **Ownership and disposition** Release and CI maintainers under ADR-0069. Coordinate with CP002 and CP003 during the transition. BM001 shared the CI setup. The separate release policy remains binding.

<a id="h-05"></a>

### [H-05] Two startup instructions expose different database readiness behavior

The clean-session instruction points directly to `devenv up -d`. The service section and README point to `bun run services:up`. Raw startup can return before PostgreSQL accepts connections and repeated startup can fail. The wrapper recognizes an already running daemon and waits for readiness when `pg_isready` is available. Local CLI versions can change the message it matches.

- **Evidence** `AGENTS.md:51`, `AGENTS.md:63-65`, `README.md:78-79`, `tools/scripts/services-up.sh:35-77`, `.github/actions/setup-toolchain/action.yml:35-44`, `devenv.nix:15-27`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** One consistent operator instruction preserves manual startup and existing service ownership.
- **Fix sketch** Use the wrapper once when the session needs PostgreSQL. Keep raw daemon commands in explanatory text only where useful. Document the tested local CLI and the readiness fallback. Keep service orchestration outside test runners and Nx targets. Describe the available Bun archives for Apple Silicon and two Linux architectures. No Intel macOS support commitment or failure was established.
- **Decisive check** Check clean startup, a second invocation, delayed readiness, missing readiness utility and a real startup failure with controlled command fixtures. A runner invocation should never start the service itself.
- **Ownership and disposition** Developer environment maintainers. Align the startup line alongside the separately recorded command drift in H-04. Preserve the CI bootstrap’s explicit version check and the manual shutdown route.

**Ranks 21–30 · Public behavior and contract integrity** · [Back to the ranking](#findings-table)

<a id="a-08"></a>

### [A-08] Sequential approval drops the unvisited tail of a batch

For `[gated A, untouched B]`, sequential admission intentionally stops at A. Resumption iterates only the pending approval entries. With A resolved, finalization silently omits missing results and clears interrupted-batch metadata. B can disappear before the model runs again. Cold recovery consults an expired run and cannot repair a normal successful resume.

- **Evidence** `typescript/runtime/src/lib/tool-execution-batch.ts:76-95`, `typescript/runtime/src/lib/tool-execution-batch.ts:108-159`, `typescript/runtime/src/lib/tool-execution.ts:432-454`, `typescript/runtime/src/lib/runtime-core-tool-resume.ts:345-357`, `typescript/runtime/src/lib/runtime-core-tool-resume.ts:403-441`, `typescript/runtime/src/lib/runtime-core-tool-batch-finalization.ts:118-151`, `typescript/runtime/test/runtime-core.tool-batching.test.ts:219-247`, `typescript/runtime/test/runtime-core.tool-batching.test.ts:317-332`, `.constitution/architecture/flows/flow-tool-approval-pause-resume.md:34-43`, `.constitution/tasks/completed/EPIC-CR-cold-recovery-tool-batch-resume.yaml:223-233`, `typescript/runtime/src/lib/runtime-core-tool-resume.ts:526-536`, `.constitution/archived/spikes/epic-m-tool-approval-gap-inventory.md:69-112`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Reusing recovery logic carelessly can repeat completed effects or skip a later policy check.
- **Fix sketch** Keep the remaining ordered calls and continuation position distinct from the approvals presented to the host. When continuation is selected after the decision, run the untouched suffix through normal policy, approval and staging with its original IDs.
- **Decisive check** Extend the existing test beyond its first pause. Approve A, require B to run or request its own approval, and check exactly one ordered result per resolved call before model re-entry. Repeat with a completed prefix, edit and restart. Check the selected rejection-only continuation policy and keep full cancellation separate.
- **Ownership and disposition** CAP-016 and BND-08. KRT-M003–005 cover the original batch semantics. KRT-CR003 covers durable continuation and supplies reusable state. This path needs its own regression.

<a id="a-02"></a>

### [A-02] The SDK loses the Rust service’s continuation token

With two positive-time threads and limit one, the host tests whether a token exists, discards its contents and later sends its own base64url JSON. Rust returns `ms:id` and treats the replacement as a cursor at time zero. The same first thread can recur indefinitely. Local SDK and native service tests can each pass.

- **Evidence** `typescript/runtime/src/lib/durable-reads.ts:163-227`, `typescript/kernel/grpc-client/src/lib/grpc-kernel-client.ts:507-526`, `spec/interop/proto/tuvren/kernel/interop/v1/kernel_services.proto:198-207`, `rust/kernel-grpc-service/src/lib.rs:470-496`, `rust/kernel/src/memory.rs:580-600`, `typescript/kernel/grpc-client/README.md:3`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:824-881`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Existing v1 readers and filter binding must survive.
- **Fix sketch** Keep the kernel token opaque inside a versioned host envelope bound to the filter. Retain the previous local decoder and define an explicit fallback for legacy remote tokens.
- **Decisive check** Use `createTuvren` with `createGrpcRuntimeKernel` and the real Rust service. Require two distinct single-row pages, exhaustion and rejection of a changed filter. Repeat with a backend whose token has no derivable relationship to its rows.
- **Ownership and disposition** CAP-043, BND-24, ADR-0036 and ADR-0059 decision 2. The SDK and gRPC owners share this contract. DG through DI cover other native ports.

<a id="e-01"></a>

### [E-01] Closed schemas omit scope, tool attribution and the audit event

The TypeScript lineage requires and emits `scope`, and the shared plan checks it. The core TypeSpec and its closed schema omit it. Both streaming tool variants also omit emitted `attribution`, which their base does not declare. The 25-variant streaming union omits `tool.audit` even though the SSE plan requires it. A strict consumer following the committed shapes rejects these otherwise intended records. Existing event schema examples cover other variants.

- **Evidence** `spec/core/typespec/main.tsp:150-156`, `spec/core/artifacts/json-schema/TelemetryLineage.json:5-25`, `typescript/core/src/telemetry/index.ts:37-48`, `typescript/runtime/src/lib/runtime-core-telemetry.ts:214-226`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:291-319`, `spec/streaming/typespec/main.tsp:194-207`, `spec/streaming/artifacts/json-schema/ToolStartEvent.json:5-26`, `spec/streaming/artifacts/json-schema/ToolResultEvent.json:5-28`, `spec/streaming/artifacts/json-schema/BaseEvent.json:5-14`, `typescript/core/src/lib/runtime-event-contract-shapes.ts:273-290`, `typescript/runtime/src/lib/runtime-core-iteration.ts:391-415`, `typescript/runtime/src/lib/tool-execution-staging.ts:339-355`, `typescript/core/test/events-json-schema.test.ts:141-217`, `spec/streaming/typespec/main.tsp:285-311`, `spec/streaming/artifacts/json-schema/TuvrenStreamEvent.json:4-80`, `typescript/runtime/src/lib/tool-execution-helpers.ts:719-738`, `spec/conformance/streaming/plans/event-stream-core.json:13-50`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Adding required fields to a closed protocol affects existing producers and consumers.
- **Fix sketch** Align the owning TypeSpec and capability projections, regenerate and classify compatibility. Validate captured public records against the closed generated shapes with their references resolved. Keep rejection of genuinely unknown fields. See [JSON Schema object evaluation](https://json-schema.org/understanding-json-schema/reference/object#unevaluated-properties).
- **Decisive check** Capture a scoped turn with one local and one provider tool. Require the real lineage, both attributed tool events and the decoded SSE audit event to validate. Remove a required field or add an unrelated field and require rejection. Also check allowed unattributed events.
- **Ownership and disposition** BND-19, BND-20 and BND-22. Preserve the KRT-BE008 correlation and AW006 attribution decisions. Separate the semconv vocabulary from the record shape in the telemetry sidecar.

<a id="a-17"></a>

### [A-17] The pinned Responses model cannot use the advertised mediated MCP path

The default `@ai-sdk/openai` 3.0.147 Responses model reports `openai.responses`. The bridge requires exactly `openai`, including when a bridge ID is supplied. Even past that check, the bridge sends wire-style `server_url` into an SDK expecting `serverLabel` and `serverUrl` or a connector. Results use dynamic `mcp.<name>` identities. A synthetic model ignores the options and the package test asserts the wrong intermediate representation.

- **Evidence** `bun.lock:440`, `spec/providers/typespec/main.tsp:179-189`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge.ts:344-361`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge.ts:604-611`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-prompt.ts:559-577`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-prompt.ts:603-618`, `typescript/host/repl/node_modules/@ai-sdk/openai/dist/index.mjs:3112-3138`, `typescript/host/repl/node_modules/@ai-sdk/openai/dist/index.mjs:6357-6380`, `typescript/host/repl/node_modules/@ai-sdk/openai/dist/index.mjs:7567-7586`, `typescript/host/repl/node_modules/@ai-sdk/openai/dist/index.mjs:8282-8304`, `typescript/host/repl/node_modules/@ai-sdk/openai/dist/index.mjs:9329`, `typescript/host/repl/node_modules/@ai-sdk/openai/dist/index.mjs:9379-9403`, `typescript/providers/conformance-adapter/src/provider-mediated-execution-class.ts:42-71`, `typescript/providers/bridge-ai-sdk/test/ai-sdk-provider-bridge-provider-tools.test.ts:290-321`, `.constitution/research/bh005-bridge-provider-executed-fidelity-audit.md:43-49`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Provider-specific name mapping must preserve the declared owner and avoid misattributing a dynamic call.
- **Fix sketch** Bind by supported model capability and normalize the pinned SDK’s arguments and dynamic result names at one bridge boundary. Define how a server label and declared capability map to individual calls. Keep unsupported model rejection. The [AI SDK provider reference](https://ai-sdk.dev/providers/ai-sdk-providers/openai) corroborates the option names.
- **Decisive check** Use the installed `createOpenAI` with an offline injected fetch and the minimal allowed configuration. Inspect the outgoing request and returned attribution in generate and stream modes. Add unsupported model and mismatched server controls.
- **Ownership and disposition** CAP-062 and BND-07. Revisit AY004 and AY007 within the accepted ADR-0055 bridge. Supplemental options may compensate for some argument differences but cannot change the model check.

<a id="a-18"></a>

### [A-18] A streamed continuity value can be replaced by its diagnostic copy

The bridge puts a reasoning signature on the canonical delta and copies its metadata and identifiers into screened diagnostics. ReAct prefers the diagnostic block when constructing the final reasoning part. A legitimate long opaque value can therefore become the redaction marker in history and in a later request. The long-value test uses generate. Direct streaming of the original delta is insufficient evidence.

- **Evidence** `spec/providers/authority-packet.json:91`, `bun.lock:434`, `typescript/host/repl/node_modules/@ai-sdk/anthropic/dist/index.mjs:6119-6130`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge.ts:1086-1092`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:312-325`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:904-923`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-utils.ts:673-694`, `typescript/core/src/lib/secret-pattern-screening.ts:93-129`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:87-117`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:345-391`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:633-645`, `typescript/providers/bridge-ai-sdk/test/ai-sdk-provider-bridge-secret-screening.test.ts:154-190`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-utils.ts:191-207`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-utils.ts:577-613`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-prompt.ts:331-348`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Do not move arbitrary diagnostic content into the continuity field.
- **Fix sketch** Carry replayable metadata by block through an explicit typed path. Keep diagnostic screening intact and prevent diagnostics from overwriting the replay record.
- **Decisive check** Use the existing synthetic long marker in a streamed reasoning block. Check the delta, persisted message, next-turn request and separately screened diagnostics. Include two blocks to detect positional mismatches.
- **Ownership and disposition** CAP-031 and CAP-069. Reuse the boundaries defined by ADR-0044 and ADR-0053, KRT-BH003 and KRT-BK004. The current short generate probe at `typescript/providers/conformance-adapter/src/host.ts:417-469` proves a narrower case.

<a id="c-03"></a>

### [C-03] A schema reused on a later turn can be compiled again and rejected

The direct runtime caches by schema object identity. Registration clones definitions on each active registry. Within a registry it can reuse a validator, while subsequent turns present new objects to a shared Ajv 8.20.0 instance. This retains additional compilations and can reject a repeated non-fragment `$id` even for an unchanged schema. [Ajv documents the default registration behavior](https://ajv.js.org/options.html#addusedschema).

- **Evidence** `typescript/runtime/src/lib/runtime-core-startup.ts:203-209`, `typescript/runtime/src/lib/runtime-core-facade-utils.ts:79-95`, `typescript/runtime/src/lib/tool-registry.ts:43-45`, `typescript/runtime/src/lib/tool-registry.ts:98-113`, `typescript/runtime/src/lib/tool-execution-validation.ts:23-52`, `bun.lock:992`, `node_modules/ajv/dist/core.js:435-468`, `.constitution/tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml:394`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Global memoization by ID alone would conflate unrelated definitions.
- **Fix sketch** Give preparation a stable, bounded lifetime with explicit handling of named schemas and changed definitions. Preserve custom validators. Track the direct-path repair separately if the replacement decision remains pending.
- **Decisive check** Run two turns through the same runtime using one named declaration. Count preparations and verify both results. Change the schema under the same ID in an independent registration to check isolation. Include unnamed schemas.
- **Ownership and disposition** Reuse `EPIC-DM#follow-up:08ee0706fada` at `.constitution/tasks/critical-path.md:244` and KRT-DM004. A-23 affects wrapped helpers taking the other branch.

<a id="a-09"></a>

### [A-09] A parent stops forwarding a grandchild when the middle worker ends

The node tracks self completion separately from subtree closure. Its parent waits for the self result, removes the child and stops forwarding even when the child still has live descendants. The root can miss the last worker’s attributed output. Aggregating child results uses a different path. The current test delays both ancestors.

- **Evidence** `typescript/runtime/src/lib/orchestration-runtime-node.ts:567-600`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:683-706`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:958-960`, `typescript/runtime/src/lib/orchestration-runtime.ts:109-113`, `spec/conformance/engine/plans/runtime-api-orchestration.json:412-442`, `spec/conformance/engine/plans/runtime-api-orchestration.json:492-520`, `typescript/runtime/test/orchestration-runtime.test.ts:45-81`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Waiting on a consumer instead of subtree state can introduce a cancellation deadlock.
- **Fix sketch** Keep forwarding until the descendant stream has drained. Give the parent an explicit subtree completion signal independent of the child’s own result and of consumer cancellation.
- **Decisive check** Hold the grandchild behind a barrier, finish its parent first, then release it. Verify attributed text and terminal events at both ancestors, eventual closure, and cleanup when a consumer exits.
- **Ownership and disposition** BND-16 and the existing nested-attribution plan. OD-02 governs generalized fan-out. This case uses already supported recursive spawning.

<a id="e-02"></a>

### [E-02] Testkit wrappers assume native repositories are plain objects

The fault wrappers spread transaction repositories. A normal class can lose prototype methods such as `stagedResults.listByRun` or `runs.set` before the intended fault is reached. Some mutant wrappers instead recursively reflect every object with a fresh set of property names. An ordinary back-reference from repository to transaction can recurse indefinitely. Both representations are valid under the public SPI.

- **Evidence** `typescript/kernel/protocol/src/lib/kernel-types.ts:846-883`, `typescript/kernel/protocol/src/lib/kernel-types.ts:969-977`, `typescript/kernel/testkit/src/lib/kernel-conformance-binding.ts:887-892`, `typescript/kernel/testkit/src/lib/kernel-conformance-binding.ts:918-924`, `typescript/kernel/testkit/src/lib/fault-injecting-backend.ts:170-210`, `typescript/kernel/testkit/src/lib/durable-fault-control.ts:98-143`, `typescript/kernel/runtime/src/lib/runtime-kernel-runs.ts:208-215`, `typescript/kernel/runtime/src/lib/runtime-kernel-storage.ts:602-607`, `typescript/kernel/testkit/src/lib/kernel-mutant-backend.ts:100-141`, `typescript/kernel/testkit/src/lib/kernel-mutant-registry.ts:69-78`, `spec/conformance/kernel/plans/kernel-restart-recovery-syscall.json:435-479`, `typescript/kernel/testkit/smoke/packed-consumer/repositories.ts:256-280`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Overbroad rebinding can change cleanup, mutation or callback identity.
- **Fix sketch** Wrap only declared transaction and repository members, preserving their receivers and lazy access. Use the same finite projection for normal fault and mutant paths.
- **Decisive check** Extend the packed foreign fixture with prototype methods that require their original receiver, a transaction back-reference and an unrelated getter. Run a positive checkpoint and the corresponding controls. Require activation and the same evidence as the current flat fixture.
- **Ownership and disposition** Historical receiver-preservation work in `EPIC-DL` at `.constitution/tasks/completed/EPIC-DL-published-backend-testkit.yaml:279-286` and KRT-DN003. Preserve the existing implementation-matched control rule.

<a id="d-08"></a>

### [D-08] The API freeze misses types reachable through stable exports

Six snapshot entries reference `NonEmptyArray` or `RuntimeCoreOptions`, with zero defining entries for either name. The extractor prints declarations of exported types, and the classifier accepts unchanged text and kind. Editing only the hidden tuple or an included forwarded option can change a stable consumer contract without changing that printed declaration. The gate acknowledges this possibility but assumes all references are covered.

- **Evidence** `tools/scripts/api-freeze-gate.ts:34-54`, `tools/scripts/api-freeze-gate.ts:180-225`, `tools/scripts/lib/api-freeze-extractor.ts:260-270`, `tools/scripts/lib/api-freeze-extractor.ts:333-346`, `tools/scripts/lib/api-freeze-model.ts:187-205`, `typescript/core/src/lib/runtime-data-contract-shapes.ts:134-182`, `typescript/sdk/src/lib/create-tuvren.ts:143-146`, `typescript/runtime/src/lib/runtime-core-options.ts:119-129`, `tools/scripts/__snapshots__/api-surface/api-surface-snapshot.json:649-653`, `tools/scripts/__snapshots__/api-surface/api-surface-snapshot.json:1502-1506`, `.constitution/research/krt-bl001-freeze-candidate-audit.md:52-54`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Unbounded expansion would destabilize snapshots and pull internal types into the public policy.
- **Fix sketch** Fingerprint reachable in-repository declarations with cycle handling and preserve the actual projection of utility types such as `Omit`. Make the diagnostic show which public export reaches the change.
- **Decisive check** Change only the tuple body and an exposed forwarded option. Require both to change the public comparison. Changing an excluded engine field, a private unrelated type or whitespace must stay quiet.
- **Ownership and disposition** Expand `EPIC-BL#follow-up:8d233e880600` at `.constitution/tasks/critical-path.md:136` to this in-repository case. Preserve BL001’s curated target set pending alignment with ADR-0059. CN003 ports the gate.

<a id="d-06"></a>

### [D-06] Documentation coverage cites the wrong packet for 91 claims

Of 278 documentation claims, 241 are classified covered. Exactly 91 distinct covered rows name the canonical kernel packet and at least one plan owned only by the legacy packet. The split is 57 protocol, 23 liveness, 7 restart, 3 reclamation and 1 isolation. No TypeScript or Rust harness row reports those legacy plan IDs. The paths still exist, so the current presence check can pass. Canonical replacements exist.

- **Evidence** `.constitution/reports/epic-ad-docs-to-authority-coverage-matrix.json:6821-6828`, `tools/scripts/docs-authority-freeze-gate.ts:251-261`, `tools/scripts/docs-authority-freeze-gate.ts:294-310`, `tools/scripts/docs-authority-freeze-gate.ts:330-338`, `tools/scripts/docs-authority-freeze-gate.ts:381-388`, `tools/scripts/docs-authority-freeze-gate.ts:2197-2219`, `spec/kernel/legacy/authority-packet.json:42-78`, `spec/conformance/kernel/plans/kernel-reclamation.json:2-4`, `spec/conformance/kernel/plans/kernel-reclamation-syscall.json:2-7`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:241`, `.constitution/tasks/epics/EPIC-DJ-retire-legacy-kernel-plans.yaml:37-64`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Reclassification changes published coverage and may reveal gaps that need an explicit disposition.
- **Fix sketch** Derive links from packet membership, named check and matching implementation evidence. Keep separate links when one claim spans ports. Repoint the generator and regenerate its outputs before removing legacy plans.
- **Decisive check** Use an existing but wrong-packet plan, a valid plan without a matching result and a correct multi-port link as controls. Require a diagnostic naming the claim, expected packet and observed plan. Recount after regeneration.
- **Ownership and disposition** Extend `EPIC-DQ#follow-up:770d836ec17a` at `.constitution/tasks/critical-path.md:272` into KRT-DJ001. Its scope lists AL inventory but omits the AD generator. These are incorrect links, with no inference of 91 missing behaviors.

**Ranks 31–37 · High-impact transitions and owner decisions** · [Back to the ranking](#findings-table)

<a id="a-07"></a>

### [A-07] A deadline signals cancellation but can leave the handle pending

The timer aborts a signal. A pending asynchronous runner or a tool without an earlier independent timeout can ignore it, keeping `awaitResult()` and the stream open. The test and conformance double both wake on abort. The runner path discards lease loss specially, while other late output can still reach staging at `typescript/runtime/src/lib/runtime-core-iteration.ts:880-947`.

- **Evidence** `typescript/runtime/src/lib/runtime-core.ts:719-734`, `typescript/runtime/src/lib/runtime-execution-handle.ts:198-210`, `typescript/runtime/src/lib/runtime-execution-handle.ts:357-363`, `typescript/runtime/src/lib/runtime-core-iteration.ts:828-864`, `typescript/runtime/src/lib/runtime-core-runner-support.ts:302-312`, `typescript/runtime/src/lib/tool-execution-single.ts:240-267`, `typescript/runtime/src/lib/execution-timeouts.ts:50-72`, `typescript/conformance-adapter/src/framework-adapter-execution-bounds.ts:314-324`, `typescript/runtime/test/runtime-core.execution-bounds.test.ts:403-443`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1718-1752`, `.constitution/tech-spec/adrs/ADR-0043-framework-enforced-execution-bounds.md:14`
- **Impact HIGH · Effort M · Change risk HIGH · Confidence HIGH** Deadline, user cancellation, lease loss and successful completion may race. Only one terminal outcome may win.
- **Fix sketch** Make deadline expiry settle framework-owned waiting and fence further event and storage writes from abandoned work. Preserve intentional partial output on ordinary cancellation. External work may continue beyond the framework’s control.
- **Decisive check** Hold a runner and a tool behind separate barriers. Require the typed failure, fatal event, final end event and ownership release before unblocking either. Release each late promise and compare emitted events, branch messages and head again.
- **Ownership and disposition** CAP-054, ADR-0043 and `KRT-BD006` explicitly require the runtime to stop waiting. Treat the MCP forwarding omission separately from this backstop.

<a id="a-11"></a>

### [A-11] A resumed turn reuses the original stream position

Approval preserves the turn ID and emits another start into the same session. Each start resets sequence to zero and clears the checkpoint anchor. Both start tokens are identical. Searching for the first matching pair can replay an old approval to a later cursor, or skip events for an earlier cursor after eviction. The reset test uses two different turns.

- **Evidence** `spec/conformance/engine/plans/runtime-api-callables-extended.json:526-540`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:207-222`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:346-355`, `typescript/runtime/src/lib/runtime-core-startup.ts:269-277`, `typescript/host/session/src/lib/duplex-session-binding.ts:588-599`, `typescript/host/session/src/lib/duplex-session-binding.ts:691-703`, `typescript/host/remote-session/src/lib/remote-client-session.ts:586-617`, `typescript/streaming/core/src/lib/stream-resume.ts:233-267`, `typescript/streaming/core/src/lib/stream-resume.ts:398-430`, `spec/streaming/resume/typespec/main.tsp:25-54`, `spec/streaming/resume/typespec/main.tsp:95-111`, `typescript/streaming/core/test/stream-resume.test.ts:150-175`
- **Impact HIGH · Effort M · Change risk HIGH · Confidence HIGH** Changing cursor interpretation affects reconnecting clients and retained buffers.
- **Fix sketch** Resolve the conflict between per-start reset and exact suffix replay in the resume authority first. Give each retained position a unique identity across handle generations. Define safe fallback for ambiguous v1 cursors and preserve single sequencing for live and recorded frames.
- **Decisive check** Drive one real approval through a session and retain both starts. At every captured cursor compare replay with the exact observed suffix before and after eviction, with and without checkpoint events. Verify SSE and WS carry the same decision.
- **Ownership and disposition** BND-01 and BND-19, ADR-0061 and ADR-0063. The sequencer is a public experimental primitive. Session carriage remains private under ADR-0068. CR’s call identity is different from an event position.

<a id="a-24"></a>

### [A-24] Hard iteration failure can expose a checkpoint and leave two heads apart

If staged work exists when tool admission throws, completing the failed run can checkpoint it and advance both the branch and the turn. A separate operation then moves only the branch. A reader between operations can see failed work. Even after a successful branch rewind, the turn can still reference the failed checkpoint and block a subsequent turn’s parent alignment. Preserving the original error and secondary diagnostics does not repair this state.

- **Evidence** `typescript/runtime/src/lib/runtime-core-runner.ts:383-407`, `typescript/runtime/src/lib/runtime-core-turn-progress.ts:206-218`, `typescript/kernel/runtime/src/lib/runtime-kernel-runs.ts:160-186`, `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:977-1000`, `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:1021-1027`, `typescript/kernel/runtime/src/lib/runtime-kernel.ts:343-399`, `.constitution/spikes/SPK-KRT-DM001.md:43-51`, `.constitution/tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml:363-365`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:24-84`, `typescript/runtime/src/lib/runtime-core-iteration.ts:939-947`, `typescript/runtime/src/lib/runtime-core-head-state.ts:348-355`, `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:394-398`, `.constitution/research/2026-10-29-downstream-blockers-and-owner-rulings.md:131-154`, `typescript/kernel/backends/memory/src/lib/memory-backend-lineage.ts:463-473`, `typescript/runtime/src/lib/runtime-core-head-state.ts:455-460`, `typescript/runtime/src/lib/runtime-core-startup.ts:242-254`
- **Impact HIGH · Effort L · Change risk HIGH · Confidence HIGH** The operation changes durable semantics across the syscall, backends, adapters and transport.
- **Fix sketch** Keep the owner decision on a single failure transition. Specify both heads, archive visibility, staging and run status together in kernel authority before updating implementations and interop.
- **Decisive check** Pause a reader between failure completion and rewind on a persistent backend. Check both heads and reachable history, restart and execute a subsequent turn. Compare to an empty-staging control and preserve error precedence.
- **Ownership and disposition** Reuse deferred KRT-DM003, `OD-24` at `.constitution/reports/open-decisions.yaml:696-724` and ADR-0083 decision 4. The owner chose the visibility outcome. The compound operation remains a proposed mechanism. DM002 delivered root-cause precedence. A-01 covers a different archival operation.

<a id="a-23"></a>

### [A-23] The SDK and direct runtime disagree on plain tool schemas

With a plain schema and no host validator, `defineTool` presents a custom validation method that returns success. The dispatcher accepts that verdict before reaching its JSON Schema logic. The same declaration supplied directly to the runtime takes the validator path. A valid-only helper example cannot show equal treatment of malformed input.

- **Evidence** `typescript/sdk/src/lib/schema-authoring.ts:296-326`, `typescript/sdk/src/lib/schema-authoring.ts:382-393`, `typescript/runtime/src/lib/tool-execution-validation.ts:132-165`, `typescript/runtime/src/lib/tool-execution-resolution.ts:80-117`, `typescript/sdk/test/schema-authoring.test.ts:474-483`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1930-1947`, `.constitution/tech-spec/adrs/ADR-0083-codegen-free-schema-validation-and-clean-tool-admission-failure.md:19-25`, `.constitution/tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml:366-374`
- **Impact HIGH · Effort L · Change risk HIGH · Confidence HIGH** Validation behavior, synchronous callers and failure details are public contracts.
- **Fix sketch** Use one preparation contract for plain schemas and preserve explicit custom validation and transformation. Resolve the synchronous helper decision first. The previous direct-Ajv shortcut was reverted because it violated the no-code-generation target.
- **Decisive check** Cross direct declarations, plain helpers, wrapped helpers, Zod and a custom validator with equivalent valid and invalid values. Observe execution count, typed result and recovery on the next turn. Repeat in the designated restricted runtime.
- **Ownership and disposition** CAP-015 and CAP-040. Reuse deferred KRT-DM004 through DM006 after OD-23. ADR-0083 decision 7 calls for a breaking release classification under the project’s 0.x rule.

<a id="a-04"></a>

### [A-04] SQL commit checks and full lineage checks can disagree

Create A at root R with no parent, then B at the same R with A as parent before either advances. B can pass the write-set check. Full validation revisits A and considers every other turn headed at R, including later B, a possible predecessor. Memory checks A immediately and can reject B with `turn_parent_required`. The same committed SQL scope can then fail `fsck` or the pre-reclamation check. This is a source trace awaiting database reproduction.

- **Evidence** `typescript/kernel/runtime/src/lib/runtime-kernel.ts:773-815`, `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:365-418`, `typescript/kernel/backends/sqlite/src/lib/sqlite-write-tracker.ts:145-151`, `typescript/kernel/backends/postgres/src/lib/postgres-write-tracker.ts:148-154`, `typescript/kernel/backends/sqlite/src/lib/sqlite-transaction-validation.ts:687-693`, `typescript/kernel/backends/postgres/src/lib/postgres-transaction-validation.ts:846-852`, `typescript/kernel/backends/shared/src/lib/backend-invariant-state-validation.ts:886-933`, `typescript/kernel/backends/shared/src/lib/backend-invariant-integrity-assertions.ts:194-210`, `typescript/kernel/backends/shared/src/lib/backend-invariant-integrity-assertions.ts:254-275`, `typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts:1061-1068`, `typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts:1241`, `typescript/kernel/backends/postgres/src/lib/postgres-backend.ts:995`, `typescript/kernel/backends/postgres/src/lib/postgres-backend.ts:1170`, `.constitution/tasks/completed/EPIC-DL-published-backend-testkit.yaml:251`, `typescript/kernel/backends/memory/src/lib/memory-backend-lineage.ts:496-515`, `typescript/kernel/backends/memory/src/lib/memory-backend.ts:1104-1105`, `typescript/kernel/backends/memory/src/lib/memory-backend-state.ts:284-323`, `typescript/kernel/backends/memory/src/lib/memory-backend-state.ts:524-528`
- **Impact HIGH · Effort L · Change risk HIGH · Confidence MED** Changing predecessor semantics can reject existing histories or accept invalid ones.
- **Fix sketch** Define predecessor eligibility and tie handling before sharing the predicate across write-set and full validation. Revalidate affected neighbors. A scan of existing scopes should precede any repair decision.
- **Decisive check** Use separate transactions and monotonic then equal clocks on memory, SQLite and PostgreSQL. Check agreement after each create, after reopen, on `fsck` and on reclamation. Also run the existing three-turn case. Either a clean rejection before commit or a valid round trip must be specified.
- **Ownership and disposition** Reuse `EPIC-DL#follow-up:c3137867cb27` at `.constitution/tasks/critical-path.md:227`. The smaller witness narrows its diagnosis. The existing follow-up has no recorded resolution.

<a id="i-04"></a>

### [I-04] Three scheduled bindings lack the required ordered ancestor walk

The public surfaces inspected in Go, Python and Dart expose point reads and, in some cases, child enumeration or private containment walks. None exposes the catalogue’s ordered full-node traversal from a tip through the root. Implementing the walk inside the adapter would move product behavior into the proof machinery.

- **Evidence** `spec/conformance/kernel/profiles.json:59`, `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:954-1025`, `spec/conformance/kernel/operations.json:699-719`, `go/kernel/backend.go:49-73`, `dart/kernel/lib/src/backend.dart:446-465`, `python/kernel/src/tuvren_kernel/runtime.py:301-310`, `python/kernel/src/tuvren_kernel/runtime.py:1721-1755`, `.constitution/tasks/epics/EPIC-DG-go-kernel-certification.yaml:34-40`, `.constitution/tasks/epics/EPIC-DH-python-kernel-certification.yaml:34-40`, `.constitution/tasks/epics/EPIC-DI-dart-kernel-certification.yaml:34-40`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** New native API surface and iterator semantics require deliberate versioning.
- **Fix sketch** Record the missing native operation in each existing migration’s implementation triage. Inventory the other catalogue bindings against public methods before scheduling them. Keep the adapter limited to collecting an available native iterator.
- **Decisive check** Use the shared three-node example to require the exact tip-to-root order, identity and root terminator from each public method before adding the binding. Exercise a missing tip as a separate case.
- **Ownership and disposition** KRT-DG001, DH001 and DI001 explicitly stop on a missing public API and require re-estimation using DS actuals. Preserve DG → DH → DI → DJ and ADR-0075 decision 2.

<a id="a-27"></a>

### [A-27] A branch collision leaves a new thread behind in Go and Dart

Creating a fresh thread with an existing initial branch ID writes the thread and root index before the branch insert rejects. Listing can now expose a thread without its requested branch, and retrying with a free branch can encounter the prior reservation. The original branch remains intact. The portable catalogue currently lists only the injected-fault outcome for creation.

- **Evidence** `go/kernel/kernel_runtime.go:309-357`, `go/kernel/memory_backend.go:286-295`, `go/kernel/memory_backend.go:314-334`, `dart/kernel/lib/src/kernel_runtime.dart:334-406`, `dart/kernel/lib/src/memory_backend.dart:182-203`, `python/kernel/src/tuvren_kernel/runtime.py:317-326`, `docs/KrakenKernelSpecification.md:268-280`, `spec/conformance/kernel/operations.json:1033-1082`
- **Impact HIGH · Effort M · Change risk MED · Confidence HIGH** Atomic bootstrap touches conflict ordering and root uniqueness.
- **Fix sketch** Specify the collision observation in shared authority first. Make registration of the thread, root ownership and starting branch atomic in each native store, including concurrent creators.
- **Decisive check** Reserve a branch with thread A, attempt B on that branch, then inspect enumeration, B’s lookup and A’s head. Retry B with a free branch. Repeat with simultaneous writers and require a single complete winner.
- **Ownership and disposition** Route through KRT-DG001 and KRT-DI001 implementation triage. These transitional memory ports have no current `kernel.memory` certificate. Avoid inventing a cross-language error code from a port.

**Ranks 38–55 · Focused corrections across the ports** · [Back to the ranking](#findings-table)

<a id="h-01"></a>

### [H-01] The kernel packet teaches the retired effect identity

The run-liveness descriptor still instructs authors to key a logical call by run, call and fencing token. The resilience model and client endpoint description repeat that identity. A new implementation following that description would change the key across recovery and lease rotation. Session authority, the helper and retained recovery proof use turn and call. The TypeScript helper already follows the amended rule.

- **Evidence** `spec/kernel/authority-packet.json:229`, `spec/host/session/typespec/main.tsp:187-202`, `.constitution/tech-spec/adrs/ADR-0065-idempotency-identity-is-call-identity-not-authority-epoch.md:25-27`, `typescript/runtime/src/lib/idempotency-identity.ts:61-66`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:663-695`, `.constitution/evidence/KRT-CR003/verification-summary.md:3`, `.constitution/prd/glossary.yaml:245-246`, `.constitution/architecture/boundaries.yaml:326`, `.constitution/architecture/flows/flow-preemption-idempotent-side-effect.md:33-35`, `.constitution/tasks/completed/EPIC-CR-cold-recovery-tool-batch-resume.yaml:188-196`, `.constitution/architecture/resilience.md:22`, `.constitution/architecture/containers.md:118`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Constrain the edit to the stale projection and regenerate affected evidence.
- **Fix sketch** Point the packet to the owning logical-call rule, remove the stale tuple and derive any repeated recipe from one structured definition. Preserve separate fencing of writes.
- **Decisive check** Compare the descriptor and binding projections, then require identical keys on recovery and redelivery, distinct keys for distinct calls, and rejection of a stale writer.
- **Ownership and disposition** Apply the existing CR closeout routes to the packet, glossary, BND-15, its container description, the resilience model and the flow that still calls cold resumption aspirational. ADR-0065 amends ADR-0052. KRT-CR003 and CR005 delivered runtime behavior. Preserve the requirement for peer deduplication.

<a id="a-05"></a>

### [A-05] Step completion returns a storage-only lease field

`completeStep` returns the three-field persisted patch as its two-field public lease. Structural typing allows `executionOwnerId` to travel with the token and expiry. A direct observation of that value violates the closed catalogue schema. Field-by-field token checks can still pass.

- **Evidence** `typescript/kernel/runtime/src/lib/runtime-kernel-storage.ts:792-836`, `typescript/kernel/runtime/src/lib/runtime-kernel-runs.ts:235-267`, `typescript/kernel/protocol/src/lib/kernel-types.ts:417-431`, `spec/conformance/kernel/operations.json:1720-1734`, `typescript/kernel/runtime/test/runtime-kernel-run-liveness.test.ts:49-76`, `.constitution/tasks/completed/EPIC-DL-published-backend-testkit.yaml:252`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The public contract already excludes the extra key.
- **Fix sketch** Project a fresh `RunLeaseState` at the return boundary. Keep the owner only on the stored run and check the emitted shape independently of any adapter normalization.
- **Decisive check** Complete a leased step, compare the exact public keys with the catalogue, validate the refreshed token by renewing, and confirm an unleased step omits the lease.
- **Ownership and disposition** Reuse `EPIC-DL#follow-up:2f443f55c69f` at `.constitution/tasks/critical-path.md:228`. Coordinate the separate Rust behavior at `rust/kernel/src/memory.rs:1453-1464` and `:1524-1569` under `EPIC-DL#follow-up:c76f00cc3cd8` with DS. The current liveness plan does not establish parity on a leased step.

<a id="a-29"></a>

### [A-29] A zero page size reaches Rust without a defined rejection

The catalogue requires a positive limit. The Rust conformance adapter enforces it. The public native options and the RPC both represent zero, and the service forwards it unchanged. When a row remains after filtering and applying the cursor, truncation to zero leaves no last element for `unwrap`. With no remaining rows, the same value takes the ordinary empty-page path. The TypeScript client test deliberately preserves zero through an interceptor. This is outside the declared input domain. A-02 concerns an ordinary, valid page.

- **Evidence** `rust/kernel/src/memory.rs:588-600`, `rust/kernel/src/memory.rs:98-107`, `rust/kernel/src/memory.rs:2969-2998`, `rust/kernel/src/lib.rs:29-31`, `spec/conformance/kernel/operations.json:1130-1145`, `rust/kernel-conformance-adapter/src/host_syscalls.rs:185-202`, `spec/interop/proto/tuvren/kernel/interop/v1/kernel_services.proto:198-202`, `rust/kernel-grpc-service/src/lib.rs:482-490`, `typescript/kernel/grpc-client/test/grpc-kernel-client.test.ts:47-84`, `spec/conformance/kernel/operations.json:1204`, `rust/kernel/src/memory.rs:553-585`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Clarifying invalid input should leave valid continuations and absence of a limit unchanged.
- **Fix sketch** Validate at the boundary and carry an optional nonzero size internally. Decide the native rejection and its transport mapping with the kernel owner. Keep native semantics out of the conformance adapter.
- **Decisive check** Check omitted, one and zero with an empty and a populated store. Both invalid cases should produce the chosen rejection and leave the next valid read usable. Retain the existing continuation and entry-decoding order checks.
- **Ownership and disposition** Kernel and gRPC maintainers under ADR-0034. Keep the client’s wire-presence test distinct from service-level validation. No new shared error code is assumed.

<a id="g-05"></a>

### [G-05] A read-only adapter check waits behind artifact regeneration

The runner-literal scan shares a command with mutating freshness checks. `check` intentionally omits that command. The direct kernel plan omits it too, despite an older follow-up saying otherwise. Meta-conformance imports only a plan-shape check. A concrete Rust adapter test reached later verification before this was corrected in `b069b4a`. A second placement check inspects selected source extensions for root test imports. That screen does not classify a reusable JSON scenario. The two existing root placeholders establish no violation.

- **Evidence** `tools/scripts/check.ts:47-75`, `tools/scripts/authority-guardrails/authority-guardrails.ts:1125-1150`, `tools/scripts/authority-guardrails/authority-guardrails.ts:1565-1594`, `tools/conformance/meta-conformance/run.ts:22`, `tools/scripts/verify.ts:263-274`, `tools/scripts/verify.ts:521-534`, `tools/scripts/verify-kernel.ts:100-219`, `tools/scripts/codegen.ts:53-66`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:244`, `AGENTS.md:6-12`, `AGENTS.md:99-103`, `tools/scripts/authority-guardrails/authority-guardrails.ts:539-568`, `tools/scripts/authority-packet/validate-authority-packets.ts:97-116`, `.constitution/tech-spec/adrs/ADR-0073-bazel-native-rules-for-rust-go-python-with-a-dart-exception.md:23`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The rule is already enforced elsewhere. The change is its placement.
- **Fix sketch** Extract a read-only mode for source and plan invariants from the same implementation. Include it in the fast and kernel lanes. Teach authors to use the binding inventory in the diagnostic and keep regeneration isolated. Use the same read-only route for placement checks. Identify the permitted destination, preserving project metadata, neutral generated artifacts and approved Bazel files.
- **Decisive check** Replay the old literal example at `5d07a7b:rust/kernel-conformance-adapter/src/host_syscalls.rs:1009-1019` and the corrected binding-derived form. Require a fast rejection and a clean pass respectively, with byte-identical generated files. Try an implementation manifest under `spec/kernel`, a misplaced source tree and a reusable JSON scenario under root tests. Allow ordinary cross-cutting tests and the eight existing `spec` project descriptors.
- **Ownership and disposition** Reuse `EPIC-DQ#follow-up:f470dcff2d30` at `.constitution/tasks/critical-path.md:275`. Preserve full freshness and the project’s shared runner as the only grader. Placement extends the proposed check under ADR-0022. The DQ record covers only the runner rule.

<a id="a-20"></a>

### [A-20] The first-party MCP client drops cooperative cancellation

The tool receives a composed signal, but `invokeTool` forwards only the name and input. The [MCP SDK request implementation](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/src/shared/protocol.ts) can abandon its local wait and send cancellation for the corresponding request. The owned integration does neither on the turn signal. A separate SDK timeout still exists.

- **Evidence** `typescript/runtime/src/lib/tool-execution-single.ts:240-265`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:421-429`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:485-489`, `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:40-45`, `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:236-242`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js:479-484`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/shared/protocol.js:664`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/shared/protocol.js:698-715`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/shared/protocol.js:737-742`, `.constitution/tasks/completed/EPIC-BD-trust-boundary-security-hardening.md:110-112`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Use per-request cancellation and retain client reuse.
- **Fix sketch** Thread the optional signal through the client interface into the SDK request options. Keep a cancelled request distinct from an ordinary transport error and preserve result fencing.
- **Decisive check** Hold two requests open, abort one and observe its matching cancellation and local settlement while its sibling succeeds. A late response must leave history unchanged. The remote party can still ignore cancellation.
- **Ownership and disposition** KRT-BD006, ADR-0043 and BND-11. This is the Tuvren-invoked MCP client. A-17 concerns a provider-mediated endpoint.

<a id="a-26"></a>

### [A-26] The process-only testkit inventory advertises unreachable faults

The inventory applies the durable support predicate to all substrates. The process-only controller accepts only before-commit and after-commit-before-ack. Two intermediate points are therefore advertised as applicable even though that controller will reject them. The inventory test checks the fifth point only. The two required memory fault points remain valid.

- **Evidence** `typescript/kernel/certification/memory.ts:26-46`, `typescript/kernel/testkit/src/lib/backend-certification.ts:328-353`, `typescript/kernel/testkit/src/lib/backend-certification-inventory.ts:34-68`, `typescript/kernel/testkit/src/lib/durable-fault-control.ts:22-31`, `typescript/kernel/testkit/src/lib/kernel-conformance-binding.ts:699-730`, `typescript/kernel/testkit/src/lib/kernel-conformance-binding.ts:918-923`, `typescript/kernel/testkit/src/lib/kernel-test-controls.ts:40-43`, `typescript/kernel/testkit/src/lib/kernel-test-controls.ts:63-82`, `spec/conformance/kernel/operations.json:3042-3049`, `typescript/kernel/testkit/test/backend-certification.test.ts:412-437`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Only inventory classification should change.
- **Fix sketch** Share a support predicate selected by the actual substrate and seam. Preserve the difference between an unavailable capability and an unreachable point.
- **Decisive check** Compare the reported disposition of all five catalogue points to actual arming on process and durable substrates. Include a durable substrate requesting `kernel.memory` to avoid deriving support just from the profile name.
- **Ownership and disposition** KRT-DN002, `spec/conformance/kernel/profiles.json:177` and `:356-361`. Keep the current profile thresholds and unsupported reasons.

<a id="f-01"></a>

### [F-01] The validator trial is still listed as pending after a measured failure

The validation preview reports TS-004 for the absent `@cfworker/json-schema` 4.1.1. The record describes a pending trial. The unmodified 4.1.1 trial failed a dynamic-reference case and accepted malformed declarations. OD-23 still offers a hardened wrapper around that version. A proposed alternative changes the preparation model and dependency footprint. Treating this as an ordinary missing installation would revive a failed assumption.

- **Evidence** `.constitution/tech-spec/stack.yaml:62-69`, `.constitution/tech-spec/adrs/ADR-0083-codegen-free-schema-validation-and-clean-tool-admission-failure.md:5-6`, `.constitution/spikes/SPK-KRT-DM001.md:82-92`, `.constitution/spikes/SPK-KRT-DM001.md:109-120`, `.constitution/reports/open-decisions.yaml:666-695`, `.constitution/tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml:366-374`, `.constitution/tech-spec/adrs/ADR-0083-codegen-free-schema-validation-and-clean-tool-admission-failure.md:19`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** A documentation and evidence correction is small. The eventual validator migration is materially larger.
- **Fix sketch** Record the negative evidence against the candidate and separate the deployed validator from the pending target. Have the owner settle the library and synchronous helper boundary using the retained cases.
- **Decisive check** Require invalid-schema and reference rejection during preparation, the dialect corpus under the no-codegen constraint and preserved host-validator precedence. Cross-check the eventual locked version, stack and ADR together.
- **Ownership and disposition** Stage 3, OD-23 and SPK-KRT-DM001. The estimate covers recording the decision state. Implementation remains KRT-DM004–006, with no package choice made in this audit.

<a id="b-01"></a>

### [B-01] Fallback diagnostics can enter tracked compatibility evidence

Unparseable failing harness output and failed or malformed interop reports copy process streams directly into evidence files. The refresh lane permits failing evidence. This can retain unreviewed diagnostics in a directory intended for source control. No such streams were found in the current harness files, and nothing commits automatically.

- **Evidence** `tools/scripts/compatibility-report.ts:2043-2048`, `tools/scripts/compatibility-report.ts:2580-2596`, `tools/scripts/compatibility-report.ts:2617-2619`, `tools/scripts/compatibility-report.ts:2822-2831`, `tools/scripts/compatibility-report.ts:2859-2861`, `tools/conformance/harness/core/evidence.ts:746-815`, `reports/compatibility/project.json:102-110`, `.constitution/tasks/completed/EPIC-CZ-certification-integrity-floor.yaml:169-177`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The main tradeoff is retaining enough context for local diagnosis.
- **Fix sketch** Keep process streams in the existing ignored verification logs. Persist a bounded classification, safe summary and replay reference in the compact record. Preserve the explicit red refresh workflow.
- **Decisive check** Use harmless unique markers in stdout and stderr on nonzero exit and malformed successful output. Require diagnostic availability locally, marker absence from all generated repository outputs and the expected failing status.
- **Ownership and disposition** KRT-CZ failure evidence and ADR-0081. This is a defensive data-retention gap. There is no finding of an exposed credential.

<a id="a-10"></a>

### [A-10] A first late claim on a completed worker’s own stream can hang

After `allEvents()` drains, a first `events()` call on the same current handle attaches a new queue. The generation watcher already closed any existing self queue and refuses another start. The new queue can wait indefinitely. The subtree path already handles a late subscriber.

- **Evidence** `typescript/runtime/src/lib/orchestration-runtime.ts:139-142`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:285-304`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:502-517`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:770-781`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:879-885`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:910`, `typescript/runtime/src/lib/runtime-core-shared.ts:115-124`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Keep both the single-consumer and replacement-handle rules.
- **Fix sketch** Track self-stream termination per binding generation and close late queues immediately or return the specified typed rejection.
- **Decisive check** Consume `allEvents()` to completion and then perform the first self pull on success and failure. Require a prompt terminal response. Repeat around approval replacement to confirm superseded handles stay invalid.
- **Ownership and disposition** BND-16, orchestration handle owner under ADR-0035. No replay of prior events is implied.

<a id="a-16"></a>

### [A-16] A routine status command can make a valid transcript fail replay

Record `.thread new` followed by `.status`. Both commands are compared deterministically, but fresh UUIDs surface as `activeThreadId` and `activeBranchId` while normalization handles only the ordinary names. The passing CLI test stops after creation. Separately, capture and replay both use the same `0.0.0` placeholder for a workspace now at `0.5.0`, hiding version differences.

- **Evidence** `typescript/host/repl/src/lib/repl-shell.ts:408-419`, `typescript/host/repl/src/lib/repl-shell.ts:598-606`, `typescript/host/repl/src/lib/repl-shell.ts:1220-1227`, `typescript/runtime/src/lib/runtime-core.ts:537-540`, `typescript/runtime/src/lib/runtime-core-options.ts:279`, `typescript/host/repl/src/lib/repl-replay.ts:282-293`, `typescript/host/repl/src/lib/repl-replay.ts:353-403`, `typescript/host/repl/src/lib/repl-replay.ts:573-591`, `typescript/host/repl/test/repl.test.ts:3033-3063`, `typescript/host/repl/src/cli.ts:568`, `typescript/host/repl/src/lib/repl-replay.ts:549-554`, `typescript/runtime/package.json:3`, `typescript/host/repl/src/lib/repl-config.ts:179-214`, `typescript/host/repl/src/lib/repl-replay.ts:264`, `typescript/host/repl/src/lib/repl-provider.ts:591`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Keep existing transcript records readable and genuine changes visible.
- **Fix sketch** Compare generated identities through a stable record-to-replay mapping by role and use build metadata for the actual version. Avoid recursively discarding arbitrary user fields with familiar names.
- **Decisive check** Extend the CLI fixture through `.status`, issue a second `.thread new` and check again. Use `.branch fork` to change just the branch. A deliberately wrong active reference must fail. A historical header should produce a truthful compatibility warning. Supply fixed replay and provider environments so a local fallback cannot change the outcome.
- **Ownership and disposition** CAP-051 and BND-21, ADR-0041. Reuse `EPIC-BL#follow-up:1ecf1cf060ce` at `.constitution/tasks/critical-path.md:134` for the version label. The identity mismatch is additional replay evidence.

<a id="f-02"></a>

### [F-02] The planned Bazel bootstrap mirrors an obsolete native toolchain

The bootstrap and accepted September assumptions still name `rules_rust` 0.74.0, Rust 1.95.0, Go 1.25.7 and Ruff 0.15.21. December’s native evidence shows 0.75.0, 1.100.1, a Go 1.27.3 toolchain suggestion and Ruff 0.17.6. Literal execution would restore old pins or conflict with the planned sync gate. CG002 also associates 289 tests with all packages. The ruling distinguishes one 289-test target from the 298-test historical three-package baseline.

- **Evidence** `.constitution/tasks/epics/EPIC-CC-bazel-bootstrap.yaml:71-77`, `.constitution/tasks/epics/EPIC-CC-bazel-bootstrap.yaml:119-126`, `.constitution/tasks/epics/EPIC-CF-bazel-go.yaml:33`, `.constitution/tasks/epics/EPIC-CG-bazel-python.yaml:57-60`, `.constitution/tech-spec/adrs/ADR-0073-bazel-native-rules-for-rust-go-python-with-a-dart-exception.md:17-20`, `.constitution/reports/open-decisions.yaml:195-206`, `.constitution/tech-spec/changelog.yaml:52-61`, `MODULE.bazel:23-29`, `rust-toolchain.toml:2`, `go.work:1-3`, `uv.lock:245-246`, `.constitution/tech-spec/stack.yaml:566-588`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** The present Rust pins agree. Only the instructions and sync expectations need reconciliation before the scheduled work.
- **Fix sketch** Reconcile the CC002 and CC004 instructions with the approved native authorities before implementing mirrors. Keep the Go language directive distinct from toolchain selection. Explicitly decide whether Bazel Python 3.13 should match development Python 3.14.10.
- **Decisive check** Resolve the combined graph under the approved clean PATH and Ubuntu conditions. Compare current test identities across all three Python packages to the native run at the same commit. Deliberately change one mirror to prove drift detection.
- **Ownership and disposition** Reuse CC002, CC004, CF001 and CG002. The December refresh is new evidence. Preserve OD-07’s native-rule decision, provisional Python condition and Dart exception. The S estimate covers record reconciliation. Existing epics own graph implementation and proof.

<a id="g-06"></a>

### [G-06] Fixed Bazel acceptance counts omit a project and two Rust tests

Commit `2e72498` added the providers adapter project to its parent’s 57. The target contains 58 tracked project manifests and 58 unique names. CE001 similarly cites 27 Rust kernel unit tests. The memory module has 27 declarations and imports a journal module with two more. The standing Bazel test points to a different integration file containing 42 test declarations. These are source counts. Copying the historical thresholds can hide omitted work.

- **Evidence** `.constitution/tasks/epics/EPIC-CL-bazel-project-discovery.yaml:35-38`, `.constitution/tasks/epics/EPIC-CL-bazel-project-discovery.yaml:57-59`, `.constitution/tasks/epics/EPIC-CQ-nx-final-cutover.yaml:101-105`, `.constitution/tech-spec/adrs/ADR-0071-bazel-is-the-single-task-graph-and-replaces-nx.md:30`, `typescript/providers/conformance-adapter/project.json:2-8`, `typescript/providers/conformance-adapter/project.json:42-54`, `tools/scripts/verify.ts:153-155`, `.constitution/tasks/epics/EPIC-CK-bazel-ts-packages.yaml:15`, `.constitution/tasks/epics/EPIC-CE-bazel-rust.yaml:32-35`, `rust/kernel/BUILD.bazel:20-32`, `rust/kernel/src/memory.rs:42`, `rust/kernel/src/memory.rs:2801-2806`, `rust/kernel/src/memory.rs:3787-3788`, `rust/kernel/src/memory/journal.rs:145-174`, `.github/workflows/ci.yml:190-209`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Only the acceptance baseline changes.
- **Fix sketch** Derive expected names, tags and target mappings from the same revision at the handoff. Use the count as an output and require all retired shims to disappear.
- **Decisive check** Compare both manifest sets in both directions, then add, remove and retag one project at a time. The comparison must identify each mismatch by name. Compare Cargo and Bazel unit test identities at one revision, including both journal rollback tests. Keep the integration test list separate.
- **Ownership and disposition** Amend existing KRT-CL001 and KRT-CQ002 using CL002’s same-commit criterion. CK already names the adapter. Preserve ADR-0071’s graph decision. Apply the same rule to CE001 and CO003.

<a id="d-09"></a>

### [D-09] The packed probe leaves installed declarations unchecked

The packed consumer is genuine four-profile evidence. Its Node invocation runs the fixture without an installed typecheck. Workspace checking maps both public imports to source. The recorded `ef2245c` tree equals rebased `a88e2ba`. Later `c8e2e99` tightened certificate identity. Registry metadata and static archive checks confirm the [0.5.0 testkit](https://registry.npmjs.org/@tuvren%2fbackend-testkit/0.5.0) was built from `32fe18d` and contains its declared type files. A consumer compile remains unproved. The declaration root explains the nested output paths for the package root and Node entry. Nesting alone gives no reason to change the public layout.

- **Evidence** `.constitution/tasks/completed/EPIC-DN-publish-backend-testkit.yaml:267-274`, `.constitution/evidence/KRT-DN006/manifest.yaml:3-11`, `.constitution/evidence/KRT-DN006/probe.log:1-15`, `tools/scripts/backend-testkit-consumer-smoke.ts:132-176`, `typescript/kernel/testkit/tsconfig.typecheck.json:8-33`, `tools/scripts/publish-registry.ts:875-925`, `.constitution/tasks/completed/EPIC-DN-publish-backend-testkit.yaml:323`, `typescript/kernel/testkit/package.json:11-28`, `typescript/kernel/testkit/tsconfig.dts.json:3-17`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Keep it in the existing packed/release proof flow instead of imposing registry access on the fast lane.
- **Fix sketch** Add an isolated consumer compile using both the package root and `/node` against the exact release tarballs, then retain the existing runtime probe and its artifact identity.
- **Decisive check** Ensure the isolated project resolves installed declarations without workspace aliases. A broken declaration-only reference must fail even when runtime imports still work. Retain the four-profile positive and invalid-control observations.
- **Ownership and disposition** Reuse `EPIC-DN#follow-up:b047d6c7b5de` at `.constitution/tasks/critical-path.md:253`. Link release-matched consumer and provenance checks before recording formal delivery. Preserve the DN006 historical pass and the owner’s release authority.

<a id="i-03"></a>

### [I-03] The backend guide needs to distinguish opt-outs from certification

The runtime supports lawful non-support for thread enumeration and reclamation. Optional SPI profiles are separate, but every backend is expected to claim `kernel.memory`, which requires both. A backend can implement the basic protocol’s opt-out and still be ineligible for the full certificate. The guide explains profile applicability but omits this dependency between optional operations and the foundational profile.

- **Evidence** `.constitution/prd/capabilities.yaml:32-42`, `typescript/kernel/runtime/src/lib/runtime-kernel.ts:407-422`, `typescript/kernel/runtime/src/lib/runtime-kernel.ts:615-626`, `spec/conformance/kernel/profiles.json:4-17`, `spec/conformance/kernel/profiles.json:563-587`, `typescript/kernel/testkit/src/lib/kernel-binding-substrate.ts:250-274`, `typescript/kernel/testkit/src/lib/backend-certification.ts:142-169`, `typescript/kernel/testkit/src/lib/backend-certification-inventory.ts:107-136`, `.constitution/tech-spec/adrs/ADR-0084-implementation-matched-negative-controls.md:27-28`, `docs/guides/add-a-kernel-backend.md:29-44`, `typescript/kernel/testkit/src/lib/backend-certification.ts:286-319`, `typescript/kernel/testkit/src/lib/backend-certification.ts:349-357`, `typescript/kernel/testkit/src/lib/backend-certification.ts:441-466`, `typescript/kernel/testkit/src/lib/backend-certification.ts:504-518`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Clarification only. Any new profile would require an independent authority decision.
- **Fix sketch** Document protocol participation and full profile eligibility separately and surface the exact missing capability in the onboarding feature map. Keep profile requirements strict unless the owner changes them.
- **Decisive check** Run `inventory()` and `certify()` for a declared opt-out, a capable backend and one that advertises a capability but fails the operation. Inventory should reflect declarations. Execution must distinguish the latter two and withhold the inappropriate certificate.
- **Ownership and disposition** CAP-039, BND-17, ADR-0034, ADR-0051 and ADR-0084 decision 12. Preserve the every-backend requirement. Proposed OD-32 concerns reopened fields and does not decide this distinction.

<a id="c-01"></a>

### [C-01] Each ordered append copies the accumulated path again

On the incorporation path without a supplied `treeHash`, for a path starting with n hashes and receiving m results, the spreads copy `mn + m(m−1)/2` existing entries before persistence. Chunk reuse occurs later and cannot recover these allocations. This is a count of prefix copies, with no assumed wall-clock saving.

- **Evidence** `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:789-806`, `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:894-909`, `typescript/kernel/runtime/src/lib/runtime-kernel-storage.ts:322-339`, `typescript/kernel/runtime/test/runtime-kernel-lineage.apply-staged-results.test.ts:96-144`
- **Impact MED · Effort S · Change risk LOW · Confidence HIGH** Guard aliasing and order with the current manifest tests.
- **Fix sketch** Own one mutable copy per touched ordered path for the duration of the batch and append in encounter order. Keep untouched paths and input snapshots immutable.
- **Decisive check** Use interleaved paths across a chunk boundary, compare exact manifest order and prior snapshots, then count copied elements as the batch doubles.
- **Ownership and disposition** Kernel checkpoint assembly, upstream of KRT-BK008’s storage optimization. The existing chunk reuse stays in place.

<a id="a-22"></a>

### [A-22] Provider invocation events can lose the declared capability ID

The provider declaration allows an explicit capability ID and falls back to its model-facing name. Admission reads that ID. The result record carries the name and the event builder uses that name as the ID. A host using an alias can observe a different identity from the one admitted, even though the execution class and owner checks pass.

- **Evidence** `spec/providers/typespec/main.tsp:166-189`, `typescript/core/src/lib/runtime-data-contract-shapes.ts:197-219`, `typescript/core/src/lib/runtime-data-contract-shapes.ts:341-349`, `typescript/runners/react/src/lib/react-runner-prompt.ts:298-315`, `typescript/runners/react/src/lib/react-runner.ts:282-303`, `typescript/runtime/src/lib/runtime-core-iteration.ts:386-415`, `spec/conformance/providers/plans/provider-mediated-execution-class.json:9-33`, `typescript/runtime/src/lib/runtime-core-telemetry.ts:498-515`, `spec/telemetry/semconv/tuvren-runtime.yaml:94-104`, `spec/providers/typespec/main.tsp:291-298`, `spec/providers/typespec/main.tsp:327-335`, `typescript/core/src/lib/runtime-provider-contract-guards.ts:77-84`, `typescript/core/src/lib/runtime-provider-contract-guards.ts:96-104`, `typescript/core/src/lib/runtime-provider-contract-guards.ts:120-132`, `typescript/core/src/lib/runtime-provider-contract-guards.ts:228`
- **Impact MED · Effort S · Change risk MED · Confidence HIGH** The small estimate keeps the existing record shape. A new top-level field would require coordinated TypeSpec and exact-key guard changes.
- **Fix sketch** Correlate each result with the admitted declaration inside ReAct. Set the authoritative ID after copying provider metadata and project only that resolved field into both canonical events. Retain the declared name as fallback when no ID was supplied.
- **Decisive check** Declare two surface names for one capability. Require the admitted ID on both canonical tool events after generate and stream. Preserve execution class and owner in telemetry. Include the legacy name-only case. Supply conflicting provider metadata and require the admitted ID to win.
- **Ownership and disposition** CAP-056 and BND-12, AW006 and AY attribution. Retain the name-only compatibility of ADR-0047 and the mediated provider ownership in the plan.

<a id="a-14"></a>

### [A-14] A thrown socket send can defeat session reattachment

An acknowledgement send is guarded. A synchronous throw on a later live frame reaches the session pump’s fatal handler and ends the session. During replay it can instead leave the sink attached before heartbeat startup, until another close path intervenes. The pump explicitly assumes the transport isolates socket failures.

- **Evidence** `typescript/streaming/ws/src/lib/ws-session-transport.ts:169-180`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:295-314`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:437-456`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:485-505`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:569-613`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:734-753`, `typescript/host/remote-session/src/lib/remote-client-session.ts:483-501`, `typescript/host/remote-session/src/lib/remote-client-session.ts:630-659`, `spec/streaming/ws/bindings/typescript.md:47-48`, `typescript/streaming/ws/test/ws-session-transport.test.ts:107-142`
- **Impact MED · Effort S · Change risk MED · Confidence HIGH** Detaching the wrong connection can disturb a valid session.
- **Fix sketch** Catch outgoing socket failures in the carriage, clear timers and detach once using its existing close path. Keep the intentional fatal handling for a broken session binding.
- **Decisive check** Use the existing throwing sink at acknowledgement, first live send and first replay send with a positive disconnect grace window. Reattach, verify the suffix and pending invocation delivery, and check timer cleanup.
- **Ownership and disposition** Private BND-01 carriage under ADR-0062, ADR-0063 and ADR-0068. Hosts still own notification of socket events outside transport calls.

<a id="a-15"></a>

### [A-15] Binary file events change shape on WebSocket delivery

The runtime creates a `Uint8Array` for binary `file.done` events. Direct envelope stringification projects it as a numeric-keyed object. Both live and replay use that path and the client forwards the payload. The portable byte array and the documented JSON marker both exclude that representation.

- **Evidence** `typescript/runtime/src/lib/runtime-core-events.ts:198-207`, `spec/streaming/typespec/main.tsp:131-137`, `spec/streaming/resume/typespec/main.tsp:83-89`, `.constitution/tech-spec/adrs/ADR-0062-stream-ws-transport.md:18`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:449-455`, `typescript/streaming/ws/src/lib/ws-session-transport.ts:485-505`, `typescript/host/session-client/src/lib/session-client.ts:598-607`, `typescript/streaming/core/src/lib/stream-core.ts:347-361`, `typescript/streaming/sse/src/lib/stream-sse.ts:120-135`
- **Impact MED · Effort S · Change risk MED · Confidence HIGH** Existing clients may consume the current object shape. Specify compatibility before changing it.
- **Fix sketch** Specify the event projection at the wire boundary, then reuse the canonical event codec on the event field. Leave other session payloads and the outer frame untouched.
- **Decisive check** Send bytes `[0, 255]` and an ordinary string through live WS, replay and SSE. Decode with the documented representation and compare content, type and cursor.
- **Ownership and disposition** Private BND-01 carriage and BND-19 projection, ADR-0062 decision 3. Keep ADR-0068’s publication boundary.

**Ranks 56–79 · Verification depth and remaining product scope** · [Back to the ranking](#findings-table)

<a id="d-04"></a>

### [D-04] A WebSocket reconnect check accepts a truncated replay

The first socket has at least two frames. The second socket’s output controls both the actual length and the length of the expected sequence. A resumed acknowledgement followed by close and no frames gives two equal empty arrays. A contiguous prefix can also pass. A package test already compares the full tail, and another session scenario checks nonempty replay.

- **Evidence** `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:721-745`, `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:761-790`, `spec/conformance/streaming/plans/event-stream-ws.json:280-297`, `reports/compatibility/evidence/certification-harness.framework-typescript-certification.json:1936-1957`, `typescript/streaming/ws/test/ws-session-transport.test.ts:309-357`, `spec/conformance/engine/plans/host-session.json:310-340`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** The invariant already exists locally. Keep concurrent live events distinguishable from the replay window.
- **Fix sketch** Make both sockets’ frames observations. Derive the required suffix in the plan or shared runner from the first capture while holding live production steady. Reuse the local test’s identity, length and cursor checks.
- **Decisive check** Drop the last frame, drop all frames, duplicate one and reorder two. Each variation must fail for the right reason, with a correct suffix passing.
- **Ownership and disposition** BND-27 and BND-28. Respect report-only framework migration at `.constitution/tasks/changelog.yaml:387-389`. This finding concerns the strength of shared proof and is independent of A-11.

<a id="d-05"></a>

### [D-05] Frame fixture agreement is counted as an implementation result

The adapter compares fixture expectations with generated validators and returns `allMatch` and a count. A green row can be produced without routing any of the 16 frames through a session binding. This is useful schema evidence. Separate routing checks retain their value.

- **Evidence** `typescript/conformance-adapter/src/framework-adapter-session.ts:538-576`, `typescript/conformance-adapter/src/framework-adapter-session.ts:673-739`, `spec/conformance/engine/plans/host-session.json:150-165`, `spec/host/session/authority-packet.json:57-69`, `reports/compatibility/evidence/certification-harness.framework-typescript-certification.json:4392-4421`, `.constitution/research/2026-10-22-observation-only-certification-designs.md:39-44`, `tools/conformance/harness/core/certification-assessment.ts:204-230`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** Preserve current scenario identities or explicitly record their replacement so the coverage total remains interpretable.
- **Fix sketch** Retain schema consistency under the authority fixture gate. Use the public binding to observe actual routed effects and typed rejections, leaving all grading and expected values with the runner.
- **Decisive check** Keep the schemas valid while suppressing one routed action in a test double. The schema lane should remain green and the behavioral observation should fail.
- **Ownership and disposition** Existing framework migration under ADR-0075 and `.constitution/tasks/changelog.yaml:389`. The kernel-only DJ retirement does not own this operation. Avoid new instances while the migration is deferred.

<a id="d-18"></a>

### [D-18] Recorded framework passes leave assertion sensitivity unmeasured

All 585 distinct non-kernel checks in 29 plans have recorded results. The configured profile controls apply to the kernel. A passing framework observation alone cannot tell us whether the intended assertion would reject a plausible wrong answer. D-04 and D-05 give two concrete reasons to ask. Existing local rejection tests still count for their own scope.

- **Evidence** `tools/conformance/meta-conformance/negative-control-config.ts:15-61`, `tools/conformance/meta-conformance/negative-control-config.ts:62-185`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1897-1928`, `typescript/conformance-adapter/src/framework-adapter-trust-boundary.ts:100-178`, `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:771-790`, `.constitution/tasks/changelog.yaml:387-389`, `reports/compatibility/evidence/certification-harness.framework-typescript-certification.json:8843-8849`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** A narrow pilot can run alongside existing tests. Adding an entire certification requirement would need a separate rollout decision.
- **Fix sketch** Start with the approval plan. Preserve the paused phase and request. In one isolated fixture vary the observed execution list and expect `trust-boundary.approval-non-bypassable.4.resultField` to fail. In a second vary the derived execution flag and require `.3.resultField`. Use a separate implementation-backed control for the whole observation path.
- **Decisive check** Show the unchanged run passes, the intended behavior is actually exercised, the designated assertion fails and an unchanged repeat passes. Distinguish a broken adapter from a detected wrong outcome. Then repeat on the replay suffix and session binding. D-14 remains a separate host probe.
- **Ownership and disposition** Framework and conformance maintainers under BND-25 and BND-28. Reuse the kernel’s evidence discipline under ADR-0084. The owner deferred framework certification. This recommendation creates no new certificate claim or release condition.

<a id="d-07"></a>

### [D-07] Individual results omit packet identity and plan version

Every one of 1,624 compact rows has adapter and plan IDs. None has `details.packetId` or `details.planVersion`. The current checkout resolves all 1,624 pairs, but suite-level substitutes would differ from the plan’s packet in 735 rows and version in 489. Suite and plan labels legitimately have different meanings. A detached historical row cannot identify the exact plan from these labels alone.

- **Evidence** `.constitution/architecture/boundaries.yaml:873-876`, `.constitution/architecture/flows/flow-authority-packet-driven-conformance.md:33`, `tools/conformance/harness/core/step-execution.ts:1826-1833`, `tools/conformance/harness/core/step-execution.ts:1868-1879`, `tools/conformance/harness/core/step-execution.ts:1983-1991`, `tools/conformance/harness/core/step-execution.ts:3145-3153`, `tools/conformance/harness/core/evidence.ts:782-805`, `reports/compatibility/evidence/certification-harness.kernel-go-certification.json:260`, `spec/conformance/kernel/plans/kernel-protocol-extended.json:1118-1120`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:242`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** Version the compact schema and update projections together to avoid needless evidence churn.
- **Fix sketch** Carry the handshake’s packet and version into the shared result constructor or a versioned dictionary keyed by plan ID. Preserve existing certificate digests and reject conflicting attributions.
- **Decisive check** Validate every compact row against a matching authority revision, then alter only the declared plan version or packet. Include a transitional Go row with a canonical suite and legacy plan.
- **Ownership and disposition** Extend `EPIC-DQ#follow-up:8f104a1aebde` at `.constitution/tasks/critical-path.md:273` to the BND-29 to BND-25 handoff. The first-party certificate digest still provides aggregate provenance.

<a id="d-10"></a>

### [D-10] Two registration passes prove only that a decoder rejects duplicates

The legacy adapters submit the duplicate path to record validators. The public registration methods accept constructible typed schemas and the stores check ID uniqueness only. A parser rejection can therefore receive raw credit for a registration invariant the native API does not enforce.

- **Evidence** `go/kernel-conformance-adapter/operations_runtime.go:383-399`, `dart/kernel-conformance-adapter/lib/src/operations_runtime.dart:352-373`, `go/kernel/kernel_runtime.go:83-87`, `go/kernel/memory_backend.go:184-193`, `dart/kernel/lib/src/kernel_runtime.dart:131-138`, `dart/kernel/lib/src/memory_backend.dart:132-137`, `spec/conformance/kernel/plans/kernel-protocol-extended-syscall.json:3074-3133`, `reports/compatibility/evidence/certification-harness.kernel-go-certification.json:333-350`, `reports/compatibility/evidence/certification-harness.kernel-dart-certification.json:333-350`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** Align invalid-input handling with the existing syscall plan.
- **Fix sketch** Check the invariant inside native registration and drive that operation through the canonical binding. Keep parser tests separately.
- **Decisive check** Register a typed structure with a repeated path. Require the native error and absent stored schema. Then register a corrected schema under the same ID. A decoder-only failure must not receive registration credit.
- **Ownership and disposition** Reuse KRT-DG001 and KRT-DI001, then DG004, DI004 and DJ001 for composite retirement. Raw legacy rows are explicitly transitional.

<a id="d-16"></a>

### [D-16] The host import guard checks names without resolving all engine references

The host rule excludes three engine packages and their subpaths. The scanner handles ordinary declarations, dynamic calls and import assignments. A type query such as `import("@tuvren/runtime").RuntimeCoreOptions` has a different syntax node. A relative path to the same package also lacks the forbidden prefix. The host configuration includes runtime source. The full import inventory found no current product-source crossing of this kind. This is a gap in prevention.

- **Evidence** `tools/scripts/host-boundary-gate.ts:86-103`, `tools/scripts/host-boundary-gate.ts:142-178`, `tools/scripts/host-boundary-gate.ts:207-225`, `typescript/host/repl/tsconfig.typecheck.json:6-8`, `typescript/host/repl/tsconfig.typecheck.json:27-29`, `tsconfig.base.json:64`, `typescript/runtime/src/index.ts:61-65`, `typescript/sdk/src/advanced.ts:30-40`, `.constitution/tasks/completed/EPIC-BJ-publishing-infrastructure.yaml:241-249`, `.constitution/tasks/epics/EPIC-CL-bazel-project-discovery.yaml:35-59`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** Correct comparison needs stable project identities. A broad spelling rule would reject ordinary local files and shared verifier imports.
- **Fix sketch** Include import type nodes and resolve literal specifiers to their owning projects. Apply the existing host rule first and name the approved SDK route in the diagnostic. Define any wider dependency table by role with the port owners.
- **Decisive check** Use a type query and a relative type import resolving to the same engine entry. Both should fail. A local declaration, a comment, demo text, approved SDK references and the allowed gRPC client should pass. Test the same project identities at cutover.
- **Ownership and disposition** Extend BJ003 under ADR-0059. E-03 covers the separate public examples. CL001 and CL002 supply discovery, CK owns build inputs and ADR-0082 preserves verifier sharing. A general dependency policy remains a proposal.

<a id="i-05"></a>

### [I-05] The proving host exposes one of its five declared durable reads

BND-21 assigns the proving host the SDK’s full host-facing surface. The transcript admits five durable operation names. The shell, recording and replay path demonstrate branch messages. `.thread show` uses cached state, and reload fetches a known thread. Neither enumerates threads, lists branches, snapshots a historical node or walks history. Those SDK methods have separate adapter coverage.

- **Evidence** `.constitution/architecture/flows/flow-reference-host-proves-sdk.md:3`, `.constitution/architecture/flows/flow-reference-host-proves-sdk.md:26-29`, `.constitution/tech-spec/contracts/README.md:1012`, `typescript/host/repl/src/lib/repl-transcript.ts:76-114`, `typescript/host/repl/src/lib/repl-shell.ts:591-663`, `typescript/host/repl/src/lib/repl-scenarios.ts:596-624`, `typescript/host/repl/src/lib/repl-headless-mode.ts:108-142`, `typescript/host/repl/src/lib/repl-replay.ts:478-500`, `typescript/conformance-adapter/src/framework-adapter-runtime-scenarios.ts:152-265`, `typescript/conformance-adapter/src/framework-adapter-runtime-scenarios.ts:718-742`, `.constitution/architecture/boundaries.yaml:447-452`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** The change can stay in the reference host and existing transcript vocabulary.
- **Fix sketch** Expose the missing public reads through the existing interactive and stdin command path, or explicitly narrow the proof claim. Drive each command from one shared operator-facing feature map.
- **Decisive check** Create two threads and a fork, inspect the earlier node, reopen and compare enumeration, selected branch and history through recorded output. Cover end-of-page handling after A-02, A-03 and I-01.
- **Ownership and disposition** BND-21 and ADR-0041. The request is to close the existing reference-host proof gap. Keep the stdin-only choice and the separate SDK tests.

<a id="g-09"></a>

### [G-09] Verification replays all successful output before the final summary

Each step prints its log path at launch, so an operator can tail the file immediately. Normal output replays each serial log at completion. Parallel replay waits for the phase and follows plan order. An earlier passing step can bury a failure before the summary. A hang-up or repeated signal can abandon replay. There is no compact invocation. No token or wall-time saving is assumed.

- **Evidence** `tools/scripts/verify.ts:848-855`, `tools/scripts/verify.ts:892-895`, `tools/scripts/verify.ts:964-977`, `tools/scripts/verify.ts:1115-1125`, `tools/scripts/verify.ts:1158-1160`, `tools/scripts/lib/verification-logs.ts:184-216`, `tools/scripts/verification-lifecycle.test.ts:52-114`, `tools/scripts/verification-lifecycle.test.ts:162-184`, `tools/scripts/verification-lifecycle.test.ts:275-313`, `.github/workflows/ci.yml:167-177`, `tools/scripts/verify.ts:998-1021`, `tools/scripts/verify.ts:1138-1154`
- **Impact MED · Effort M · Change risk LOW · Confidence HIGH** A compact mode can conceal the original diagnostic or change cancellation behavior if it alters execution instead of presentation.
- **Fix sketch** Offer opt-in compact output with step status, durations, the failing diagnostic and retained log locations. Preserve the default human-readable view, phase ordering and process ownership. Clean a successful run as today. On failure or interruption, retain the complete run, including successful siblings.
- **Decisive check** Use a long passing step, a failing sibling and cancellation, in both serial and parallel modes. Compare exit and signal status, ordering, cleanup and complete retained logs. Measure delivered bytes and time to the first useful diagnostic. Ensure compact output omits bulk passing text and points only to available logs.
- **Ownership and disposition** Verification maintainers with CO003 for later parity. Keep this distinct from G-02’s fixture inheritance and C-05’s duplicate computation. No change to release requirements follows.

<a id="a-32"></a>

### [A-32] Server call accounting depends on approval and handoff order

The turn’s initiating agent owns the server budget. The documented approval rule charges the pre-pause segment once. The call path charges before a tool-declared pause, while a policy-requested pause returns earlier and approved work goes through a separate resolution path. The resume environment omits the limiter. The first ordinary tool batch whose active configuration declares a limit creates it. Earlier unconfigured batches leave it unset. A tool-free handoff can change which agent supplies the budget. The current shared case exercises an ordinary tool.

- **Evidence** `typescript/core/src/lib/runtime-contract-shapes.ts:645-691`, `typescript/runtime/src/lib/tool-execution-resolution.ts:134-189`, `typescript/runtime/src/lib/tool-execution-resolution.ts:210-222`, `typescript/runtime/src/lib/tool-execution-resolution.ts:304-358`, `typescript/runtime/src/lib/tool-execution-resolution.ts:407-423`, `typescript/runtime/src/lib/tool-execution.ts:432-454`, `typescript/runtime/src/lib/runtime-core-runner-support.ts:125-137`, `typescript/runtime/src/lib/runtime-core-runner.ts:384-394`, `typescript/runtime/src/lib/runtime-core-runner.ts:441-448`, `typescript/runtime/src/lib/runtime-core-transition-support.ts:195-199`, `typescript/runtime/test/capability-policy-engine.test.ts:832-913`, `typescript/runtime/test/server-execution-class.ax003-rate-limit.test.ts:151-175`, `typescript/runtime/test/runtime-core.handoff-runner.test.ts:250-305`, `spec/conformance/tools/plans/tuvren-server-execution-class.json:177-205`, `typescript/conformance-adapter/src/framework-adapter-tuvren-server-execution-class.ts:301-320`, `typescript/runtime/src/lib/runtime-core-tool-resume.ts:221-281`, `typescript/runtime/src/lib/runtime-core-startup.ts:176-216`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Moving the charge can double-count approvals and retries, or charge the wrong execution class. Keep the documented new segment on resume distinct from the carried turn deadline.
- **Fix sketch** Capture the initiating configuration when the turn starts. Give admission one owner for charging each eligible logical invocation, including both approval paths. Preserve ordinary denials and keep client endpoint calls separate.
- **Decisive check** Use an inert counting tool. Compare the two approval mechanisms with zero and one available slot. Check the typed result, audit lifecycle, actual count and retry behavior. Repeat a handoff before and after initial use with different agent settings. The same initiating budget must govern both.
- **Ownership and disposition** BND-03, BND-08 and BND-14 under AX003. Extend existing tool lifecycle observations in the shared plan after settling any underspecified combinations with the owner. The framework migration remains deferred.

<a id="a-19"></a>

### [A-19] MCP invalid output can be reported as a transport error

The SDK validates structured replies before returning them. On its last listed page, malformed successful output can throw and be wrapped as `mcp_transport_failure` before the local `mcp_tool_output_invalid` path. Earlier pages may still reach local validation because version 1.32.2 replaces its validator cache per page. The conformance case injects a client below this behavior.

- **Evidence** `bun.lock:638`, `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:165-167`, `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:205-219`, `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:236-248`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js:108`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js:479-509`, `typescript/tools/mcp-client/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js:528-558`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:485-534`, `spec/conformance/tools/plans/providers-mcp-client.json:80-110`, `typescript/providers/conformance-adapter/src/host.ts:1414-1483`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Preserve SDK protocol failures and real tool error responses as distinct outcomes.
- **Fix sketch** Establish a single output-validation and error-translation boundary, including the SDK’s own validator when settling OD-23. Distinguish actual transport failure from invalid output. See the [MCP v1 client implementation](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/src/client/index.ts).
- **Decisive check** Run a protocol fixture through public `createMcpToolSource` over both transports. Place the same malformed reply on the first and last pages in turn. Require stable codes for missing and malformed structured content, a valid result and a genuine transport failure.
- **Ownership and disposition** ADR-0039 and BND-11. Amend deferred KRT-DM005 at `.constitution/tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml:272-306`. Removing the local Ajv import alone would leave the SDK’s default provider.

<a id="e-03"></a>

### [E-03] The proving host and client setup examples teach unsupported imports

The host gate deliberately covers three engine package names in host source. The REPL directly consumes the published-internal telemetry vocabulary. Separately, the client guide and public TSDoc direct hosts to obtain a dynamic endpoint factory from the internal runtime. Neither SDK entry exposes it. Replacing just the import string would break the example.

- **Evidence** `tools/scripts/host-boundary-gate.ts:51-55`, `tools/scripts/host-boundary-gate.ts:94-98`, `tools/scripts/host-boundary-gate.ts:267-277`, `tools/scripts/publish-registry.ts:142-152`, `typescript/host/repl/src/lib/repl-scenarios-support.ts:31-34`, `typescript/host/repl/src/lib/repl-scenarios-support.ts:506-517`, `typescript/host/repl/src/lib/repl-types.ts:31`, `spec/host/client-endpoint-integration.md:79`, `spec/host/client-endpoint-integration.md:222`, `typescript/core/src/lib/capability-shapes.ts:425-430`, `typescript/runtime/src/index.ts:39`, `typescript/sdk/src/advanced.ts:30-40`, `.constitution/tasks/completed/EPIC-BJ-publishing-infrastructure.yaml:269`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** A new stable export affects the SDK promise. An overly broad ban would break deliberate private wiring.
- **Fix sketch** Choose an explicit supported endpoint lifecycle route and expose the minimal telemetry vocabulary needed by a downstream host, or delimit a proving-only exception. Compile supported examples as external consumers before widening the existing guard. Make the error name the valid import.
- **Decisive check** Exercise a host that attaches, detaches and observes endpoint availability plus telemetry using only supported public imports. Add negative examples for the unsupported specifiers. Keep sanctioned private session tests separate.
- **Ownership and disposition** Reuse `EPIC-BL#follow-up:398d420f07c7` and `EPIC-BL#follow-up:d8595dd1287a` at `.constitution/tasks/critical-path.md:135-137`. BJ003 explicitly deferred examples. Preserve ADR-0059 and ADR-0068.

<a id="d-12"></a>

### [D-12] Ordinary syscall steps do not get the same input checks as starts

The compiler and runner use the general input validator for starts and the control validator for controls. Ordinary calls can reach a positional binding that consumes only named parameters. A misspelled optional field next to a valid required field can disappear while the test still exercises defaults. I checked all 1,970 actionless canonical syscall argument objects with closed top-level shapes. Their top-level keys match today. The older Go and Dart step projections illustrate how a missing boolean can become false and metadata can disappear. Those legacy projections are outside the canonical count.

- **Evidence** `tools/conformance/harness/core/certification-rules.ts:1360-1381`, `tools/conformance/harness/core/step-execution.ts:990-1001`, `tools/conformance/harness/core/step-execution.ts:1058-1065`, `tools/conformance/harness/core/control-input.ts:72-100`, `typescript/kernel/testkit/src/lib/kernel-conformance-binding.ts:269-302`, `spec/conformance/kernel/operations.json:41-56`, `.constitution/tasks/completed/EPIC-DB-kernel-catalog-and-protocol-plans.yaml:253`, `typescript/kernel/testkit/src/lib/kernel-binding-syscall-operations.ts:144`, `go/kernel-conformance-adapter/operations_runtime.go:123-139`, `dart/kernel-conformance-adapter/lib/src/operations_runtime.dart:99-120`, `spec/kernel/cddl/kernel-records.cddl:48-53`, `go/kernel/validate.go:349-387`, `dart/kernel/lib/src/validate.dart:304-345`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Validating domain semantics too early could replace the very native rejection the plan intends to observe.
- **Fix sketch** Share structural envelope validation between plain and started calls, keeping intentionally invalid domain inputs available to native negative cases. Report the plan, step, operation and unrecognized parameter.
- **Decisive check** Misspell `mediaType` beside a valid `blob` on a normal `kernel.store.put` step. Compare with a started operation and a legitimate negative-domain fixture. Only the malformed plan should fail before dispatch. For replacement bindings, distinguish false, missing and mistyped fields, then round-trip absent and explicit-null metadata. Keep native validators authoritative for native errors.
- **Ownership and disposition** Reuse `EPIC-DB#follow-up:e4b099d53879` at `.constitution/tasks/critical-path.md:196`. Preserve observation-only grading and separate adapter failures from native errors. Keep the old handlers unchanged until their coordinated DG004 and DI004 removals.

<a id="a-30"></a>

### [A-30] The Python kernel can store a step missing a required field

For an otherwise valid new run, a Python caller can spell `sideEffects` as `sideEffect` while supplying the ID and `deterministic`. The `list[dict[str, Any]]` parameter admits the call. The method checks duplicate IDs, copies the dictionaries and stores them. The backend faithfully copies the malformed record, and `begin_step` returns that step. The record definition and both catalogue shapes require the plural boolean. No live canonical Python certification is claimed.

- **Evidence** `python/kernel/src/tuvren_kernel/runtime.py:638-675`, `python/kernel/src/tuvren_kernel/runtime.py:692-716`, `python/kernel/src/tuvren_kernel/runtime.py:942-964`, `python/kernel/src/tuvren_kernel/backend.py:375-379`, `spec/kernel/cddl/kernel-records.cddl:48-53`, `spec/conformance/kernel/operations.json:1433-1453`, `spec/conformance/kernel/operations.json:1573-1596`, `python/kernel/src/tuvren_kernel/runtime.py:35-47`, `.constitution/tasks/epics/EPIC-DH-python-kernel-certification.yaml:34-40`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** An input check can break permissive callers. Explicit false must survive, as must the permitted metadata variants.
- **Fix sketch** Use a precise step type at native entry and check dynamic records before persistence. Pilot static analysis on the public method and its direct callers. Keep the deliberate always-checkpoint behavior of this milestone separate.
- **Decisive check** Compare explicit false, absent, misspelled and wrong-type fields on separate branches. Require the typed caller fixture to reject the typo. For dynamic input, check that rejection leaves no stored run or active lease. A valid step should survive a read with its metadata intact.
- **Ownership and disposition** Route the native record mismatch to DH001 implementation triage under ADR-0075. The Python checker is an additional proposal for the port owner. CG002 owns build and Ruff parity. Keep the legacy adapter unchanged until DH004.

<a id="d-13"></a>

### [D-13] The post-commit memory recovery claim has only an activation control

Three memory claims have only the never-fired instrumentation control. Two concern activation itself and are appropriately covered by a missing receipt. The third, `kernel.syscall.crash-recovery.after_commit_before_ack`, has positive recovery assertions but no behavioral control that activates correctly and then returns stale progress. The separate process-crash detector belongs to a different profile.

- **Evidence** `spec/conformance/kernel/negative-controls.json:431-482`, `spec/conformance/kernel/negative-controls.json:960-974`, `.constitution/evidence/KRT-DE006/claim-coverage.json:25-42`, `spec/conformance/kernel/plans/kernel-restart-recovery-syscall.json:1352-1416`, `tools/conformance/harness/core/claim-coverage.ts:22-41`, `tools/conformance/harness/core/claim-coverage.ts:162-208`, `spec/conformance/kernel/plans/kernel-close-reopen-syscall.json:14-22`, `tools/conformance/harness/test/durable-crash.test.ts:371-379`, `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:1705-1727`, `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:1996-2018`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Coordinate new profile controls with DS and the existing implementation-matching rule. No false current kill was established.
- **Fix sketch** Add a behavioral control that activates correctly and returns stale post-commit progress. Keep the receipt checks. For the 11 grouped checks, consider verifying which particular assertion distinguishes each property before expanding coverage claims.
- **Decisive check** Change only the recovered step, then only the consumed results. Require the intended observation to fail while the fault receipt passes. For grouped reopen assertions, retain the independent pending-state and count checks already in the crash suite.
- **Ownership and disposition** Amend `EPIC-DE#follow-up:4b4401b00671` at `.constitution/tasks/critical-path.md:215`. Preserve ADR-0079’s permitted instrumentation kill. The broader overlap concern at `:204` is historical context. No current miscredited kill was established.

<a id="d-11"></a>

### [D-11] Legacy recovery probes repair progress before they observe it

The existing post-commit injection can interrupt between a head write and run bookkeeping. Each transitional adapter reconciles before observing recovery. Python explicitly demonstrates the pending marker and missing node on the run. The canonical case directly calls recovery. The old fault location may itself be too early to represent the new point.

- **Evidence** `python/kernel/src/tuvren_kernel/fault_injection.py:226-228`, `python/kernel/src/tuvren_kernel/runtime.py:1035-1044`, `python/kernel/tests/test_run_liveness.py:515-534`, `go/kernel/kernel_runtime.go:888-915`, `go/kernel-conformance-adapter/operations_liveness.go:389-405`, `dart/kernel/lib/src/kernel_runtime.dart:936-971`, `dart/kernel-conformance-adapter/lib/src/operations_liveness.dart:400-420`, `spec/conformance/kernel/plans/kernel-restart-recovery-syscall.json:1222-1237`, `spec/conformance/kernel/plans/kernel-restart-recovery-syscall.json:1327-1356`, `python/kernel/src/tuvren_kernel/backend.py:154-156`, `python/kernel-conformance-adapter/src/tuvren_kernel_adapter/operations_liveness.py:305-335`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Changing the fault location can accidentally stop exercising the intended failure mode.
- **Fix sketch** Establish the real commit boundary in each port. Put required reconciliation in the implementation’s supported lifecycle and keep the adapter observational.
- **Decisive check** After a confirmed fault receipt, call the public recovery operation without adapter intervention. Compare the committed head, last completed step, consumed work and empty staging. Separately verify the legacy reconciliation behavior. At the Python boundary, distinguish an absent run from an existing run with no pending checkpoint. The backend permits both and the old probe assumes a run exists.
- **Ownership and disposition** KRT-DG002, KRT-DH002 and KRT-DI002 already prohibit inserting reconciliation in the new binding. Respect ADR-0076 and OD-21. No claim of permanent data loss or a failed current certificate.

<a id="a-25"></a>

### [A-25] A failed refresh can leave evidence and matrix from different runs

The directory swap protects its rename and then deletes the previous backup. Certificate collection, matrix validation, writing and formatting happen afterward. A failed control command at that point can leave new evidence beside an old matrix. A late formatting error can leave partially prepared output.

- **Evidence** `tools/scripts/compatibility-report.ts:2731-2752`, `tools/scripts/compatibility-report.ts:2822-2857`, `tools/conformance/certification/compatibility-certificates.ts:191-219`, `reports/compatibility/project.json:102-110`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Directory and file swaps need crash and rollback handling on supported filesystems.
- **Fix sketch** Build and validate both outputs in one staging area. Keep a recoverable previous generation until the complete promotion succeeds. Distinguish an intentionally recorded failure from a failed generation.
- **Decisive check** Force failure during certificate collection, validation, write and format. Compare both prior outputs byte for byte after each failure. Then exercise a permitted structured red refresh as a separate successful publication.
- **Ownership and disposition** BND-25 and the compatibility reporting project. Preserve the contribution rules’ separation of evidence refresh from gating. No active replacement for the promotion operation was identified.

<a id="a-13"></a>

### [A-13] Returning an unstarted adapter leaves its upstream branch claimed

SSE, AG-UI and the sequencer take the input iterator synchronously. Returning the output generator before its first pull never enters its loop, so the inner iterator misses `return()`. A sibling can consume one event and then block. The current early-exit test breaks after two pulls. This follows the [ECMAScript async generator return algorithm](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-asyncgenerator-prototype-return).

- **Evidence** `typescript/streaming/sse/src/lib/stream-sse.ts:110-145`, `typescript/streaming/sse/src/lib/stream-sse.ts:181-190`, `typescript/streaming/sse/src/lib/stream-sse.ts:209-218`, `typescript/streaming/agui/src/lib/stream-agui.ts:356-370`, `typescript/streaming/agui/src/lib/stream-agui.ts:881-890`, `typescript/streaming/core/src/lib/stream-resume.ts:222-233`, `typescript/streaming/core/src/lib/stream-core.ts:597-624`, `typescript/streaming/core/test/stream-resume.test.ts:377-411`, `typescript/streaming/core/src/lib/stream-core.ts:468-491`, `typescript/streaming/core/src/lib/stream-core.ts:504-531`, `typescript/streaming/core/src/lib/stream-core.ts:556-566`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** An overly lazy subscription would violate the existing claim-before-pull rule.
- **Fix sketch** Keep synchronous subscription and use an iterator owner that forwards release exactly once even before the generator starts. Apply it consistently across projections.
- **Decisive check** Claim both branch iterators before the first pull. Return the unstarted adapter, read two events from its sibling, then return the sibling while the source still has data. Require exactly one upstream cleanup. Repeat after consumption begins.
- **Ownership and disposition** BND-19, shared streaming adapter ownership. This needs only two branches and occurs independently of A-12.

<a id="i-01"></a>

### [I-01] A new history iterator cannot obtain an opaque resume cursor

Newest-first iteration works while the iterator is alive. A new call accepts `before` but snapshots expose lineage hashes without an opaque continuation, and no SDK operation mints the opaque history token. The implementation comment explicitly defers issuance. The shared scenario reads a snapshot without resuming.

- **Evidence** `typescript/core/src/lib/runtime-execution-contract-shapes.ts:214-229`, `typescript/core/src/lib/runtime-execution-contract-shapes.ts:329-332`, `typescript/runtime/src/lib/durable-reads.ts:338-361`, `typescript/runtime/src/lib/durable-reads.ts:402-410`, `.constitution/architecture/flows/flow-host-lists-threads-reads-state.md:30-33`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:980-1003`, `.constitution/tech-spec/adrs/ADR-0036-tuvrenruntime-durable-read-surface.md:16-20`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Cursor versioning and snapshot compatibility are public API choices.
- **Fix sketch** Add a compatible cursor producer or paged option at the host boundary. Preserve lazy iteration and bind the issued position to the branch and lineage.
- **Decisive check** Using only public calls, stop at a page boundary, reopen, resume and compare against one uninterrupted walk. Include wrong-branch and changed-head cases under an agreed rule.
- **Ownership and disposition** CAP-046, KRT-AO004 and ADR-0036. The local deferment has no identified scheduled successor. Leave the deliberate unpaginated branch listing alone.

<a id="d-01"></a>

### [D-01] Run and model spans measure different operations from their labels

The normal `run` span duplicates the turn span’s timing and lineage while input, iteration and finalization open distinct runs. A provider-free runner still emits `model_call` because the instrumentation times runner execution. The plan checks presence and an aggregate lineage flag. An operator cannot infer model call counts or individual run durations from these observations.

- **Evidence** `typescript/runtime/src/lib/runtime-core-telemetry.ts:396-446`, `typescript/runtime/src/lib/runtime-core-execution-controller.ts:555-580`, `typescript/runtime/src/lib/runtime-core-state-commit.ts:165-181`, `typescript/runtime/src/lib/runtime-core-iteration.ts:808-828`, `typescript/runtime/src/lib/runtime-core-status.ts:171-208`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:48-83`, `.constitution/tech-spec/contracts/README.md:1842`, `typescript/telemetry/otel/test/otel-telemetry-sink.test.ts:28-92`, `typescript/runtime/test/runtime-core.telemetry.test.ts:154-206`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Dashboards may rely on old counts and naming. Define migration behavior first.
- **Fix sketch** Decide which operation each span denotes and instrument the corresponding execution seam. Expose runner timing separately if needed. Preserve the optionality of run IDs outside a run.
- **Decisive check** Compare emitted spans with independently observed run identifiers and provider invocation counts for zero calls, multiple iterations, resume and failure. Include a returned failure resolution as well as a thrown exception.
- **Ownership and disposition** CAP-052, BND-20 and ADR-0042. Revisit AV’s evidence with the telemetry authority owner. This is a measurement gap under the present acceptance checks. NFC operability targets remain deferred.

<a id="c-04"></a>

### [C-04] Finalization rereads the active conversation for metadata

Every full head load walks active message hashes serially. After an ordinary loop the hook path loads the set, status finalization loads it again for the head, and the final handle update loads it again for the manifest. With an unchanged active set of N messages these three calls request 3N message reads. This counts active content, excluding old branch history. A manifest-only policy also runs after the initial hydration, which the runner can reuse.

- **Evidence** `typescript/runtime/src/lib/runtime-core-head-state.ts:140-162`, `typescript/runtime/src/lib/runtime-core-head-state.ts:179-221`, `typescript/runtime/src/lib/runtime-core-loop.ts:334-347`, `typescript/runtime/src/lib/runtime-core-loop.ts:394-397`, `typescript/runtime/src/lib/runtime-core-finalization.ts:359-404`, `typescript/runtime/src/lib/runtime-core-status.ts:169-179`, `typescript/runtime/src/lib/runtime-core-context-ops.ts:195-215`, `.constitution/prd/constraints.yaml:299-303`, `typescript/runtime/src/lib/runtime-core-head-state.ts:107-112`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Reusing stale snapshots can change hook or finalization behavior.
- **Fix sketch** Split metadata reads from body loading and avoid invoking a full read when no hook needs it. Key any reuse to the observed head. Keep validation, erased-payload semantics and hook ordering explicit.
- **Decisive check** Count `store.get` operations by phase over increasing active sets with and without hooks, a context rewrite and changed heads. Compare persisted state, hook inputs and final status before judging latency.
- **Ownership and disposition** CAP-009 and BND-05. The manifest exists. Its presence alone does not remove these reads. Product performance budgets remain deferred.

<a id="c-02"></a>

### [C-02] A point read can rescan every pair of turns in memory

`store.get` enters the same exclusive draft and validation path as writes. Each of T turns scans all T candidates and sorts its thread’s survivors. That is at least T² candidate visits for this validation alone, even for a read. This is a static work bound for the memory implementation.

- **Evidence** `typescript/kernel/runtime/src/lib/runtime-kernel.ts:531-536`, `typescript/kernel/backends/memory/src/lib/memory-backend.ts:1085-1106`, `typescript/kernel/backends/memory/src/lib/memory-backend-state.ts:284-323`, `typescript/kernel/backends/memory/src/lib/memory-backend-state.ts:514-530`, `typescript/kernel/backends/memory/src/lib/memory-backend-lineage.ts:496-515`, `typescript/kernel/backends/memory/src/lib/memory-backend-turn-tree.ts:59-80`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** An incorrectly reused index could obscure lineage corruption.
- **Fix sketch** Resolve A-04 first. Build a predecessor index once per validation or provide a proven immutable read path. Preserve the complete invariant check for writes and maintenance.
- **Decisive check** Count candidate visits for the same point read at successively doubled histories, using one large thread and many small threads. Repeat invalid-parent and failed-transaction cases to ensure equivalent rejection.
- **Ownership and disposition** BND-18, memory transaction and shared invariant maintainers. The accepted whole-scope isolation policy does not require repeated searches.

<a id="c-05"></a>

### [C-05] Verification repeats six overlapping negative-control profiles

Two contract suites each run memory plus five SPI profiles. Their common selection expands to 19 configurations, four memory and three per SPI profile. The full conformance command invokes the fleet again. DT measured a 19–27 minute phase on a loaded development host. That historical duration is neither a current benchmark nor a saving estimate.

- **Evidence** `tools/scripts/verify-kernel.ts:198-216`, `tools/scripts/verify.ts:433-438`, `tools/scripts/verify.ts:705-724`, `tools/conformance/certification/bundle-contract.test.ts:1095-1118`, `tools/conformance/certification/durable-bundle-contract.test.ts:442-473`, `tools/conformance/meta-conformance/negative-control-config.ts:40-55`, `tools/conformance/meta-conformance/negative-control-config.ts:150-184`, `tools/conformance/meta-conformance/negative-controls.ts:1160-1188`, `tools/scripts/conformance.ts:79-96`, `.constitution/tasks/completed/EPIC-DT-durable-backend-core-certification.yaml:68-73`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Sharing mutable or stale proof would undermine certification.
- **Fix sketch** Produce one immutable report per identical input and implementation set within one verification run. Give destructive negative examples isolated copies and rerun on any identity or source change. Keep every profile’s full set of configurations.
- **Decisive check** Compare selected controls, activation, designated failures, both baselines, verifier inputs and certificate digests before and after. Measure cold and repeat times under comparable load.
- **Ownership and disposition** Reuse `EPIC-DT#follow-up:aec4021b9b71` at `.constitution/tasks/critical-path.md:285`. ADR-0084 forbids borrowing a kill across implementations.

<a id="j-02"></a>

### [J-02] Three completed replacements still lack source-level resolution evidence

The derived list correctly keeps 158 source records outstanding until delivery or retirement is documented. Three point at completed DQ tickets and five have routes. The remaining 150 show no explicit replacement or route, even where text names an owner. Conversely seven explicit resolutions already exist. The old TypeScript dual-pin proposal, trusted-publisher setup and preflight follow-ups illustrate why neither a done flag nor an open row alone establishes current need.

- **Evidence** `.constitution/tasks/critical-path.md:126-139`, `.constitution/tasks/critical-path.md:263-266`, `.constitution/tasks/critical-path.md:291-303`, `.constitution/tasks/completed/EPIC-BL-sdk-freeze-registry-publication.yaml:133`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:235-248`, `.constitution/tasks/completed/EPIC-DN-publish-backend-testkit.yaml:322-332`, `.constitution/tech-spec/changelog.yaml:59-68`, `tools/scripts/typecheck-project.ts:46-65`, `tools/scripts/lib/api-freeze-extractor.ts:19-41`, `.github/workflows/release.yml:10-27`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:63`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:136-138`
- **Impact MED · Effort M · Change risk MED · Confidence HIGH** Incorrectly closing an obligation could erase a real gap. Require named evidence per resolution.
- **Fix sketch** Reconcile at the originating or replacement closeout with immutable evidence and a reason for retirement. Keep external settings and installed-consumer claims open until evidenced. Re-render from the records. Do not create 158 new tasks.
- **Decisive check** Verify the DQ replacements, validate preserved delivered references and test the difference between a replacement, evidence of delivery and a superseded plan. Include the actual 0.5.0 release and the remaining proof gap in D-09.
- **Ownership and disposition** Task maintainers. The disposition table below distinguishes implementation evidence from administrative closure. `KRT-BN001` and `KRT-DM003` through `KRT-DM006` are deferred. Keep the OD-23 and OD-24 owner decisions pending.
- **Records** KRT-BN001, KRT-DQ002 and the named source obligations. Code settles parts of the delivery question. Structured closure remains outstanding.

<a id="i-02"></a>

### [I-02] Current binding selection is narrower than the capability model

Registering a second binding replaces the first. Some host inputs such as residency and presence are wired, while provider and permission fields can be placeholders. Provider declarations take their own pre-request path. The tests do not establish contextual choice among simultaneous candidates or the full set of promised decision inputs.

- **Evidence** `typescript/core/src/lib/capability-shapes.ts:128-137`, `typescript/runtime/src/lib/binding-resolver.ts:171-196`, `typescript/runtime/test/binding-resolver.test.ts:195-213`, `typescript/runtime/src/lib/runtime-core-runner.ts:228-266`, `typescript/runtime/src/lib/tool-execution-resolution.ts:120-155`, `typescript/runners/react/src/lib/react-runner-prompt.ts:275-325`, `typescript/core/src/lib/runtime-contract-shapes.ts:694-718`, `.constitution/tech-spec/contracts/README.md:1876-1879`, `.constitution/tech-spec/adrs/ADR-0047-execution-class-realization-is-phased-and-back-compatib.md:12-13`
- **Impact MED · Effort L · Change risk HIGH · Confidence HIGH** Selection order and existing replacement behavior are compatibility-sensitive.
- **Fix sketch** Clarify the supported subset in the product and boundary records. If simultaneous choice is retained, represent candidates and the selected binding separately and give the host one typed context for both decision points. Preserve the simple single-binding path.
- **Decisive check** Exercise one capability with two eligible endpoints, switch the model or availability and record the selected binding and declared inputs at each phase. Verify the legacy overwrite contract explicitly before changing it.
- **Ownership and disposition** CAP-059 and CAP-060, BND-13 and BND-14. AW through BC were staged under ADR-0047. Request an explicit scope ruling through the existing capability authority. Keep provider-controlled operations within their observation limits.

**Ranks 80–84 · Narrower discrepancies** · [Back to the ranking](#findings-table)

<a id="h-06"></a>

### [H-06] Authoring guides prescribe retired lint steps and omit a live generator output

The two extension guides tell contributors to set up Biome even though the named MCP and ReAct projects run type-aware Oxlint followed by the JSON check. The telemetry generator guide describes Rust output as deferred. Both the generator plan and the telemetry packet declare the current Rust helper. A contributor following these examples can create a project that fails admission or miss a required output.

- **Evidence** `docs/guides/add-a-driver.md:50`, `docs/guides/add-a-runner.md:76`, `typescript/tools/mcp-client/project.json:25-34`, `typescript/runners/react/project.json:25-34`, `tools/generators/telemetry/README.md:6-14`, `tools/generators/telemetry/generator-plan.json:6-10`, `spec/telemetry/authority-packet.json:33-41`, `spec/telemetry/authority-packet.json:87-89`, `.constitution/tasks/epics/EPIC-CB-biome-retirement.yaml:56-84`, `.constitution/tasks/epics/EPIC-CM-bazel-source-codegen.yaml:62-73`
- **Impact LOW · Effort S · Change risk LOW · Confidence HIGH** These are operational instructions. Historical benchmarks and adopted decisions should keep their original context.
- **Fix sketch** Link to the canonical ordered target shape and both generated outputs. Identify Nx as the current route until the cutover. Derive volatile paths and project names from the same inventory that verifies them.
- **Decisive check** Compare the guides with both example targets and the generator’s enabled output set. Changing a route or removing one enabled output in a fixture should identify the stale path and the document that cites it.
- **Ownership and disposition** Extend CB002’s driver guide scope to the runner guide. Route the telemetry correction to its generator owner and carry both outputs through CM002. The remaining live Biome targets still require the existing transition.

<a id="a-21"></a>

### [A-21] Structured stream validation treats a provider-only prelude as a client call

A declared provider-owned input start creates tool state. With only such entries and `finishReason.unified` equal to `tool-calls`, the exemption skips every entry and succeeds without a structured document. Generate requires an actual client call. Normal ReAct validation independently rejects the missing document, limiting the exposed difference to direct bridge callers. No live-provider frequency is established.

- **Evidence** `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:380-403`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:841-864`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:880-895`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:937-963`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-generate.ts:334-368`, `typescript/runners/react/src/lib/react-runner.ts:688-725`, `typescript/runners/react/src/lib/react-runner.ts:854-857`
- **Impact LOW · Effort S · Change risk LOW · Confidence MED** Keep the supported later-iteration completion case.
- **Fix sketch** Require a completed client-owned call for the exemption and share the predicate across modes.
- **Decisive check** Feed the same declared provider-only prelude, completion and finish into both bridge modes with structured output requested. Compare failure codes, then confirm a true client call may defer the document.
- **Ownership and disposition** BND-07. KRT-BH005 is historical precedent for provider result normalization at `.constitution/tasks/changelog.yaml:811`. Retain ADR-0055’s vendor strategy.

<a id="h-02"></a>

### [H-02] The composition guide promises a live MCP registry refresh

`source.refresh()` replaces the source’s current tools. SDK composition flattens a snapshot into the default agent and keeps the source for disposal. Reading the companion implies already composed agents will acquire changes automatically. The SDK explicitly describes snapshot behavior.

- **Evidence** `.constitution/tech-spec/contracts/README.md:1797`, `typescript/sdk/src/lib/create-tuvren.ts:71-75`, `typescript/sdk/src/lib/create-tuvren.ts:282-297`, `typescript/sdk/src/lib/create-tuvren.ts:364-374`, `typescript/sdk/src/lib/create-tuvren.ts:397-403`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:356-374`
- **Impact LOW · Effort S · Change risk LOW · Confidence HIGH** Preserve current construction and disposal semantics.
- **Fix sketch** Align the companion and adopter example with the snapshot contract. Document how to use refreshed definitions on a subsequent composition. Treat live propagation as a separate product choice.
- **Decisive check** Compose using list A, refresh to list B and compare source, original default agent and newly composed agent. Verify cleanup ownership.
- **Ownership and disposition** BND-10 and BND-11, ADR-0039 and ADR-0057. The source’s own refresh is supported. No owner decision for automatic propagation was found.

<a id="h-04"></a>

### [H-04] Agent guidance and contract companions still carry stale facts

Both the quickstart and agent instructions omit the workspace lint and read-only format step from the `check` description. The agent instructions name Markdown changelogs where the files are YAML. Both the vision and strategy still call v0.12.0 current, behind their own YAML histories. The companion still pins AG-UI 0.0.52 while the package and lock say 1.0.5. The Aimock evidence note still names 1.43.0 alongside a verified 1.49.0 pin. The SQLite sidecar says columns are not duplicated, yet the companion lists a stale set. Agents copying these examples can choose the wrong workflow or data shape.

- **Evidence** `AGENTS.md:19`, `AGENTS.md:43-49`, `tools/scripts/check.ts:90-121`, `.constitution/tech-spec/contracts/README.md:1010`, `typescript/streaming/agui/package.json:25`, `bun.lock:432`, `.constitution/tech-spec/data-models/README.md:221-270`, `.constitution/tech-spec/data-models/sqlite-schema.meta.yaml:10-12`, `typescript/kernel/backends/sqlite/migrations/0004_observe_annotations.sql:1-12`, `typescript/kernel/backends/sqlite/migrations/0005_run_liveness.sql:1-6`, `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:247`, `.constitution/prd/vision.md:5`, `.constitution/architecture/strategy.md:5`, `.constitution/prd/changelog.yaml:1-6`, `.constitution/architecture/changelog.yaml:1-9`, `.constitution/tech-spec/stack.yaml:363-375`, `bun.lock:540`, `README.md:75-76`
- **Impact LOW · Effort S · Change risk LOW · Confidence HIGH** Removing duplicate operational facts reduces drift without changing runtime semantics.
- **Fix sketch** Use stable links to the real commands, stack and migration ledger. Keep only the rationale and judgment calls in prose. Verify example imports and published step names as part of the existing drift checks.
- **Decisive check** Change an underlying command or migration in a disposable fixture. The derived index must either change with it or identify the obsolete pointer. Keep historical ADR wording intact.
- **Ownership and disposition** Reuse `EPIC-DQ#follow-up:7baffbab19d8` at `.constitution/tasks/critical-path.md:278` and route the companion evidence to Stage 3. Align the root instructions during G-07. `CLAUDE.md` is a symlink.

<a id="j-01"></a>

### [J-01] The raw status definition predates explicit unsupported checks

ADR-0031 says passed must equal applicable. The accepted test counts an unsupported check in applicable, excludes it from the raw pass threshold, and permits a mixed result to display `full_pass`. Required profile checks must still pass. No current compact row has this mixed outcome. Applying the older formula would reverse intentional handling of unreachable faults.

- **Evidence** `.constitution/tech-spec/adrs/ADR-0031-raw-compatibility-status-uses-four-truthful-states.md:5-12`, `tools/conformance/harness/core/evidence.ts:561-578`, `tools/conformance/harness/core/evidence.ts:655-680`, `tools/scripts/lib/conformance-contract.test.ts:438-479`, `tools/scripts/lib/conformance-contract.test.ts:483-518`, `tools/conformance/harness/core/certificate.ts:72-101`, `.constitution/tasks/completed/EPIC-DC-kernel-memory-certification.yaml:77`, `.constitution/tasks/completed/EPIC-DC-kernel-memory-certification.yaml:190`, `.constitution/tech-spec/guidelines.md:990`
- **Impact LOW · Effort S · Change risk LOW · Confidence HIGH** Presentation only if the approved semantics are retained.
- **Fix sketch** Clarify raw, evaluated, unsupported, non-applicable and required-profile denominators in Stage 3. Display the counts together. Preserve the current strict certificate decision.
- **Decisive check** Compare all-unsupported, pass plus unsupported, fail plus unsupported, zero applicable and a required unsupported profile check. Assert both presentation and certificate eligibility.
- **Ownership and disposition** ADR-0031 is contradicted on the mixed denominator. The DC implementation choice and the later fault guidance are the changed evidence. Route wording to Stage 3 without reopening the accepted behavior.
- **Record** ADR-0031. The implementation contradicts the migrated raw pass formula for a mixed result.

<a id="method"></a>

## Method, evidence and boundaries

### What was inspected

The target began clean on `master`. I counted 3,284 tracked paths, including 1,109 constitutional files, 1,040 TypeScript paths, 506 specification paths, 373 tooling paths, 53 Dart, 48 Rust, 44 Go and 36 Python paths. The walk indexed file names and sizes, parsed the constitution and project metadata, and inspected relevant source, test, history and evidence paths. It did not treat generated bundles, archived logs or compressed transcripts as independently hand-reviewed source. Unless stated otherwise, file locations are repository-relative at the target commit. References under `node_modules` describe the locally installed code matching a named lockfile version.

Eight read-only investigators worked on kernel storage, runtime execution, host and streams, providers and tools, native ports, shared conformance, published testkit and the verification pipeline. Review assignments crossed those boundaries. I checked candidates against the callers, actual public contracts, competing explanations, negative controls and source obligations. An independently reviewed inventory and the item-by-item checks under each finding distinguish proof gaps from demonstrated code paths. Findings about external packages use the locked implementation first. Public upstream documents explain the relevant API or behavior where useful.

**Execution limits.** I used read-only searches, Git queries, structured comparisons, compiler parsing, no-emit source checks, constitution validation, a disposable layout preview and public registry reads. I also checked the JavaScript property-presence example and six export syntax samples in isolation. I did not install dependencies, execute application or test code, start services, run repository mutations, build, format, regenerate, refresh compatibility evidence, publish packages or edit active specifications. No new timings, production incidence, remote CI result or current branch-protection setting are inferred. The guide’s recommended verification scenarios below are future checks. The only authored repository artifact is this report.

**Evidence scale.** A source trace establishes the calls and conditions visible at this revision. A checked-in pass establishes what that recorded observation said. A current registry response establishes what the registry advertises. None substitutes for fresh execution in a production environment. No payment flow or hosted sign-in service is part of the inspected runtime. For high-consequence behavior the audit followed tool dispatch, approvals, progress, recovery, terminal results, durable state and host-owned integration boundaries. Defensive review covered documented contracts, handling of operational evidence and existing hygiene controls. It was not an offensive assessment or a comprehensive secret scan. No agent-override instruction was substantiated by the tracked-text screen.

### Source and change inventory

| Measure | Observation | Interpretation |
|---|---|---|
| Last 30 subjects | `git log --oneline -30` ends with DN, follow-up identity fixes, constitutional reconciliation and preparation of 0.5.0. | Reviewed the published surface after the fixes. Earlier findings about missing preflight are stale. |
| Last 100 non-merge commits | Counted one touch per changed path per commit. `tools/conformance` accounts for 553 touches and `typescript/kernel` for 435. `spec/conformance` has 89 and `tools/scripts` 58. | One commit can touch many paths. Repeated generated snapshots were separated from hand-written hotspots. |
| Hot files | Generated authority index 24 touches, `kernel-mutants.test.ts` 19, `negative-controls.json` 15, `profiles.json` 14, `verify.ts` 13, `kernel-conformance-binding.ts` 12 and `harness/run.ts` 10. | The same changes cross plan, binding, generator, control and verification ownership. Reconcile those joins first. |
| Source screen | 1,132 tracked `.ts`, `.mjs`, `.rs`, `.go`, `.py` and `.dart` files under the implementation and tools roots, excluding paths with a `generated` directory. All 355 TypeScript `src` files, including two generated modules, have a median of 296 physical lines. | The largest `src` unit is the 1,622-line provider adapter. A-19 concerns its observable result. Measure whether an extraction localizes a real change before imposing any size or filename rule. |
| TypeScript workspace topology | 30 workspace manifests, 83 internal dependency, optional dependency or peer edges and no cycle in those declared edges. No development-only edges included. | This establishes the declared production graph only. Source-level, generated and test edges can differ. |
| Static imports | A compiler parse of 713 tracked TypeScript files found no product-source project crossings. The literal subpath check found no unmatched `@tuvren` export subpath in the 355 source files. | The [boundary inventory](#boundaries) explains how to reproduce 94 source references, 146 package crossings and 194 project crossings. |
| Timing and type checks | The 355 source files have 29 `Date.now()` calls and 19 timer calls. Two further `Date.now(` matches are prose. An `as unknown as` match describes a removed cast at `typescript/runtime/src/lib/runtime-core-iteration.ts:480-486`. The 713-file parse found no `AnyKeyword` node. | The result describes explicit syntax. Inference and imported types can still introduce imprecision. Use controlled scheduling for A-06, A-07, A-12 and D-15. |
| Project graph | 58 distinct named `project.json` files. Direct declarations include 41 build, 45 test, 33 typecheck, 58 lint, 13 conformance, 9 codegen and 3 interop-smoke targets. | Target existence is separate from default routing. Eleven projects are in the certification discovery inventory. G-06 covers the obsolete count. |

File counts use tracked paths at `32fe18d`. The audit report itself was added later. The dependency graph uses internal package names from `dependencies`, `optionalDependencies` and `peerDependencies`. It does not estimate build time. The preliminary TypeScript interface-to-schema comparison found 128 same-name object comparisons. Inspection removed inheritance and intentional binding-only fields, including an in-process cancellation signal. E-01 records the direct contradictions. The provider response’s `providerToolResults` exists in `spec/providers/typespec/main.tsp:337-345` and differs from the narrower projections in `spec/core/typespec/main.tsp:143-148` and `spec/host/typespec/main.tsp:159-164`. Confirm the intended projection before unifying any of those types. I found no decisive host serialization failure for that difference.

<a id="boundaries"></a>

### What crosses a TypeScript boundary

I parsed all 713 tracked `.ts` files under `typescript/` using the installed `typescript/async` and `typescript/ast` interfaces. The partition is 259 product source, 96 adapter or testkit source, 284 test, 28 smoke, eight benchmark and 38 other files. The unit below is a relative import occurrence, including literal dynamic calls, re-exports and type-only declarations. Computed specifiers are outside this inventory. A separate pass identified three import type queries, all for Zod at `typescript/sdk/src/lib/schema-authoring.ts:60-61`. None changes the relative counts.

| Scope and boundary | Other TypeScript root | Into `tools/` | Into `spec/` | Total |
|---|---:|---:|---:|---:|
| 259 product source files, project roots | 0 | 0 | 0 | 0 |
| 355 files under `src/`, project roots | 20 | 74 | 0 | 94 |
| All 713 files, package roots | 71 | 73 | 2 | 146 |
| All 713 files, project roots | 71 | 121 | 2 | 194 |

Normalize literal destinations against the importing directory and compare the deepest enclosing roots of the chosen kind. Two missing roots compare equal. Three adapter projects have no package manifest of their own, so package-only counting misses 48 imports from them into tooling. Among all project crossings, 94 occur in source, 91 in tests and nine in smoke drivers. Of the 75 imports outside TypeScript at package boundaries, 65 reach `tools/conformance/harness/`, eight reach other tools and two reach specification data. The equivalent harness count under project boundaries is 73. Examples include `typescript/conformance-adapter/src/batteries-included-node-host.ts:19-20`, `typescript/kernel/conformance-adapter/test/codec-protocol.test.ts:4-5`, `typescript/kernel/testkit/test/backend-certification.test.ts:7` and `typescript/kernel/protocol/test/kernel-module-initialization.test.ts:61`.

**Enforce the role of each edge.** The published backend testkit accounts for 60 source crossings, including 58 into the shared harness. The other two are `typescript/kernel/testkit/src/lib/backend-certification-authority.ts:1` and `typescript/kernel/testkit/src/node.ts:4`. ADR-0082 requires one verifier. Adapters account for the other 34. Private imports such as `typescript/conformance-adapter/src/framework-adapter-runtime.ts:44` and `typescript/providers/conformance-adapter/src/host.ts:46-47,1448-1456` deserve scrutiny when a test claims public composition (A-19). Keep shared verdict logic centralized. Allow explicit test observations without turning private helpers into public APIs.

All 58 projects identify their boundary and layer. Twenty-two have language tags. Discovery already uses layer information (`tools/conformance/certification/validate-certification-discovery.ts:246-299`), and `typescript/kernel/testkit/test/kernel-mutants.test.ts:790-819` checks one production restriction. Neither supplies a general dependency policy. Resolve D-16 against today’s project identities, encode the approved edges independently of the graph engine and compare visibility during CL and CQ. A pilot should accept the shared verifier, refuse a host’s direct engine reference and name a supported import.

**Separate project references from coverage.** The root solution directly includes 23 of 30 workspace packages (`tsconfig.json:4-74`). The REPL library reaches the gRPC client, remote session, session client and WebSocket streaming library through `typescript/host/repl/tsconfig.lib.json:17-18,56-62`. The remaining three are certification wrappers. All 30 packages have Nx typecheck targets. Include their actual resolved source configurations in any parity check. This does not settle the separate tools route in G-03.

**Check coupling before splitting a package.** Twenty-four manifests depend directly on core or name it as a peer. ADR-0037 deliberately centralizes shared primitives. Adding development edges creates two cycles through backend memory and the backend testkit, one traversing the kernel runtime. See `typescript/kernel/backends/memory/package.json:28-30`, `typescript/kernel/runtime/package.json:27-29` and `typescript/kernel/testkit/package.json:29-34`. The declared runtime graph is acyclic. Verify the actual build prerequisites before relocating consumer tests. For performance-sensitive modules, measure copies, candidate visits and repeated loads in C-01 through C-04 before mandating a naming convention or splitting at an arbitrary size.

**Narrow likely mistakes at construction.** `HashString` and `Scope` both accept strings. `EpochMs` is numeric (`typescript/core/src/lib/kernel-records.ts:25-31` and `typescript/core/src/lib/scope.ts:27`). A check that rejects a number in a string position already exists in the type system. Test the harder case with two same-representation inputs. Pilot an internal validated constructor and a compile-time negative example at a real cursor or identifier boundary. The SDK’s schema marker at `typescript/sdk/src/lib/schema-authoring.ts:37-51` serves a different purpose. Changing these stable aliases publicly requires the reviewed `bun run api-freeze --minor` update and a 0.x minor changeset under ADR-0056 and ADR-0069. See `tools/scripts/__snapshots__/api-surface/api-surface-snapshot.json:11-19,36-39` and `tools/scripts/api-freeze-gate.ts:469-495`.

**Parser checks.** In-memory examples confirmed that a type query and a declaration are different syntax nodes. Comparing the wildcard predicate in D-17 with the compiler parse gave the following results. The current tree had zero wildcard declarations. These observations describe the named guard, independent of other lint rules.

| Example | Existing wildcard predicate | Parsed export |
|---|---|---|
| `export * from "./rows.js"` | Match | Wildcard |
| `export type * from "./rows.js"` | No match | Type-only wildcard |
| `export /* group */ * from "./rows.js"` | No match | Wildcard |
| Comment containing `export *` | Match | None |
| String containing `export *` | Match | None |
| Explicit renamed type export | No match | Named |

<a id="compiler"></a>

### Compiler checks and their migration cost

**Start with `noImplicitReturns` and `noUnusedParameters`.** Each passed alone in TypeScript. Together they also passed with the repository’s Bun checker. Then review seven unused locals and pilot `exactOptionalPropertyTypes` on a real public boundary such as A-31. Add indexed access checks where a missing element has a meaningful outcome. A successful source trial still needs normal build, lint and release validation before changing shared defaults.

The installed TypeScript 7.1.0-beta compiler’s `--showConfig` resolved 156 tracked configurations. Of those, 115 report `strict: true` from the base setting and 41 leave it unspecified. None explicitly disables it. The installed compiler’s `--all` output confirms that [strict mode defaults to true since TypeScript 6.0](https://www.typescriptlang.org/tsconfig/strict.html), so all 156 have the strict flag in effect. The 34 source configurations selected by 33 TypeScript Nx projects also have isolated modules enabled. The compiler [derives isolation from verbatim module syntax](https://github.com/microsoft/typescript-go/blob/main/internal/core/compileroptions.go#L313-L315). Effective isolation is active in 155 configurations even though `isolatedModules` is never explicitly written. The exception is `typescript/kernel/certification/tsconfig.runtime.json:1-7`.

I ran TypeScript with output, composite mode and incremental writes disabled. A diagnostic site is a distinct path, line, column and diagnostic code. A shared source file can contribute to several projects. The six-option trial combines `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters` and `noEmitOnError`. The last controls emission, which these probes did not exercise. Index-signature property access is a separate syntax choice.

| Compiler overlay on the same 34 source configurations | Configurations with diagnostics | Distinct files | Distinct sites |
|---|---:|---:|---:|
| Baseline | 0 | 0 | 0 |
| `noImplicitReturns` alone | 0 | 0 | 0 |
| `noUnusedParameters` alone | 0 | 0 | 0 |
| `noUnusedLocals` alone | 16 | 5 | 7 |
| `noUncheckedIndexedAccess` alone | 33 | 56 | 440 |
| `exactOptionalPropertyTypes` alone | 30 | 119 | 342 |
| Indexed access and exact optional fields together | 34 | 163 | 785 |
| Six-option trial, including the emission policy | 34 | 166 | 792 |
| `noPropertyAccessFromIndexSignature` alone | 32 | 217 | 3,256 |
| Same trial with index-signature syntax in place of the emission policy | 34 | 318 | 4,048 |

**Cross-check.** The source checker in `tools/scripts/typecheck-project.ts:46-65` uses Bun. With Bun 1.4.5 the baseline, the indexing and optional-field pair, and the six-option trial all matched TypeScript’s per-configuration counts and deduplicated site sets. The TypeScript baseline and the pair also reproduced on repeat. The separate unfiltered `tools/tsconfig.json` baseline returned zero diagnostics with both checkers. That configuration is outside the 34, which is why G-03 remains relevant.

The six-option trial reported 3,245 occurrences across project runs. The 792 distinct sites comprise 405 in tests, 296 in product `src`, 57 in adapter or testkit `src` and 34 elsewhere. With the main pair only, the breakdown is 401, 293, 57 and 34. Combining the two retains 439 of the 440 indexed-access diagnostics and all 342 exact-optional diagnostics. Four site and code combinations appear only together. TS2375 replaces TS2322 at `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:379`. The other three appear at `tools/conformance/harness/core/step-execution.ts:3120` and `typescript/kernel/conformance-adapter/test/binding-storage-lifecycle.test.ts:131,141`. All 3,256 index-signature syntax diagnostics are TS4111. These counts measure adoption work. A site can reflect an actual discrepancy, insufficient type precision or an intentional local convention.

| Source observation | What it establishes | Smallest useful response |
|---|---|---|
| `typescript/runtime/src/lib/runtime-core-startup.ts:271-277`, TS2379 in ten configurations | The fresh-start object creates a key carrying `undefined`. An isolated property check confirmed that structured cloning preserves it and JSON omits it. | Compare the same turn through both public paths (A-31). |
| `typescript/host/repl/src/lib/repl-host.ts:111-119`, TS2345 at lines 116–118 | The consumer asks for three branches. The producer builds the requested count but returns an array (`typescript/streaming/core/src/lib/stream-core.ts:392-427,573`). | Refine or check the length once. Do not infer a missing branch. Retain the scheduling proof in A-12. |
| `typescript/runtime/src/lib/durable-reads.ts:190,219`, TS2379 and TS2375 | Omitting optional keys can clear these diagnostics while leaving the opaque remote cursor discarded. | Preserve the real two-page proof in A-02 and the separate stable-signature check in D-08. |
| Seven TS6133 diagnostics in five files | Each name has a leading underscore permitted by the lint preset. Four are two repeated helpers in `typescript/runtime/test/runtime-core.lifecycle.test.ts:45,62` and `typescript/runtime/test/runtime-core.orchestration.test.ts:42,59`. | Review intent in the two tests and the three backend sites below. A local unused binding says nothing about whether external consumers need an export. |

The backend sites are `typescript/kernel/backends/shared/src/lib/backend-invariant-state-validation.ts:665`, `typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts:1303-1316` and `typescript/kernel/backends/sqlite/src/lib/sqlite-validation.ts:797`. The SQLite source explicitly describes its unreferenced helper. For an export-usage pilot include the package maps, generated functions, discovery-based adapters and public APIs. Require a known unused internal export to be reported and an externally consumed entry to survive.

#### Reproduce the compiler inventory

From the target checkout with direnv loaded and the locked dependencies available, this read-only Bun command discovers the source routes and prints the full six-option inventory. It reads project declarations as data. The expected summary is 33 projects, 34 configurations, 3,245 occurrences and 792 distinct sites. Each row gives path, line, column and numeric TypeScript code. Leave `SHOW_SITES` unset to see just the summary. To repeat the baseline replace the flags array with `[]`.

```sh
SHOW_SITES=1 bun -e '
import { dirname } from "node:path"
const flags = [
  "--noUncheckedIndexedAccess", "--exactOptionalPropertyTypes",
  "--noImplicitReturns", "--noUnusedLocals", "--noUnusedParameters", "--noEmitOnError"
]
const git = Bun.spawnSync(["git", "ls-files", ":(glob)typescript/**/project.json"])
if (git.exitCode !== 0) throw new Error("Cannot list source projects")
const sites = new Set()
let projects = 0
let configs = 0
let occurrences = 0
for (const path of git.stdout.toString().trim().split("\n")) {
  const project = await Bun.file(path).json()
  const command = project.targets?.typecheck?.options?.command
  if (!command) continue
  const root = dirname(path)
  const [bun, script, dir, ...names] = command.split(/\s+/)
  if (bun !== "bun" || script !== "tools/scripts/typecheck-project.ts" || dir !== root) {
    throw new Error("Review the changed typecheck route in " + path)
  }
  projects++
  if (!names.length) {
    const primary = "tsconfig.typecheck.json"
    names.push(await Bun.file(root + "/" + primary).exists() ? primary : "tsconfig.lib.json")
  }
  for (const name of names) {
    const config = root + "/" + name
    const run = Bun.spawnSync(["bun", "check", "--no-script", "--no-pretty", "--threads", "2",
      "--all", "--project", config, ...flags])
    const lines = (run.stdout.toString() + "\n" + run.stderr.toString()).split(/\r?\n/).filter(Boolean)
    if (run.exitCode !== 0 && run.exitCode !== 1) throw new Error("Checker stopped at " + config)
    let count = 0
    for (const line of lines) {
      if (/^\s|^Found \d+ errors? in |^✓ No type errors in /.test(line)) continue
      const match = /^(.+)\((\d+),(\d+)\): error TS(\d+):/.exec(line)
      if (!match) throw new Error("Inspect unexpected output for " + config)
      sites.add(match.slice(1).join("|"))
      count++
    }
    if ((run.exitCode === 0) !== (count === 0)) throw new Error("Check exit status for " + config)
    configs++
    occurrences += count
  }
}
console.log({ projects, configs, occurrences, distinct: sites.size })
if (Bun.env.SHOW_SITES === "1") console.log([...sites].sort().join("\n"))'
```

For one native TypeScript comparison, use `bun node_modules/typescript/bin/tsc --project typescript/runtime/tsconfig.typecheck.json --noEmit --composite false --incremental false --pretty false` and append the same switches. Substitute `tools/tsconfig.json` without extra switches for the independent baseline. The direct Bun equivalent is `bun check --no-script --no-pretty --threads 2 --all --project tools/tsconfig.json`. The `--no-script` switch keeps it independent of the repository’s multi-stage `check` command.

<a id="lint-policy"></a>

### Keeping static analysis and feedback useful

**Lint ownership.** Nine Biome-backed targets and 67 residual path entries remain. Seven of the twelve partition lists are empty. The reader still opens every list and skips empty selections at execution (`tools/scripts/biome-lint.ts:56-69,196-205,557-565`). Retire the lists with the consumer after CB001 establishes full native ownership. Preserve D-17’s surface guard when CB002 removes the old runner. The accepted ADR-0070 preset is tested at `tools/scripts/oxc-preparation.test.ts:242-266`. A version change alone gives no evidence to override that decision.

**Suppression reasons.** The TypeScript tree contains 415 Oxlint suppression directives, 232 `oxlint-disable` and 183 `oxlint-disable-next-line`. Tools contains one more suppression. The 213 `oxlint-enable` directives in TypeScript are counted separately. All 21 lacking an inline reason suffix have explanatory text nearby. Require clear, local reasons on new exceptions. Counting the first relevant tag in the 99 protected JSDoc regions gives 71 `@experimental`, 27 `@packageDocumentation` and one `@defaultValue`. Counting only tag mentions inside the explanation would miss some. Preserve public tag semantics while pursuing any preset improvement upstream. Examples are `typescript/kernel/backends/memory/src/lib/memory-backend-turn-tree.ts:286-302`, `typescript/kernel/backends/postgres/src/lib/postgres-backend.ts:1317-1319` and `typescript/kernel/backends/postgres/test/backend-postgres.blob-migration.test.ts:223-227`. The installed Ultracite 8.3.2 preset already has an underscore convention and warning-comment terms including TODO, FIXME, XXX and `@todo` (`node_modules/ultracite/config/oxlint/core/index.mjs:196-214,234-240`). No additional blanket wording ban is justified.

**Clock and environment inventory.** Product source has 15 `Date.now()` calls, six timeouts, one interval and nine `process.env` reads. Adapter and testkit source add 14 clock calls, twelve timeouts and 22 environment reads. Copying a date and constructing fixture time zero are deterministic (`typescript/runtime/src/lib/runtime-core-shared.ts:255` and `typescript/host/repl/src/lib/repl-provider.ts:481`). All nine product environment reads occur in the REPL. Seven are CLI reads. Pass the existing typed configuration through the remaining provider and replay defaults where practical (`typescript/host/repl/src/lib/repl-config.ts:179-214,395-435`, `typescript/host/repl/src/lib/repl-provider.ts:591` and `typescript/host/repl/src/lib/repl-replay.ts:264`). Preserve legitimate process adapters, measurement clocks and telemetry warning sinks. If adding a restricted primitive rule, first identify its owner and supply the approved replacement in the diagnostic.

**Migration and performance.** The target includes 32 Nx launchers in 16 of 20 BUILD files. The current Bazel test target selects `rust/kernel/tests/kernel_baseline.rs`. A successful launcher build cannot establish test parity. Forwarding PATH is a documented Nix accommodation (`.bazelrc:1-9`). CC002 owns tool registration, CC003 owns the action PATH and sandbox checks and CC004 owns drift detection (`.constitution/tasks/epics/EPIC-CC-bazel-bootstrap.yaml:55-126`). CO003 owns behavioral parity and CQ002 owns removal. Keep the scrubbed-PATH and Ubuntu checks. The direct Nx call at `tools/scripts/verify.ts:294` does not pass through the listener adjustment at `tools/run-nx.mjs:51-57`. Standardize the route when touching that target. Neither the direct call nor the deliberate cache bypasses establish a measured hang or speedup. Resolve G-04 before widening cache reuse.

**Diagnostic acceptance.** Retain the first invalid path, owner, allowed alternative, command and original exit status. Exercise the failure and its corrected counterpart without regenerating artifacts for a source-only rule. Measure both cold and warm feedback with the same check selection and record how much successful output preceded the failure. Do not drop tests to satisfy a target duration. Treat G-08 as a coverage issue and G-09 as a presentation choice.

<a id="native-ports"></a>

### Native port checks that will matter during certification

The native inventory below covers 143 files and 46,958 physical lines at the target revision. This includes tests, adapters, wrappers and the checked-in Rust helper. Use the population for scoping. Current certificates and native behavior have their own evidence below.

| Port | Tracked sources | Current checks and limits | First concrete improvement |
|---|---|---|---|
| Rust | 34 files, 14,258 lines, six crates | Cargo, formatting and Clippy with warnings denied. The conformance feature selects extra code. The normal workspace and feature-specific paths differ. | Validate thread page size before truncation (A-29). Prove both adapter edit paths reach formatting (G-08). Carry all unit test names into Bazel (G-06). |
| Go | 37 files, 11,946 lines, three modules | Standard library only, `gofmt` and `go vet`. All three language directives match `go.work`. A separate toolchain suggestion selects a newer version. | Test atomic branch creation, ownership of incoming lists and accurate decoding in the new bindings (A-27, A-28, D-12). |
| Python | 29 files, 9,432 lines, three members | Ruff and pytest. No independent static checker was found in the member commands or normal gates. | Start with required step fields and optional backend reads (A-30, D-11). Check wrong typed calls and dynamic input separately. |
| Dart | 43 files, 11,322 lines, three members | All three members include recommended lints. The lint target already treats analyzer information as fatal. | Measure strict casts, inference and raw types against existing code. Retain explicit missing-field and caller-owned-list checks (D-12, A-28). |

**Python.** Source under the members’ `src/` directories has 263 lexical `Any` occurrences, 175 kernel and 88 adapter. Excluding comment and import lines gives 167 and 80 respectively. This includes 140 kernel and 52 adapter occurrences of `dict[str, Any]`. A type checker can constrain new typed callers without changing the wire representation. Pilot a narrow record type at A-30 and check narrowing at `python/kernel/src/tuvren_kernel/backend.py:155` and `python/kernel-conformance-adapter/src/tuvren_kernel_adapter/operations_liveness.py:78,172-178,316`. The scenarios normally create the run first. Static optionality alone does not establish an observed crash. Require an intentional missing-field example to be diagnosed before expanding checker scope. Empty wildcard export lists in the two documentation-only wrapper initializers would add little. Keep CG002’s accepted Ruff and test parity as a separate baseline.

**Go and Dart.** In Go non-test source, 134 raw `any` occurrences become 107 after excluding line comments, 100 in the adapter and seven in the kernel. All ten type assertions discarding their success flag are in transitional adapter decoding. In the step projection a failed assertion can silently become false. Dart explicitly defaults missing booleans to false. Preserve legacy behavior until the coordinated retirement. Require the new native bindings to distinguish an omitted field, a wrong type, explicit false and optional metadata. The current native validation paths are `go/kernel/validate.go:349-387` and `dart/kernel/lib/src/validate.dart:304-345`. Compare valid round trips through `go/kernel/kernel_runtime.go:1090-1107` and `dart/kernel/lib/src/kernel_runtime.dart:1123-1149`. The [Dart analyzer modes](https://dart.dev/tools/analysis) address type checking. The explicit defaults need a behavioral test. Keep CF002 and CH001 aligned with the native targets.

**Rust.** The injected clock is already substitutable (`rust/kernel/src/memory.rs:153-165,1739-1745,2794-2799`). A file move does not improve that property. Inspect panic sites by reachability and profile. The counterexample in A-29 gives a better first lint test than a count of `expect` calls. Test a positive-size constructor before widening the change to unrelated hash or timestamp aliases. Compare default and conformance configurations, preserving test-only diagnostics (`rust/kernel/Cargo.toml:8-9` and `rust/kernel-conformance-adapter/Cargo.toml:12`).

**Separate native models from transport generation.** The gRPC packet projects to TypeScript and Rust at `spec/interop/authority-packet.json:20-30`. Buf selects the TypeScript generator and the Rust build compiles the protocol (`buf.gen.yaml:3-7`, `rust/kernel-grpc-service/build.rs:15-25`). TypeSpec also produces language-neutral schemas, for example `spec/providers/typespec/tspconfig.yaml:1-18`. The Go, Python and Dart certification work targets kernel catalogue operations. Document this ownership in contributor guidance. Additional transport bindings belong with a decision to support that transport. H-06 identifies a separate live Rust telemetry output.

**Sequencing.** DS establishes implementation-matched Rust controls. DG, DH and DI each require a new estimate against DS actuals, a stop on a missing native operation, and retention of selected legacy handlers until each port’s fourth ticket. Missing APIs such as I-04 need native triage. The next binding cannot fill them by reconstructing results. Keep DJ after the last native migration and CB after DJ (`.constitution/tasks/critical-path.md:9-26`, `.constitution/tasks/changelog.yaml:389`). Framework proof improvements in D-04, D-05 and D-18 stay within the deferred rollout decision.

### What the assurance records establish

The join used `packetId`, `planId`, `planVersion` and the path in each packet declaration. All 53 current plan files match. The 894 check IDs are distinct. Joining `details.planId` and `checkId` from 11 compact reports resolves 1,624 of 1,624 rows, representing 890 distinct checks. Repeated runs of one plan on different substrates account for the larger row count. The four uncovered IDs are legacy-only cases named just below. Each result array’s check IDs agree with its matrix entry in order. This audit counted every nested verdict independently of the matrix totals. All 10,678 assertion rows have `status: "pass"`. Eight also have `when: "not_applied"`, leaving 10,670 other passing rows. The evaluator records a conditional branch this way when its condition is false (`tools/conformance/harness/core/assertion-evaluation.ts:1043-1052,1105-1116`). There is no failing nested result or raw stdout or stderr field in those 11 files. The separate nine-check interop record adds 42 assertion entries.

| Implementation or suite | Passed / inventory | Non-applicable | Current scope |
|---|---:|---:|---|
| TypeScript framework | 513 / 525 | 12 | Promoted framework selection |
| Batteries-included host | 12 / 525 | 513 | Separate focused selection |
| TypeScript providers | 60 / 60 | 0 | Provider selection, including doubles |
| TypeScript memory kernel | 217 / 237 | 20 | 6 kernel profile rows |
| TypeScript SQLite kernel | 235 / 237 | 2 | 9 kernel profile rows |
| TypeScript PostgreSQL kernel | 237 / 237 | 0 | 10 kernel profile rows |
| Rust kernel | 146 / 237 | 91 | Raw canonical pass, profile withheld pending DS |
| Go, Python and Dart kernels, each | 68 / 309 | 241 | Raw legacy results. Each port owes its own migration. |
| Rust framework | 0 / 525 | 525 | Explicitly unsupported stub |
| Separate interop smoke | 9 / 9 | — | Outside the 1,624 harness rows |

**Source.** `reports/compatibility/compatibility-matrix.json:1-468` and its implementation and interop rows at `:469-2536`, `tools/conformance/certification/certified-projects.json:2-187`, plus all 11 files matching `reports/compatibility/evidence/certification-harness.*.json`. Ten inventory entries have a raw pass and one is unsupported. There are 28 declared certified project/profile pairs, of which 25 are kernel certificate rows and three are framework/provider suite obligations. The denominators reflect different selections. They are unsuitable for a comparative quality percentage.

The four legacy IDs without a compact result are `kernel.restart-recovery.close_reopen_checkpoint`, `kernel-restart-af.invalid-staged-result-reexecutes`, `kernel.crash-recovery.durable_fault_points` and `kernel.run-liveness.clock_skew_preemption`. KRT-DQ003 isolated the legacy packet. Reuse `EPIC-DQ#follow-up:bd6163add4a7` at `.constitution/tasks/critical-path.md:271` for an obligation-by-obligation replacement or retirement check before DJ. No missing canonical behavior follows from the four names alone.

**Framework checks.** The 585 distinct checks outside the kernel all have recorded observations. The 29 plans include 221 engine, 150 streaming, 97 tools, 54 providers, 32 runners and 31 telemetry checks. A plan’s port and a reporting suite are different groupings. The suite totals above combine checks across those boundaries. D-18 proposes checking sensitivity on real assertions. The REPL smoke in D-14 belongs to a separate route.

**Negative controls.** The kernel catalogue contains 96 operations, 79 syscalls and 17 controls. Ten profiles link 147 distinct control definitions, 146 implementation controls and one instrumentation control. The `kernel.memory` profile lists 157 claims and 59 controls. All three undetected entries are shared across the three TypeScript memory-profile certificates. The nine other registers are empty. The unmodified plans already assert exact codes at `spec/conformance/kernel/plans/kernel-protocol-extended-syscall.json:3660-3674,4569-4574` and `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:1248-1262`. OD-28 deliberately retains the busy-branch, lateral-head and cross-thread cases, because a second invariant still rejects the operation. A different error alone is insufficient proof of accepting forbidden state. See `spec/conformance/kernel/kernel-memory-undetected.json:1-5`, `.constitution/reports/open-decisions.yaml:923-953` and `.constitution/tech-spec/adrs/ADR-0084-implementation-matched-negative-controls.md:17-29`.

The Rust memory configuration explicitly names three reproduced controls. The Rust test expects the remaining memory controls to be unsupported with reasons (`tools/conformance/meta-conformance/negative-control-config.ts:51-150` and `tools/conformance/meta-conformance/rust-memory.test.ts:54-110`). A TypeScript kill cannot satisfy DS. The 68 migrated codec obligations are also distinct from the 69 current canonical codec checks. Both numbers are explicitly tested at `tools/conformance/plan-compiler/codec.test.ts:52-98`. This count difference was screened out as an apparent defect.

**Cancellation.** No current plan selects a `cancel` action. Both languages already test held-operation cancellation (`tools/conformance/harness/test/operation-handles.test.ts:282-356` and `rust/kernel-conformance-adapter/tests/operation_handles.rs:193-225`). At the dependency gate the adapter reports an outer protocol error. The runner cannot count it as a passing native operation. Settle the outcome tracked at `.constitution/tasks/completed/EPIC-DE-orchestration-protocol.yaml:234` under ADR-0077 before adding a shared case. Preserve the distinction at `tools/conformance/adapter-protocol/protocol.md:88-90`. A native error belongs to a different channel.

**Durable limitations.** The non-atomic checkpoint control targets a leaked pending node at three intermediate points. This is real claim-level coverage with remaining sensitivity limits for head and lineage outcomes, documented by OD-26 and `EPIC-DO#follow-up:6bca7ef45fd8`. The shared-writer plan checks entry, a single winner, typed conflict and the final head. The evidence does not establish both physical PostgreSQL lock winners across processes. Preserve `EPIC-DO#follow-up:72697475014d` and distinguish that question from the already delivered stale-writer detector. See `spec/conformance/kernel/negative-controls.json:431-463`, `spec/conformance/kernel/plans/kernel-shared-writer-syscall.json:589-735`, `.constitution/evidence/KRT-DF005/triage.md:5` and `.constitution/tasks/completed/EPIC-DO-durable-control-mutants.yaml:243-255`.

**What “covered” means in the AD report.** Partitioning 278 rows by `classification` gives 241 covered, 13 explicitly deferred, 20 implementation-defined and four missing-conformance follow-ups. D-06 is a separate membership check on the covered subset. I split the declared plan list in each row, looked up the plan owner and checked the listed implementation evidence. This measures traceability. Product completeness remains a separate question.

### Repeat three audit measurements

These optional, read-only queries ran from the repository root with `jq`. They read stored artifacts and do not run an adapter. The first counts 53 plans, 894 distinct check IDs and 11 grouped kernel checks. The second counts 11 compact files, 1,624 rows, 890 distinct IDs, 10,678 assertion entries marked pass, eight non-applied branches and zero rows carrying both additional provenance keys. The last reproduces D-06’s 91 mismatched rows inside the 241 covered claims. These are audit queries, with no new build dependency.

```sh
jq -s '
  {
    plans: length,
    checks: ([.[].checks[].checkId] | unique | length),
    grouped_checks: ([.[] | select(.packetId == "tuvren.kernel.protocol") | .checks[] | select((.claimIds | length) > 1)] | length)
  }
' spec/conformance/*/plans/*.json

jq -s '
  {
    files: length,
    rows: (map(.checkResults | length) | add),
    check_ids: ([.[].checkResults[].checkId] | unique | length),
    verdicts: ([.[].checkResults[].assertionResults[].status] | group_by(.) | map({status: first, count: length})),
    not_applied: ([.[].checkResults[].assertionResults[] | select(.when == "not_applied")] | length),
    with_packet_and_version: ([.[].checkResults[].details | select(.packetId and .planVersion)] | length)
  }
' reports/compatibility/evidence/certification-harness.*.json

jq --slurpfile old spec/kernel/legacy/authority-packet.json '
  [$old[0].conformancePlans[].path] as $legacy
  | [.entries[] | select(.classification == "authority-backed-conformance-covered")] as $covered
  | {
      total: (.entries | length),
      covered: ($covered | length),
      kernel_rows_naming_legacy_plans: ([
        $covered[]
        | select(.authorityPacket == "spec/kernel/authority-packet.json")
        | select(any(.conformancePlan | split("; ")[]; . as $path | $legacy | index($path) != null))
        | .claimId
      ] | unique | length)
    }
' .constitution/reports/epic-ad-docs-to-authority-coverage-matrix.json
```

### Build, dependency and policy audit

The product and architecture versions are v0.13.1 and v0.16.0. The physical and task stages are v0.51.2 and v0.53.1 (`.constitution/prd/changelog.yaml:1-6`, `.constitution/architecture/changelog.yaml:1-9`, `.constitution/tech-spec/changelog.yaml:1-16`, `.constitution/tasks/changelog.yaml:1-14`). The reviewed tree is schema 1. Its `prd` directory is the product authority for this audit. ADRs, owner rulings, explicit exclusions and staged transitions take precedence over a modernization suggestion. Machine authority stays with the port packets.

I compared 55 bill-of-materials rows with the relevant native lock, toolchain selection or direct declaration. All 46 settled rows matched the recorded pin or shared Nix revision. Four of nine assumed rows also have a matching direct declaration. Of the remaining five, four are future Bazel rule pins and one describes the failed unmodified trial in F-01. This checks the stated versions and declaration locations. It does not establish that every transitive dependency or platform works. The 37 verification entries expose 24 distinct `bun run` aliases, all present in `package.json`, plus concrete Nx invocations, a script invocation and the CI workflow path. Five live recipes are declared. All 24 positive layout entries resolve to a tracked path or descendant. `user.bazelrc` is explicitly marked absent.

| Boundary | Current evidence | Decision |
|---|---|---|
| TypeScript | `package.json:54-86` pins Bun 1.4.5, Nx 24.1.0, TypeScript 7.1.0-beta, Oxlint 1.96.0, Oxfmt 0.81.0, Biome 2.5.14, TypeSpec 1.18.0 and Workerd 1.20261203.1. `tsconfig.base.json:78-85` enables strict, verbatim modules, fallthrough and override checks and skips library checking. | `tools/scripts/typecheck-project.ts:46-65` runs the Bun source checker. Declaration generation uses the package build. `tools/scripts/lib/api-freeze-extractor.ts:19-41` already uses the new compiler interfaces. The [TypeScript 7.0 transition](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) and [7.1 API announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) explain why a 6.x dual pin is no longer the current design. Keep beta-to-stable validation separate from this audit. |
| Providers and tools | `bun.lock:434-442`, `:638` and `:990-992` match the installed provider v3, OpenAI 3.0.147, Anthropic 3.0.146, MCP 1.32.2, AI 6.0.342 and Ajv 8.20.0 surfaces used here. | The December refresh expressly retained V3 (`.constitution/tech-spec/changelog.yaml:45-61`). Check real typed requests against those local builds. Do not infer a need for a new provider strategy from a different upstream major. |
| Rust and storage | Rust 1.100.1, Tonic 0.14.9, Prost 0.14.6, Tokio 1.54.1 and Serde 1.0.229 in `rust-toolchain.toml:1-3` and `Cargo.lock:974-975`, `:1174-1175`, `:1332-1333` and `:1383-1384`. The shell declares PostgreSQL 17. | Preserve Cargo truth and service isolation. The earlier DE pin note at `.constitution/tasks/critical-path.md:220` has newer repository evidence. PostgreSQL uses relational rows under ADR-0067. Prior whole-blob measurements do not describe its current write path. |
| Additional ports | `go.work:1-9` suggests Go 1.27.3 and specifies a 1.24.7 language directive. `pyproject.toml:1-2` declares the workspace. `python/kernel/pyproject.toml:5` and `uv.lock:1-3` require Python 3.12 or later. `pubspec.yaml:1-12` and the ending SDK stanza of `pubspec.lock` make Dart 3.13 the resolved lock floor while the root permits 3.7 and newer compatible versions. | Distinguish the declared language floor from the reproducible toolchain. Native modules and lockfiles remain the source of versions through the Bazel transition. |
| Graph and lint migration | `.bazelversion:1` and `MODULE.bazel:18-39` pin Bazel 9.3.3 and `rules_rust` 0.75.0. `oxlint.config.ts:4-13` preserves the shipped preset and `oxfmt.config.ts:4-19` excludes the constitution and prose. | Keep the retained Biome alias until CB001 establishes replacement coverage. Keep Nx until same-revision parity and release rehearsal. Resolve F-02 with CC and the respective port owners before registering the planned rules. No package upgrade is recommended solely because a newer major exists. |

**Published artifacts.** The annotated `v0.5.0` tag resolves to the source target `32fe18d`. I checked version-specific npm metadata for all 20 non-private TypeScript packages, including the [SDK](https://registry.npmjs.org/@tuvren%2fsdk/0.5.0), [backend testkit](https://registry.npmjs.org/@tuvren%2fbackend-testkit/0.5.0), [core](https://registry.npmjs.org/@tuvren%2fcore/0.5.0) and [gRPC client](https://registry.npmjs.org/@tuvren%2fkernel-grpc-client/0.5.0). Every `gitHead` matches the full target, every export key set matches its manifest and each registry record advertises a provenance attestation. Eighteen packages declare a `~0.5.0` core peer. The exceptions are core itself and the standalone generated telemetry vocabulary. All internal runtime dependencies in the returned dependency maps resolve inside the version group. The preflight checks a peer range when present (`tools/scripts/publish-registry.ts:363-384`). A removed required peer deserves a negative control that distinguishes these two exceptions.

I streamed all 20 public versioned archives without extracting files to disk. Across 35 exported paths there are 70 distinct per-package output targets after collapsing duplicate condition destinations. All were present. A lexical walk from the typed exports visited 148 of 379 shipped declarations. It found no missing matched relative declaration or undeclared external package in that reachable set. The testkit alone has 40 reachable declarations in that walk. No archive was installed or executed. This confirms presence and basic reference closure only. D-09 covers consumer compilation. Registry attestation links do not by themselves verify provenance or current publisher settings.

**Contribution gate.** The repository already exercises pushes to `master` and pull requests (`.github/workflows/ci.yml:95-101`). The primary job installs from the frozen lock, tests Changesets, starts services and runs `bun run verify`. Pull requests additionally check direct changeset coverage at the base SHA (`:157-188`). The other job builds and tests the existing Bazel graph. Its actual test scope is the Rust kernel integration baseline, with TypeScript launcher builds (`:190-209`). The 180 minutes at `:116-122` is the main job’s timeout. Measure queue, setup, first actionable failure and total durations before dividing the job. The early Changesets test and the later base-SHA check have different purposes (D-02). These are the current owner-required checks in ADR-0069 decision 5. There is no inference about outside contribution eligibility from visibility alone.

**Release gate.** The separate release workflow uses manual dispatch and trusted publishing (`.github/workflows/release.yml:7-41,77-89`). F-03 addresses reproducible action revisions. The current Dependabot entries cover Bun, Cargo and GitHub Actions (`.github/dependabot.yml:1-6,59-78`). ADR-0069:21 defers the extra language ecosystems and CP004 schedules Bazel. Preserve that scope. The owner controls the rehearsal, real publication, post-propagation consumer and provenance checks, tag and release. The [npm trusted publishing requirements](https://docs.npmjs.com/trusted-publishers/) distinguish registry configuration from an OIDC permission in a file. No external settings were inspected or changed. Keep the fixed public version group and the project’s 0.x policy. A stable breaking change requires a minor release, while additive changes and fixes are patches under `.constitution/tech-spec/adrs/ADR-0069-public-release-discipline.md:16-21`.

<a id="proof"></a>

## User-facing proof map

These entry points are for a subsequent verification session. The audit did not execute them. Load `.envrc` via direnv. For a session needing PostgreSQL, start `bun run services:up` once and clean up with `bun run services:down` at the end. Keep commands sharing Cargo output sequential and separate regeneration from readers. Run the smallest relevant proof before widening to `bun run check`, `bun run verify:kernel` for kernel changes and `bun run verify` for broad readiness.

| User goal | Existing driver or target | What the current driver can show | Stronger proof still needed |
|---|---|---|---|
| Start a first turn and observe it | `bun run nx run host-repl:scenario` after the host build | Streaming scenario and terminal output through the runtime. This drive uses `createTuvrenRuntime`, while the separate batteries-included route proves `createTuvren`. | Hold a runner beyond the deadline and assert completion before release, A-07. |
| Approve, edit or reject a pending tool | `bun run nx run framework-runtime:test` and `runtime-api-callables-extended.json` | Call journal, pending IDs, same turn, new run and committed result order | Expired approval, a gated first call and an untouched second call, A-06 and A-08. |
| Inspect an earlier conversation | `bun run proving-host:scenario-sqlite-pinned` after `bun run nx run host-repl:build` | Reload and continuation in one SQLite file, then live text and headless output in a different file. Both are disposable. | List two remote pages, resume history after reopen and reject a sibling snapshot. A-02, I-01, I-05. |
| Compare event projections | `bun run nx run framework-runtime:test` and `bun run nx run framework-stream-sse:test` | The split test collects the canonical stream and serialized frames. Inspect `typescript/runtime/test/stream-adapters.test.ts:93-116`. | Check actual property presence and resumed hash identity, A-31. Keep branch progress separate, A-12. |
| Check agent handoff and approval accounting | `bun run nx run framework-runtime:test` and the AX003 shared plan | The current cases exercise a normal rejection, a handoff and a policy approval separately. | Inspect the tool count, typed result and audit record across their composition, A-32. |
| Inspect emitted telemetry | `bun run nx run framework-telemetry-otel:test` and the runtime package tests | The exporter mapping and runtime span presence are tested separately. Neither test checks the exported duration against the actual operation in D-01. | Time a provider request and a distinct runner phase. Check stable identities and the actual measured interval. |
| Replay a transcript | `bun run nx run host-repl:test`, and the built CLI’s `--headless --record` and `--replay` modes | JSONL inputs, outputs, canonical events and mismatch count | Check identity relationships after creation and status, A-16. Keep deterministic and live-provider cases distinct. |
| Share a durable backend | `bun run proving-host:scenario-postgres` and the kernel lanes | Reopened state, lease decisions, entry receipts and observed winner | Inspect both heads around a failure and independent writer orderings, A-04 and A-24. |
| Use provider tools and streaming responses | `bun run nx run providers-bridge-ai-sdk:test`, `bun run nx run runner-react:test`, `bun run nx run mcp-client:test` | Provider tests check intermediate options. MCP tests include real transports and inject malformed replies below the SDK. | Drive the pinned provider offline through the final request and response paths, then check continuity, invalid output and cancellation through the public client. See A-17 through A-20. |
| Integrate SDK, Rust gRPC and a local MCP server | `bun run proving-host:interop-smoke` | Rust-backed scenario matrix plus a text delta and a local stdio name check. The headless summary has booleans and a count. | Require the actual echo and negative controls in D-14. A-02 and A-19 require paging and invalid output through the real clients. |
| Reattach a session | `bun run nx run host-repl:test` and `typescript/host/repl/test/repl-serve-ws.e2e.test.ts` with its service prerequisites | Duplicate-free cursors, redelivery of the same invocation, one recorded fixture effect, a second open connection and a final assistant message | Compare the exact suffix after an approval, a throwing socket and a binary event. A-11, A-14, A-15, D-04. |
| Certify a foreign backend | `bun run nx run kernel-testkit:build` then `bun tools/scripts/backend-testkit-consumer-smoke.ts` | Installed entries, four profile inventories, activation and withholding on invalid controls | Class-shaped repositories, process/durable reachability and installed typing. E-02, A-26 and D-09. |
| Review compatibility | `bun run compatibility:check` and `bun run conformance` | Separate implementation, profile, assertion, provenance and applicable-set evidence | Invert one nested assertion and one packet association. D-03, D-06 and D-07. |

For a durable proof index, retain the exact target, revision, selected plan or test, expected observation and artifact path. Compact results live under `reports/compatibility/evidence/`. The CLI records transcripts at the selected `--record` destination. Logs default to `.cache/verification` and can be relocated with `VERIFY_LOG_DIR`. The CI upload covers failure or cancellation before the later PR changeset check. A successful verification run cleans its own log directory, so a permanent index should reference durable observations. The provider mapping example is at `typescript/providers/bridge-ai-sdk/test/ai-sdk-provider-bridge-provider-tools.test.ts:290-321`. Compare the transport and malformed reply cases at `typescript/tools/mcp-client/test/mcp-client.test.ts:247-318,388-395`. The reconnect case at `typescript/host/repl/test/repl-serve-ws.e2e.test.ts:579-630` and the durable read after process death at `:662-714` are separate. Neither proves reattachment after process death.

The five declared live recipes are at `.constitution/tech-spec/guidelines.md:202-252` and their service and scope limits at `:928-936`. Two recipe names share one driver. `tools/scripts/repl-host-interop-smoke.ts:401-436` requires a Rust-backed scenario matrix. The later headless check at `:313-349` observes a text delta and a mention of the tool name. D-14 identifies the false positive. The SQLite recipe checks a real delta at `tools/scripts/proving-host-sqlite-pinned.sh:13-19`. The recorded foreign probe at `.constitution/evidence/KRT-DN006/probe.log:1-15` reports 146/59, 65/58, 10/14 and 4/2 checks/kills for memory, base SPI, reopen and crash respectively. Those totals belong to that fixture and revision.

### Existing command routes

| Purpose | Exact route at this revision |
|---|---|
| Source quality and compilation | `bun run lint`, `bun run format:check`, `bun run typecheck`. `bun run format` is the writer. `bun run nx run-many -t build` and `bun run nx run-many -t test` are the declared graph-wide commands. For one project use e.g. `bun run nx run framework-runtime:typecheck`. |
| Authority and interoperability | `bun run docs:authority-freeze:check`, `bun run portability:check`, `bun run host-boundary:check`, `bun run api-freeze:check`, `bun run codegen`, `bun run interop-smoke`. The writing evidence refresh is `bun run compatibility:evidence`. It intentionally permits recording failing lanes and must stay separate from a passing gate. |
| Kernel iterations | Prefer `bun run verify:kernel`. Use `bun run verify:kernel:fresh` to establish uncached behavior. Until G-01 is resolved, the direct consumers need `bun run nx run kernel-typescript-conformance-adapter:build` first. |
| Rust | At the root, `cargo build -p tuvren-kernel-rust`, `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings` and `cargo fmt --all -- --check`. |
| Go | In `go/kernel`, `go build ./...`, `go test ./...`, `go vet ./...` and check that `gofmt -l .` is empty. |
| Python | At the root, `uv run --project python/kernel python -c "import tuvren_kernel"`, `uv run --project python/kernel pytest python/kernel/tests`, `uv run --project python/kernel ruff check python/kernel/src python/kernel/tests` and `uv run --project python/kernel ruff format --check python/kernel/src python/kernel/tests`. |
| Dart | In `dart/kernel`, `dart analyze`, `dart test`, `dart format --output=none --set-exit-if-changed .` and `dart analyze --fatal-infos`. |
| Release preparation | `bun run release-check`, `bun run changeset:check --base=<ref>`, `bun run publish:preflight` and owner-directed dry runs. Keep builds and generated inputs aligned. The full `verify` gate remains binding. |

The routing sources are `package.json:16-51`, `tools/scripts/check.ts:87-145`, `tools/scripts/verify.ts:521-765`, `go/kernel/project.json:8-33`, `python/kernel/project.json:8-45`, `dart/kernel/project.json:8-45`, `rust/kernel/project.json:8-31` and the guideline front matter. Historical warm and cold examples in `docs/perf-benchmarks.md:3-8` and `:55-106` predate current verification work. A new measurement should report cold and repeat runs, selected graph, cache hits, hardware, active services and load alongside elapsed time. The repo explicitly defers hard performance and operability thresholds.

<a id="assumptions"></a>

## Category J record-by-record audit

The source of each record below is its named stage file at this revision. I used the structured field value, including quoted `certainty: "assumed"`. The layout preview’s INFO-CERT totals independently agree with the inventory. The 84 prioritized findings and the 123 record dispositions are different views of the evidence. They must not be added together.

| Primary record family | Settles in stated scope | Contradicts | Partial or unresolved | Assumed total |
|---|---:|---:|---:|---:|
| Capabilities | 40 | 12 | 16 | 68 |
| Logical boundaries | 10 | 10 | 9 | 29 |
| Contract sidecars | 14 | 0 | 4 | 18 |
| Data-model sidecars | 3 | 2 | 3 | 8 |
| **Total** | **67** | **24** | **32** | **123** |

The remaining 291 consist of 32 product constraints, 21 architectural flows, 73 ADRs, nine stack rows and 156 ticket records. All are identified below. The five open capabilities are CAP-003 and CAP-026 through CAP-029, governed by OD-01 and OD-02. The tenant-offboarding flow is open under OD-03. These are excluded from the assumed denominator. Open product choices remain open even when code supports a narrower operation.

**How to use each row.** “Settles” means the repository answers the stated question at the scope given. It is a candidate for `repository` evidence in the owning stage. “Contradicts” identifies the specific clause to reconcile, even if the rest of the record is delivered. “Partial” preserves an unknown, deliberate deferral or insufficient proof. These dispositions do not change formal certainty. Sidecars frequently require a closeout naming a plan, package test or live recipe. Treat each as a pointer, retain that formal condition and link the indicated evidence through the owner. A mechanism can be present while a separate behavior is defective. Prioritize the linked issue in that case.

For a standalone evidence link, the default is a small, low-risk owning-stage correction with high confidence in the cited source. For a contradiction or partial result, use the linked case’s impact, effort and risk. If there is no linked implementation case, estimate only the evidence or wording review as S and LOW risk. The unresolved behavior itself has no implied estimate.

### Capabilities

The record column gives the exact certainty line in `.constitution/prd/capabilities.yaml`. The implementation and test or plan anchors are relative to the repository root.

| Record and line | Disposition | Evidence, scope and route |
|---|---|---|
| `CAP-001:10` | **Settles** | Input, manifest and lineage are committed, then a second host reads and continues the same persisted thread. This establishes the durable TypeScript path. `typescript/runtime/src/lib/runtime-core-state-commit.ts:165-215`, `typescript/host/repl/src/lib/repl-scenarios.ts:561-624`, `typescript/host/repl/project.json:76-90` |
| `CAP-002:20` | **Settles** | Parent-linked checkpoints and an archival branch retain inspectable prior state. See A-01 and A-04 for two edge conditions. `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:977-1000`, `typescript/runtime/test/runtime-core.turn-linking.test.ts:104-196`, `typescript/kernel/runtime/test/runtime-kernel-rollback.test.ts:165-215` |
| `CAP-004:51` | **Settles** | An approval replaces the execution attempt and preserves the user-facing turn ID. Same-signal recovery also has a shared check. `typescript/runtime/src/lib/runtime-core-execution-session.ts:201-232`, `typescript/runtime/test/runtime-core.approval-basics.test.ts:238-273`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:581-618` |
| `CAP-005:61` | **Partial** | Interrupted-batch recovery distinguishes completed and missing IDs. Universal safe recovery remains qualified by A-24 and the transitional native fault points. `typescript/runtime/src/lib/runtime-core-recovery-plan.ts:480-523`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:621-702`, `typescript/conformance-adapter/src/framework-adapter-recovery-scenarios.ts:367-497` |
| `CAP-006:71` | **Settles** | The checkpoint predicate includes nondeterministic and side-effecting work. Before-commit and lost-ack plans check progress and heads with nondeterministic steps. `typescript/kernel/runtime/src/lib/runtime-kernel-lineage.ts:475-489`, `typescript/kernel/runtime/src/lib/runtime-kernel-runs.ts:209-215`, `spec/conformance/kernel/plans/kernel-restart-recovery-syscall.json:651-679`, `spec/conformance/kernel/plans/kernel-restart-recovery-syscall.json:1352-1375` |
| `CAP-007:82` | **Settles** | Manifest counters and message order survive reversed parallel completions and reconstructed batches in the reviewed cases. `typescript/runtime/src/lib/context-manifest.ts:155-199`, `typescript/runtime/test/runtime-core.tool-failures.test.ts:328-432`, `typescript/runtime/test/runtime-core.recovery.test.ts:712-750` |
| `CAP-008:93` | **Partial** | Stored running, pause and terminal status exist. A deliberately failed terminal write leaves the last committed status running while the handle reports failure and secondary diagnostics. Keep those facts separate. `typescript/runtime/src/lib/runtime-core-status.ts:162-218`, `typescript/runtime/test/runtime-core.approval-lifecycle.test.ts:174-182`, `typescript/runtime/test/runtime-core.lifecycle.test.ts:712-745` |
| `CAP-009:104` | **Partial** | The evaluator receives a compact manifest. Active messages have already been read before that decision. C-04 quantifies the narrower repeat-read issue. `typescript/runtime/src/lib/context-manifest.ts:155-199`, `typescript/runtime/src/lib/runtime-core-loop.ts:334-347`, `typescript/runtime/src/lib/runtime-core-loop.ts:394-397` |
| `CAP-010:115` | **Settles** | The runtime can checkpoint a context rewrite while retaining earlier hashes and project a reduced view on handoff. `typescript/runtime/src/lib/runtime-core-context-ops.ts:183-278`, `typescript/runtime/test/runtime-core.handoff-runner.test.ts:488-564` |
| `CAP-011:126` | **Settles** | A shared scenario compares the earlier and rewritten contexts and what the next runner sees. `typescript/conformance-adapter/src/framework-adapter-provider-scenarios.ts:828-888`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:396-458` |
| `CAP-012:137` | **Settles** | ReAct normalizes the supported reasoning, text, file, structured and tool families. This is a content-model finding. A-15 and A-18 limit other projections. `typescript/runners/react/src/lib/react-runner-stream-support.ts:495-587`, `typescript/runners/react/test/react-runner.integration.test.ts:426-625`, `typescript/runners/react/test/react-runner.test.ts:756-826` |
| `CAP-013:148` | **Contradicts** | Ordinary tool results are staged and fed back, while an unvisited sequential sibling can vanish before feedback. See A-08. `typescript/runtime/src/lib/tool-execution-staging.ts:383-402`, `typescript/runtime/test/runtime-core.approval-basics.test.ts:282-317`, `typescript/runtime/src/lib/tool-execution.ts:442-454`, `typescript/runtime/test/runtime-core.approval-basics.test.ts:396-452` |
| `CAP-014:159` | **Settles** | Completed siblings are staged before the batch ends and the cold path selects missing IDs. This is distinct from the ordinary pause in A-08. `typescript/runtime/test/runtime-core.parallel-batching.test.ts:782-804`, `typescript/runtime/src/lib/runtime-core-iteration.ts:719-742`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:621-702` |
| `CAP-015:169` | **Contradicts** | Direct tool-schema rejection is covered. A plain helper without a host validator can yield unconditional success. A-23 and F-01 track the deferred path. `typescript/sdk/src/lib/schema-authoring.ts:382-393`, `typescript/runtime/src/lib/tool-execution-validation.ts:138-165`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1930-1947` |
| `CAP-016:279` | **Contradicts** | The test stops at the first sequential gate. The continuation visits only the pending subset. A-08 gives the missing schedule. `typescript/runtime/test/runtime-core.tool-batching.test.ts:317-332`, `typescript/runtime/src/lib/tool-execution-batch.ts:119-121`, `typescript/runtime/src/lib/runtime-core-tool-resume.ts:424-429` |
| `CAP-017:289` | **Settles** | Approve, edit and reject operate on the same turn with decisions bound to pending call IDs. `typescript/runtime/src/lib/tool-execution-resolution.ts:345-423`, `typescript/runtime/test/runtime-core.approval-decisions.test.ts:192-225`, `typescript/runtime/test/runtime-core.approval-decisions.test.ts:441-506`, `typescript/runtime/test/runtime-core.approval-basics.test.ts:247-273` |
| `CAP-018:299` | **Settles** | The handle and approval request expose pending work and completed siblings to a host. `typescript/runtime/src/lib/runtime-execution-handle.ts:379-388`, `typescript/runtime/src/lib/tool-execution-batch.ts:76-85`, `typescript/runtime/test/runtime-core.approval-basics.test.ts:396-451` |
| `CAP-019:309` | **Settles** | A public handle starts, streams, steers, cancels and accepts approvals. Downstream lifecycle limitations appear in A-06 through A-14. `typescript/runtime/src/lib/runtime-execution-handle.ts:113-194`, `typescript/runtime/src/lib/runtime-execution-handle.ts:428-499`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:460-512` |
| `CAP-020:319` | **Settles** | Canonical events are emitted and projected. A-31 limits fresh-start property presence across projections. E-01 limits strict schema interchange. `typescript/runtime/src/lib/runtime-core-events.ts:316-365`, `typescript/runtime/test/stream-adapters.test.ts:55`, `typescript/runtime/test/stream-adapters.test.ts:373`, `typescript/runtime/src/lib/runtime-core-startup.ts:269-278` |
| `CAP-021:329` | **Settles** | The public runner selects streaming and generate modes with the same canonical outward vocabulary. A-21 limits one direct structured-output case. `typescript/runners/react/src/lib/react-runner.ts:505-539`, `typescript/runners/react/test/react-runner.integration.test.ts:380-424`, `typescript/runners/react/test/react-runner.integration.test.ts:795-862` |
| `CAP-022:340` | **Settles** | Steering is incorporated between iterations and keyed persistence has memory and SQLite coverage. `typescript/runtime/src/lib/runtime-core-state-commit.ts:247-313`, `typescript/runtime/test/admission-key-persistence.test.ts:439-514` |
| `CAP-023:410` | **Settles** | Hooks and wrappers observe and influence execution, including a short-circuit and a checkpointed around-model hook. `typescript/runtime/src/lib/extension-runtime.ts:313-364`, `typescript/runtime/test/runtime-core.hooks.test.ts:170-224`, `typescript/runners/react/test/react-runner-around-model.integration.test.ts:415-476` |
| `CAP-024:420` | **Settles** | Named extensions maintain separate state and expose declared outputs. Checkpointed around-model state is independently exercised. `typescript/runtime/src/lib/extension-runtime.ts:90-116`, `typescript/runtime/src/lib/context-manifest.ts:213-231`, `typescript/runtime/test/runtime-core.around-tool-approval.test.ts:738-815`, `typescript/runners/react/test/react-runner-around-model.integration.test.ts:415-476` |
| `CAP-025:430` | **Partial** | Context and loop policies, prompt contributions and tool wrappers exist. Clarify whether the separate renderer and whole batch executor in the design are intended public replacements. `typescript/core/src/lib/runtime-contract-shapes.ts:767-812`, `typescript/runners/react/src/lib/react-runner.ts:836-850`, `typescript/runtime/src/lib/tool-execution-single.ts:510-511`, `docs/KrakenFrameworkSpecification.md:1154-1163`, `docs/KrakenFrameworkSpecification.md:1188-1199`, `docs/KrakenFrameworkSpecification.md:1981-1991` |
| `CAP-030:503` | **Partial** | Neutral prompt and provider contracts exist. ReAct also reads provider-specific redaction and bridge diagnostic keys. Resolve the coupling with A-18. `spec/providers/typespec/main.tsp:177-224`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge.ts:1021-1049`, `typescript/providers/provider-api/test/provider-api.test.ts:181-321`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:53-65`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:345-352` |
| `CAP-031:514` | **Contradicts** | The ordinary round trip exists, but the streamed diagnostic copy can displace legitimate continuity data. See A-18. `typescript/runners/react/test/conversation-state.continuity-round-trip.test.ts:154`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:87-116` |
| `CAP-032:605` | **Partial** | The glossary and API naming gate anchor the vocabulary. No observed comprehension study establishes whether new builders can explain the model unaided. `.constitution/prd/glossary.yaml:2-41`, `typescript/kernel/protocol/src/lib/kernel-types.ts:311-368`, `tools/scripts/kraken-surface-gate.ts:321-346` |
| `CAP-033:441` | **Settles** | Runner registration, selection and explicit inheritance are exercised with more than one runner. `typescript/runtime/src/lib/runner-registry.ts:49-76`, `typescript/runtime/src/lib/runtime-core-iteration.ts:804-838`, `typescript/runtime/test/orchestration-runtime.test.ts:194-315` |
| `CAP-034:452` | **Settles** | ReAct is a concrete selectable baseline. Additional shipped runners remain outside the current product scope. `typescript/runners/react/src/lib/react-runner.ts:1107-1115`, `typescript/runners/react/test/react-runner.integration.test.ts:380-424`, `.constitution/tech-spec/adrs/ADR-0014-the-framework-is-driver-oriented-and-react-is-the-initi.md:8-14` |
| `CAP-035:524` | **Settles** | The kernel defines language-neutral packets and bindings, and TypeScript and Rust exercise common obligations. That establishes the seam within the tested selection. `spec/kernel/authority-packet.json:102-116`, `tools/conformance/meta-conformance/codec.test.ts:12-44` |
| `CAP-036:534` | **Settles** | The engine loads shared plans and records independent raw results. Certification applies only to explicitly selected profiles. `tools/conformance/harness/core/run-plans.ts:101-162`, `tools/conformance/certification/certified-projects.json:2`, `reports/compatibility/compatibility-matrix.json:2117-2140` |
| `CAP-037:544` | **Contradicts** | One host adapter grades a fixture-only verdict and another sizes an expected result from the reply. The kernel migration has not removed these framework exceptions. `typescript/conformance-adapter/src/framework-adapter-session.ts:707-739`, `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:771-790`, `.constitution/tasks/changelog.yaml:387-389` |
| `CAP-038:554` | **Partial** | The foreign TypeScript backend is useful evidence. A clean implementation in a new language without consulting runner conventions has not been demonstrated. Exploratory comparison classifications still reside in code. `.constitution/evidence/KRT-DN006/probe.log:1-15`, `tools/conformance/harness/core/observation-comparison.ts:239-285`, `tools/conformance/meta-conformance/disagreements.ts:493` |
| `CAP-039:41` | **Settles** | Kernel enumeration is capability-gated with typed opt-out. Distinguish basic compliance from the stricter full memory profile and keep A-03 visible. `typescript/kernel/runtime/src/lib/runtime-kernel.ts:615-645`, `spec/conformance/kernel/plans/kernel-protocol-extended-syscall.json:4733-4859`, `spec/conformance/kernel/profiles.json:4-17` |
| `CAP-040:179` | **Settles** | Typed synchronous helpers handle the principal authoring forms including Zod compatibility and Standard Schema. This establishes authoring only. See A-23 for validation. `typescript/sdk/src/lib/schema-authoring.ts:296-335`, `typescript/sdk/test/schema-authoring.test.ts:279-313`, `typescript/sdk/test/schema-authoring.test.ts:548-625` |
| `CAP-041:189` | **Settles** | Tool discovery and conversion exist on both supported transports. A-19 and A-20 bound error and cancellation fidelity. `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:131-147`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:367-386`, `typescript/tools/mcp-client/test/mcp-client.test.ts:247-345` |
| `CAP-042:350` | **Settles** | Started handles expose ordinary success and failure as structured results. Explicit running cancellation rejects with `execution_cancelled`. Approval replaces a paused handle. Orchestration pre-start rejection is specified. A-07 limits progress. `typescript/runtime/src/lib/runtime-execution-handle.ts:295-364`, `typescript/runtime/src/lib/orchestration-runtime.ts:109-131`, `spec/conformance/engine/plans/runtime-api-callables.json:202-264`, `spec/conformance/engine/plans/runtime-api-orchestration.json:22-36`, `spec/host/bindings/typescript.md:38-46` |
| `CAP-043:360` | **Contradicts** | Local filtering exists. The supported Rust route can repeat page one and the memory implementation can skip timestamp ties. See A-02 and A-03. `typescript/runtime/test/durable-reads.test.ts:69-141`, `typescript/runtime/src/lib/durable-reads.ts:189-227`, `rust/kernel-grpc-service/src/lib.rs:470-496` |
| `CAP-044:370` | **Settles** | The host API returns branches for the requested thread, including a scoped isolation check. `typescript/runtime/src/lib/runtime-core.ts:567-569`, `typescript/conformance-adapter/src/framework-adapter-runtime-scenarios.ts:207-228`, `typescript/runtime/test/durable-reads.scope-isolation.test.ts:184-190` |
| `CAP-045:380` | **Partial** | A lineage walk guards explicit-node reads. The promoted case requests the current root. Add a populated historical non-head and a sibling rejection to substantiate the full claim. `typescript/runtime/src/lib/durable-reads.ts:246-290`, `typescript/runtime/src/lib/durable-reads.ts:303-335`, `typescript/conformance-adapter/src/framework-adapter-runtime-scenarios.ts:252-272`, `typescript/runtime/test/durable-reads.test.ts:270-286` |
| `CAP-046:390` | **Contradicts** | The iterator walks newest first. Its opaque `before` input has no public producer, contrary to the flow’s next-cursor handoff. See I-01. `typescript/core/src/lib/runtime-execution-contract-shapes.ts:329-332`, `typescript/runtime/src/lib/durable-reads.ts:338-354`, `.constitution/architecture/flows/flow-host-lists-threads-reads-state.md:30-33` |
| `CAP-047:400` | **Settles** | Host-visible branch messages and erased markers are decoded without requiring direct store access. Same-ID scope separation is tested. `typescript/runtime/src/lib/durable-reads.ts:498-540`, `typescript/runtime/src/lib/durable-reads.ts:545-629`, `typescript/host/repl/test/repl-shell.test.ts:172-213`, `typescript/runtime/test/durable-reads.scope-isolation.test.ts:326-351` |
| `CAP-048:564` | **Settles** | The first-turn factory accepts supplied backend, runner and kernel. It creates the registry and runtime. Custom registry and runtime composition use the curated advanced entry. Historical installed proof covers the ordinary path. `typescript/sdk/src/lib/create-tuvren.ts:336-397`, `typescript/sdk/test/create-tuvren.test.ts:185-217`, `typescript/conformance-adapter/src/framework-adapter-batteries-included.ts:182-229`, `.constitution/evidence/KRT-BN007/worker-validation.md:35-48`, `typescript/sdk/src/advanced.ts:30-40`, `.constitution/tech-spec/adrs/ADR-0059-sdk-advanced-composition-surface-and-kernel-grpc-client-leaf.md:22` |
| `CAP-049:574` | **Settles** | Core subpaths, SDK exports and current leaf peer declarations support a single shared primitive dependency. Installation behavior still depends on the consumer. Keep the missing-peer negative control in the release review. `typescript/core/package.json:17-82`, `typescript/sdk/package.json:17-43`, `typescript/providers/bridge-ai-sdk/package.json:36-41`, `tools/scripts/publish-registry.ts:356-384` |
| `CAP-050:584` | **Settles** | The headless CLI consumes line-delimited commands through the same shell path and emits structured results. `typescript/host/repl/src/cli.ts:450-480`, `typescript/host/repl/src/lib/repl-headless-mode.ts:157-189`, `typescript/host/repl/test/repl.test.ts:2711-2798` |
| `CAP-051:594` | **Contradicts** | Recording and fresh-instance replay are implemented. Generated IDs make an ordinary status transcript compare unequal. See A-16. `typescript/host/repl/test/repl.test.ts:2906-2969`, `typescript/host/repl/src/lib/repl-replay.ts:353-403`, `typescript/host/repl/src/lib/repl-shell.ts:408-419` |
| `CAP-052:615` | **Partial** | Structured operational records exist. Run and provider-call labels do not consistently denote those operations, and the closed lineage shape is stale. D-01 and E-01 give the limits. `typescript/runtime/src/lib/runtime-core-telemetry.ts:396-446`, `typescript/runtime/src/lib/runtime-core-execution-controller.ts:555-580`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:48-83` |
| `CAP-053:625` | **Settles** | The vendor-neutral sink and separate OpenTelemetry exporter are exercised independently of the kernel. `typescript/core/src/telemetry/index.ts:75-118`, `typescript/telemetry/otel/src/lib/otel-telemetry-sink.ts:87-137`, `typescript/telemetry/otel/test/otel-telemetry-sink.test.ts:27-94` |
| `CAP-054:668` | **Contradicts** | Approval work can run before the original deadline is checked, and a pending promise can outlive the handle’s promised stop. See A-06 and A-07. `typescript/runtime/src/lib/runtime-core-execution-session.ts:462-466`, `typescript/runtime/src/lib/runtime-core-runner-support.ts:302-312`, `typescript/runtime/test/runtime-core.execution-bounds.test.ts:403-443` |
| `CAP-055:679` | **Partial** | Dedicated screening and synthetic absence checks cover specific surfaces and examples. Separate header, bridge, error and static-turn probes cannot substantiate an absolute guarantee for arbitrary payloads. `typescript/runtime/src/lib/telemetry-secret-screening.ts:52-95`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-utils.ts:673-694`, `typescript/conformance-adapter/src/framework-adapter-secret-isolation.ts:212-276`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:252-289` |
| `CAP-056:199` | **Contradicts** | A registry can represent aliases, but the provider result path drops an explicit capability ID in event attribution. A-22 is the concrete exception. `typescript/runtime/src/lib/capability-registry.ts:50-101`, `typescript/runtime/test/capability-registry.test.ts:83`, `typescript/runners/react/src/lib/react-runner-prompt.ts:298-315`, `typescript/runtime/src/lib/runtime-core-iteration.ts:386-415` |
| `CAP-057:209` | **Settles** | Four execution classes use two observation-flag combinations. The server has full control while client and both provider classes share reduced flags. The classes still distinguish ownership. `typescript/core/src/lib/capability-shapes.ts:65-84`, `typescript/runtime/src/lib/capability-attribution.ts:35-76`, `typescript/runtime/test/invocation-lifecycle.observation-taxonomy.test.ts:449-524` |
| `CAP-058:219` | **Contradicts** | The product says only native tools have provider ownership. The plan and implementation also assign mediated calls to the provider. Align the product wording with the established classes. `spec/core/artifacts/json-schema/CapabilityInvocationAttribution.json:14-18`, `spec/conformance/providers/plans/provider-mediated-execution-class.json:9-33`, `typescript/runtime/src/lib/runtime-core-iteration.ts:386-396` |
| `CAP-059:229` | **Partial** | Alternative configurations are possible. The basic resolver deliberately overwrites one candidate by ID and does not establish selection among concurrent candidates. See I-02. `typescript/runtime/src/lib/binding-resolver.ts:171-196`, `typescript/runtime/test/binding-resolver.test.ts:195-213` |
| `CAP-060:239` | **Partial** | Two decision seams exist for local tools. Supplied context and provider-specific admission do not demonstrate the complete set of dimensions in the product statement. See I-02. `typescript/runtime/src/lib/runtime-core-runner.ts:228-266`, `typescript/runtime/src/lib/tool-execution-resolution.ts:120-155`, `typescript/runners/react/src/lib/react-runner-prompt.ts:275-325` |
| `CAP-061:249` | **Settles** | Canonical event attribution identifies execution class, observation limits and ownership, with a separate alias correction in A-22. `typescript/runtime/src/lib/capability-attribution.ts:35-76`, `spec/conformance/tools/plans/capability-orchestration-integration.json:106-153`, `spec/conformance/tools/plans/capability-orchestration-integration.json:178-280` |
| `CAP-062:259` | **Settles** | MCP is classified by endpoint and binding across execution classes. The real mediated provider path remains broken independently of classification. See A-17. `spec/core/artifacts/json-schema/EndpointKind.json:14`, `typescript/runtime/src/lib/binding-resolver.ts:106-145`, `spec/conformance/tools/plans/tuvren-client-execution-class.json:126-150`, `typescript/providers/bridge-ai-sdk/test/ai-sdk-provider-bridge-provider-proofs.test.ts:493-551` |
| `CAP-063:269` | **Settles** | Client dispatch tracks availability, leases and stale replies with bounded observation. Environmental execution remains host-owned. `typescript/runtime/src/lib/client-endpoint-boundary.ts:68-190`, `typescript/runtime/test/runtime-core.client-endpoint.test.ts:290-354`, `spec/conformance/tools/plans/tuvren-client-execution-class.json:58-123` |
| `CAP-064:689` | **Settles** | All three first-party TypeScript stores bind scope at construction. Tenant identity and routing remain the host’s responsibility. `typescript/kernel/backends/memory/src/lib/memory-backend.ts:982-987`, `typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts:958-969`, `typescript/kernel/backends/postgres/src/lib/postgres-backend.ts:869-881`, `typescript/runtime/test/durable-reads.scope-isolation.test.ts:288-323` |
| `CAP-065:699` | **Settles** | Same-content isolation is exercised in a shared memory store, a shared PostgreSQL schema and a common SQLite base path with distinct files per scope. Retain DQ’s physical-sharing qualification. `typescript/kernel/backends/memory/test/backend-memory.scope-isolation.test.ts:201-237`, `typescript/kernel/backends/sqlite/test/backend-sqlite.scope-isolation.test.ts:212-252`, `typescript/kernel/backends/postgres/test/backend-postgres.scope-isolation.test.ts:225-265`, `.constitution/tasks/critical-path.md:270`, `typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts:374-397` |
| `CAP-066:709` | **Settles** | Capability-gated reachability and lease-based protection are exercised on supported stores. Retention policy is host-owned. A-04 limits whether a sweep can start. `typescript/kernel/runtime/src/lib/runtime-kernel.ts:407-434`, `typescript/kernel/backends/shared/src/lib/backend-invariant-reclamation.ts:332-354`, `typescript/kernel/runtime/test/runtime-kernel-reclamation.test.ts:271-393`, `spec/conformance/kernel/plans/kernel-reclamation-syscall.json:1596`, `spec/conformance/kernel/plans/kernel-reclamation-syscall.json:1128` |
| `CAP-067:719` | **Partial** | Configured host key disposal preserves lineage and affects the intended scope. The kernel observes ciphertext only. End-to-end evidence for every client, MCP and tool-result family remains incomplete. `typescript/sdk/src/lib/create-tuvren.ts:113-120`, `typescript/sdk/test/payload-codec.crypto-shredding.test.ts:121-207`, `typescript/sdk/test/conversation-state.shreddable-continuity.test.ts:141-199`, `typescript/sdk/test/tenant-offboarding.test.ts:198-253` |
| `CAP-068:729` | **Contradicts** | The absolute product guarantee exceeds the settled rule. A replacement owner may redispatch an unresolved call with its original key. External deduplication remains a peer obligation. See H-01. `.constitution/tech-spec/adrs/ADR-0052-side-effect-once-under-preemption-idempotency-envelope.md:18-22`, `.constitution/tech-spec/adrs/ADR-0065-idempotency-identity-is-call-identity-not-authority-epoch.md:25-35`, `typescript/runtime/test/runtime-core.recovery.test.ts:644-751`, `.constitution/evidence/KRT-CR005/m5-conformance-summary.md:3-13` |
| `CAP-069:740` | **Partial** | Independent history reconstruction and cache-neutral behavior are tested. Replay of all supported streamed continuity values is still qualified by A-18. `typescript/runners/react/test/conversation-state.reconstruct-from-dag.test.ts:144`, `typescript/runners/react/test/conversation-state.cache-correctness-neutral.test.ts:185`, `typescript/runners/react/test/conversation-state.cache-correctness-neutral.test.ts:238` |
| `CAP-070:751` | **Partial** | Registry metadata for all 20 packages at 0.5.0 matches `32fe18d`. Experimental markers and an older installed-consumer proof exist. Freeze reachability and a release-matched installed consumer remain qualified by D-08 and D-09. `.constitution/evidence/KRT-BN004/provenance.md:3-16`, `.constitution/evidence/KRT-BN007/worker-validation.md:35-48`, `typescript/sdk/package.json:3`, `tools/scripts/api-freeze-gate.ts:180-225`, `typescript/core/src/capabilities/index.ts:24-46` |
| `CAP-071:636` | **Settles** | Operational delivery is distinct from content persistence. Throwing synchronous sink callbacks are isolated. Backpressure remains destination-owned. `typescript/runtime/src/lib/runtime-core-telemetry.ts:262-274`, `typescript/runtime/src/lib/runtime-core-telemetry.ts:328-365`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:196-249` |
| `CAP-072:647` | **Settles** | Hosts configure destinations at construction. Existing routing checks compare terminal phase and event types. Durable byte equivalence across every pairing is unproven. `typescript/sdk/src/lib/create-tuvren.ts:376-385`, `typescript/runtime/test/runtime-core.telemetry.test.ts:348-436`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:156-249` |
| `CAP-073:658` | **Partial** | A destination interface and OpenTelemetry sink exist. Hosts supply export and storage. Ready-made persistent adapters are expressly deferred by ADR-0058. `.constitution/tech-spec/adrs/ADR-0058-construction-time-funnel-routing-telemetry-destination.md:18`, `typescript/core/src/telemetry/telemetry-destination.ts:87-138`, `typescript/telemetry/otel/src/lib/otel-telemetry-sink.ts:87-137` |

### Logical boundaries

Each record number includes the certainty line in `.constitution/architecture/boundaries.yaml`. The 68 communication edges are context for the ownership judgments, especially the BND-29 to BND-25 handoff.

| Record and line | Disposition | Evidence, scope and route |
|---|---|---|
| `BND-01:30` | **Partial** | Handle replacement, inbound routing and session redelivery exist. The intended link-loss isolation has a synchronous-send counterexample. See A-11 and A-14. `typescript/host/session/src/lib/duplex-session-binding.ts:691-784`, `typescript/host/remote-session/src/lib/remote-client-session.ts:586-627`, `spec/conformance/engine/plans/host-session.json:168-265` |
| `BND-02:56` | **Settles** | The curated primitive package and SDK factory are distinct. The advanced composition export and gRPC leaf are authorized additions. `typescript/core/package.json:17-82`, `typescript/sdk/src/index.ts:41-92`, `typescript/sdk/src/advanced.ts:30-40`, `.constitution/tech-spec/adrs/ADR-0059-sdk-advanced-composition-surface-and-kernel-grpc-client-leaf.md:22-25` |
| `BND-03:88` | **Contradicts** | The shared shell owns lifecycle and durable reads. A-06, A-07 and I-01 contradict the full bounds and history handoff claims. `typescript/runtime/src/lib/runtime-core-execution-controller.ts:399-411`, `typescript/runtime/src/lib/runtime-core-execution-session.ts:462-466`, `typescript/runtime/src/lib/durable-reads.ts:338-354` |
| `BND-04:113` | **Contradicts** | ReAct chooses loop actions. The runtime rejects a runner-returned approval pause and constructs that pause in shared tooling. Correct the attribution of this specific decision. `typescript/runners/react/src/lib/react-runner.ts:255-268`, `typescript/runtime/src/lib/runtime-core-runner-result.ts:29-74`, `typescript/runtime/src/lib/runtime-core-runner.ts:440-474`, `typescript/runtime/test/runtime-core.approval.test.ts:113-165` |
| `BND-05:134` | **Settles** | The shared context machinery materializes checkpointed rewrites and a manifest. See C-04 for excess reads. `typescript/runtime/src/lib/runtime-core-context-ops.ts:183-278`, `typescript/runtime/src/lib/context-manifest.ts:155-199`, `spec/conformance/engine/plans/runtime-api-lifecycle-extended.json:396-458` |
| `BND-06:160` | **Settles** | Hook, wrapper and extension-state ownership appears in named modules and tests for stored exports. `typescript/runtime/src/lib/extension-runtime.ts:313-364`, `typescript/runtime/test/runtime-core.around-tool-approval.test.ts:738-815`, `typescript/runners/react/test/react-runner-around-model.integration.test.ts:415-476` |
| `BND-07:180` | **Contradicts** | The translation boundary exists. The mediated model and streamed continuity paths contradict full fidelity in A-17 and A-18. `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge.ts:604-611`, `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-stream.ts:904-923`, `typescript/runners/react/src/lib/react-runner-stream-support.ts:87-117` |
| `BND-08:204` | **Contradicts** | The gateway owns staging and decisions. A-08, A-23 and A-32 expose differences in ordered progress, validation and server call accounting. `typescript/runtime/src/lib/tool-execution-batch.ts:108-159`, `typescript/runtime/src/lib/tool-execution-validation.ts:132-165`, `typescript/runtime/src/lib/tool-execution-staging.ts:383-402`, `typescript/runtime/src/lib/tool-execution-resolution.ts:158-176` |
| `BND-09:220` | **Settles** | A single tagged normalizer adapts the supported synchronous schema forms. Distinguish the separate helper validity obligation in A-23. `typescript/sdk/src/lib/schema-authoring.ts:204-220`, `typescript/sdk/src/lib/schema-authoring.ts:296-335`, `typescript/sdk/test/schema-authoring.test.ts:548-625` |
| `BND-10:235` | **Partial** | Explicit, extension and MCP definitions reach the tool registry. The capability registry is distinct, with no production construction found in runtime, SDK or ReAct. See I-02 and H-02. `typescript/sdk/src/lib/create-tuvren.ts:282-297`, `typescript/runtime/src/lib/tool-registry.ts:169-186`, `typescript/tools/mcp-client/src/lib/mcp-tool-source.ts:356-374`, `.constitution/architecture/boundaries.yaml:227`, `typescript/runtime/src/lib/capability-registry.ts:50-101` |
| `BND-11:255` | **Partial** | Both MCP transports, listing and translation exist. The actual SDK can preempt the intended validation outcome and misses the turn signal. See A-19 and A-20. `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:131-167`, `typescript/tools/mcp-client/src/lib/mcp-sdk-client.ts:205-248`, `typescript/tools/mcp-client/test/mcp-client.test.ts:247-345` |
| `BND-12:274` | **Partial** | The registry represents multiple named surfaces. Per-declaration identity is lost later in the event path. See A-22. `typescript/runtime/src/lib/capability-registry.ts:50-97`, `typescript/runtime/src/lib/capability-registry.ts:89-101`, `typescript/runtime/test/capability-registry.test.ts:183`, `typescript/runtime/src/lib/runtime-core-iteration.ts:391-396` |
| `BND-13:298` | **Contradicts** | The described contextual candidate selector differs from the current one-entry resolver and its explicit overwrite test. See I-02. `typescript/runtime/src/lib/binding-resolver.ts:171-193`, `typescript/runtime/test/binding-resolver.test.ts:195-213`, `typescript/core/src/lib/capability-shapes.ts:128-137` |
| `BND-14:319` | **Partial** | Exposure and invocation checks exist. The implemented context varies by execution class. See I-02 before expanding the claim. `typescript/runtime/src/lib/runtime-core-runner.ts:228-266`, `typescript/runtime/src/lib/tool-execution-resolution.ts:120-155`, `typescript/runners/react/src/lib/react-runner-prompt.ts:298-325` |
| `BND-15:340` | **Contradicts** | The boundary itself mixes attempt and logical identities. Client dispatch uses the latter. Reuse H-01’s CR reconciliation. `.constitution/architecture/boundaries.yaml:326`, `typescript/runtime/src/lib/tool-execution-helpers.ts:192`, `typescript/runtime/src/lib/idempotency-identity.ts:61-66`, `.constitution/tech-spec/adrs/ADR-0065-idempotency-identity-is-call-identity-not-authority-epoch.md:25-35` |
| `BND-16:360` | **Contradicts** | Nested workers are implemented. Completing the intermediate node can cut off descendant output. A-09 and A-10 cover separate lifecycle edges. `typescript/runtime/src/lib/orchestration-runtime-node.ts:567-600`, `typescript/runtime/src/lib/orchestration-runtime-node.ts:692-699`, `spec/conformance/engine/plans/runtime-api-orchestration.json:412-442` |
| `BND-17:386` | **Settles** | The kernel owns structural operations, transaction boundaries and typed non-support. Full certificate eligibility is a separate policy. `typescript/kernel/runtime/src/lib/runtime-kernel.ts:258-307`, `typescript/kernel/runtime/src/lib/runtime-kernel.ts:407-434`, `typescript/kernel/runtime/src/lib/runtime-kernel.ts:615-645`, `typescript/kernel/protocol/test/kernel-certification-authority.test.ts:245-365` |
| `BND-18:407` | **Settles** | Both SQL implementations own transactions. The shared substrate samples backend time. The integrity and visibility limits in A-04 and A-24 still apply. `typescript/kernel/backends/sqlite/src/lib/sqlite-backend.ts:1148-1178`, `typescript/kernel/backends/postgres/src/lib/postgres-backend.ts:1072-1138`, `typescript/kernel/backends/postgres/test/backend-postgres.lease-clock.test.ts:256-404` |
| `BND-19:425` | **Contradicts** | The projections and sequencer exist. Positions collide on resume, fresh-start property presence differs by transport, and the emitted vocabulary exceeds the generated contract. See A-11, A-31 and E-01. `typescript/streaming/core/src/lib/stream-resume.ts:233-267`, `typescript/streaming/core/src/lib/stream-resume.ts:398-430`, `spec/streaming/typespec/main.tsp:194-207` |
| `BND-20:445` | **Partial** | The sink separates operational data from content, with gaps in measurement fidelity and the emitted lineage contract. See D-01 and E-01. `typescript/runtime/src/lib/runtime-core-telemetry.ts:214-226`, `typescript/runtime/src/lib/runtime-core-telemetry.ts:396-446`, `spec/conformance/telemetry/plans/framework-operational-telemetry.json:48-83` |
| `BND-21:463` | **Contradicts** | The REPL proves messages and known-thread reload. A transcript type listing five reads does not establish commands for enumeration, snapshots and history. The proving host also uses an internal telemetry leaf. `typescript/host/repl/src/lib/repl-shell.ts:591-663`, `typescript/host/repl/src/lib/repl-scenarios.ts:596-624`, `typescript/host/repl/src/lib/repl-transcript.ts:76-114`, `typescript/host/repl/src/lib/repl-scenarios-support.ts:31-34` |
| `BND-22:478` | **Settles** | Authored contracts, generators and checked-in outputs are identifiable. E-01 shows why freshness and semantic coverage need independent checks. `spec/core/typespec/main.tsp:29-35`, `spec/core/artifacts/json-schema/ErrorEnvelope.json:1-21`, `tools/conformance/harness/test/generated-authority-freshness.test.ts:46-77` |
| `BND-23:493` | **Settles** | Versioned scenario and fixture assets are separate from bindings. The authority-to-implementation distinction remains incomplete for framework checks. `spec/conformance/kernel/fixtures/kernel-protocol-deterministic.bytes.json:1-5`, `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:1-92`, `tools/conformance/harness/core/run-plans.ts:101-162` |
| `BND-24:509` | **Settles** | The service definitions and transport bindings agree on opaque thread continuations. The caller in A-02 breaks their composition. `spec/interop/proto/tuvren/kernel/interop/v1/kernel_services.proto:198-207`, `typescript/kernel/grpc-client/src/lib/grpc-kernel-client.ts:507-529`, `rust/kernel-grpc-service/src/lib.rs:465-496`, `reports/compatibility/compatibility-matrix.json:2481-2505` |
| `BND-25:525` | **Partial** | The aggregator exists. Its per-check input lacks two promised provenance fields, and compact status checking is weaker than live capture. `tools/scripts/compatibility-report.ts:2636-2716`, `.constitution/architecture/boundaries.yaml:873-876`, `tools/conformance/harness/core/step-execution.ts:1983-1991` |
| `BND-26:548` | **Settles** | A packet validator checks sources, verification links and uniqueness. Packet presence alone does not prove the semantics of a linked example. `tools/scripts/authority-packet/validate-authority-packets.ts:327-374`, `tools/scripts/authority-packet/validate-authority-packets.ts:437-489`, `spec/core/authority-packet.json:117-136` |
| `BND-27:565` | **Partial** | The kernel’s canonical syscall plans express expected observations. Some older framework plans still accept verdicts computed in an adapter. `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:43-92`, `spec/conformance/engine/plans/host-session.json:150-165` |
| `BND-28:583` | **Contradicts** | Observation-only kernel bindings exist. The framework session adapter computes its own agreement flag. The held-dispatch check can lose the intended order (D-15). Preserve the framework migration exception. `typescript/kernel/testkit/src/lib/kernel-conformance-binding-host.ts:67-145`, `rust/kernel-conformance-adapter/src/main.rs:152-190`, `typescript/conformance-adapter/src/framework-adapter-session.ts:707-739` |
| `BND-29:602` | **Partial** | The shared engine grades observations. Published bindings also use the accepted in-process form. The packet and version handoff still needs D-07. `tools/conformance/harness/core/step-execution.ts:1934-1991`, `typescript/kernel/testkit/src/lib/backend-certification-authority.ts:31-54`, `typescript/kernel/testkit/src/lib/backend-certification.ts:522-555`, `.constitution/tech-spec/guidelines.md:987-989`, `.constitution/tech-spec/adrs/ADR-0082-published-runtime-portable-backend-testkit.md:95`, `.constitution/architecture/boundaries.yaml:873-876` |

### Contract sidecars

The identifier is the sidecar stem in `.constitution/tech-spec/contracts/`. The declared artifact is shown alongside its evidence.

| Record and line | Disposition | Evidence, scope and route |
|---|---|---|
| `authority-packet.meta.yaml:8` | **Settles** | `tools/schemas/authority-packet.schema.json`. The schema is exercised against packet instances and negative examples. This establishes the validation route. `tools/scripts/conformance/certification-schemas.test.ts:968-1003`, `tools/scripts/authority-packet/validate-authority-packets.ts:327-374` |
| `certification-profile.meta.yaml:9` | **Settles** | `tools/schemas/certification-profile.schema.json`. The claimed-profile rejection and TypeScript memory proof have retained evidence. Only the kernel currently has profiles. `tools/conformance/harness/test/run.test.ts:2084-2155`, `.constitution/evidence/KRT-DE006/manifest.yaml:5-8`, `.constitution/tasks/completed/EPIC-DE-orchestration-protocol.yaml:214-222`, `reports/compatibility/compatibility-matrix.json:101-117` |
| `conformance-adapter-protocol.meta.yaml:11` | **Partial** | `tools/conformance/adapter-protocol/protocol.schema.json`. Version 0.2 frames and lifecycle actions are exercised. No tracked plan combines the required subscription, start and lifecycle control. Check applicability with proposed OD-18. `tools/conformance/adapter-protocol/protocol-contract.test.ts:192-298`, `tools/conformance/harness/core/adapter-host-frame.ts:338-401`, `.constitution/reports/open-decisions.yaml:584-608` |
| `conformance-observation-encoding.meta.yaml:10` | **Settles** | `tools/schemas/conformance-observation-encoding.schema.json`. Shared vector assertions have both TypeScript and Rust result rows. Preserve the current numeric-domain qualification in the DB closeout. `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:85-87`, `spec/conformance/kernel/plans/kernel-protocol-core-syscall.json:172`, `reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json:7748-7749`, `reports/compatibility/evidence/certification-harness.kernel-rust-certification.json:3800-3801`, `.constitution/tasks/completed/EPIC-DB-kernel-catalog-and-protocol-plans.yaml:233`, `reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json:7814-7815`, `reports/compatibility/evidence/certification-harness.kernel-rust-certification.json:3866-3867` |
| `core.meta.yaml:12` | **Settles** | `spec/core/typespec/main.tsp`. The shared TypeSpec defines errors, messages and bounds. Host operations are separate. E-01 corrects a different shape in the same file. `spec/core/typespec/main.tsp:29-35`, `spec/core/typespec/main.tsp:214-251`, `typescript/core/test/admission-key-contracts.test.ts:93-155`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1619-1642` |
| `host-runtime.meta.yaml:13` | **Settles** | `spec/host/typespec/main.tsp`. Runtime operation names and durable read checks are addressable. A vocabulary match does not settle opaque cursor production. `spec/host/typespec/main.tsp:256-314`, `spec/host/artifacts/json-schema/RuntimeOperationName.json:5-30`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:802-1050` |
| `kernel-interop.meta.yaml:8` | **Settles** | `spec/interop/proto/tuvren/kernel/interop/v1/kernel_services.proto`. The two proto files define one interop package containing ten gRPC services. The service build, client decoding and interop smoke are independent anchors. `spec/interop/proto/tuvren/kernel/interop/v1/kernel_services.proto:3-68`, `rust/kernel-grpc-service/build.rs:15-25`, `typescript/kernel/grpc-client/test/grpc-kernel-client.test.ts:47-84`, `rust/kernel-grpc-service/tests/interop_smoke.rs:477` |
| `kernel-protocol.meta.yaml:10` | **Partial** | `spec/kernel/authority-packet.json`. CDDL owns records. The current packet also names an operation catalogue and identity recipes. Expand the assumed source description. `spec/kernel/authority-packet.json:12-38`, `spec/kernel/authority-packet.json:328-329`, `typescript/kernel/protocol/test/kernel-cddl.test.ts:357-417`, `typescript/kernel/protocol/test/kernel-certification-authority.test.ts:245-365` |
| `mcp-client.meta.yaml:8` | **Settles** | `spec/tools/mcp/authority-packet.json`. The packet uses a plan for MCP, with package transport coverage. A-19 narrows one assertion’s evidentiary value. `spec/tools/mcp/authority-packet.json:10-24`, `spec/conformance/tools/plans/providers-mcp-client.json:13-60`, `typescript/tools/mcp-client/test/mcp-client.test.ts:247-345` |
| `providers.meta.yaml:8` | **Settles** | `spec/providers/typespec/main.tsp`. The packet names the provider TypeSpec and its generated outputs have package coverage. Distinguish this from real-vendor acceptance. `spec/providers/authority-packet.json:10-22`, `spec/providers/typespec/main.tsp:177-224`, `typescript/providers/provider-api/test/provider-api.test.ts:181-321` |
| `reference-host.meta.yaml:9` | **Settles** | `typescript/host/repl/src/cli.ts`. The CLI and config split is present, and a closeout references evidence for the headless SQLite recipe. This does not prove every possible command. `typescript/host/repl/src/cli.ts:86-140`, `typescript/host/repl/src/lib/repl-config.ts:272-305`, `.constitution/tasks/completed/EPIC-CR-cold-recovery-tool-batch-resume.yaml:248-254`, `.constitution/evidence/KRT-CR003/verification-summary.md:5` |
| `runners.meta.yaml:9` | **Settles** | `spec/runners/typespec/main.tsp`. Shared execution shapes and callable checks are distinct from the ReAct-specific family. `spec/core/authority-packet.json:35-39`, `spec/runners/typespec/main.tsp:202-277`, `spec/conformance/runners/plans/runner-api-core.json:13-73`, `typescript/core/test/runner-contract-guards.test.ts:123` |
| `streaming.meta.yaml:11` | **Partial** | `spec/streaming/typespec/main.tsp`. The packet points to the canonical event vocabulary. The current version cannot represent all emitted tool events. See E-01. `spec/core/authority-packet.json:25-28`, `spec/streaming/typespec/main.tsp:285-311`, `spec/conformance/streaming/plans/event-stream-core.json:13-84` |
| `streaming-resume.meta.yaml:9` | **Settles** | `spec/streaming/resume/typespec/main.tsp`. The resume packet owns sequence and suffix semantics independently of the carriage. A-11 identifies an unresolved repeated-start case. `spec/streaming/resume/authority-packet.json:9-32`, `spec/conformance/streaming/plans/event-stream-resume.json:6-110`, `typescript/streaming/core/test/stream-resume.test.ts:150-175` |
| `streaming-sse.meta.yaml:8` | **Settles** | `spec/streaming/sse/typespec/main.tsp`. Separate SSE wire authority is exercised by decoder and encoder checks. `spec/streaming/sse/authority-packet.json:12-35`, `typescript/streaming/sse/test/sse-decoder.test.ts:136-160`, `typescript/streaming/sse/test/stream-sse.test.ts:75-97` |
| `streaming-ws.meta.yaml:9` | **Settles** | `spec/streaming/ws/typespec/main.tsp`. Private WS carriage adds the outer vocabulary. The inner frame and cursor are owned separately. See A-14 and A-15. `spec/streaming/ws/typespec/main.tsp:85-121`, `spec/conformance/streaming/plans/event-stream-ws.json:236-297`, `typescript/streaming/ws/test/ws-session-transport.test.ts:309-357` |
| `telemetry.meta.yaml:9` | **Settles** | `spec/telemetry/authority-packet.json`. The telemetry manifest links semantic conventions and generated attributes. The core record schema has its own obligation. `spec/telemetry/authority-packet.json:11-37`, `spec/telemetry/authority-packet.json:50-72`, `typescript/telemetry/semconv/test/tuvren-runtime-telemetry.test.ts:25-37` |
| `tools.meta.yaml:10` | **Partial** | `spec/tools/typespec/main.tsp`. Tool, approval and result shapes are exercised. The broader capability records are separately hand-authored in core. State that limit. `spec/core/authority-packet.json:30-34`, `spec/tools/typespec/main.tsp:57-169`, `spec/conformance/tools/plans/tool-contracts-extended.json:19-103` |

### Data-model sidecars

The identifier is the sidecar stem in `.constitution/tech-spec/data-models/`. A directory can be the right source even when an example compiled from it is incomplete.

| Record and line | Disposition | Evidence, scope and route |
|---|---|---|
| `capability-shapes.meta.yaml:12` | **Partial** | `spec/core/artifacts/json-schema`. Hand-authored capability schemas share a directory with generated core artifacts. The taxonomy is exercised, but a direct check of every hand-authored schema was not established. `spec/core/authority-packet.json:109-115`, `spec/core/authority-packet.json:235-236`, `spec/core/artifacts/json-schema/CapabilityInvocationAttribution.json:5-23`, `typescript/runtime/test/invocation-lifecycle.observation-taxonomy.test.ts:449-524` |
| `durable-read-cursors.meta.yaml:8` | **Partial** | `typescript/runtime/src/lib/durable-reads.ts`. Package cases consume a real thread token and reject malformed input. I-01 prevents a public positive history round trip. `typescript/runtime/src/lib/durable-reads.ts:42-68`, `typescript/runtime/src/lib/durable-reads.ts:122-159`, `typescript/runtime/test/durable-reads.test.ts:68-165` |
| `event-stream.meta.yaml:9` | **Settles** | `spec/streaming/artifacts/json-schema`. The artifact directory has a direct schema-loading test. Its example set misses the concrete tool drift in E-01. `typescript/core/test/events-json-schema.test.ts:76-108`, `typescript/core/test/events-json-schema.test.ts:141-217` |
| `postgres-schema.meta.yaml:10` | **Settles** | `typescript/kernel/backends/postgres/migrations`. Package SQL, roster comparison and legacy conversion tests establish the relational layout. The bootstrap ledger is initialized separately. `typescript/kernel/backends/postgres/migrations/0001_relational_schema.sql:26-70`, `typescript/kernel/backends/postgres/src/lib/postgres-schema-init.ts:583-630`, `typescript/kernel/backends/postgres/test/backend-postgres.schema-roster-agreement.test.ts:196-246`, `typescript/kernel/backends/postgres/test/backend-postgres.blob-migration.test.ts:735-785` |
| `resume-shapes.meta.yaml:9` | **Partial** | `spec/streaming/resume/artifacts/json-schema`. Generated schemas exist. The cursor codec tests exercise their own representation. Add a direct validation of the actual payloads and frames against these files. `spec/streaming/resume/artifacts/json-schema/ResumeCursorPayload.json:5-28`, `tools/conformance/harness/generated/authority/index.ts:756-761`, `typescript/streaming/core/test/stream-resume.test.ts:105-146` |
| `sqlite-schema.meta.yaml:10` | **Contradicts** | `typescript/kernel/backends/sqlite/migrations`. The migration path is right. The companion does restate columns and omits later run fields and annotations. Replace its duplicate inventory with links to the ledger. `.constitution/tech-spec/data-models/README.md:221-270`, `typescript/kernel/backends/sqlite/migrations/0003_pending_signals_and_annotations.sql:1-2`, `typescript/kernel/backends/sqlite/migrations/0004_observe_annotations.sql:1-12`, `typescript/kernel/backends/sqlite/migrations/0005_run_liveness.sql:1-6`, `typescript/kernel/backends/sqlite/test/backend-sqlite.startup.test.ts:85-99` |
| `telemetry-records.meta.yaml:9` | **Contradicts** | `spec/telemetry/semconv/tuvren-runtime.yaml`. The authored conventions govern attributes. Core TypeSpec separately declares lineage and span/event records, with the scope conflict in E-01. Add the missing record ownership link. `spec/telemetry/authority-packet.json:11-37`, `spec/core/typespec/main.tsp:150-156`, `spec/core/typespec/main.tsp:184-212`, `spec/core/artifacts/json-schema/TelemetryLineage.json:5-25` |
| `ws-carriage.meta.yaml:8` | **Settles** | `spec/streaming/ws/artifacts/json-schema`. Envelope validation deliberately leaves the inner frame opaque. The schema test and adapter validity flag provide narrower evidence than full consumer decoding. `spec/streaming/ws/artifacts/json-schema/WsOutboundFrameEnvelope.json:10-19`, `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:799-819`, `typescript/conformance-adapter/src/framework-adapter-event-stream-ws.ts:885-897`, `spec/conformance/streaming/plans/event-stream-ws.json:264-277` |

### Constraint assumptions, 32 records

All `NFC` records are in `.constitution/prd/constraints.yaml`. NFC-01 restates a 100% goal, NFC-02 through 09 use zero-violation goals and NFC-10 through 32 are boundary-review prohibitions. These are targets. No finite collection of green cases proves an unrestricted zero. The separately deferred performance and operability classes are at `:299-303`. Preserve CQ001’s requirement for a Stage 1 meter handoff before retiring the current commands.

| Record IDs | Assessment and evidence |
|---|---|
| NFC-01, NFC-25 | Process-death receipts, restart and recovery are meaningful evidence within the stated fault model. See `tools/conformance/harness/test/durable-crash.test.ts:26-113` and the PostgreSQL and SQLite rows at `reports/compatibility/compatibility-matrix.json:280-299` and `:463-466`. A-04, A-16, A-24 and D-13 bound the claim. Correct the meter at `.constitution/prd/constraints.yaml:7`, since verification checks the ledger and a separate command refreshes it. |
| NFC-02, NFC-03, NFC-27 | Positive and negative approval, screening and isolation checks exist at `typescript/runtime/test/runtime-core.approval-basics.test.ts:649-667`, `spec/conformance/engine/plans/runtime-api-callables-extended.json:1833-1928` and `spec/conformance/telemetry/plans/framework-operational-telemetry.json:252-289`. A late explicitly approved dispatch is a deadline defect. B-01 is a separate diagnostic-retention concern. |
| NFC-04, NFC-26 | Contradicted for the concrete paths in A-06, A-07 and A-23. Reuse the counter, delayed promise and helper-validity probes. |
| NFC-05, NFC-28 | Synchronous errors are isolated. `typescript/runtime/test/runtime-core.telemetry.test.ts:348-436` and `spec/conformance/telemetry/plans/framework-operational-telemetry.json:156-249` compare terminal phases and event types. Destination buffering and latency remain host responsibilities under ADR-0058. |
| NFC-06, NFC-18, NFC-19 | CAP-064 and CAP-065 provide implementation and same-substrate evidence. Host mapping stays outside the kernel. No cross-tenant query service is requested. |
| NFC-07, NFC-21 | Reclamation and configured erasure are exercised. NFC-21’s unconditional wording exceeds the opt-in mechanism. The default identity codec and explicit backward-compatibility test are at `typescript/runtime/src/lib/runtime-core-options.ts:153-159`, `:296` and `typescript/sdk/test/payload-codec.crypto-shredding.test.ts:211-235`. State the host prerequisite and preserve OD-03. |
| NFC-08, NFC-22 | Contradicted as absolute external uniqueness. Preserve the proven stable key and live-owner fencing. CAP-068 and H-01 identify the replacement-owner and peer obligations. The PostgreSQL clock has its own proof at `typescript/kernel/backends/postgres/test/backend-postgres.lease-clock.test.ts:256-404`. |
| NFC-09, NFC-16 | Registry evidence exists. E-03 qualifies the host import meter. The private session exception under ADR-0068 is intentional. Use a supported example and an explicit scope exception. |
| NFC-10, NFC-20 | Common content and conversation-state contracts are supported in `typescript/core/src/lib/runtime-data-contract-shapes.ts:85-171` and `spec/conformance/providers/plans/provider-api-conversation-state.json:10-97`. Propagate the continuity qualification in A-18. |
| NFC-11, NFC-12 | Protocol-only storage and archival lineage are present at `typescript/kernel/runtime/package.json:24-32` and `typescript/kernel/runtime/src/lib/runtime-kernel.ts:343-402`. A-01 blocks a move without evidence of destructive deletion. |
| NFC-13 | Distinct host actions and execution roles are typed at `typescript/core/src/lib/runtime-contract-shapes.ts:119-132` and `typescript/core/src/lib/runtime-execution-contract-shapes.ts:147-169`. OD-02 remains separate. |
| NFC-14, NFC-15 | E-01, D-04 through D-07 and D-10 qualify authority and proof independence. Sanctioned variations are still selected in `tools/conformance/harness/core/observation-comparison.ts:25-32` and `:350-378`. The comparison labels itself exploratory at `tools/conformance/meta-conformance/disagreements.ts:493`. Reuse DD and DE follow-ups at `.constitution/tasks/critical-path.md:208` and `:218` before promoting it. |
| NFC-17, NFC-24 | Authoring diversity and peer topology are supported by CAP-040 and CAP-049. Keep A-23’s validation semantics distinct from authoring ergonomics. |
| NFC-23 | The gate classifies experimental exports, but D-08 demonstrates a reachable stable type outside the comparison. Keep the 0.x rule and clarify the curated scope. |
| NFC-29, NFC-30, NFC-31, NFC-32 | Four classes and observation limits are represented. See CAP-057, CAP-061 to CAP-063 and `typescript/runtime/test/invocation-lifecycle.observation-taxonomy.test.ts:449-524`. I-02 qualifies the selection path, A-22 the identity and CAP-058 the wording. |

### Flow assumptions, 21 records

Each identifier below is the file stem under `.constitution/architecture/flows/`, with `.md` appended. Line 6 carries the assumed status and line 7 the generic migration assertion about integration coverage. The linked CAP and BND records provide supporting implementation and test evidence, including related reference points beyond the declared mapping. The links identify evidence to review. No transition was rerun in this audit.

| Flow | Best evidence or exclusion to retain |
|---|---|
| `flow-authority-packet-driven-conformance` | BND-26 through BND-29. Correct the versioned handoff in D-07 and coverage links in D-06. |
| `flow-bounded-execution-runaway-turn` | CAP-054. Cooperative execution is covered. A-06 and A-07 identify untested schedules. |
| `flow-context-engineering-steering` | CAP-010, CAP-011 and CAP-022. The earlier checkpoint, changed prompt and steering order are observable. |
| `flow-crash-mid-checkpoint-recovery` | CAP-005, CAP-006 and the four durable crash points. Preserve the OD-26 sensitivity limit and D-11’s native distinction. |
| `flow-duplex-session-inbound-routing` | BND-01 and CAP-063. Actual binding tests at `typescript/host/session/test/duplex-session-binding.test.ts:434-539` carry more weight than the fixture-only result in D-05. |
| `flow-exposure-time-tool-surface-policy` | CAP-056, CAP-059 and CAP-060. Separate configured host input from placeholder context in I-02. |
| `flow-host-adds-external-mcp-server` | CAP-041. Public transport tests cover listing and invocation. A-19 and H-02 narrow invalid-output and refresh claims. |
| `flow-host-lists-threads-reads-state` | CAP-043 through CAP-047. The promised next-cursor edge and remote pagination remain unresolved. |
| `flow-invocation-time-binding-policy-attribution` | CAP-057, CAP-058 and CAP-061. The class is observed, but a declared alias loses identity in A-22. |
| `flow-multi-implementation-conformance-compatibility` | CAP-035 through CAP-038. Treat recorded selection and certificate eligibility as separate outputs. |
| `flow-operational-telemetry-export` | CAP-052 and CAP-053. The OTel projection is tested. D-01 and E-01 qualify the source records. |
| `flow-preemption-idempotent-side-effect` | The cold variant described as aspirational at line 35 has CR evidence. Retain the external peer’s deduplication responsibility. |
| `flow-react-runner-turn-execution` | CAP-001, CAP-004, CAP-012 and CAP-021. Generate and stream are both exercised. Shared approval ownership follows BND-04. |
| `flow-reference-host-headless-transcript` | CAP-050 and CAP-051. Capture and replay exist, with the deterministic counterexample in A-16. |
| `flow-reference-host-proves-sdk` | BND-21. Known-thread reload is real. Enumeration, public import discipline and transcript fidelity need I-05, E-03 and A-16. |
| `flow-remote-session-reattach-and-redelivery` | `typescript/host/remote-session/test/remote-client-session.test.ts:733-824` and `typescript/host/repl/test/repl-serve-ws.e2e.test.ts:462-633` cover reattachment and redelivery. Preserve A-14’s separate send failures. |
| `flow-runner-handoff-child-orchestration` | CAP-010 and BND-16. A-09 reverses a completion order. OD-02 remains open for a more general worker model. |
| `flow-stream-resume-and-ws-transport` | BND-19, A-11, A-15 and D-04. Distinct turns have evidence. Same-turn resume needs a position invariant. |
| `flow-tool-approval-pause-resume` | CAP-016 through CAP-018. Lines 24–31 and 38–39 assign pause handling to the runner. BND-04 identifies the shared gateway as the actual owner. A-08 separately covers continuation. |
| `flow-tuvren-client-capability-lease-dispatch` | CAP-063, BND-15 and H-01. Lease staleness and logical identity have distinct purposes. |
| `flow-two-funnel-routing` | CAP-071 through CAP-073. Isolation checks are present. Ready-made durable destinations remain deferred. |

### Decision and stack assumptions, 82 records

**65 migrated ADRs lack the original ruling reference.** These are ADR-0001 through ADR-0051, ADR-0053 through ADR-0064, ADR-0066 and ADR-0067 in `.constitution/tech-spec/adrs/`. The migrated assumption concerns the source of the ruling. A matching implementation can establish adoption, but cannot supply a missing historical decision. ADR-0070:15 replaces the lint and format choice in ADR-0012 while retaining `tsup`. ADR-0071:15-19 supersedes ADR-0013 and keeps devenv. ADR-0076 replaces ADR-0045’s certification mechanism while retaining the unit-test seam and `throw` mode (ADR-0045:13). Preserve the remaining accepted records. Where the stated effect and the code differ, use the narrower cases above, particularly J-01, the curated snapshot boundary under ADR-0059, and the opt-in default under ADR-0051. Restore provenance only from a dated ruling or history.

**Eight later ADRs have distinct conditions.** ADR-0075, ADR-0076, ADR-0077, ADR-0078, ADR-0079 and ADR-0081 record an owner-directed outcome with synthesized mechanisms awaiting ruling evidence. Do not count an engineering closeout as that ruling. The October record, the November scope refinement and ADR-0084 support specific decisions. ADR-0082 and ADR-0083 instead contain empirical assumptions that delivery and spikes can answer. The following preserves those distinctions.

| Decision | Current disposition |
|---|---|
| ADR-0075 | DQ implemented the kernel split. `.constitution/tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml:226` and `.constitution/tasks/changelog.yaml:389` retain the transitional and framework exceptions. D-05 is an example. |
| ADR-0076 | Supervised crash receipts and recovery are real in `.constitution/evidence/KRT-DF004/manifest.yaml:5-8`. OD-21 and OD-25 are closed. OD-26 and the reachability error in A-26 remain distinct. |
| ADR-0077 | In-process ordering evidence exists in `.constitution/evidence/KRT-DE003/final-run.md:7-10` and `.constitution/evidence/KRT-DE005/final-run.md:7-10`. The separate physical winner gap remains. No current step action uses `subscribe`, `pull` or `cancel`. |
| ADR-0078 | The TypeScript and Rust vectors support the selected encoding. See the observation sidecar. Avoid extending sampled safe-integer results to arbitrary numeric domains. |
| ADR-0079 | `tools/conformance/certification/control-link.test.ts:89-114` and `:179-249` constrain matching control runs. Preserve the named register and D-13 qualification. |
| ADR-0081 | Evidence bundles and negative cases are implemented in `tools/conformance/certification/bundle-contract.test.ts:1095-1118` and `tools/conformance/certification/durable-bundle-contract.test.ts:442-473`. The compact read path still needs D-03 and D-07. |
| ADR-0082 | The DK/DL/DN substrate, both transports and four-profile foreign proof substantiate the architecture. See `tools/conformance/harness/test/cross-transport-kernel-memory.test.ts:102-169` and `.constitution/tasks/completed/EPIC-DN-publish-backend-testkit.yaml:357-362`. The sidecar settlement leaves A-26, E-02, D-09, I-03 and proposed OD-18, OD-29 and OD-30 in view. |
| ADR-0083 | The validator assumption was contradicted and the assumed compound operation is absent. The root-cause projection was delivered. Preserve A-23, A-24, C-03, F-01 and the existing decision routes. |

| Assumed stack row | Exact present evidence or future owner |
|---|---|
| `@cfworker/json-schema` | `.constitution/tech-spec/stack.yaml:62-69`. The unmodified trial failed in SPK-KRT-DM001. The library is absent from the lock. OD-23 keeps a hardened option open. See F-01. |
| `bazel` | `.bazelversion:1` establishes 9.3.3. The current pin is settled by repository evidence. The future single-graph claim remains conditional on CC through CQ. |
| `rules_rust` | `MODULE.bazel:23-35` already pins 0.75.0. Correct the assumption at `.constitution/tech-spec/stack.yaml:323-330` that the pin enters later. F-02 covers the stale bootstrap baseline. CE owns broader crate coverage. |
| `rules_go` | 0.63.0 remains a planned direct rule under CC and CF. Distinguish spike approval from installation. |
| `rules_python` | 2.3.4 is provisional. Preserve the full three-package Python test and environment proof at `.constitution/tech-spec/stack.yaml:339-346` and CG. |
| `rules_buf` | 0.5.4 is a target for the Buf governance route under CC and CN. |
| `aspect_rules_lint` | 2.9.1 is the planned lint rule pin. Preserve the existing native checks through migration. See `.constitution/tech-spec/stack.yaml:347-362`. |
| `better-sqlite3` | `bun.lock:1012` establishes 12.11.1. The design rationale is a separate historical evidence question. |
| `postgres` | `bun.lock:1412` establishes 4.2.0 for the library. PostgreSQL 17 is the distinct service selection at `devenv.nix:56-63`. |

### Ticket assumptions, 156 records

The 21 active YAML epics contain 65 tickets, 64 planned and one completed. The 41 completed YAML epics contain 185 tickets, 180 done and five deferred. Of these 250 ticket records, 25 planned, 126 done and all five deferred carry assumed certainty. The Markdown closeouts and older archive were consulted as history. An estimate, implementation judgment or migration annotation does not authorize a retry or invalidate a done result. The exact assumed IDs are listed below for conservation, with existing task ownership preserved.

| Epic source | Assumed ticket IDs | Disposition |
|---|---|---|
| [Completed BJ](../tasks/completed/EPIC-BJ-publishing-infrastructure.yaml) | `KRT-BJ001`, `KRT-BJ002`, `KRT-BJ003`, `KRT-BJ004`, `KRT-BJ005`, `KRT-BJ006`, `KRT-BJ007`, `KRT-BJ008` | 8 done |
| [Completed BK](../tasks/completed/EPIC-BK-kernel-substrate-hardening.yaml) | `KRT-BK001`, `KRT-BK002`, `KRT-BK003`, `KRT-BK004`, `KRT-BK005`, `KRT-BK006`, `KRT-BK007`, `KRT-BK008`, `KRT-BK009`, `KRT-BK010`, `KRT-BK011` | 11 done |
| [Completed BL](../tasks/completed/EPIC-BL-sdk-freeze-registry-publication.yaml) | `KRT-BL001`, `KRT-BL002`, `KRT-BL003`, `KRT-BL004` | 4 done |
| [Completed BM](../tasks/completed/EPIC-BM-developer-loop-consolidation-cleanup.yaml) | `KRT-BM001`, `KRT-BM002`, `KRT-BM003`, `KRT-BM004`, `KRT-BM005`, `KRT-BM006`, `KRT-BM007`, `KRT-BM008`, `KRT-BM009` | 9 done |
| [Completed BN](../tasks/completed/EPIC-BN-public-release-readiness.yaml) | `KRT-BN001`, `KRT-BN003`, `KRT-BN004`, `KRT-BN005`, `KRT-BN006` | 1 deferred, 4 done |
| [Completed BO](../tasks/completed/EPIC-BO-bun-refresh.yaml) | `KRT-BO002`, `KRT-BO003`, `KRT-BO004`, `KRT-BO006` | 4 done |
| [Completed BP](../tasks/completed/EPIC-BP-oxc-preparation.yaml) | `KRT-BP001`, `KRT-BP007`, `KRT-BP008` | 3 done |
| [Completed BQ](../tasks/completed/EPIC-BQ-kernel-lint-pilot.yaml) | `KRT-BQ003` | 1 done |
| [Completed CR](../tasks/completed/EPIC-CR-cold-recovery-tool-batch-resume.yaml) | `KRT-CR001`, `KRT-CR002`, `KRT-CR003`, `KRT-CR005`, `KRT-CR006` | 5 done |
| [Completed CS](../tasks/completed/EPIC-CS-host-admission-key.yaml) | `KRT-CS001`, `KRT-CS002`, `KRT-CS004`, `KRT-CS005`, `KRT-CS006`, `KRT-CS007`, `KRT-CS008` | 7 done |
| [Completed CZ](../tasks/completed/EPIC-CZ-certification-integrity-floor.yaml) | `KRT-CZ002`, `KRT-CZ003`, `KRT-CZ004`, `KRT-CZ005`, `KRT-CZ006`, `KRT-CZ007`, `KRT-CZ008`, `KRT-CZ009`, `KRT-CZ010` | 9 done |
| [Completed DB](../tasks/completed/EPIC-DB-kernel-catalog-and-protocol-plans.yaml) | `KRT-DB001`, `KRT-DB002`, `KRT-DB004`, `KRT-DB005` | 4 done |
| [Completed DC](../tasks/completed/EPIC-DC-kernel-memory-certification.yaml) | `KRT-DC001`, `KRT-DC002`, `KRT-DC003`, `KRT-DC004` | 4 done |
| [Completed DD](../tasks/completed/EPIC-DD-rust-kernel-certification.yaml) | `KRT-DD002`, `KRT-DD003`, `KRT-DD004` | 3 done |
| [Completed DE](../tasks/completed/EPIC-DE-orchestration-protocol.yaml) | `KRT-DE001`, `KRT-DE003`, `KRT-DE005`, `KRT-DE006` | 4 done |
| [Completed DF](../tasks/completed/EPIC-DF-durable-lifecycle-certification.yaml) | `KRT-DF001`, `KRT-DF002`, `KRT-DF003`, `KRT-DF004`, `KRT-DF005` | 5 done |
| [Completed DK](../tasks/completed/EPIC-DK-portable-certification-core.yaml) | `KRT-DK001`, `KRT-DK002`, `KRT-DK003`, `KRT-DK004` | 4 done |
| [Completed DL](../tasks/completed/EPIC-DL-published-backend-testkit.yaml) | `KRT-DL001`, `KRT-DL002`, `KRT-DL003`, `KRT-DL004`, `KRT-DL005` | 5 done |
| [Completed DM](../tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml) | `KRT-DM001`, `KRT-DM002`, `KRT-DM003`, `KRT-DM004`, `KRT-DM005`, `KRT-DM006`, `KRT-DM007` | 3 done, 4 deferred |
| [Completed DN](../tasks/completed/EPIC-DN-publish-backend-testkit.yaml) | `KRT-DN001`, `KRT-DN002`, `KRT-DN003`, `KRT-DN004`, `KRT-DN005`, `KRT-DN006`, `KRT-DN007`, `KRT-DN008` | 8 done |
| [Completed DO](../tasks/completed/EPIC-DO-durable-control-mutants.yaml) | `KRT-DO001`, `KRT-DO003`, `KRT-DO004`, `KRT-DO005`, `KRT-DO006` | 5 done |
| [Completed DP](../tasks/completed/EPIC-DP-durable-control-evidence.yaml) | `KRT-DP001`, `KRT-DP002`, `KRT-DP003`, `KRT-DP004`, `KRT-DP005` | 5 done |
| [Completed DQ](../tasks/completed/EPIC-DQ-kernel-codec-and-legacy-isolation.yaml) | `KRT-DQ001`, `KRT-DQ002`, `KRT-DQ003`, `KRT-DQ004` | 4 done |
| [Completed DR](../tasks/completed/EPIC-DR-memory-control-gaps-by-rule.yaml) | `KRT-DR001`, `KRT-DR002`, `KRT-DR003`, `KRT-DR004`, `KRT-DR005`, `KRT-DR006` | 6 done |
| [Completed DT](../tasks/completed/EPIC-DT-durable-backend-core-certification.yaml) | `KRT-DT001` | 1 done |
| [Active CC](../tasks/epics/EPIC-CC-bazel-bootstrap.yaml) | `KRT-CC002`, `KRT-CC003` | 2 planned |
| [Active CD](../tasks/epics/EPIC-CD-staged-bun-pilot.yaml) | `KRT-CD001`, `KRT-CD002`, `KRT-CD003` | 3 planned |
| [Active CH](../tasks/epics/EPIC-CH-bazel-dart-exception.yaml) | `KRT-CH001` | 1 planned |
| [Active CP](../tasks/epics/EPIC-CP-bazel-ci-release.yaml) | `KRT-CP001`, `KRT-CP002`, `KRT-CP003` | 3 planned |
| [Active DG](../tasks/epics/EPIC-DG-go-kernel-certification.yaml) | `KRT-DG001`, `KRT-DG002`, `KRT-DG003`, `KRT-DG004` | 4 planned |
| [Active DH](../tasks/epics/EPIC-DH-python-kernel-certification.yaml) | `KRT-DH001`, `KRT-DH002`, `KRT-DH003`, `KRT-DH004` | 4 planned |
| [Active DI](../tasks/epics/EPIC-DI-dart-kernel-certification.yaml) | `KRT-DI001`, `KRT-DI002`, `KRT-DI003`, `KRT-DI004` | 4 planned |
| [Active DJ](../tasks/epics/EPIC-DJ-retire-legacy-kernel-plans.yaml) | `KRT-DJ001` | 1 planned |
| [Active DS](../tasks/epics/EPIC-DS-rust-implementation-matched-controls.yaml) | `KRT-DS001`, `KRT-DS002`, `KRT-DS003` | 3 planned |

<a id="obligations"></a>

## Existing obligations and prior audit

### Validation and migration conservation

I ran the external constitution-tooling `validate --json` through the repository’s direnv environment with Bun 1.4.5. The first sandboxed environment load could not access the Nix cache lock. A successful environment load and validation repeated the same STR-008 result. The installed tool documents a short circuit on legacy layout in `constitution-tooling/references/checks.md:25-26`. The separate `migrate-layout --dry-run --json` preview used the repository’s ignored cache for its disposable copy. It planned 79 machine-reference rewrites, 103 operational text rewrites and one rename. The baseline preview preserved 167 historical reference entries and reported two external references, `AGENTS.md:19` and `README.md:3`. There were zero migration-planning warnings. Repeating the preview with this report present produced the same 117 validation diagnostics, with no finding attributed to this report. The preview counts this report’s references as additional historical entries. No rename was applied.

| Diagnostic class | Preview count | Disposition |
|---|---:|---|
| OD-004 | 3 warnings | The three OD-28 IDs at `.constitution/reports/open-decisions.yaml:927-929` exist in the live profile and undetected register. The validator’s generic existence path at `constitution-tooling/scripts/lib/checks.ts:640-643` does not resolve them as claim IDs. Preserve the closed ruling. |
| TS-004 | 1 warning | The unmodified 4.1.1 trial failed. A hardened variant remains an option in OD-23. See F-01. |
| CERT-005 | 71 info | A downstream settled record points through a flow to a less certain record. Use the evidence register upstream. These are not 71 observed implementation failures. |
| GLS-002 | 22 info | Off-surface vocabulary feedback. Do not rewrite historical titles or widen glossary scope without an owner decision. |
| STR-002 | 12 info | The named exception protects four JSON reports and seven companions. It also downgrades the unrelated `2026-12-04-interview-techspec-od-31.md` target issue. Preserve generator paths until their code owners move them. |
| INFO-CERT, INFO-CAL, INFO-EST, INFO-PLAN, INFO-SHAPE | 8 info | Four stage totals plus calibration, estimation, plan and stage-presence summaries. Actual/estimated is 1.98 over 37 completed epics, four excluded. These historical totals describe past planning accuracy. |

For the September conversion, `e895dcc^` retains the pre-conversion product and architecture texts. All 73 legacy capability identifiers in the old `prd/capabilities.md` match the current `legacy_id` set. All 29 legacy boundary names appear as headings in the earlier `architecture/containers.md`. Commits `f44c743` and `bc241ef` restore omitted history, constraints and deviation records after `e895dcc`. No active conservation TODO or repository-root migration report or recovery directory was identified. Identifier conservation establishes traceability only. The many assumed records above are why a successful historical conversion cannot stand in for substantive review.

### Context cost and evidence retention

At the source revision the 1,109 constitutional paths occupy 19,740,740 bytes. The packing comment at `.repomixignore:4-5` understates this, but the directory is already excluded there. Of that total, 10,806,846 bytes are in 319 compressed evidence paths. They include 123 compressed logs, 117 compressed JSON files, 64 tar archives and 15 other files. I matched every compressed path to entries across 28 manifests, including `.constitution/evidence/KRT-BP004/manifest.yaml:12-40`.

**Keep the referenced evidence available.** The installed constitution-tooling 0.5.0 checks existence, declared sizes and recorded digests (`constitution-tooling/scripts/lib/checks.ts:135-147`). Moving the files while leaving the manifests unchanged would introduce STR-005 errors after STR-008 is cleared. Preserve recoverable final proof and provenance. Apply the evidence-volume work at `.constitution/tasks/critical-path.md:153,176` to future retention and any separately governed relocation. A test of that policy must cover restoring a past result and detecting a missing referenced file.

`MODULE.bazel.lock`, `uv.lock` and `pubspec.lock` total 838,376 bytes and have no explicit entry in the local packing exclusions (`.repomixignore:7-9,29-31`). [Repomix defaults](https://github.com/yamadashy/repomix/blob/main/src/config/defaultIgnore.ts) already cover `uv.lock` and [configuration can change those defaults](https://repomix.com/guide/configuration). Constitutional diff exclusions at `.constitution/constitution.yaml:41-49` serve a separate purpose. Check the actual packed file list, version and tokenizer before assigning cost. Include lockfiles when investigating dependency identity.

Keep the behavior-specific reading rules at `AGENTS.md:17-18`. Kernel changes require the kernel specification and framework changes require the framework specification. A port index or a scoped proof map helps navigation. Neither rule requires both specifications before every edit. Evaluate any shorter guidance against the blinded tasks above. Keep historical walkthroughs labeled with the release actually exercised (`docs/guides/publishing-and-adopter-onboarding.md:27`) until replacement evidence exists. `README.md:38-54` already presents the paths in a TypeScript context. The consequential README discrepancy is H-03.

### Obligations with consequential current evidence

The derived source at `.constitution/tasks/critical-path.md:126-289` lists 158 outstanding rows. Five are deferred tickets. The rest are 153 unresolved follow-ups from 160 structured closeout follow-ups. The separate delivery section at `:291-303` contains seven resolutions. Of the outstanding rows, 150 say “No explicit replacement or route,” five have a route and three have completed replacements. A textual mention of an epic is useful routing evidence, even where no formal replacement exists. The examples below distinguish a current implementation gap, evidence to link and an already recorded delivery.

| Source in `critical-path.md` | Current evidence | Recommended disposition |
|---|---|---|
| BL `fbae36193ded` at 132 | `e71f0b0` records the trusted-publisher transition. `.github/workflows/release.yml:10-16` and `:72-87` use that setup. The new testkit is one of the 20 published records at `32fe18d`. | Link local workflow delivery. Keep deletion of the old credential and external registry configuration subject to owner evidence. Do not ask to repeat the migration. |
| BL `b76ec54ebfa9` at 133 | `.constitution/tech-spec/changelog.yaml:59-65` and `5ea0784` identify the Bun checker and asynchronous TypeScript 7.1 API already present. | Candidate for explicit retirement of the old dual-pin plan. Preserve the public freeze tests and D-08. |
| BL at 134–137 | The version placeholder, dynamic lifecycle example, reachable hidden types and telemetry import remain visible. | Reuse A-16, E-03 and D-08. Do not infer completion from publication. |
| BN001 and BN at 138–140 | OD-04 and ADR-0074 superseded the blocked upgrade route. `.constitution/evidence/KRT-BO003/README.md:3-5` and `.constitution/tasks/completed/EPIC-BO-bun-refresh.yaml:199-205` support the broader upgrade. Bun 1.4.5 is now pinned. | Resolve the original version obligation with supersession and delivery evidence. The separate historical release checklist needs its own evidence. |
| BO `c9f63b77b98d` at 146 | The earlier parallel tool-order failure is recorded at `.constitution/evidence/KRT-BO006/README.md:9-15`. `5ea0784` and `e91381e` added normalization and `typescript/providers/bridge-ai-sdk/test/ai-sdk-provider-bridge-runtime.test.ts:162-290` covers interleaving. | Partial evidence. Locate or retain the two named post-upgrade REPL approval outcomes before closure. A-17 is a different integration case. |
| BP through CY at 147–185 | The ongoing lint transition intentionally retains the Biome alias. Several formerly proposed OXC decisions are closed. `.constitution/tasks/epics/EPIC-CB-biome-retirement.yaml:45-84` requires final live discovery and ledger preservation. | Route remaining suppression and transition evidence to CB. Avoid reviving past wave mechanics as product requirements. |
| CZ and DB at 186–198 | Proof input closure and argument checking remain specifically bounded at G-04 and D-12. | Preserve staged enforcement. A separate declaration of the project inventory is guarded by parity and is not by itself a failure. |
| DC through DF at 199–225 | The one-way inventory warning at 223 is stale. `tools/conformance/harness/core/profile.ts:510-555` checks both directions and `tools/conformance/harness/test/durable-claims.test.ts:59-97` tests them. The old DE dependency versions at 220 predate today’s lock. | Record delivery for `EPIC-DF#follow-up:a98f82e2c3a4` through DP002 and review the historical version route. Preserve D-13 and the comparative-judgment limitation in CAP-038. |
| DK and DL at 226–239 | The shared portable guard tracks the synchronous callback prefix without a host async context. The asynchronous guarantee is conditional at `typescript/kernel/backends/shared/src/lib/backend-transaction-guard.ts:23-31` and `:52-85`. DL also records lineage and lease-shape defects. | Keep proposed OD-29 and OD-30 visible, particularly for nested work after a wait. Retain A-04 and A-05. The Rust step returns a different tuple and DS must not borrow TypeScript evidence. |
| DM at 240–252 | KRT-DM001, DM002 and DM007 landed. The validator and compound-operation stop conditions were real. See `.constitution/tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml:360-386`. | Reuse DM003–006 after OD-24 and OD-23. Keep root-cause precedence, update the interim secondary-error expectation when atomic failure lands, and retain C-03’s two-turn regression. |
| DN `b047d6c7b5de` at 253 | Registry records and the exact local tag support the 0.5.0 publication. The packed live probe is tied to an earlier reviewed tree. | Preserve the delivered in-process proof, verify residual release-specific consumer and provenance evidence, then resolve explicitly. D-09 is an additive recommendation. |
| DO at 254–262 | Intermediate pending-node detection and one physical writer ordering have evidence. `.constitution/tasks/completed/EPIC-DO-durable-control-mutants.yaml:253-257` records sensitivity and isolation limits. | Keep OD-26 and the reverse-order issue. Serialize the database-list test relative to other users of that server or isolate the service per checkout. |
| DP `6d0ed19ed986` at 263 | DQ002 now verifies the timestamp bracket per process epoch. `tools/conformance/harness/core/step-execution.ts:975-985` and `tools/conformance/harness/test/server-clock-verification.test.ts:364-387` contain the regression. Commit `af182b9` records execution. | Candidate for formal delivery. The existing replacement is done, without a source resolution. |
| DP `14104e81e6e5` at 265 | DQ005 added root lint, with the failure control recorded by `48e47a7` and parity checked at `tools/scripts/generated-prerequisites.test.ts:210-223`. | Candidate for delivery. H-04 separately corrects the operator description. |
| DP `4410843dc7cf` at 266 | DQ002 narrowed both assertion values to strings at `tools/conformance/harness/test/durable-control-mutants.test.ts:496-520`. `af182b9` and `1f525ba` report clean tools typechecks. | Candidate for delivery. This fixes two historical diagnostics. It leaves the coverage gap in G-03. |
| DQ at 267–279 | The old list of undetected claims at 268 and “missing preflight” at 279 are stale. See `spec/conformance/kernel/negative-controls.json:1060-1067` and `tools/scripts/publish-registry.ts:732-789`, `:812-821`. The local test at 276 skips step assertions, but the compiler checks them in `tools/conformance/harness/core/certification-rules.ts:818-836` and `:1396-1402`. | Retain D-06, D-07, G-05, G-08 and H-04. The formatting incident at line 274 was corrected, while the workspace check gap remains. Eleven direct step error comparisons match their own catalogues. The twelfth historical example is nested in `spec/conformance/kernel/plans/kernel-shared-writer-syscall.json:713-718`. No invalid current literal was demonstrated. |
| DR and DT at 280–289 | The three OD-28 claims remain. The old count of 91 at 283 predates the DR controls. The durable-register preflight exists. Overlapping negative-control work and the serial fixture defect remain. | Preserve OD-28. Reconcile 281 and 283 against the current inventories. Reuse C-05 and G-02. Keep the external timing and receipt limitations scoped to their measured configurations. |

The seven delivered IDs are the six DF sources `a3eeceeb56c8`, `24d142993a36`, `10e41de18ba0`, `d2fd76377d03`, `42d2c4ba98cb` and `14e3b30212f9`, resolved by `.constitution/tasks/completed/EPIC-DO-durable-control-mutants.yaml:262-304`, plus DP `e332d6c0b90f` resolved by `.constitution/tasks/completed/EPIC-DN-publish-backend-testkit.yaml:324-330`. They cover shared-writer and expiry detection, intermediate crash and reopen controls, the memory fault seam, its integration instructions and the in-process testkit statement. Their source IDs remain separate from the residual risks above.

### Decisions and boundaries retained

- **Open product choices.** OD-01 through OD-03 govern divergent history merge, generalized worker aggregation and managed subject-level erasure (`.constitution/reports/open-decisions.yaml:2-68`). Existing branching, recursive handles and configured scope-wide behavior do not settle those choices.
- **Closed rulings.** OD-04 through OD-14, OD-16, OD-21, OD-25, OD-28 and OD-31 remain closed. Keep the toolchain sequencing, accepted as-shipped lint policy, codec authority, crash point semantics, three registered exceptions and exact published invariant identifiers. No proposed selection overrides a closed ruling.
- **Proposed decisions.** OD-15, OD-17 through OD-20, OD-22 through OD-24, OD-26, OD-27, OD-29, OD-30, OD-32 and OD-33 are still proposals. Some have observing implementations or interim choices. Route validator and synchronous helper scope together under OD-23, and transaction semantics under OD-24. Reconcile the two transaction guard proposals against the shipped synchronous-prefix fallback. Keep reopened syscall versus SPI fields and durable native-reference proof distinct under OD-32 and OD-33.
- **Accepted exclusions.** The 23 product exclusions, `.constitution/prd/vision.md:87-107` and ADR-0055 preserve an embeddable SDK, one ReAct baseline, the provider bridge, stdin-driven CLI and host-owned identity and retention. This audit proposes no managed service, UI, MCP server, new runner family, native provider fork, public session package, cross-tenant query or new framework port. External clients, side-effect deduplication and key management stay with their respective owners.

### Reassessment of the previous baseline

The July report at `.constitution/reports/audit-2026-07-04-170703-post-epic-87-baseline.md:25-65` is historical. The old publication epic BI was retired in favor of BJ–BM at `.constitution/tasks/changelog.yaml:803`. I did not repeat the claims that there is no release gate, no caching, no experimental markers, an active core-types shim, an absent database readiness wait, a wholesale PostgreSQL blob rewrite or only duplicated backend helpers. The current release records, `.github/actions/setup-toolchain/action.yml:23-44`, `tools/scripts/services-up.sh:35-54`, `typescript/kernel/backends/postgres/migrations/0001_relational_schema.sql:26-70`, ADR-0067 and the shared backend modules change those conclusions. The older SDK freeze and host concerns now have the narrower evidence in D-08 and E-03.

BK added a shared regeneration argument parser and provider diagnostic screening (`tools/scripts/authority-guardrails/authority-guardrails.ts:335-357` and `typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-utils.ts:673-694`). The retained distinction between replay metadata and screened diagnostics leads to A-18. The earlier memory purge concern has a targeted concurrency test (`typescript/kernel/backends/memory/test/backend-memory.scope-store-concurrency.test.ts`). See the recorded test design in `.constitution/tasks/completed/EPIC-BK-kernel-substrate-hardening.yaml:125-135`. Historical gRPC deployment and correlation concerns were not promoted solely from the absence of a field. The audit found no basis to move host identity policy into the data-only transport.

<a id="handoff"></a>

## Product and feature direction suggestions

1. **Make a resumed turn dependable from the public SDK.** Start with the existing approval counter and sequential-batch fixture. Use a held-dispatch barrier and a single admission owner so A-32 accounting and D-15 timing are observable. Then prove the same turn across lease loss, a delayed provider and an approval-triggered reconnect. Record a compact timeline of attempts, committed calls, heads and terminal events. The independent deadline and continuation regressions can proceed now. OD-23 governs validator choice and OD-24 governs atomic rewind. Preserve those decisions for their owners before changing the corresponding contracts. This joins A-06 through A-08, A-11 and A-24 around the behavior promised in `.constitution/prd/vision.md:37-56` and `.constitution/research/2026-10-29-downstream-blockers-and-owner-rulings.md:217-229`.
2. **Give an adopter a verifiable first integration.** Turn the existing headless host and packed backend probe into a map of supported public operations. Include thread paging over the Rust service, historical reads, a real offline provider request, early cancellation and a compiled installed consumer. Compare the first event both live and over SSE (A-31). Keep private session experiments clearly delimited. A-02, A-17, D-09, E-03 and I-05 supply the smallest failure cases. Preserve the scope of ADR-0041, ADR-0059 and ADR-0068.
3. **Make each assurance claim independently checkable before expanding the fleet.** Restore the clean kernel dependency, reconcile tooling coverage and validate the actual emitted data. Start the focused framework assertion controls and native record checks where approved. Carry A-30 into Python triage. Then derive coverage and declarations from matching inputs and evidence. Keep DS → DG → DH → DI → DJ before CB and the Bazel migration, as recorded in `.constitution/tasks/critical-path.md:7-25`. Make I-04 a native triage input and D-06 a dependency of legacy deletion. Keep the owner’s stage and release gates. Require identical observation coverage when comparing timings.

### Order of work and evidence for moving on

| Owner decision | Work that can be scoped together | Evidence for a decision |
|---|---|---|
| Protect a normal iteration | Pair G-01, G-03, G-04, G-08 and D-02 with the source checks in D-16 and D-17. Review F-03 and H-05 independently of the runtime fixes. | A clean checkout and a second warm run agree. Each fixture names its missing dependency, invalid field or incorrect route. External action revisions are reproducible. |
| Strengthen one boundary at a time | Keep the compiler trials source-only. Start with the two clean options, A-31’s optional field and A-30’s Python step. Use generated cases for the smallest broken traces. | A wrong shape is rejected by the relevant checker. Public observations agree after restart or transport. The known counterexample fails before credit is given. |
| Preserve certification and cutover order | Complete DS → DG → DH → DI → DJ before CB. Link G-06 and F-02 to same-revision parity. Keep wave and task changes with the owners. | Required controls run against the relevant implementation. Earlier handlers retire with their last consumer. Names and tests match before replacement. |
| Decide whether greater parallelism helps | Run the four blinded exercises in the [guide assessment](#guide) with unchanged gate requirements. Record the actual packed context and proof quality. | Compare completed tasks, missed checks, time to actionable feedback and time to a correct result. Maintain isolation for shared services and generated files. |

### Review record and limits

Eight reviewers divided the investigations by section and then checked findings across section boundaries. The full ranked inventory received a second review. I verified the reported paths, compared them with competing evidence, checked the source owners and reviewed the resulting text. Examples that materially changed the report include the mixed unsupported status moving to J-01, the process inventory being separated from the validity of a certificate, one behavioral claim being distinguished from two intentional instrumentation claims in D-13, and the 91 stale mappings being counted within the 241 covered rows. Declaration reachability and public registry evidence were checked separately from consumer execution.

**Recheck points.** The main remaining reproduction questions are the two-turn SQL witness in A-04 and a provider-only structured finish in A-21. A-07 is a source-proven waiting path for a noncooperating asynchronous dependency, with no claim about the frequency of late effects. Preserve prior evidence at its revision. Amend superseded expectations before interpreting new runs, including the two interim DM002 checks named by `.constitution/reports/open-decisions.yaml:723`. Add distinguishing cases before making broader claims. The report keeps current coverage and missing evidence distinct.

### Handoff to `/interview for Tasks`

Use this report in the same conversation. Start with the host-visible failures and the decision dependencies above. Select outcomes from the evidence and consolidate overlapping work. Preserve each ID, category, exact file references, counterevidence and decisive observation. Reuse explicit owners and source obligations before proposing new work. Send the scoped Category J evidence to product, architecture or technical specification as appropriate. A pending ruling stays pending.

The current authority is the staged constitution plus the relevant boundary-owned packet, plan, binding, generated artifact and measured evidence. The project has 21 active epics, 316 open points and 14 existing waves. This report changes none of them. The next authorized planning conversation should decide how urgent runtime work fits that existing sequence, what evidence is sufficient to close the stale records, and which operational handoffs still need owner confirmation. The audit stops before the interview, planning edits, implementation, publication and external communication.
