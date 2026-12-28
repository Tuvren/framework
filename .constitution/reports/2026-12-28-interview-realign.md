# Framework stabilization decisions

The framework owner reviewed the open register, proposals from execution and recent deferrals in this workspace conversation on December 28, 2026. The review started at `0389256` after [EPIC-A through EPIC-D](2026-12-28-reconciliation.yaml) and [EPIC-E](2026-12-28-reconciliation-2.yaml). It follows the [August scope rulings](2026-08-19-interview-realign.md) and the [December audit](audit-2026-12-26-162357-agent-ready-codebases.md).

The owner requested context and trade-offs for each choice. The decisions below establish product intent and the work that follows. Only measured behavior counts as implementation evidence. The [outstanding obligations](../tasks/critical-path.md#outstanding-obligations) remain the source of pending delivery and retirement evidence.

## Rulings

### OD-01

For 1.0 keep divergent Branch histories separate. The host reconciles their outcomes.

Forking and moving a Branch head remain supported. Combining two durable histories would require conflict, provenance and side-effect rules. The owner retained the existing [merge exclusion](../product/out-of-scope/branch-merge-semantics-for-reconciling-divergent-histories.md).

### OD-02

Retain delegated workers, handoffs and ordered sequences for 1.0. Hosts combine child results and choose how to handle partial failures.

A parent can observe descendants and collect individual results. The owner kept generalized parallel fan-out with a durable aggregation Step outside 1.0 to avoid making new cancellation, restart and partial-failure guarantees.

### OD-03

The erasure guarantee applies to a whole Scope. Hosts choose partition granularity and own keys, retention and finer cleanup.

The owner confirmed the [August ruling](2026-08-19-interview-realign.md#scope-and-data-lifecycle). A host needing independent erasure can isolate subjects in separate Scopes. An opaque key reference does not establish a subject index. The separate obligation to coordinate closing and retirement remains.

### I-01

Preserve lazy, newest-first history iteration and expose an SDK-issued opaque continuation.

The owner chose a compatible way for a host to resume after a restart. Validate the thread, Branch and anchor against the current lineage. A rewind that removes the anchor must invalidate its cursor. [KRT-F006](../tasks/epics/EPIC-F-complete-thread-and-history-reads.yaml) covers the five existing reads. Cursor issuance requires a host-runtime contract amendment and its own proof.

### I-02

Each configured tool has one way to execute. The host chooses the route and can configure different tools for alternatives.

The owner explicitly excluded dynamic capabilities on a single tool. Preserve the [registered replacement behavior](../../typescript/runtime/test/binding-resolver.test.ts) and stable capability identity across policy, invocation and observation. Reject an unavailable or disallowed route without silently switching it. KRT-G004 covers attribution.

### E-03

Provide an obvious, supported client lifecycle without requiring hosts to import engine internals.

The owner required a discoverable public surface and asked for engineering judgment about what to expose. The recommended design retains simple endpoint registration and lets hosts observe availability and detach an endpoint through a narrow public handle. Dispatch leases, binding lookup and stale-reply handling stay inside Tuvren. Exercise attach, successful dispatch, detach and a refused second dispatch from an installed SDK before freezing any names. [KRT-F008](../tasks/epics/EPIC-F-complete-thread-and-history-reads.yaml) still owns correction of the private imports. ADR-0068 continues to keep session packages private.

### API freeze

Enforce the stability promise for every documented stable public entrypoint, including the advanced SDK and published adapters.

The owner chose compatibility review and consumer checks across the documented public surface. Keep explicitly experimental exports flexible and private packages private. [ADR-0059](../tech-spec/adrs/ADR-0059-sdk-advanced-composition-surface-and-kernel-grpc-client-leaf.md) already establishes that scope. The [current check](../../tools/scripts/api-freeze-gate.ts) covers a smaller set. Expanding it and proving installed consumers are implementation work.

### OD-34

Use actual creation order for predecessor eligibility. A later turn cannot invalidate an earlier one, even when clocks tie or regress. No legacy order migration is required for the unused pre-1.0 stores.

The owner chose actual order over sorting IDs and timestamps. In the [two-turn investigation](../spikes/SPK-KRT-C004.md) a later turn could invalidate its parent after a successful SQL commit. Apply the same predecessor rule at admission, reopening, integrity checking and reclamation. Prove both witnesses across memory and durable stores before resuming the KRT-C005 optimization. The owner confirmed there are no deployed histories to migrate. Start the revised format with fresh stores. Do not infer old order, silently rebuild a database or remove user data.

### OD-20

Use a single clock source for every kernel-stamped timestamp within a transaction. Reject backward updates instead of clamping them.

Shared-clock backends use the transaction’s backend clock. Embedded backends use the injected kernel clock. A regression may temporarily prevent a write. This keeps cleanup horizons and record updates comparable without inventing time. The [clock tests](../../typescript/kernel/backends/postgres/test/backend-postgres.lease-clock.test.ts) cover skew and rejection. Ancestry uses creation order under OD-34.

### Compatibility preference

The owner welcomes breaking changes during stabilization and confirmed that no existing deployment needs an old store migration.

Choose the clean contract when preserving an obsolete format or workaround would complicate it. Review intentional public changes through the agreed compatibility checks. The owner's instruction does not authorize deleting any data or publishing a release.

### OD-24

Fail the run and restore the Branch and Turn heads to the stable position in one kernel transaction. Retain only the failure record and diagnostics. Never publish partial work as a readable archive.

The owner chose a compound failure transition. A separate rewind leaves a window for readers and can race a successor. Require ownership and position checks, an unambiguous retry after a lost response, and failure injection around commit. Keep the first fatal error. [KRT-DM003](../tasks/completed/EPIC-DM-tool-admission-integrity-and-codegen-free-validation.yaml) needs the operation, shared conformance, transport mapping and implementations before the existing secondary-error expectations can be removed. The owner accepted less forensic detail in exchange for excluding partial tool calls and inputs from archived reads. Keep the cause and call identifiers. A deliberate rewind of valid committed history still follows ordinary archival rules.

### OD-29

Resolve this duplicate through OD-30. Require full transaction guards by default and explicit opt-in to the limited portable mode.

[Reconciliation on December 4](2026-12-04-reconciliation.yaml) renumbered this question. Keep both IDs for traceability and use a single implementation and acceptance test set.

### OD-30

Require full transaction guards by default. First-party hosts provide context tracking where available. Limited portable behavior requires an explicit choice.

The owner accepts changing construction defaults. Check nesting after suspension and unrelated access to a live handle without breaking independent queued transactions. A platform without causal context must fail configuration unless the host explicitly accepts synchronous-entry protection and expiry at settlement. Keep platform imports outside the portable path. The [memory guard tests](../../typescript/kernel/backends/memory/test/backend-memory.transaction-guard.test.ts) distinguish the two modes.

### OD-46

Keep one durable deadline for the whole Turn, including approval waits and changes of execution owner. Stop admitting work at expiry and bound finalization and hooks separately.

The owner chose a firm limit across recovery. Persist the original bound and deadline in an agreed clock domain. Check the remaining budget before any replacement dispatches work. Do not let a new worker, a new Run or a handoff replenish it. The [current implementation](../../typescript/runtime/src/lib/runtime-core-execution-session.ts) establishes a new deadline after takeover. Bound how long the caller waits for finalization. Surface an unconfirmed durable commit as an explicit uncertain outcome and reconcile it during recovery. Report success only on confirmation. Cleanup cannot authorize another tool or model call.

### OD-47

Keep the assistant’s original call order for sequential batches. Persist each approval, rejection and edit before acting on it.

For calls A, B and C, a decision on C survives while B waits. A crash or another gate cannot revive a rejected call or replace edited input with the original. Preserve completed results and recheck authority before dispatch. The [runtime closeout](../tasks/completed/EPIC-B-bounded-resumable-turns.yaml) records why saving only results or retaining edits in memory is insufficient.

### Server tool admission

Keep the initiating agent’s fixed-window budget across handoffs and takeovers. Only a genuine approval resume starts a new segment. Normal window expiry still replenishes capacity.

Charge each distinct admitted server call once, including a middleware-added call in a group. A retry or approved edit of the same call cannot consume a second slot. Persist enough state to resume the active window, including its start and admissions. The [current rate limiter](../../typescript/runtime/src/lib/server-rate-limiter.ts) is independent of the cumulative Turn call bound and the durable deadline.

### OD-45

Validate message content at each actual read. Metadata-only finalization need not reread the active history.

The owner accepts that a missing or erased body may first be detected by a later consumer. Resume, runner input, rewrites and hooks that request content still surface a typed failure. The [finalization tests](../../typescript/runtime/test/runtime-core.head-reads.test.ts) cover the distinction.

### OD-23

Select z-schema 12.10.0 for a single Tuvren-owned production validator. Keep synchronous validation for plain SDK schemas and honor explicit host validators. Distribute the adapter in a small shared implementation package and keep `@tuvren/core` dependency-free. Treat optional formats as annotations and honor explicit validation requirements.

The owner chose the synchronous candidate after reviewing [the comparison](../spikes/SPK-KRT-OD023.md). Require registration of all resources, eager verification of references including fragments, rejection of duplicate dependencies and full isolate qualification. The public helper must validate plain schemas. The MCP adapter must also replace its SDK’s default validator. KRT-M003 through KRT-M005 carry the work deferred from KRT-DM004 through KRT-DM006. The owner chose a separate implementation package despite the extra build and publication work. Keep the SDK helpers as the obvious public entrypoints. No adopter needs to import the validator package or a library-specific type. Optional format metadata must have the same behavior in all consumers. Continue enforcing required dialect assertions, explicit constraints and host validators.

### OD-40

Preserve the typed provider-owned result. For a later request, prefer a native replay that is proven self-contained. Otherwise use a labeled, protocol-valid rendering of the stored observation or return a typed incompatibility error.

The owner chose fidelity without depending on provider storage. The provider owns the original execution. Tuvren controls the [later prompt projection](../../typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-prompt.ts). The installed adapters [send references or omit some results](https://github.com/vercel/ai/blob/213cc8dad3d0492d2340f64783d3ad0a09a978ce/packages/openai/src/responses/convert-to-openai-responses-input.ts#L1004-L1135), [pair MCP results with earlier calls](https://github.com/vercel/ai/blob/ffa8c5808e4164b4f86d69a9f68828a1ae7a298f/packages/anthropic/src/convert-to-anthropic-messages-prompt.ts#L1064-L1092), or [require provider metadata](https://github.com/vercel/ai/blob/213cc8dad3d0492d2340f64783d3ad0a09a978ce/packages/google/src/convert-to-google-generative-ai-messages.ts#L552-L575). Respect the actual provider’s protocol and the host’s sanitized values. The existing [offline tests](../../typescript/host/repl/test/repl-responses-mcp.test.ts) show the text projection and the emitted request, without making claims about live model interpretation.

### OD-41

Extend stream and history contracts to preserve block identity, ordering and opaque continuity without requiring display text. Keep redaction distinct.

The owner chose shared representation so interleaved blocks can resume without being split or merged. Preserve only allowed opaque provider values, within the existing sensitive payload and erasure boundary. [Anthropic](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/blocks) distinguishes an empty signed block from a redacted block. [OpenAI](https://developers.openai.com/api/docs/guides/reasoning) supports opaque items for stateless requests. Never infer, expose or manufacture hidden text. A compatible provider still decides which replayed items it accepts.

### OD-15

Keep kernel.mutant.activation in the kernel operations catalog as a test control with a closed observation schema.

The [catalog](../../spec/conformance/kernel/operations.json) now exists. Activation says the injected fault ran. The verifier must still observe the designated behavioral failure before giving credit. Keeping this entry avoids a second catalog.

### OD-17

Certify overlapping attempts at transaction entry and correct serialization in each release order. Test cross-process races independently.

The [in-process race plan](../../spec/conformance/kernel/plans/kernel-concurrent-writer-syscall.json) requires both receipts before release. The lock serializes the updates themselves. [Native Rust trials](../evidence/KRT-DE005/final-run.md) verified the two release orders. A behavioral control must detect acceptance of a stale update. Never infer two-process winner order from this test.

### OD-18

Protocol 0.2.0 defines the available wire methods. Declared capabilities and storage determine the required method families.

Memory need not reopen durable storage. A missing method required by a claim is a failure. For unsupported families use the typed [protocol errors](../../tools/conformance/adapter-protocol/protocol.schema.json). Keep transport failures separate from native operation outcomes.

### OD-19

Keep the seven legacy composite checks isolated under kernel.edge-validation.composite until replacements are proved. Canonical edge validation uses kernel.edge-validation.

The owner chose to retain a diagnostic baseline for Go, Python and Dart during their transition. Legacy passes cannot earn a canonical certificate. The [Rust capability trial](../evidence/KRT-DE006/rust-edge-capability-probe.json) demonstrates the distinction. [EPIC-DJ](../tasks/epics/EPIC-DJ-retire-legacy-kernel-plans.yaml) removes the legacy path after its port prerequisites.

### OD-22

Ratify process routing, spawn, grouped outcome collection, backend clock selection and per-profile bundles. A cross-process race must demonstrate overlapping entry, one successful commit and one safe rejection, whichever writer wins.

[The shared writer plan](../../spec/conformance/kernel/plans/kernel-shared-writer-syscall.json) uses two processes on shared storage. The verifier collects the observed outcomes only after both entry receipts. A particular release order cannot force a database winner. Keep the missing observed reverse winner in EPIC-DO’s evidence follow-up. Repeated random races are not a release condition. Clock skew evidence has its own checks.

### OD-26

Accept the existing early-node control for all three intermediate crash claims when each genuine fault is reached and its designated rollback assertion detects the leak. Publish the limits.

The [control manifest](../../spec/conformance/kernel/negative-controls.json) and [durability tests](../../tools/conformance/harness/test/durable-control-mutants.test.ts) require the fault receipt, activation, designated failure and passing baselines. Both SQL backends rejected the alternative early-head commit. Do not claim direct sensitivity of every head, lineage and visibility assertion. Keep the [specific follow-up](../tasks/critical-path.md#outstanding-obligations) visible.

### OD-27

All Tuvren-owned versions stay on 0.y.z until the owner personally proves stability and explicitly authorizes 1.0. Use the next minor for a breaking change in the meantime.

The owner rejected automatic promotion at the first break. This applies to the kernel packet and catalog, the core packet and two runtime plans already labeled 1.x. Package versions remain independent of packet, catalog and plan versions. Do not change upstream dependencies, external standards, wire identifiers, old releases or past evidence to suggest a different history. [SemVer 2.0.0](https://semver.org/spec/v2.0.0.html) leaves pre-1.0 policy to the project. The owner authorized a separate PR to correct the five source artifacts, enforce the rule in verification and regenerate affected evidence.

### OD-32

Keep the shared persistent-reopen profile minimal. Add an optional cross-language profile for reopened lease, liveness and thread-time fields when another durable port needs it.

The [profile requirements](../../spec/conformance/kernel/profiles.json) allow durable stores without liveness or enumeration. SQLite and PostgreSQL already carry TypeScript backend-interface proof of these fields on reopen. The basic shared certificate alone must not be cited as evidence for those optional fields.

### OD-33

Add native mutation tests for both SQLite and PostgreSQL and link them from the obligation map.

Each backend currently [decodes SQLite rows](../../typescript/kernel/backends/sqlite/src/lib/sqlite-lookups.ts) or [decodes PostgreSQL rows](../../typescript/kernel/backends/postgres/src/lib/postgres-lookups.ts). Serialization cannot expose a retained reference. Mutate caller input and values returned from a read, then verify fresh reads and reopened state. The owner chose this coverage to catch a future cache regression.

### OD-48

Stop publication in every refresh mode if any runner does not provide usable structured output. Keep the previous complete generation and retain diagnostics in ignored logs.

A [suite manifest](../../spec/conformance/interop/rust-kernel/scenarios/suite-manifest.json) describes planned checks. A capture error cannot establish that those checks ran. Align the [interop path](../../tools/scripts/compatibility-report.ts) with the harness. A valid report containing measured failures remains eligible for an intentional failing-evidence refresh.

### OD-49

Reuse complete passing control groups only inside one verification invocation with equal bound inputs, working directory, child environment and stable host checks. Execute again on uncertainty.

The owner accepted the stable-host assumption and the existing [reuse checks](../../tools/conformance/meta-conformance/negative-controls.ts). A host change prevents sharing. It must never change a verdict. The [two-consumer experiment](../evidence/KRT-E008/contract-run-summary.json) saw 26 executions for 45 selections. It does not prove reuse across all three consumers. A full local run on December 28 executed some controls again during conformance without establishing input equality.

### Planning and delivery

Put correctness, recovery and the unblocked validator work ahead of the next product wave. Optimize memory point reads only after the predecessor rule is proved.

The owner authorized separate governance commits in the version-policy PR, green checks before both merges, and verification of master. The CI repair remains a distinct PR. Closing an owner decision assigns work. It does not count as delivery or publication of a package.

### Repository settings

Leave branch protection unchanged until a checked route exists for reconciliation commits.

At review time, GitHub reported no protection or ruleset on master. Both named GitHub Actions jobs run on pull requests and after updates to master. Current reconciliation commits go directly to master. Demonstrate a checked path first, then the owner can enforce the checks in ADR-0069. No settings change was authorized.

### Evidence follow-up

Keep OD-50 open for a later decision on independent assurance of measurements.

The owner requested a follow-up. The existing check validates consistency with external repository authorities. It cannot establish that every recorded diagnostic or numeric measurement is authentic. The active plan must retain this decision separately from stopping publication when a runner returns no usable report under OD-48.

### Bun and TypeScript

Retire the proposal to maintain TypeScript 6 beside TypeScript 7. Plan a coordinated Bun 1.5 upgrade.

Bun 1.4.5 currently checks source, and TypeScript 7.1.0-beta handles declaration and compiler API work. The owner chose one upgrade covering runtime archives, type declarations, lockfile and CI. Check the [Bun 1.5 behavior changes](https://bun.com/blog/bun-v1.5) with source, declarations, API extraction, incremental files and README rendering before changing the pin. An update of @types/bun alone does not complete the upgrade.

### OpenAI upgrade evidence

Retire the obsolete OpenAI adapter version hold. Keep a focused regression for parallel tool-start order with the current SDK.

The historical [BO investigation](../evidence/KRT-BO006/README.md) recorded failures with 3.0.118. With 3.0.147 the owner accepted the current baseline and requested a specific regression. The standalone and provider-matrix suites passed all 34 tests, including four approval cases on local mock servers. This does not identify the exact cause of the older difference.

### Historical release order

Accept the observed 0.2.0 milestones and retire the requirement to prove the missing historical ordering of the consumer test.

The owner accepted the rehearsal, real publish, matching tag and GitHub Release plus the new consumer check below. The order of the original local verification and tag creation remains unproved. Record the ordered sequence with source and tarball identities on subsequent releases. Branch protection and the specific backend testkit proof remain separate.

### Publishing through GitHub Actions

All packages already publish through GitHub Actions using npm trusted publishing. Close the stale checklist items. No publishing configuration change is needed.

The owner confirmed the current path. All 20 publishable packages at 0.5.0, including the 19 original packages at [the first publication](https://github.com/Tuvren/framework/actions/runs/29142585828), have registry metadata naming GitHub as trusted publisher and linking to release commit `32fe18d86bcafd73adb240083ee68d85340aa72a`. Each declares provenance metadata. The repository’s legacy publishing secret was absent. This establishes the observed publishing path, without assuming that every private permission was audited. Real publication remains an explicit owner action using the [release workflow](../../.github/workflows/release.yml).

### Thread enumeration

Order Threads by ascending creation timestamp, then by the exact UTF-8 bytes of their identifiers. Incompatible cursors require an explicit restart.

The owner chose one total order for sorting and seeking. Distinct Unicode spellings remain distinct. This concerns the order of a Thread listing, separate from Turn ancestry under OD-34. The TypeScript memory path mixed locale sorting with a different cursor comparison. With `a` and `Z` at the same timestamp, a one-row walk skipped `Z`. The [PostgreSQL schema](../../typescript/kernel/backends/postgres/migrations/0001_relational_schema.sql) already uses byte collation. KRT-F003 must prove the whole listing against concatenated pages and document explicit cursor rejection.

### Zero page sizes

The native Rust kernel must reject an explicit zero thread page size consistently. The gRPC service maps that validation error to INVALID_ARGUMENT.

The [operation catalog](../../spec/conformance/kernel/operations.json) already permits only positive limits, and the [gRPC status definition](https://grpc.io/docs/guides/status-codes/) classifies invalid inputs independently of store state. The owner chose a specific Rust validation error for empty and populated stores. Keep omission distinct. No new portable out-of-domain error is implied.

## Evidence boundaries

The owner requested a full pass over all 25 unresolved decisions and current deferrals. Four read-only reviews traced scope, storage, runtime and certification, and three focused experiments requalified schema options. The [comparison](../spikes/SPK-KRT-OD023.md) records versions, methods and gaps. The owner prefers deliberate breaks during stabilization. No work in this interview authorizes a package release, deletion of an existing store or a change of repository permissions.

The worktree started at `0389256`. The subsequent CI-only changes at `2bca924` did not change the provider sources or dependency lock used for these tests. All of the following commands used the repository environment with Bun 1.4.5.

| Observation | Evidence and limit |
|---|---|
| Provider replay | The [offline Responses suite](../../typescript/host/repl/test/repl-responses-mcp.test.ts) passed 60 tests. The bridge suites for provider-executed fidelity, history and runtime passed 55. The installed adapters were OpenAI 3.0.147, Anthropic 3.0.146 and Google 3.0.152. The tests observe request projection and local outcomes. They do not measure a live model’s interpretation. |
| Parallel calls | Running `bun test test/repl.aimock-openai.test.ts test/repl.aimock-matrix.test.ts` from `typescript/host/repl` passed 34 cases and 472 assertions. The historical two-start interleaving needs a dedicated regression. |
| First published Turn | `bun tools/scripts/publish-registry.ts --verify-consumer` ran with 0.2.0 and 0.5.0 separately. Each fresh registry install completed a first Turn with two durable messages. Neither test compiles the backend testkit entrypoints or verifies publication provenance. |
| Release records | GitHub records the [0.2.0 rehearsal](https://github.com/Tuvren/framework/actions/runs/36618149458), [publish](https://github.com/Tuvren/framework/actions/runs/36622549665) and [tagged release](https://github.com/Tuvren/framework/releases/tag/v0.2.0), and the [0.5.0 rehearsal](https://github.com/Tuvren/framework/actions/runs/47483555910), [publish](https://github.com/Tuvren/framework/actions/runs/47483868590) and [tagged release](https://github.com/Tuvren/framework/releases/tag/v0.5.0). They do not establish the historical timing of local commands or all publisher settings. |

## Integrated verification after EPIC-D

The [CI repair](https://github.com/Tuvren/framework/pull/249) brought the release gate back through both jobs. This also supplies the two integration checks owed by EPIC-D. Both checked the same Git tree, `c8af2ba4f8fdc0d151a8c906d9ce8a209b39f545`, which includes EPIC-A through EPIC-E. The merged commit [280e327](https://github.com/Tuvren/framework/commit/280e327ec303fb5d5431668b9ea0dff9e6ecb160) has that tree.

- The [GitHub verification job](https://github.com/Tuvren/framework/actions/runs/52340855179/job/161883532837) checked out the PR merge commit `03d8191770265283276c5822420d7d9f3d6f7f4a`. All 40 steps of `bun run verify` passed. The [Bazel job](https://github.com/Tuvren/framework/actions/runs/52340855179/job/161883533435) passed independently.
- At the PR head `2bca924ffa5988fa26213680f7605917c6be6e03`, the local command `bun run nx run-many -t test --parallel=1` passed for 45 projects and 29 prerequisite tasks. Nx reused 72 of 74 task results. This was the ordinary cached workspace check.

This closes the integration obligation. KRT-Q004 still needs to compare control reuse across all three consumers and an independent execution.

## Evolution handoff

1. Product defines the supported stabilization scope, fixed tool identity, public host lifecycle, durable recovery and erasure boundaries.
2. Architecture assigns responsibility for each transition, including the failure outcome, approval ordering and later request reconstruction.
3. The technical specification records decisions and acceptance limits. The owning authority packets, generated bindings and conformance plans carry portable behavior. Keep the five corrected artifact identities on the owner-controlled 0.y.z line.
4. Tasks schedule correctness, recovery and schema work before the next product wave. Link replacements to their original obligations and keep claims open until delivery or retirement is evidenced. The [derived critical path](../tasks/critical-path.md) gives the current order.

The owner requested the governance records in separate commits on the version-policy PR. Execution of new runtime features is outside the interview.
