# Spike report: KRT-DK001 portable certification core

## Effort budget

- **Budget:** 3 story points (the `Effort` of KRT-DK001)
- **Spent:** 3 story points. The spike completed source inventory, two executable prototypes, and the portability decision analysis without changing tracked source outside this report. Milestone review repair extended the import-closure table into this document and extended the validator corpus with positive cases; no tracked source changed.

## Question

- **Owner:** KRT-DK001 (`.constitution/tasks/epics/EPIC-DK-portable-certification-core.yaml`)
- **Decision this spike must produce:** How does the full import closure of `tools/conformance/harness`, including plan compilation, certification assembly, conformance-contract and verification-logs, and the negative-control runner and claim coverage, split into a web-standard core and a Node driver? Do Ajv standalone validators reproduce runtime-compiled verdicts, and are generated outputs checked in or built? Does an in-process transport yield the same observations as stdio? Can AsyncLocalStorage be designed out of the testkit controls and the memory backend?

## Context and objective

- **Triggering upstream file or section:** `.constitution/tech-spec/adrs/ADR-0082-published-runtime-portable-backend-testkit.md` decisions 2 to 5 and 13; `.constitution/tech-spec/guidelines.md` section 5.11
- **Target:**
  - the module boundary across the full import closure between the core and the driver, including plan loading, negative controls, and certificate assembly;
  - the Node-only `kernel-mutants-storage.ts` and `kernel-conformance-fixtures.ts` testkit files;
  - validator verdict equivalence;
  - the generated-output strategy;
  - transport observation equality;
  - the AsyncLocalStorage residual.
- **Archetype / surface:** the conformance tooling behind the `@tuvren/backend-testkit` library surface

## Codebase baseline

### State today

The conformance runner is not one portable library with a thin Node adapter. It is a fused graph in which semantic evaluation, authority loading, filesystem access, process ownership, and transport ownership share modules. The important measured facts are:

| Area | Measured baseline | Boundary consequence |
| --- | --- | --- |
| Harness entry point | `tools/conformance/harness/run.ts` is 3,066 lines and imports `node:crypto`, `node:path`, and `node:process` at lines 17 to 19. It imports almost every harness, plan-compiler, certification, adapter-protocol, conformance-contract, and verification-log module. | Split before reuse. The entry point is the Node command driver, not the portable core. |
| Stdio client | `tools/conformance/harness/adapter-client.ts` imports `node:child_process`, `node:readline`, `node:stream`, and `node:stream/web` at lines 17 to 22. | JSON-RPC correlation and frame semantics can be portable only after child-process stdio ownership moves behind a transport interface. |
| Bun dependency | `tools/conformance/harness/operation-steps.ts:1` imports `semver` from `bun`. `check-selection.ts`, `multi-trace.ts`, and `run.ts` depend on this module. | Remove or wrap this dependency. A web-standard core can't import `bun`. |
| Assertion evaluation | `assertion-engine/index.ts`, `path.ts`, `operand-error.ts`, and `value-comparison.ts` have no direct Node imports. `assertion-engine/schema.ts` has no Node import but runtime-compiles `schemaValid` schemas at line 54. `integrity.ts` is semantic reference walking but calls `kernel-integrity.ts` and uses `Buffer.compare` at line 169. | Assertion evaluation is the best first portable-core candidate after validator injection and byte primitives replace `Buffer`. |
| Kernel identity | `kernel-integrity.ts` imports `node:crypto`, `node:fs`, and `node:path`, reads `spec/conformance/kernel/identity-recipes.json` synchronously at module scope, and uses `Buffer` for hex, UTF-8, concatenation, and comparison. | Keep deterministic CBOR projection in the core; move recipe bytes and digest implementation behind generated authority data plus a portability abstraction. |
| Observation encoding | `tools/scripts/conformance/observation-encoding.ts` has no imports and implements strict duplicate-key, duplicate-`$map`-key, non-finite-number, negative-zero, and integer-token rejection. `tools/conformance/harness/observation-encoding.ts` imports `node:fs` and `node:path`, reads the encoding schema at module scope, and runtime-compiles validators at lines 31 and 125. | The strict lexical reader is already portable. Schema validation and schema bytes are not. The epic needs an owner-approved narrow scope addition or a mechanical move because `certification/profile.ts` imports this file from outside the listed owned paths. |
| Plan compiler | `plan-compiler/index.ts` imports `node:fs/promises` and `node:path`, runtime-compiles the plan schema at line 253, loads plans and referenced fixtures/scenarios, and recursively scans `spec/`. `certification-rules.ts` imports `node:fs` and `node:path` and loads the schema registry synchronously at lines 138 and 144. `control-input.ts` reads the encoding schema at module scope and runtime-compiles projected operation input schemas at line 84. | Separate plan/rule evaluation from plan discovery and file loading. The core receives parsed plan, fixture, catalog, schema, and authority inputs. |
| Certification profile assembly | `certification/profile.ts` imports `node:fs/promises` and `node:path` but also contains substantial pure profile-selection, claim-inventory, capability, and undetected-claim logic. | Split pure selection/decision logic from packet, profile, and register loading. |
| Certificate bundle and provenance | `certification/bundle.ts` imports `spawnSync`, `createHash`, filesystem, OS, process, path, and `version` from `bun`. `certification/provenance.ts` owns subprocess execution, filesystem traversal, symlinks, executable bytes, `node_modules` state, and byte-exact implementation digests. `certification/control-link.ts` imports only `node:crypto`; its control-run identity digest is synchronous SHA-256 over canonical JSON text. | Bundle assembly is mostly driver orchestration. Control matching and certificate decision logic are portable after digest and environment inputs become explicit values. Provenance remains Node-only. |
| Secret absence | `harness/secret-absence/index.ts` has no direct Node import but imports `@tuvren/core/security` and uses `Buffer`. The imported core implementation is regex/object logic with no direct Node import in the inspected files. | This is portable in principle, but the dependency crosses EPIC-DK's owned implementation boundary. The epic must either accept the stable `@tuvren/core/security` dependency as part of the portable closure or obtain an owner ruling before moving or duplicating it. Don't silently copy it. |
| Adapter protocol | `adapter-protocol/index.ts` is a small portable type/error module. `protocol-contract.ts` imports filesystem modules and Ajv, and compiles the protocol schema at line 61. `stdio-host.ts` imports `node:readline` and uses process stdio. | Protocol types and frame helpers can be core. Schema bytes, precompiled validators, and stdio hosting are driver or generated artifacts. |
| Meta-conformance | `claim-coverage.ts` has no Node imports and computes semantic/conditional coverage and negative-control gates. `negative-controls.ts` is a 1,715-line process and filesystem orchestrator, but embedded functions such as mutant-run classification and baseline coverage operate on evidence. `observation-comparison.ts` imports `node:buffer`, `node:crypto`, and `node:util`; probes spawn processes. | Put claim-coverage and evidence classification in the core. Keep spawning, temporary directories, logs, and implementation execution in the Node driver. |
| Shared scripts | `tools/scripts/lib/conformance-contract.ts` imports filesystem and runtime-compiles the certification-evidence schema at line 157. `verification-logs.ts` owns files, process state, and streams. `authority-guardrails.ts` imports filesystem modules and `spawn` from `bun`. | Evidence types and canonical construction can be core. Reading, writing, regeneration, and authority freshness execution stay in the driver. |
| Kernel testkit fixtures | `typescript/kernel/testkit/src/lib/kernel-conformance-fixtures.ts` resolves `spec/conformance/kernel/scenarios/suite-manifest.json` through `import.meta.url`, uses filesystem reads, and performs module-scope Ajv validation. | The published testkit can't do this in an isolate. Move canonical fixture data into generated modules and make validation an offline freshness concern. |

The machine-generated per-file import detail is retained in ignored scratch at `.cache/KRT-DK001/import-inventory.json` and `.cache/KRT-DK001/import-inventory.txt`. The committed module-by-module assignment is the module map below; the scratch files are supporting evidence only, not the record.

### Module map

The full import closure was recomputed by traversing local imports from every non-test module in the five owned `tools/conformance` directories plus the five epic-named `tools/scripts` modules. The closure contains 63 `tools/` modules, one more than the first-pass inventory because `plan-compiler/validate-plans.ts` pulls in `tools/scripts/conformance/certification-schema-examples.ts`. The two ticket-named kernel testkit files pull in five more testkit modules, inventoried separately below. Every module in the closure appears exactly once in these tables. Assignment values:

- **core** — the module, or the named part of it, belongs to the portable core after the listed replacement.
- **split** — the file mixes portable semantics with Node-only ownership and must be decomposed; the cell names both parts.
- **driver** — the module is Node-driver or repository-tooling code; nothing in it belongs to the core.
- **generated** — the module's runtime role is replaced by generated authority or validator modules.

Harness modules (`tools/conformance/harness/`):

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `adapter-client.ts` | split | `node:child_process`, `node:readline`, `node:stream`, `node:stream/web` at lines 17-22; `Buffer` at line 242; process access at lines 547, 663, 840 | Core: JSON-RPC session correlation, frame validation, error-envelope mapping, lossless-mode handling over a transport interface. Driver: child-process spawn, stdio ownership, stream adapters. `Buffer` becomes `Uint8Array`. |
| `adapter-error.ts` | core | none | None needed; pure error type. |
| `assertion-engine/index.ts` | core | none | None needed; receives validators by injection after `schema.ts` changes. |
| `assertion-engine/integrity.ts` | core | `Buffer.compare` at line 169; calls `kernel-integrity.ts` | `Uint8Array` byte comparison plus injected asynchronous digest; canonical projection inputs arrive from generated authority. |
| `assertion-engine/operand-error.ts` | core | none | None needed. |
| `assertion-engine/path.ts` | core | none | None needed. |
| `assertion-engine/schema.ts` | core | runtime `ajv.compile` at line 54 | Precompiled `schemaValid` validators generated for every distinct fixture/context schema, keyed by canonical content; the memoization key scheme is unchanged. |
| `assertion-engine/value-comparison.ts` | core | none | None needed. |
| `assertion-id.ts` | core | none | None needed. |
| `barrier-steps.ts` | core | none | None needed; pure barrier step semantics. |
| `check-selection.ts` | core | indirect `bun` `semver` through `operation-steps.ts` | Dotted-numeric version comparison written in the core; only `0.1.0`/`0.2.0` ordering is exercised. |
| `collect-steps.ts` | core | none | None needed. |
| `fault-activation.ts` | core | none | None needed. |
| `kernel-integrity.ts` | split | `node:crypto`, `node:fs`, `node:path` at lines 1-3; module-scope synchronous read of `identity-recipes.json` at line 26; `Buffer` at lines 85, 91, 121, 143 | Core: canonical CBOR projection and identity comparison over `Uint8Array` with injected WebCrypto digest. Generated: identity recipe bytes. Deleted: the module-scope filesystem read. |
| `multi-trace.ts` | split | `node:crypto` `randomUUID` at line 1 (storage reference naming at line 237); process and child-process supervision access throughout lines 344-584 | Core: concurrent check execution semantics — step ordering, barrier/collect coordination, observation validation sequencing. Driver: process fleet, storage provisioning, executable ownership. `randomUUID` becomes web-standard `crypto.randomUUID()`. |
| `observation-encoding.ts` | split | `node:fs`, `node:path` at lines 1-2; module-scope encoding-schema read at line 16; runtime `ajv.compile` at lines 31 and 125 | Core: encoding validation semantics. Generated: encoding schema bytes, the `#/$defs/record` validator, and per-operation observation validators keyed by schema content. Deleted: the module-scope filesystem read. |
| `operation-steps.ts` | core | `semver` from `bun` at line 1, used once at line 95 | Explicit dotted-numeric comparison for protocol versions. |
| `process-supervisor.ts` | driver | `node:child_process`, `node:crypto`, `node:fs`, `node:fs/promises`, `node:path`, `node:util` at lines 1-6 | None in core; process lifecycle, executable digests, and descendant scanning are driver-owned by design. |
| `run-plans.ts` | driver | `node:fs/promises`, `node:path` at lines 17-18; runtime compile of the adapter-manifest schema at line 69 | Driver file loading; manifest validation switches to the precompiled manifest validator; plan and authority bytes arrive through the injected authority source. |
| `run.ts` | driver | `node:crypto`, `node:path`, `node:process` at lines 17-19; `randomUUID` at line 3016 | Driver CLI orchestration, exit codes, and output writing; embedded step/check sequencing moves into core modules during M2-M4; `randomUUID` becomes `crypto.randomUUID()` where identifiers are needed on core paths. |
| `secret-absence/index.ts` | core after owner ruling | `Buffer` at lines 60, 61, 90, 93; imports `@tuvren/core/security` from outside EPIC-DK scope | Byte needles become `Uint8Array`; secret patterns are injected as authority/configuration, or the owner accepts the stable dependency in the portable closure. |
| `step-arguments.ts` | core | none | None needed; pure capture/argument resolution. |
| `storage-resource.ts` | driver | `node:child_process`, `node:crypto`, `node:fs/promises`, `node:os`, `node:path`, `node:util` at lines 1-6 | None in core; storage provisioning, temporary directories, and database processes are driver-owned. |

Plan-compiler modules (`tools/conformance/plan-compiler/`):

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `barrier-rules.ts` | core | none | None needed; pure plan-shape rules. |
| `certification-assessment.ts` | split | `node:fs/promises`, `node:path` at lines 17-18; authority file loading at lines 76 and 80 | Core: `assessConformancePlan`, violation collection, enforcement, and inventory formatting over injected authority data. Driver/generated: `loadCertificationAuthority` file reading. |
| `certification-inventory.ts` | driver | `process.argv`/`process.exit` at lines 28, 33, 48 | Repository command-line tooling; not runner runtime. |
| `certification-rules.ts` | split | `node:fs`, `node:path` at lines 17-18; synchronous schema-registry reads at lines 138 and 144 | Core: catalog parsing, certification rule evaluation, applicability. Generated/driver: schema registry bytes arrive through the authority source. |
| `control-input.ts` | core | `node:fs`, `node:path` at lines 1-2; module-scope encoding-schema read at line 14; runtime `ajv.compile` at line 84 | Projection semantics stay core. Projected input schemas are data-dependent but statically enumerable from authority plans, so the generator emits precompiled validators keyed by projected schema content; the encoding schema is generated authority. |
| `handle-rules.ts` | core | none | None needed. (`spawn` and `process` at lines 68-80 are plan step field names, not the Node globals.) |
| `index.ts` | split | `node:fs/promises`, `node:path` at lines 17-18; runtime plan-schema compile at line 253; recursive `spec/` scan | Core: plan types, shape validation with the precompiled plan validator, semantic plan validation. Driver/generated: plan discovery and file loading. |
| `validate-plans.ts` | driver | `node:fs/promises`, `node:path` at lines 17-18 | Repository validation tooling; uses core assessment logic. |

Certification modules (`tools/conformance/certification/`):

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `bundle.ts` | split | `node:child_process`, `node:crypto`, `node:fs/promises`, `node:os`, `node:path`, `node:process` at lines 1-6; `version` from `bun` at line 8 | Core: certificate decision and assembly logic once digest and environment values are injected inputs. Driver: git probing, environment capture, executable identity. Digests become asynchronous WebCrypto. |
| `certification-manifest.ts` | split | `node:fs/promises`, `node:path` at lines 17-18 | Core: manifest shape parsing and validation. Driver: file loading. |
| `compatibility-certificates.ts` | driver | `node:fs/promises`, `node:path` at lines 1-2; uses `command-runner` | Driver certificate-file writing and regeneration; certificate field assembly reuses core decision logic. |
| `control-link.ts` | core | `node:crypto` synchronous SHA-256 at line 107 | Injected asynchronous WebCrypto digest; control-run matching logic is already pure. |
| `profile-bundles.ts` | core | none | None needed; pure evidence scoping. |
| `profile.ts` | split | `node:fs/promises`, `node:path` at lines 1-2; file reads at lines 38 and 180 | Core: profile selection, claim inventory, capability and undetected-claim logic. Driver/generated: packet, profile, and register loading. |
| `provenance.ts` | driver | `node:child_process`, `node:crypto`, `node:fs/promises`, `node:path`, `node:process`, `node:util` at lines 1-13; `Buffer` at lines 110-123 | None in core; byte-exact implementation and `node_modules` digests are driver-owned by design. |
| `replay.ts` | driver | `node:path`, `node:process` at lines 1-2; `spawn` from `bun` at line 4 | Command-line replay tooling. |
| `run-output.ts` | driver | `node:fs/promises`, `node:path`, `node:process` at lines 1-3 | Driver output persistence. |
| `validate-certification-discovery.ts` | driver | `node:fs`, `node:path` at lines 57-58 | Repository parity gate over `project.json` files. |

Adapter-protocol modules (`tools/conformance/adapter-protocol/`):

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `index.ts` | core | none | None needed; pure protocol types and errors. |
| `protocol-contract.ts` | split | `node:fs`, `node:fs/promises`, `node:path` at lines 17-19; runtime compile of the protocol schema at line 61 | Core: definition/frame/manifest validation entry points over precompiled validators. Driver/generated: schema bytes and adapter-manifest filesystem discovery. |
| `stdio-host.ts` | split | `node:readline` at line 17; process stdio at lines 115, 443, 482, 499, 570 | Core: the serialized frame line codec behind `handleStdioAdapterLine` — the in-process transport must parse and serialize identical bytes. Driver: `readline` wiring and process stdio ownership. |
| `validate-adapter-protocol.ts` | driver | `node:fs/promises` at line 17 | Repository validation tooling. |

Meta-conformance modules (`tools/conformance/meta-conformance/`):

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `activation-probe.ts` | driver | `node:child_process`, `node:fs`, `node:path`, `node:process`, `node:readline` at lines 18-22 | None in core; transparent stdio relay probe is process machinery. |
| `claim-coverage.ts` | core | none | None needed; pure coverage and gate evaluation. |
| `control-batches.ts` | driver | `node:path` at line 1 | Driver batching orchestration over control subprocesses. |
| `disagreements.ts` | driver | `node:crypto` at line 18 (text digest at line 44), `node:fs/promises`, `node:path` at lines 26-27; `spawn` from `bun` at line 29 | Driver cross-implementation comparison runner; the digest names output files and can be WebCrypto or driver-local. Comparison semantics live in `observation-comparison.ts`. |
| `negative-control-config.ts` | core | none | None needed; static data-only port configuration. |
| `negative-controls.ts` | split | `node:child_process`, `node:fs/promises`, `node:os`, `node:path`, `node:process` at lines 18-29; `Buffer` at line 447 | Core: `classifyMutantRun` mutant classification, `baselinesCoverKills` coverage gates, activation/negative-control outcome semantics. Driver: subprocess fleet, temporary directories, probe wiring, log capture. |
| `observation-comparison.ts` | core | `node:buffer`, `node:crypto`, `node:util` at lines 17-19 | Core semantics after replacement: `isDeepStrictEqual` becomes structural equality written in the package (ADR-0082 decision 13); `createHash` becomes injected asynchronous WebCrypto; `Buffer` becomes `Uint8Array`. Probe execution stays driver. |
| `observation-probe.ts` | driver | `node:child_process`, `node:fs`, `node:readline` at lines 18-20 | None in core; observation-recording probe process. |
| `run.ts` | driver | `node:fs/promises`, `node:os`, `node:path`, `node:util` at lines 17-20; `process` at line 1014 | Repository meta-conformance executable; it exercises core assertion semantics but is itself tooling. Its embedded `schemaValid` schema is part of the validator corpus. |

Shared script modules (`tools/scripts/`):

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `authority-guardrails/authority-guardrails.ts` | split | `node:fs`, `node:fs/promises`, `node:path` at lines 17-19; `spawn` from `bun` at line 21 | Core: authority shape and content guardrail evaluation over injected file data. Driver: regeneration, freshness execution, subprocess invocation. |
| `conformance/certification-schema-examples.ts` | driver | none of its own; imports the filesystem-backed `certification-schemas.ts` | Repository validation tooling holding authority-pinned example documents; the pinned examples also seed the generator's positive corpus. |
| `conformance/certification-schemas.ts` | split | `node:fs`, `node:path` at lines 17-18; synchronous reads at lines 67 and 169; runtime schema compilation | Generated: the eight registry validators. Core: custom non-JSON-Schema integrity checks (duplicate identifiers, seam references, dialect walking). Driver/generated: schema byte loading. |
| `conformance/observation-encoding.ts` | core | none | Already portable; requires the owner-approved scope resolution because it sits outside EPIC-DK's listed paths. |
| `lib/command-runner.ts` | driver | `node:child_process`, `node:fs/promises` at lines 17-18 | Driver process execution primitive. |
| `lib/conformance-contract.ts` | split | `node:fs`, `node:path` at lines 17-18; runtime evidence-schema compile at line 157 | Core: evidence types and canonical construction. Driver: evidence file validation with the precompiled validator, reading, and writing. |
| `lib/nx-projects.ts` | driver | `node:fs`, `node:path` at lines 26-27 | Repository discovery index. |
| `lib/regenerate-command-argv.ts` | core | none | None needed; pure argument-vector validation consumed only by driver tooling. |
| `lib/verification-logs.ts` | driver | `node:fs`, `node:fs/promises`, `node:path`, `node:stream`, `node:stream/promises` at lines 6-18 | Driver log persistence and process-state streaming. |

Kernel testkit inventory (`typescript/kernel/testkit/src/lib/`). The ticket names the first two files; the other five are their local import closure:

| Module | Assignment | Nonportable mechanism today | Web-standard or driver replacement |
| --- | --- | --- | --- |
| `kernel-mutants-storage.ts` | portable testkit surface after redesign | `node:async_hooks` at line 17; `AsyncLocalStorage` constructed at line 226, read at line 238, established at line 272 | Explicit per-operation backend/kernel views; see the AsyncLocalStorage design table. The file's seven storage mutants (`accept-stale-head-update`, `delete-object-reachable-through-live-root`, `fault-seam-never-fires`, `never-sweep-eligible-objects`, `promote-staged-before-checkpoint`, `resolve-object-across-scopes`, `sweep-inside-grace-window`) are otherwise pure backend/transaction decorators with no Node dependency. |
| `kernel-conformance-fixtures.ts` | generated | `node:fs`, `node:path`, `node:url` at lines 17-19; module-scope Ajv validation at lines 118, 170, 193; `import.meta.url` repository walking at lines 86-106 | Generated authority modules export the manifest, canonical schema fixture, and deterministic/logical fixture sets as data; validation becomes an offline generator freshness concern instead of module-scope runtime work. |
| `commit-fault-seam.ts` | portable testkit surface | none | None needed; type-only imports plus transaction composition. |
| `fault-injecting-backend.ts` | portable testkit surface | `node:crypto` `randomUUID` at line 17 | Web-standard `crypto.randomUUID()`. |
| `kernel-mutant-backend.ts` | portable testkit surface | none | None needed. |
| `kernel-mutant-types.ts` | portable testkit surface | none | None needed; types only. |
| `kernel-test-fixtures.ts` | portable testkit surface | `node:timers/promises` at line 17 | Promise-based timers written in the package over web-standard `setTimeout` (ADR-0082 decision 13). |

### Discovered constraints

1. **Ajv standalone ESM isn't standalone as emitted.** The prototype generated 325 validators. 172 raw ESM outputs contained executable `require("ajv/dist/runtime/...")` helper references. A `.mjs` file using that output fails immediately with `ReferenceError: require is not defined`. Bundling or an equivalent post-generation transform is mandatory.
2. **Bundled precompiled validators reproduce the measured runtime verdicts exactly.** Across 3,670 validation cases, runtime-compiled and generated validators produced 1,780 accepts and 1,890 rejects with zero mismatches. The comparison included boolean verdicts and the ordered error-object fields used by runner diagnostics: `instancePath`, `schemaPath`, `keyword`, `params`, and `message`.
3. **Every schema family now has both acceptance and rejection coverage.** The measured corpus covers the eight certification registry schemas at their shared-instance compile site, the certification-evidence schema at its second standalone compile site in `conformance-contract.ts`, conformance plans, the adapter manifest, the conditional protocol request/notification/response/result definitions, fixture manifests, the encoding `#/$defs/record` validator, catalog input and observation schemas, projected operation input schemas, and all six fixture/context-resident `schemaValid` schemas — five unique schema-source paths in four plan files plus the embedded meta-conformance schema in `meta-conformance/run.ts` lines 690-696. Per-family measured coverage:

   | Schema family | Validators | Accept cases | Reject cases | Positive sources |
   | --- | --- | --- | --- | --- |
   | certification-registry | 8 | 20 | 27 | Real authority documents (packet, profiles, negative controls, catalog, register), plus the pinned examples from `certification-schema-examples.ts` — these cover seven of the eight registry schemas, all except `authorityPacket`, which the real packet document covers — plus two real checked-in evidence documents for `certificationEvidence` |
   | certification-evidence-contract-site | 1 | 3 | 2 | Pinned example plus two checked-in evidence documents, compiled with the `conformance-contract.ts` options (no `validateFormats: false`) |
   | conformance-plan | 48 | 48 | 3 | All 47 real plans under `spec/conformance` plus the pinned example plan |
   | adapter-protocol (manifest) | 1 | 17 | 2 | `PINNED_0_2_0_MANIFEST` plus all 15 real adapter manifests in the repository across five languages |
   | adapter-protocol-conditional | 8 | 29 | 57 | `PINNED_0_1_0_REQUESTS`, `PINNED_0_2_0_REQUESTS`, `PINNED_0_2_0_NOTIFICATIONS`, and `PINNED_0_2_0_RESULTS` from `protocol-contract.ts` cover positive requests, notifications, and all five result definitions (`AdapterCapabilities`, `StartOperationResult`, `SubscribeResult`, `ArmFaultResult`, `OperationOutcome`); negatives include the 21 `MISMATCHED_PARAMETER_FRAMES` and schema-aware mutations of each pinned positive |
   | fixture-manifest | 5 | 5 | 20 | Real suite manifests for kernel, interop, and providers; the kernel fixture-index instance derived from the real suite manifest; `stream-events.json` for the base fixture set |
   | encoding-record | 1 | 10 | 6 | The pinned observation record with nested `$map`/`$bytes` plus schema-conformant encoded wrappers |
   | catalog-input | 76 | 366 | 769 | 71 real static plan inputs (capture-reference inputs excluded because their runtime values are data-dependent) plus generic probes |
   | catalog-observation | 118 | 917 | 735 | Generic probes; permissive observation schemas accept many probe shapes |
   | projected-input | 53 | 359 | 181 | Real plan inputs against their projected schemas, replicated from `control-input.ts` |
   | schemaValid | 6 | 6 | 88 | The engine scenario's own `toolResult` for `toolResultSchema`; recorded adapter errors from the seven checked-in kernel certification evidence documents for `wrongOwner`, `staleToken`, `liveLeaseError`, and `lateralConflict`; the positive input `{answer:"ready"}` transcribed from `meta-conformance/run.ts` line 697 for the embedded schema |

   Every family has at least one accept case and one reject case per validator except as follows, stated plainly: within catalog-input, 28 of 76 validators still have no accept case; within catalog-observation, 31 of 118; within projected-input, 7 of 53. Those validators have restrictive schemas whose positive instances exist only at runtime (capture-resolved inputs) or only in adapter output, so no static authority-positive exists. Verdict equality for them is measured on rejection paths only. This is a corpus limitation, not a validator mismatch: zero mismatches were observed anywhere, and every family demonstrates acceptance-path equality on representative validators. `JsonRpcResponse` positive frames are constructed rather than authority-pinned because no pinned full response frames exist in the repository; the construction exercises both `oneOf` branches from pinned result payloads and the pinned error envelope.
4. **Static generated modules survive disabled runtime code generation.** `node --disallow-code-generation-from-strings .cache/KRT-DK001/ajv-bundled-consumer.mjs` exited 0 after importing and calling all 325 bundled validators. This doesn't prove workerd compatibility, but it removes runtime `eval` and `new Function` from the validator path.
5. **Ajv options must travel with each compile site.** Certification registry schemas use `{ allErrors: true, strict: false, validateFormats: false }` in one shared instance; `conformance-contract.ts` compiles the evidence schema standalone without `validateFormats: false`; `schemaValid` uses a fresh `{ allErrors: true, strict: false }` instance per schema with no encoding schema registered; protocol, plan, manifest, encoding, and control-input compile sites each use their own nearby configuration and schema registration. The generator must preserve the compile-site options instead of selecting one global Ajv configuration. Custom integrity rules in `certification-schemas.ts`, including duplicate IDs, seam references, and dialect walking, aren't JSON Schema validation and remain separate semantic checks.
6. **Generated ESM needs explicit post-processing.** Ajv's `code: { source: true, esm: true }` mode emits ESM exports, but still emits CommonJS helper loads. The spike prototype used Bun bundling only as a proof mechanism. M5 can choose any deterministic bundler/transformer, but the output must have no executable `require`, `eval`, or `new Function` and must be formatter-clean.
7. **Raw transcripts aren't byte-stable across independent runs.** Instance handles and operation handles are random opaque values. Byte equality must apply to catalogued operation response frames, or to request frames only after an explicit handle mapping.
8. **In-process transport matched stdio for the measured codec corpus.** The prototype ran all 69 checks and 195 dispatch operations in `spec/conformance/kernel/plans/kernel-codec.json` through the real TypeScript kernel codec binding twice: once through the real stdio host process and once through serialized JSON-RPC text passed to `handleStdioAdapterLine` in process. All 195 operation response-frame byte strings matched exactly. All 195 request-frame byte strings matched after replacing only the random instance handle with a placeholder. Outcomes were 182 `result` frames and 13 `error` frames.
9. **The transport result is narrow.** The codec plan is deterministic and mostly stateless. It doesn't prove equality for concurrent dispatch, subscriptions, notifications, barriers, process crashes, durable storage, clock changes, cancellation, or operation-handle interleavings.
10. **Node crypto is synchronous; WebCrypto isn't.** WebCrypto SHA-256 is asynchronous and one-shot. `kernel-integrity.ts`, `control-link.ts`, and provenance code assume synchronous incremental or one-shot digests in different places. Digest-producing core interfaces must become asynchronous or receive an explicit digest implementation. Don't hide this behind a platform-specific synchronous fallback.
11. **Parsed module objects lose lexical evidence.** JSON parsing erases duplicate keys, integer spelling, negative zero, key order, and whitespace. Provenance and freshness checks that depend on byte-exact source evidence can't use parsed generated objects alone. Generated authority modules must carry canonical source text or exact canonical digest metadata; the Node driver still owns implementation and `node_modules` filesystem digests.
12. **Certification projects invoke the harness directly.** For example, `typescript/kernel/certification/project.json` runs `bun tools/conformance/harness/run.ts` directly. Choosing built but unchecked-in generated output would require certification `project.json` dependency wiring outside EPIC-DK's owned scope. The step-0 ruling identifies that as a stop condition.
13. **AsyncLocalStorage has two different meanings.** Testkit controls use it as implicit operation/mutant context. Production memory, SQLite, and PostgreSQL backends use it to reject reentrant or nested transactions and to invalidate transaction handles used outside their transaction's async context. Those uses don't have the same portability cost or design solution; see the per-use design table.

### AsyncLocalStorage per-use design

Every AsyncLocalStorage use in the kernel testkit follows one pattern: an explicitly invoked kernel or control entry point establishes hidden context, and a backend decoration observes that context deeper in the same async call chain. In every case the host already knows, at dispatch time, everything the hidden context carries — the operation handle, the abort signal, whether the binding is a checkpoint, the dispatched operation name, and the operation arguments. The context is therefore a hidden parameter, not genuinely dynamic information, and can become construction-time capture in per-operation views.

| File and use | Mechanism today | Explicit-view design | Residual |
| --- | --- | --- | --- |
| `kernel-barrier-control.ts` lines 37, 52, 161: operation attribution for barrier entry gating | `run(operationHandle, signal, work)` establishes `OperationContext`; the decorated `transact` reads it to key barrier entries and capture interruption | The barrier control exposes a backend-view factory keyed by operation: `backendForOperation(operationHandle, signal)` returns a `transact`-gated view whose closure captures the operation receipt state, signal, and interruption cell. The host already creates a fresh kernel per handled operation (`opened.createKernel()` in `host-syscalls.ts`), so the view composition happens where the kernel is built; `run` becomes view construction plus invocation. Operations without handles use the default view and never participate in barriers, matching today. | None for portability. The control's public shape changes before publication, which ADR-0082 decision 1 already anticipates. |
| `durable-fault-control.ts` lines 45, 94, 270: checkpoint attribution for the `operation: "checkpoint"` fault selector | `runCheckpoint(work)` establishes a boolean; the instrumented `transact` reads it to decide whether an armed checkpoint-scoped fault applies | The host already branches on `binding.checkpoint === true` at dispatch. The fault control exposes `backendForOperation({ checkpoint })`; the per-operation view closes over the flag, and the armed-fault cell stays deliberately shared across operations exactly as today. `runCheckpoint` disappears into the composition. | None. |
| `kernel-mutants-storage.ts` lines 226, 238, 272: non-atomic head update activation for the `kernel.accept-stale-head-update` mutant | The kernel seam wraps `branch.setHead` in `headUpdate.run(true, ...)`; the backend seam reads the flag in `transact` to split the head write into a second transaction | The mutant seam interface changes from two AsyncLocalStorage-coupled decorators to explicit per-dispatch composition. The host dispatches `kernel.branch.setHead` by name, so for that dispatch it constructs the kernel over the write-splitting backend view; other dispatches get the plain view. Method-level wrapping parity is exact because the AsyncLocalStorage context lifetime today is also exactly one invocation of the wrapped method, and internal kernel-to-kernel calls bypass the wrapper in both designs. | The mutant seam interface change is testkit-internal and pre-publication. |
| `kernel-mutants-clock.ts` lines 14, 18, 42: worker-clock expiry override for the `kernel.worker-clock-expiry` mutant | The kernel seam wraps `runLiveness.preemptExpired` in `clock.run({ nowMs, used: false }, ...)`; the backend decoration overrides the first `tx.now()` call per context | Same per-dispatch composition: the `preemptExpired` dispatch constructs its kernel over a backend view whose transaction decoration carries `{ nowMs, used }` as closure state created with the view. `nowMs` arrives in the operation arguments the host already parses. One operation invocation equals one context lifetime in both designs. | None. |
| `kernel-mutants-liveness.ts` lines 432, 441, 456: staged-result hiding for the stale-preemption mutant | The kernel seam wraps `preemptExpired` in `preemptStaging.run({ hiding: true }, ...)`; the backend decoration empties `stagedResults.listByRun` while the flag holds | Same per-dispatch composition: the preempt dispatch's backend view carries the `hiding` flag as closure state. | None. |
| `memory-backend.ts` lines 959, 1037, 1054, 1059; `sqlite-backend.ts` lines 945, 1091, 1128, 1144, 1148, 1215; `postgres-backend.ts` lines 840, 1057, 1090, 1094, 1148, 1239: nested-transaction rejection and cross-context handle invalidation | Per-instance `AsyncLocalStorage<boolean>`; `transact` (and `reclaim`/`purgeScope` where present) rejects when the store is already `true`, and repository handles are valid only while `active && getStore() === true` | No explicit-view design exists within the current SPI, for two reasons. First, reentrancy is dynamic, not lexical: the nested call happens inside arbitrary user work, so no construction-time capture can see it. Second, a plain boolean can't distinguish a reentrant call (must reject, because it would deadlock the serialized connection or violate copy-on-write isolation) from an independent concurrent transaction on the same instance (must queue — a supported pattern the SQLite backend explicitly serializes). The async-context store is precisely the mechanism that distinguishes the two. | Owner ruling required; see the narrow question below. |

Why explicit per-operation views don't leak across concurrent operations: the five testkit uses share one backend instance across concurrent operations, and correctness today depends on async-context propagation behaving exactly right in both directions — context must flow into every downstream continuation the operation spawns, and must not flow into any unrelated work that happens to share the async chain. Both directions are fragile: work an operation spawns incidentally (fire-and-forget promises, shared downstream utilities) inherits the store and can be misattributed to the operation, while composition the library doesn't control can drop the context. Explicit views make attribution lexical and construction-time: two concurrent operations hold distinct view objects with disjoint closure state, so neither can observe or alter the other's context, and the only shared mutable cells — the armed fault, the barrier registry, the backend itself — are shared deliberately and explicitly, exactly as the design intends.

The narrow production-backend residual for the owner ruling: nested-transaction and cross-context-handle detection in the memory, SQLite, and PostgreSQL backends cannot be replicated without async-context tracking under the current `RuntimeBackend` SPI. The owner chooses between:

1. Accept `node:async_hooks` as a declared platform-specific residual in the three backend packages. This contradicts ADR-0082 decision 13's naming of `@tuvren/backend-memory` on the portable import path unless the owner reclassifies the backends as host-side implementation rather than portable-floor packages, or excludes them from the strictest isolate lane.
2. Weaken the guard to settle-based invalidation only (drop the async-context conjunct). Nested-transaction entry is then undetected and deadlocks or corrupts isolation instead of failing with `*_backend_nested_transaction`, and cross-context handle misuse goes undetected while the transaction is active. This is a behavior regression in a correctness guard and needs explicit sign-off.
3. Redesign the SPI contract — an explicit transaction token or operation-scoped backend construction — which is a public contract change beyond conformance tooling scope.

The spike doesn't pick between these; it narrows the question to exactly one decision. Everything else AsyncLocalStorage-related is designed out above.

## Options and trade-offs

### Core and driver boundary

| Option | Trade-offs |
| --- | --- |
| **A. Semantic core plus explicit inputs, chosen** | Define the core as pure plan/rule evaluation, assertion evaluation, strict observation decoding, canonical CBOR projection, evidence construction, claim coverage, control classification, profile selection, protocol frame semantics, and transport-agnostic session correlation. The driver owns discovery, file reads, schema-source bytes, process spawning, stdio, storage provisioning, environment capture, provenance, logs, exit codes, and command-line parsing. This matches ADR-0082 and guideline 5.11. It requires a real decomposition, not a cosmetic export move. |
| B. Port the existing `run.ts` graph behind dependency injection | Lowers initial edit count but preserves hidden coupling and module-scope side effects. It would leave certification profile loading, plan scanning, schema compilation, and process orchestration inside the nominal core. Rejected. |
| C. Publish separate conformance cores for CLI and testkit | Avoids some API design work but violates the one-core requirement and invites divergent verdicts. Rejected. |

The recommended module split is the module map above. In summary:

- **Portable core:** strict observation reader; canonical record encoding/projection; assertion path, comparison, schemaValid evaluation with injected validators, integrity checking, and secret screening after byte primitives are injected; operation-step and barrier-step semantics after semver and process details are removed; plan shape/types and semantic plan validation once file loading is removed; control-input projection with injected validators; catalog/rule evaluation with explicit authority inputs; certification profile selection and certificate decision logic; control-run matching after async/injected digest; claim coverage; negative-control classification/gating; protocol type/error/frame handling; transport session correlation independent of stdio.
- **Node driver:** `run.ts` CLI orchestration; `adapter-client.ts` child-process stdio transport; `stdio-host.ts` readline wiring; process supervisors; storage-resource provisioning; plan and fixture filesystem discovery/loading; schema-source loading; certification assessment file loading; provenance; environment capture; implementation/package probing; compatibility certificate writing; conformance-contract file validation; verification logs; negative-control subprocess execution and probes; authority regeneration/freshness commands.
- **Generated authority modules:** packet, plans, operation catalogs, profiles, negative-control manifest, identity recipes, encoding schema, fixtures, packet-referenced undetected registers, schema validators, canonical source text where lexical evidence matters, and canonical digests.

### Precompiled validators

| Option | Trade-offs |
| --- | --- |
| **A. One generator emits checked-in bundled validators and authority modules, chosen** | Matches the measured verdict equality, avoids runtime code generation, supports the existing checked-in generated-artifact pattern, and avoids out-of-scope certification `project.json` graph edits. Freshness is proven by regenerating in a temporary directory and byte-comparing output plus source/artifact digests. The same generator must emit validators and authority data so schema text, digests, and validators can't drift. |
| B. Runtime compilation retained as fallback | Preserves current convenience but reintroduces `new Function`, fails isolate lanes that disable code generation, and creates two validator implementations that can diverge. Rejected; M5 must remove runtime compilation instead of adding a fallback. |
| C. Build-time generated output not checked in | Keeps generated code out of review but requires Nx prerequisites for every direct certification and harness consumer. That wiring crosses the epic scope and triggered the spike's stop-condition risk. Rejected for EPIC-DK. |
| D. Hand-written validators | Avoids Ajv helper complexity but creates a second, manually maintained interpretation of JSON Schema. Rejected. |

### Transport

| Option | Trade-offs |
| --- | --- |
| **A. Transport interface with serialized-frame processing, chosen** | The core sends and receives JSON-RPC frame text through a transport interface. The stdio driver adapts child-process streams; the in-process transport passes the same serialized text through the same host frame parser/serializer. This preserves lossless rejection and frame ordering semantics while removing subprocess ownership from the core. The codec prototype validates the design for deterministic operation frames. |
| B. Direct object method calls | Simplest in-process API, but bypasses JSON serialization, duplicate/lossless input handling, protocol framing, response serialization failures, and error-envelope behavior. Rejected as proof of transport equivalence. |
| C. Shared-memory or runtime-specific transport | Can improve performance but adds a runtime-specific semantic lane before equivalence is established. Rejected for the first portable core. |

### AsyncLocalStorage

| Option | Trade-offs |
| --- | --- |
| **A. Design testkit controls around explicit per-operation views; require an owner ruling for backend reentrancy, chosen** | The per-use design table shows every testkit use becomes construction-time capture in per-operation backend/kernel views: the host already knows the operation handle, signal, checkpoint binding, dispatched operation name, and operation arguments at dispatch time, and already composes backend, fault control, barrier control, and per-operation kernels in `host-syscalls.ts`. Production backend nested-transaction detection is different: a plain active flag can't distinguish a reentrant call from an independent concurrent transaction that should queue. That residual needs an explicit owner ruling under ADR-0082 decision 13. |
| B. Keep all AsyncLocalStorage uses as an accepted residual | Minimizes source churn but leaves `node:async_hooks` in the published testkit and all three backends. It contradicts the portable-core requirement unless the owner explicitly accepts nonportable backends. Rejected as the default. |
| C. Remove nested-transaction detection | Eliminates the import but loses a correctness guard and changes behavior. Rejected. |
| D. Emulate AsyncLocalStorage globally | Hides platform coupling and is unavailable or semantically uncertain in isolate runtimes. Rejected. |

## Recommendation

### Chosen option

Choose **one semantic portable core with explicit input and output ports**, **one generator that emits checked-in formatter-clean authority modules and post-processed Ajv standalone validators**, and **a serialized-frame in-process transport** alongside the Node stdio driver. Use explicit per-operation backend/kernel views for the kernel testkit controls. Treat production-backend nested-transaction reentrancy detection as the narrowest unresolved AsyncLocalStorage residual and require an owner ruling before publishing it as portable.

The first implementation slices should be:

1. Define the core boundary around semantic evaluation and evidence types, not around the current file layout.
2. Move filesystem and process ownership outward before trying to publish the testkit.
3. Generate all validators and authority modules in one reproducible generator.
4. Inject validators and digest implementations at compile or composition time.
5. Build in-process transport on serialized frames, never direct object invocation.
6. Prove broader equality on concurrent, stateful, notification, cancellation, and durable-storage plans after the narrow codec result.

### Why it fits

- It satisfies guideline 5.11: one portable core, web-standard imports, no filesystem access, and no runtime code generation.
- The Ajv result is empirical, not speculative: 325 validators and 3,670 cases produced zero verdict or normalized-diagnostic mismatches, with measured acceptance and rejection coverage in every schema family, and all bundled validators ran with runtime code generation disabled.
- The transport result is also empirical: 195 of 195 catalogued operation response frames were byte-identical between stdio and the serialized in-process lane for `tuvren.kernel.codec`.
- Checked-in generated artifacts avoid the out-of-scope Nx wiring stop condition and match the repository rule that generators leave formatter-clean checked-in artifacts.
- The split preserves byte-exact evidence where required while keeping implementation provenance in the Node driver.
- Explicit per-operation views match the already explicit host seams: the host composes backend, fault, barrier, and per-operation kernels in `host-syscalls.ts` and knows every context element — operation handle, signal, checkpoint binding, operation name, operation arguments — at dispatch time.

### Rejected options

- **Runtime Ajv fallback:** fails runtimes with code generation disabled and creates a second validator path.
- **Unchecked built generated output:** requires certification `project.json` wiring outside EPIC-DK scope.
- **Direct-object in-process invocation:** doesn't test JSON frame bytes, lossless serialization, or protocol error behavior.
- **Cosmetic dependency injection over `run.ts`:** preserves module-scope filesystem/Ajv side effects and fused orchestration.
- **Unconditional AsyncLocalStorage acceptance:** leaves `node:async_hooks` in the portable surface without an owner decision.
- **Removal of nested-transaction guards:** changes production correctness semantics.

## Downstream impact

### ADRs to write or update

- Patch ADR-0082 with the module-boundary decision, checked-in generated-output decision, serialized in-process transport decision, and AsyncLocalStorage residual ruling request.
- If the owner chooses explicit transaction tokens or operation-scoped backend views for production backends, record that contract change in the backend portability decision rather than hiding it in conformance tooling.
- If `@tuvren/core/security` remains in the portable closure, record it as an accepted portable dependency. If it doesn't, the owner must authorize a scoped move or replacement.

### Tickets unblocked

KRT-DK002, KRT-DK003, and KRT-DK004 are unblocked with the boundaries and evidence above.

### Register entry closed

none

### Tickets to add or split

1. **Define the portable-core API and move semantic modules.** Include assertion evaluation, strict observation reading, canonical encoding/projection, plan/rule evaluation, certification selection logic, claim coverage, negative-control classification, and protocol frame correlation.
2. **Implement the unified authority/validator generator.** Emit checked-in formatter-clean modules, source and artifact digests, canonical source text where lexical evidence matters, and post-processed standalone validators. Include a freshness target that regenerates and byte-compares without mutating the checkout.
3. **Remove runtime Ajv compile sites.** Cover certification registry schemas at both compile-site option sets, protocol conditional schemas, plan schema, encoding schema and its `#/$defs/record` validator, catalog input/observation schemas, projected input schemas enumerated from authority plans, fixture manifests, and fixture/context `schemaValid` schemas including the embedded meta-conformance schema. Preserve compile-site Ajv options and custom non-JSON-Schema integrity checks. Accept as a documented limitation that restrictive catalog input/observation schemas whose positive instances exist only at runtime carry rejection-path-only equality evidence until M5 can extract runtime corpora.
4. **Create the transport interface and Node stdio driver.** Then implement serialized-frame in-process transport and extend byte-equality tests beyond codec to concurrent, stateful, notification, cancellation, and durable-storage corpora.
5. **Refactor kernel testkit controls to explicit scoped composition.** Cover durable checkpoints, barrier operation context, non-atomic head update, worker-clock expiry, and stale-preemption hiding, using the per-use designs in the AsyncLocalStorage table; the mutant seam interface becomes per-dispatch composition.
6. **Owner ruling for backend nested-transaction detection.** Choose between accepted platform-specific residual, weakened settle-only guard, or explicit transaction token/operation-scoped backend construction. This is the narrowest unavoidable AsyncLocalStorage question; don't expand it into a general permission to use `node:async_hooks`.
7. **Resolve the out-of-scope observation-encoding path.** Either authorize the narrow edit/move of `tools/scripts/conformance/observation-encoding.ts` and its tests, or relocate the portable strict reader into an EPIC-DK-owned path without semantic drift.
8. **Resolve the `@tuvren/core/security` dependency.** Accept it as a portable dependency or obtain approval for a boundary-correct move. Don't duplicate the secret patterns.

### Spec edits required

No language-neutral semantic spec edit is required by this spike. EPIC-DK implementation documentation and ADR-0082 need updates. Generated authority module formats, validator freshness proof, and in-process transport equality evidence must be specified in the EPIC-DK technical plan before M5 and M6 implementation.

## Prototype evidence

The prototypes are scratch-only under ignored `.cache/KRT-DK001/`:

- `bun .cache/KRT-DK001/extract-positive-corpus.mts` exited 0 with `requests010: 7`, `requests020: 9`, `notifications020: 3`, `results020: 5`, `mismatches: 21`, `certificationExamples: 7`; it writes `positive-corpus.json` from the pinned authority exports in `protocol-contract.ts` and `certification-schema-examples.ts`.
- `node .cache/KRT-DK001/ajv-standalone-prototype.mjs` exited 0 with `validators: 325`, `totalCases: 3670`, `totalPass: 1780`, `totalFail: 1890`, `mismatches: 0`, and `generatedWithRequire: 172`.
- `node --disallow-code-generation-from-strings .cache/KRT-DK001/ajv-bundled-consumer.mjs` exited 0 with `imported: 325` and `callable: 325`.
- `bun .cache/KRT-DK001/transport-prototype.ts` exited 0 with `checks: 69`, `dispatchCount: 195`, `responseByteMatches: 195`, `requestByteMatchesAfterInstanceHandleMapping: 195`, and `mismatches: 0`.
- An attempted direct import of raw Ajv ESM output failed as expected with `ReferenceError: require is not defined in ES module scope`; this is why post-generation bundling is mandatory.

The Ajv comparison normalized each error to `instancePath`, `schemaPath`, `keyword`, `params`, and `message`, then compared the ordered JSON representation exactly. This covers the diagnostic fields the runner renders. It doesn't claim bit-for-bit identity of non-enumerable validator internals. Positive cases are authority-derived wherever authority contains them: pinned protocol frames/results/manifests and pinned certification examples from the TypeScript sources, real adapter manifests, real plans, real suite manifests, real checked-in certification evidence documents, recorded adapter errors inside those documents, and the engine scenario's own positive tool output. Constructed positives are limited to `JsonRpcResponse` envelopes (no pinned full response frames exist in authority), schema-conformant encoded-record wrappers, and schema-aware mutations used as negative cases. The embedded meta-conformance `schemaValid` schema is transcribed verbatim from `meta-conformance/run.ts` lines 690-696 with its positive input from line 697 because the file executes on import and can't be parsed as data. The transport comparison compared serialized response-frame strings byte-for-byte and compared request strings only after substituting the one random instance handle. It doesn't claim raw whole-transcript equality across independent runs.
