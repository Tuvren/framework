# Spike report: KRT-H001 resume cursors across approval handle replacement

## Effort budget

- **Budget:** 3 story points. Stop when the question is answered or the budget is spent, whichever comes first.
- **Spent:** To be filled during execution.

## Question

- **Owner:** KRT-H001 (`.constitution/tasks/epics/EPIC-H-observed-stream-resume-conformance.yaml`).
- **Decision this spike must produce:** What reconciliation of ADR-0061 and the pinned streaming-resume contract should the owner and Stage 3 consider so each retained position remains distinguishable across approval handle generations without silently misreading an ambiguous v1 cursor?
- **Enough evidence:** A real approval trace shows equal start tokens with different required suffixes. The bounded comparison catches that counterexample with and without a checkpoint, distinguishes it from a valid distinct-turn reset and shows what eviction hides. Record the compatibility consequences and a recommendation, not a contract ruling.

## Context and objective

- **Trigger:** Audit 2026-12-26 finding A-11; ADR-0061 decisions 2–4, `.constitution/tech-spec/contracts/streaming-resume.meta.yaml` and `spec/streaming/resume/typespec/main.tsp` require both per-start reset and exact replay from a retained position.
- **Target:** Compare replay against the actual arrival order across a handle swap, using one session-owned sequencing history for live delivery and bounded retention. Preserve turn identity; call idempotency and execution resumption do not identify a wire position.
- **Surface:** BND-01 and BND-19, the published experimental stream primitive, resumable SSE IDs and WebSocket reconnect. Session ownership follows ADR-0063 and carriage stays private under ADR-0068.

## Codebase baseline

- **State today:** `typescript/runtime/src/lib/runtime-core-execution-session.ts` preserves the turn ID on approval; `runtime-core-startup.ts` emits another `turn.start`. `typescript/host/session/src/lib/duplex-session-binding.ts` swaps handles on one outbound stream. `typescript/host/remote-session/src/lib/remote-client-session.ts` records and forwards each event from one sequencer.
- **Discovered constraints:** `typescript/streaming/core/src/lib/stream-resume.ts` resets sequence to zero and clears the optional checkpoint anchor at every start. Replay validates anchor lineage when present, then selects the first retained turn and sequence match. The second start can therefore replay the old approval; after the first start is evicted its token can instead skip retained events. A single remaining match does not establish that the token was unique. `typescript/streaming/core/test/stream-resume.test.ts` covers resets on different turns, not two generations of one turn.

## Decisive pilot or probe

- **Revision and environment:** To be filled during execution. Record the checkout revision, Bun version, disposable in-memory runtime, observability settings and queue capacities.
- **Public interface and command:** Use `bun run conformance` for the existing baseline, not as proof of the collision. Record the disposable probe invocation during execution. Follow the approval scenario in `typescript/conformance-adapter/src/framework-adapter-session.ts`: start a real gated turn, connect `createDuplexSessionBinding` to `createRemoteClientSession`, observe the pause and dispatch one approving `approval_response`. Hold the resumed turn open for reconnect and capture both starts, the request, resolution and subsequent events. Preserve the original event and opaque cursor at each arrival index independently of replay; do not select positions by sequence alone.
- **Bounded comparison:** Exercise state observability off and on. Enumerate traces with two starts of one turn, one approval and zero or one checkpoint at each admissible position. Distinguish measured traces from modeled ones. Sweep positive queue capacities and trace prefixes to retain both starts, evict only the earlier start and then evict both starts. Use subsequent distinct-turn traffic as a full-eviction control. For every captured cursor compare `replayFrom` on the bounded buffer, the WebSocket handshake status and replay frames, and the result of presenting the corresponding `toResumableSseFrames` ID to the same replay surface. Keep later live traffic outside the comparison.
- **Expected observation:** For each retained arrival, the required replay is exactly the retained frames strictly after that arrival, including later turns, in order with identical event identity, payload and opaque cursor. Record the shortest conflicting pair and actual versus required suffixes before and after eviction. The same token cannot satisfy two distinct tails. Require the comparison to catch that failure and pass a distinct-turn reset. Check existing snapshot outcomes for unambiguous eviction, missing anchor lineage, malformed tokens and a fully evicted turn separately from the unresolved ambiguous-v1 case.
- **Observed result:** To be filled during execution.

## Options and trade-offs

- To be filled during execution. Compare preserving per-start reset with distinct generation identity against changing the reset rule to distinguish positions across handles. Include the unchanged v1 counterexample, fallback alternatives for ambiguous v1 tokens even after eviction, bounded memory, optional anchors and compatibility for existing producers, readers, retained buffers and both transports.

## Recommendation

- **Chosen option:** To be filled during execution.
- **Why it fits:** To be filled during execution.
- **Rejected options:** To be filled during execution.

## Downstream impact

- **ADRs to write or update:** Refer `.constitution/tech-spec/adrs/ADR-0061-event-stream-resume-cursor.md` to the owner and Stage 3 for reconciliation with the pinned contract.
- **Tickets unblocked:** None. KRT-H002 through KRT-H005 do not depend on a cursor repair; KRT-H003 uses a single start.
- **Work still held:** The A-11 repair, including cursor payload or public API changes, sequencing and reset rules, ambiguous v1 fallback and any session-frame changes, awaits an owner ruling and Stage 3 alignment.
- **Register entry closed:** None.
- **Tickets to add or split:** None in this epic. Reassess repair and compatibility scope after the ruling.
- **Spec edits required:** Stage 3 owns any authorized contract revision. This report is the only output; no code, shared scenarios, generated artifacts or active specifications change.
