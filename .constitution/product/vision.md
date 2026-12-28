# Product Vision

## 0. Version

The newest entry in [changelog.yaml](changelog.yaml) gives this directory’s current version.

## 1. Executive Summary & Target Archetype

- **Target Archetype:** Embeddable stateful agent and workflow runtime kernel plus runner-oriented framework/SDK
- **Vision:** Tuvren becomes a trustworthy substrate for building long-lived agent systems whose progress, state transitions, interruptions, and control transfers remain durable, inspectable, and recoverable instead of opaque and fragile, and whose host-developer surface is ergonomic enough that serious operator-facing products can be built directly on the SDK without private shortcuts.
- **Problem:** Existing agent runtimes often make state continuity, tool execution, pause/resume, context shaping, and multi-agent control feel incidental or ad hoc, while many workflow systems hard-code one execution style as if it were the whole product. Equally, even when their underlying engines are sound, their host-developer surfaces force every consumer to compose low-level primitives, hand-roll terminal-value handling, reach around the SDK to read durable state, or commit to a single tool-authoring style. That makes long-running agent work hard to audit, hard to recover after interruption, hard to govern, hard to adapt cleanly across different execution models, and hard to build a credible product on without leaking implementation accidents into every host.
- **Jobs to Be Done:** Enable a builder to run durable agent or workflow execution with explicit history; let a host observe and steer execution safely; let a system execute tools, approvals, and handoffs without losing continuity; let downstream teams reason about what happened, why it happened, and how to resume, redirect, or swap execution strategy without discarding the shared runtime foundation; let a host developer assemble a serious operator-facing product (CLI, IDE integration, web console, ambient agent runner) from one curated SDK entrypoint without bypassing the host-facing boundary; and let a host inspect, list, and replay its own durable state without coupling to kernel internals.

### 1.1 Product Posture

- Tuvren is both the company brand and the product name; Kraken is the engine identity behind it. (Naming re-centered per issue #87 §14 at M10.3a: the prior definition — "Tuvren is the company brand, Tuvren Runtime is the runtime product, and Kraken is the engine identity" — treated "Tuvren Runtime" as a separate product name distinct from the brand; that separation is retired, and ordinary library consumers are never expected to type `Kraken*`. This is a naming re-centering only — it does not itself rename the repository, which currently remains the framework repo pending its own post-merge rename.)
- Tuvren must treat durable state continuity as a first-class product outcome, not an implementation detail.
- Tuvren must separate low-level runtime mechanism from higher-level execution policy so that the product can stay stable while agent and workflow behaviors evolve.
- Tuvren must be host-embeddable. The product serves applications, services, CLIs, and protocol adapters rather than replacing them.
- Tuvren must support a shared runtime foundation that can host more than one execution runner over time rather than treating one agent loop as the entire product ontology.
- Tuvren must preserve a language-neutral semantic core so future implementations can share one runtime meaning without turning the first TypeScript line into the permanent oracle.
- Tuvren must enforce that cross-implementation meaning lives in boundary-owned machine-readable authority and executable evidence rather than in any single implementation language, runner codebase, or human-prose document.
- The first product-depth implementation line must prove the SDK through a serious REPL-style reference host that exercises the runtime end to end without relying on private-only shortcuts that other hosts cannot use.
- Documented core runtime surfaces are expected to become real product scope for the first product-depth implementation line; long-lived deferral is reserved for ecosystem expansion or integrations that inherently depend on external SDK ecosystems.
- Every in-scope runtime feature defined by the project’s semantic docs is intended to be portable across implementation lines unless it exists only as an adapter to an external SDK or ecosystem-specific protocol.
- Host-developer ergonomics are a first-class product outcome on equal footing with semantic correctness. A curated host-facing SDK boundary, a batteries-included entrypoint, schema-agnostic tool authoring, and a first-party tool ecosystem surface are part of the product, not a courtesy facade.
- Single-tenant durable state must be inspectable, enumerable, and replayable through the host-facing SDK rather than through private kernel access; the first-party reference host must not need any seam that downstream hosts cannot also use.
- Production trustworthiness is a first-class product outcome on equal footing with semantic correctness and host-developer ergonomics: the durability and recovery promises must be demonstrably true under failure, the runtime must be observable enough to operate and debug in production, and untrusted edges must be governed rather than implicitly trusted.
- Tuvren must emit session content and operational telemetry as two separable data funnels born at the same runtime execution: the content funnel is the tenant-owned data a session needs to work; the telemetry funnel is the operational metadata around it. How each funnel persists — split, unified into one store, or mixed across storage substrates — is the host's construction-time decision, never a fork of the runtime.
- The curated host-facing SDK boundary is the only supported host-developer surface; internal runtime machinery is not a host-facing API, and the first-party reference host must model what a real downstream host imports rather than what the monorepo makes reachable.
- The host configures a single route for each tool. Tuvren checks whether the model can see the tool and whether that route may execute the call. It preserves attribution to the underlying Capability.
- Tuvren must distinguish the model-facing Tool Surface from the underlying Capability, and must represent the execution class that owns each capability invocation rather than treating every tool as a locally executed developer function.
- Tuvren must never imply stronger control than the execution class actually grants; provider-owned and client-owned invocations are represented as known capabilities with explicit observation and control limits.

### 1.2 Success Criteria

- A builder can embed Tuvren as the execution substrate for an agentic product without having to invent custom persistence, pause/resume, or recovery semantics.
- A host can observe execution in real time and still rely on a durable post hoc history of what was committed.
- A human supervisor can interrupt, approve, reject, or resume sensitive work without corrupting the execution lineage.
- A multi-agent workflow can delegate, hand off, and continue work while preserving traceability and avoiding ambiguous control transfer.
- A host application developer can build a serious operator-facing host from the same high-level SDK surface used by the first-party reference host rather than depending on private runtime seams.
- A host application developer can issue a first Turn from one batteries-included entrypoint without composing kernel, backend, runner registry, and runtime factories by hand, while retaining the ability to swap any of those substrates when product needs require it.
- A host application developer can author tools using Zod, Standard Schema, or wrapped JSON Schema with type inference flowing into the execute callback, and can also pass raw JSON Schema at the contract boundary without breaking compatibility.
- A host application developer can attach external Model Context Protocol servers (stdio or HTTP/SSE) as first-class tool sources without writing a bespoke bridge.
- A host application developer can list the threads owned by the runtime, list branches inside a thread, read the state at any TurnNode, walk turn history with a cursor, and read durable messages on a branch through the host-facing SDK alone.
- A first-party reference host proves durable threads, branching, streaming, approvals, steering, orchestration, extension behavior, and persistence as one coherent operator experience, in both an interactive readline mode and a headless stdin-driven mode, while reading durable state exclusively through the host-facing SDK.
- A test author or operations script can drive the reference host headlessly through stdin and capture an on-disk transcript that can later be replayed for postmortems or regressions.
- A runtime maintainer can introduce a new implementation language against shared contracts and behavioral fixtures without redefining the product’s semantic model.
- A runtime maintainer can build and judge a new implementation strictly from boundary-owned machine authority, generated artifacts, executable conformance evidence, and language-binding adapters, without reading another language's implementation, a generic runner's source code, or a Markdown document as the source of cross-language truth.
- A builder can trust that when a process is interrupted mid-turn, the runtime either resumes the unfinished work from the last durable checkpoint or fails cleanly, and never leaves partial or corrupt lineage; this guarantee is backed by reproducible failure-injection evidence rather than asserted by design alone.
- An operator can observe and reconstruct what a turn did — model interactions, tool calls, checkpoints, approvals, and recovery events — through a first-class telemetry surface, and can export that telemetry to standard tooling without coupling to runtime internals.
- A host can connect untrusted external tool sources and run sensitive tool work while trusting that inputs are validated, approval gates cannot be bypassed, runaway loops and resource exhaustion are bounded, and provider credentials never leak into durable state, telemetry, or transcripts.
- A builder can choose who executes a tool, including a provider, the Tuvren server or an attached client. For example, local search and provider search can be offered as separate tools. Each has one configured route, policy checks before exposure and invocation, and explicit limits on what the runtime can observe or control.
- A host developer can build a multi-tenant product in the topology of their choice (shared store with row-level isolation, store-per-tenant, central-metadata-plus-per-tenant-store, or fully decentralized) by binding a scope at construction, and can trust that one scope can never read, enumerate, or probe the existence of another scope's durable state.
- A host can retire an entire Scope, erase its sensitive payloads with host-held keys and reclaim unreachable state. Hosts choose Scope granularity and own any finer erasure policy.
- A host can recover an interrupted Turn with decisions intact. A replacement presents the same identity for an unresolved call so the external system can deduplicate the effect. A stale worker cannot advance committed history.
- A builder can trust that the runtime remains the source of truth for conversation state — a provider request is always reconstructable from durable lineage — even when the chosen provider offers stateful, server-side conversation APIs.
- A host developer can install a versioned, published SDK from the standard package registry, pin the stable core, and tell at a glance which surfaces are still experimental and excluded from the stability guarantee.
- A SaaS host can keep each tenant's session content in the tenant's own store while routing operational telemetry to a centralized store — or unify both, or mix storage substrates per funnel — purely through construction-time configuration, with session behavior unchanged and no session ever depending on the telemetry destination being reachable.

### 1.3 Scope Distinctions That Must Remain Stable

- **Semantic turn vs. execution run:** A user-visible turn may span more than one execution run when approval or recovery interrupts work.
- **Delegation vs. handoff:** Workers perform subordinate tasks and return results; handoffs transfer active control to another agent.
- **History preservation vs. active context shaping:** The active working context may be reduced or rewritten, but previously committed history remains recoverable.
- **Host control vs. runtime execution:** The host initiates, observes, and influences execution, but the runtime remains responsible for the execution lifecycle itself.
- **Framework vs. runner:** The framework supplies shared runtime services and contracts, while a runner defines one concrete execution model built on that shared foundation.
- **Machine authority vs. implementation projection:** Cross-implementation meaning lives in boundary-owned machine authority and executable evidence; an implementation language, generic runner codebase, or human-prose document is a projection of that authority and is never the source of cross-language truth.
- **Single-tenant durable reads vs. cross-tenant discovery:** Listing, reading, and replaying state for the runtime instance the host owns is a host-facing SDK capability; cross-tenant search, multi-tenant access control, and full-text indexed querying are deferred to a future hosted/server projection and are not part of the embeddable SDK.
- **SDK ergonomics vs. semantic correctness:** A curated host-facing surface, batteries-included composition, type-inferring helpers, and re-exported primitives are product responsibilities; they are not a substitute for the underlying semantic contracts, and they must not silently weaken any guarantee the boundary contracts make.
- **Authoring style vs. boundary contract:** Tool authoring may use Zod, Standard Schema, wrapped JSON Schema, or future schema adapters; the boundary contract still accepts raw JSON Schema and a `CustomSchema` interop shape. Authoring helpers add type inference and ergonomic defaults without narrowing what is legal at the contract seam.
- One Capability can appear under multiple tool names. Each configured tool retains one meaning and one execution route throughout the call.
- **Execution class vs. tool source:** The execution class names who owns a capability invocation — provider-native, provider-mediated developer-provided, Tuvren-server, or Tuvren-client — and is not the same as the tool source or the protocol used to reach the tool.
- **MCP as binding vs. execution class:** The Model Context Protocol is a binding/protocol mechanism that can appear under provider-mediated, Tuvren-server, or Tuvren-client execution; it is classified by who invokes or runs the MCP server, not treated as a top-level execution class.
- **Provider-native tools vs. local functions:** Provider-native tools are configured and exposed by Tuvren and executed by the provider; they are not modeled as locally executable functions, and Tuvren records only provider-exposed events and results for them.
- **Tuvren-client capabilities vs. server functions:** Client-side capabilities are leased endpoint capabilities executed in a client environment that may hold authority the server does not; they are not ordinary server functions and carry availability, lease, staleness, and partial-observability properties.
- **Content funnel vs. telemetry funnel:** Both are born at the runtime during the same execution, but only the content funnel is load-bearing for session correctness, continuity, and recovery; telemetry describes the execution without being required by it.
- **Exposure-time policy vs. invocation-time policy:** Distinct decisions: one decides whether the model ever sees a surface, the other decides whether a resolved capability may actually run.
- **Tenancy mechanism vs. tenancy policy:** The product owns the scope seam and isolation-by-construction (mechanism); the host owns what a tenant is, how tenants authenticate, how scopes map to stores, and cross-tenant discovery (policy).
- **Scoped vs. global content addressing:** Durable identity is resolved within a scope, so the same content in two scopes is two durable objects and existence is never observable across scopes; this is deliberate, not a deduplication regression.
- **Reclamation mechanism vs. retention policy:** The runtime can identify and release unreferenced durable state; the host decides which threads, branches, or scopes are still wanted and when.
- **Erasure vs. deletion:** Erasure makes a sensitive payload unrecoverable by destroying its host-held key while preserving the lineage hash structure; it is not destructive editing of committed history.
- **Provider state as cache vs. source of truth:** Provider server-side state and continuity artifacts are reconstructable optimizations the runtime may carry but never depends on; the durable lineage is always authoritative.
- **Stable SDK core vs. experimental surface:** The published, versioned host-facing contract is the stable core; surfaces still in flux are explicitly marked experimental and excluded from the stability guarantee.
- **Client-reported result as proposal vs. committed state:** A client-executed capability returns a proposal that becomes durable state only through a runtime commit under valid execution authority; a stale or late client report can never mutate committed history.

### 1.4 Framework stabilization

The current phase is **1.0 Framework Stabilization**. The [August product ruling](../reports/2026-08-19-interview-realign.md#product-identity-and-archetype) defines Tuvren as an embeddable framework. The reference host proves that an adopter can work through documented, supported interfaces. Readiness for multi-tenant hosts depends on demonstrated isolation, recovery, erasure and observability.

For 1.0, a host can keep separate Branch histories, delegate work and choose how to combine results. Each configured tool has one execution route. An adopter can resume history through the SDK and manage client availability without importing private runtime machinery. The [December rulings](../reports/2026-12-28-interview-realign.md) distinguish these requirements from the evidence still needed.

Further full framework implementations and native provider integrations remain separate decisions. A native provider integration needs a concrete gap in continuity or context handling that the existing bridge cannot express.

## Appendix: Operator Preferences

- Formalize the project through the staged framework process, starting with a comprehensive PRD before architecture or implementation artifacts.
- Preserve the conceptual separation already established between kernel concerns and framework concerns while keeping the PRD technology-agnostic.
- Treat the first product-depth implementation line as TypeScript, with a serious REPL CLI as the proving host for the embeddable SDK rather than as a separate product direction.
- Keep the baseline TypeScript provider strategy limited to the AI SDK bridge while preserving Tuvren-owned provider semantics as portable authority.
- Treat the canonical event stream and SSE projection as portable runtime surfaces, while allowing AG-UI integration to remain implementation-specific because it depends on external SDK ecosystems.
- The proving host has now clarified the right high-level SDK boundary; the v1 commitment is one shared-primitive package with subpath exports plus one slim convenience package, with leaf packages peer-depending on the shared primitive package. Package publication and long-lived public-surface curation are no longer deferred and can be planned against this layout.
- Prefer path-level imports (subpath exports) for the shared-primitive layer; keep backends, stream adapters, runners, provider bridges, and the MCP client as separate root-only-exported leaf packages.
- Treat schema-agnostic tool authoring as a first-class DX property; the v1 supported authoring styles are Zod (v3 and v4), Standard Schema-compliant schemas, and wrapped JSON Schema; additional adapters ship as separate optional packages and are not part of the core surface.
- Treat MCP client integration over both stdio and HTTP/SSE as v1 scope; MCP server-side projection remains deferred.
- Treat headless mode for the reference host as stdin-driven only; do not introduce a script-file interpreter or external scripting language.
- Treat the kernel-level `thread.list` syscall addition as the structural completion of the existing `branch.list` primitive; advertise enumeration capability per backend so object-store-style substrates can opt out and remain conformant.
