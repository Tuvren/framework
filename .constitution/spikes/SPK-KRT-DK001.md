# Spike report: KRT-DK001 portable certification core

## Effort budget

- **Budget:** 3 story points (the `Effort` of KRT-DK001)
- **Spent:** 3 story points. The spike completed source inventory, two executable prototypes, and the portability decision analysis without changing tracked source outside this report.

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

The complete machine-generated import inventory is retained in ignored scratch at `.cache/KRT-DK001/import-inventory.json` and `.cache/KRT-DK001/import-inventory.txt`. No generated scratch file is part of the commit.

### Discovered constraints

1. **Ajv standalone ESM isn't standalone as emitted.** The prototype generated 322 validators. 171 raw ESM outputs contained executable `require("ajv/dist/runtime/...")` helper references. A `.mjs` file using that output fails immediately with `ReferenceError: require is not defined`. Bundling or an equivalent post-generation transform is mandatory.
2. **Bundled precompiled validators reproduce the measured runtime verdicts exactly.** Across 3,446 validation cases, runtime-compiled and generated validators produced 1,644 accepts and 1,802 rejects with zero mismatches. The comparison included boolean verdicts and the ordered error-object fields used by runner diagnostics: `instancePath`, `schemaPath`, `keyword`, `params`, and `message`.
3. **The measured corpus covered every runner-read family.** It covered the eight certification registry schemas, conformance plans, adapter-manifest and conditional protocol request/notification definitions, fixture manifests, operation input and observation schemas, projected operation input schemas, and the five unique fixture/context-resident `schemaValid` schemas used by eight assertions. The `schemaValid` schemas came from five unique schema-source paths in four plan files.
4. **Static generated modules survive disabled runtime code generation.** `node --disallow-code-generation-from-strings .cache/KRT-DK001/ajv-bundled-consumer.mjs` exited 0 after importing and calling all 322 bundled validators. This doesn't prove workerd compatibility, but it removes runtime `eval` and `new Function` from the validator path.
5. **Ajv options must travel with each compile site.** Certification schemas use `{ allErrors: true, strict: false, validateFormats: false }`; protocol and plan compile sites use their own nearby Ajv configuration. The generator must preserve the compile-site options instead of selecting one global Ajv configuration. Custom integrity rules in `certification-schemas.ts`, including duplicate IDs, seam references, and dialect walking, aren't JSON Schema validation and remain separate semantic checks.
6. **Generated ESM needs explicit post-processing.** Ajv's `code: { source: true, esm: true }` mode emits ESM exports, but still emits CommonJS helper loads. The spike prototype used Bun bundling only as a proof mechanism. M5 can choose any deterministic bundler/transformer, but the output must have no executable `require`, `eval`, or `new Function` and must be formatter-clean.
7. **Raw transcripts aren't byte-stable across independent runs.** Instance handles and operation handles are random opaque values. Byte equality must apply to catalogued operation response frames, or to request frames only after an explicit handle mapping.
8. **In-process transport matched stdio for the measured codec corpus.** The prototype ran all 69 checks and 195 dispatch operations in `spec/conformance/kernel/plans/kernel-codec.json` through the real TypeScript kernel codec binding twice: once through the real stdio host process and once through serialized JSON-RPC text passed to `handleStdioAdapterLine` in process. All 195 operation response-frame byte strings matched exactly. All 195 request-frame byte strings matched after replacing only the random instance handle with a placeholder. Outcomes were 182 `result` frames and 13 `error` frames.
9. **The transport result is narrow.** The codec plan is deterministic and mostly stateless. It doesn't prove equality for concurrent dispatch, subscriptions, notifications, barriers, process crashes, durable storage, clock changes, cancellation, or operation-handle interleavings.
10. **Node crypto is synchronous; WebCrypto isn't.** WebCrypto SHA-256 is asynchronous and one-shot. `kernel-integrity.ts`, `control-link.ts`, and provenance code assume synchronous incremental or one-shot digests in different places. Digest-producing core interfaces must become asynchronous or receive an explicit digest implementation. Don't hide this behind a platform-specific synchronous fallback.
11. **Parsed module objects lose lexical evidence.** JSON parsing erases duplicate keys, integer spelling, negative zero, key order, and whitespace. Provenance and freshness checks that depend on byte-exact source evidence can't use parsed generated objects alone. Generated authority modules must carry canonical source text or exact canonical digest metadata; the Node driver still owns implementation and `node_modules` filesystem digests.
12. **Certification projects invoke the harness directly.** For example, `typescript/kernel/certification/project.json` runs `bun tools/conformance/harness/run.ts` directly. Choosing built but unchecked-in generated output would require certification `project.json` dependency wiring outside EPIC-DK's owned scope. The step-0 ruling identifies that as a stop condition.
13. **AsyncLocalStorage has two different meanings.** Testkit controls use it as implicit operation/mutant context. Production memory, SQLite, and PostgreSQL backends use it to reject reentrant or nested transactions. Those uses don't have the same portability cost or design solution.

## Options and trade-offs

### Core and driver boundary

| Option | Trade-offs |
| --- | --- |
| **A. Semantic core plus explicit inputs, chosen** | Define the core as pure plan/rule evaluation, assertion evaluation, strict observation decoding, canonical CBOR projection, evidence construction, claim coverage, control classification, profile selection, protocol frame semantics, and transport-agnostic session correlation. The driver owns discovery, file reads, schema-source bytes, process spawning, stdio, storage provisioning, environment capture, provenance, logs, exit codes, and command-line parsing. This matches ADR-0082 and guideline 5.11. It requires a real decomposition, not a cosmetic export move. |
| B. Port the existing `run.ts` graph behind dependency injection | Lowers initial edit count but preserves hidden coupling and module-scope side effects. It would leave certification profile loading, plan scanning, schema compilation, and process orchestration inside the nominal core. Rejected. |
| C. Publish separate conformance cores for CLI and testkit | Avoids some API design work but violates the one-core requirement and invites divergent verdicts. Rejected. |

The recommended module split is:

- **Portable core:** strict observation reader; canonical record encoding/projection; assertion path, comparison, schemaValid evaluation with injected validators, integrity checking, and secret screening after byte primitives are injected; operation-step and barrier-step semantics after semver and process details are removed; plan shape/types and semantic plan validation once file loading is removed; control-input projection with injected validators; catalog/rule evaluation with explicit authority inputs; certification profile selection and certificate decision logic; control-run matching after async/injected digest; claim coverage; negative-control classification/gating; protocol type/error/frame handling; transport session correlation independent of stdio.
- **Node driver:** `run.ts` CLI orchestration; `adapter-client.ts` child-process stdio transport; `stdio-host.ts`; process supervisors; storage-resource provisioning; plan and fixture filesystem discovery/loading; schema-source loading; certification assessment file loading; provenance; environment capture; implementation/package probing; compatibility certificate writing; conformance-contract file validation; verification logs; negative-control subprocess execution and probes; authority regeneration/freshness commands.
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
| **A. Design testkit controls around explicit per-operation views; require an owner ruling for backend reentrancy, chosen** | `runCheckpoint`, barrier `run`, `branch.setHead`, and `runLiveness.preemptExpired` are already explicit operation-scoped entry points at the adapter-host seam. The host composes backend, fault control, barrier control, and kernels in `host-syscalls.ts`, so the testkit can construct operation-scoped backend/kernel views or scoped kernel factories instead of hiding state in AsyncLocalStorage. Production backend nested-transaction detection is different: a plain active flag can't distinguish a reentrant call from an independent concurrent transaction that should queue. That residual needs an explicit owner ruling under ADR-0082 decision 13. |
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
- The Ajv result is empirical, not speculative: 322 validators and 3,446 cases produced zero verdict or normalized-diagnostic mismatches, and all bundled validators ran with runtime code generation disabled.
- The transport result is also empirical: 195 of 195 catalogued operation response frames were byte-identical between stdio and the serialized in-process lane for `tuvren.kernel.codec`.
- Checked-in generated artifacts avoid the out-of-scope Nx wiring stop condition and match the repository rule that generators leave formatter-clean checked-in artifacts.
- The split preserves byte-exact evidence where required while keeping implementation provenance in the Node driver.
- Explicit per-operation views match the already explicit host seams: `runCheckpoint(work)` and `barrier.run(operationHandle, signal, work)` are operation-scoped entry points, while the adapter host controls backend/fault/barrier/kernel composition.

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
3. **Remove runtime Ajv compile sites.** Cover certification registry schemas, protocol conditional schemas, plan schema, encoding schema, catalog input/observation schemas, projected input schemas, fixture manifests, and fixture/context `schemaValid` schemas. Preserve compile-site Ajv options and custom non-JSON-Schema integrity checks.
4. **Create the transport interface and Node stdio driver.** Then implement serialized-frame in-process transport and extend byte-equality tests beyond codec to concurrent, stateful, notification, cancellation, and durable-storage corpora.
5. **Refactor kernel testkit controls to explicit scoped composition.** Cover durable checkpoints, barrier operation context, non-atomic head update, worker-clock expiry, and stale-preemption hiding.
6. **Owner ruling for backend nested-transaction detection.** Choose between accepted platform-specific residual, explicit transaction capability, or operation-scoped backend construction. This is the narrowest unavoidable AsyncLocalStorage question; don't expand it into a general permission to use `node:async_hooks`.
7. **Resolve the out-of-scope observation-encoding path.** Either authorize the narrow edit/move of `tools/scripts/conformance/observation-encoding.ts` and its tests, or relocate the portable strict reader into an EPIC-DK-owned path without semantic drift.
8. **Resolve the `@tuvren/core/security` dependency.** Accept it as a portable dependency or obtain approval for a boundary-correct move. Don't duplicate the secret patterns.

### Spec edits required

No language-neutral semantic spec edit is required by this spike. EPIC-DK implementation documentation and ADR-0082 need updates. Generated authority module formats, validator freshness proof, and in-process transport equality evidence must be specified in the EPIC-DK technical plan before M5 and M6 implementation.

## Prototype evidence

The prototypes are scratch-only under ignored `.cache/KRT-DK001/`:

- `node .cache/KRT-DK001/ajv-standalone-prototype.mjs` exited 0 with `validators: 322`, `totalCases: 3446`, `totalPass: 1644`, `totalFail: 1802`, `mismatches: 0`, and `generatedWithRequire: 171`.
- `node --disallow-code-generation-from-strings .cache/KRT-DK001/ajv-bundled-consumer.mjs` exited 0 with `imported: 322` and `callable: 322`.
- `bun .cache/KRT-DK001/transport-prototype.ts` exited 0 with `checks: 69`, `dispatchCount: 195`, `responseByteMatches: 195`, `requestByteMatchesAfterInstanceHandleMapping: 195`, and `mismatches: 0`.
- An attempted direct import of raw Ajv ESM output failed as expected with `ReferenceError: require is not defined in ES module scope`; this is why post-generation bundling is mandatory.

The Ajv comparison normalized each error to `instancePath`, `schemaPath`, `keyword`, `params`, and `message`, then compared the ordered JSON representation exactly. This covers the diagnostic fields the runner renders. It doesn't claim bit-for-bit identity of non-enumerable validator internals. The transport comparison compared serialized response-frame strings byte-for-byte and compared request strings only after substituting the one random instance handle. It doesn't claim raw whole-transcript equality across independent runs.
