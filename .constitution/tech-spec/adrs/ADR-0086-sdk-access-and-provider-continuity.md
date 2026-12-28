---
id: ADR-0086
status: accepted
date: 2026-12-28
certainty: settled
evidence:
  kind: ruling
  ref: .constitution/reports/2026-12-28-interview-realign.md
  date: 2026-12-28
  note: "The owner settled I-01, I-02, the public endpoint lifecycle, compatibility coverage, OD-40 and OD-41. The exact SDK spelling remains an implementation design choice."
---

# SDK access and provider continuity

## Context

Hosts depend on the installed public surface. The [December audit](../../reports/audit-2026-12-26-162357-agent-ready-codebases.md) found that a cursor could be consumed without a way to obtain it, that one configured tool’s route was described as dynamic, and that an example required a private factory. The advanced SDK and public adapter packages also exceed the scope of the implemented API snapshot. These decisions refine ADR-0036, ADR-0046, ADR-0047, ADR-0053, ADR-0057 and ADR-0059.

## SDK decisions

1. **History.** Keep the lazy, newest-first iterator. Provide a supported way to obtain an opaque continuation at the last consumed snapshot and resume strictly before it. Resolve the Thread and Branch in the host’s Scope, verify membership of the anchor in the current lineage and reject an invalidated cursor. Reopening an unchanged store must preserve the continuation. Advancing the Branch must not repeat newer rows. Thread enumeration is a separate operation. Preserve its exact kernel continuation inside the host envelope, including across gRPC. Bind it to the original filter. Never reconstruct a provider or kernel token from the last displayed row.

   Apply the owner’s rulings on [Thread enumeration](../../reports/2026-12-28-interview-realign.md#thread-enumeration) and [zero page sizes](../../reports/2026-12-28-interview-realign.md#zero-page-sizes). When Thread creation times tie, compare the raw UTF-8 bytes of the IDs on both listing and continuation. Avoid locale collation and normalization. Reject incompatible continuations explicitly. A zero page size is outside the shared positive-only domain. The Rust kernel must reject it before slicing, including on empty results. Map this local validation failure to gRPC `INVALID_ARGUMENT`. Omission retains its distinct meaning.

2. **Tool identity.** Each configured tool has one effective execution route. The host controls the Binding. Explicit registration can replace a previous configuration. Preserve the admitted identity through policy, observation, approval and recovery. If the route becomes unavailable or disallowed, refuse the call. For simultaneous alternatives, offer separate tools with distinct Capabilities. KRT-G004 must align the [Binding description](../../../spec/core/artifacts/json-schema/Binding.json) and the TypeScript declarations with this decision. Neither aliases nor metadata supplied by a provider can silently rebind the call.
3. **Client lifecycle.** Support registering a client, checking availability and detaching it without private imports. Preserve the simple configuration path. Prefer a narrow, host-retained handle that acts on the boundary used for dispatch. Tuvren owns lease correlation and rejection of stale results. A host still supplies its client transport. Specify exact names only after exercising an installed consumer. This decision grants no new support status to session packages or WebSocket carriage under ADR-0068.
4. **Compatibility.** Protect every documented stable entrypoint, including the SDK root and advanced subpath, core and supported published adapters. Discover entrypoints from reviewed support and export inventories. Explicit experimental markers keep their existing policy. A published implementation dependency is not automatically a supported host entrypoint. Prove the installed declarations, imports and behavior in a consumer outside workspace aliases. Apply ADR-0069 to intentional breaks, including changes of stability classification.

## Provider decisions

**OD-40.** A provider controls execution of its hosted tools and the content of the original response. A later prompt is built by the bridge from Tuvren’s stored, typed observation, honoring host filtering. Prefer native replay only when the destination adapter can reconstruct all required parts locally and preserve the stored result. A reference that depends on provider storage alone fails that condition. If permitted by the destination protocol, use a labeled portable observation carrying the stored tool name, outcome and serialized output. Keep it separate from ordinary client-executed call and result pairs. If neither projection is faithful and valid, return a typed incompatibility before sending a partial or fabricated request.

**OD-41.** Extend the shared provider and message authorities to represent block identity and order across interleaving, including a block that resumes after a different block begins. A provider can emit opaque continuity without visible text. Preserve the difference between this case, ordinary visible content and an explicitly redacted block. Keep approved opaque values within the protected, erasable message boundary. Do not turn transport diagnostics into continuity or expose hidden content. Keep provenance and ordering intact when projecting compatible items for the next request. Do not pass opaque provider values to an incompatible destination.

## Alternatives considered

Host-constructed cursors expose internals and cannot reliably preserve arbitrary continuations. Contextual tool routing changes authority during a call. Exporting the raw dispatch factory would make low-level controls part of a public workflow. Restricting the automated compatibility check to the main SDK leaves stable entrypoints unprotected.

Replaying all provider observations as text loses supported native structure. Forcing native format everywhere fails for adapters that omit results or reference provider storage. Omitting an observation can invite a repeated action. A separate provider-specific history would create a second persistence and erasure lifecycle.

## Consequences and acceptance

The [current bridge](../../../typescript/providers/bridge-ai-sdk/src/lib/ai-sdk-provider-bridge-prompt.ts) uses labeled text. The [OpenAI request tests](../../../typescript/host/repl/test/repl-responses-mcp.test.ts) exercise its offline projection. Replaying native results needs affirmative evidence for the installed provider version, tool family and storage mode. Compare emitted requests for successful and failed calls, host-sanitized output, removed declarations, a provider switch and caching enabled and disabled. Exercise both streamed and generated requests, including signature-only data, redaction, resumed blocks and incompatible histories. Preserve provider-required structure wherever the protocol requires it.

Update boundary-owned contracts, generated bindings, shared observations and compatibility evidence together. The SDK lifecycle needs a consumer to dispatch once, detach, observe unavailability and attempt the same registered tool again without a second dispatch. The freeze check must reject a breaking change reached only through an advanced or adapter entrypoint while leaving a private type outside the public graph untouched. These acceptance obligations still need implementation evidence.
