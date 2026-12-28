# OD-23 · Choosing a synchronous JSON Schema validator

## Effort budget

The owner authorized three focused experiments. The Hyperjump check used one of two points. The CFWorker follow-up used its one point. The comparison of three synchronous implementations used its two points. None of the experiments changed a workspace dependency.

## Question

At the start of this investigation, [OD-23](../reports/open-decisions.yaml) blocked KRT-DM004 through KRT-DM006. Which interpreter can prepare a dynamically supplied schema, reject invalid declarations before a tool runs and validate synchronously without generating code from strings?

## Context and objective

The [original probe](SPK-KRT-DM001.md) found that CFWorker 4.1.1 accepted an invalid recursive value. The proposed fallback, Hyperjump 1.18.0, required asynchronous preparation. Both have changed. We checked the current releases and three other synchronous candidates on December 28, 2026. A validator restricted to schemas known at build time cannot cover tools discovered from a host or MCP server.

## Codebase baseline

At `0389256`, a [custom validator](../../typescript/core/src/lib/runtime-contract-shapes.ts) returns a result synchronously. The installed MCP SDK 1.32.2 expects a [synchronous validator factory](https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/validation/types.ts#L16-L63). Its [client](https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/client/index.ts#L650-L753) prepares output validators during discovery and invokes them synchronously. Merely replacing Tuvren’s own Ajv calls would leave the MCP SDK’s default path in place.

## Decisive probes

We installed the exact versions in disposable ESM projects with `bun add --exact --ignore-scripts`. For each project we ran the same cases with Bun 1.4.5 and with Node 26.13.1 using `--disallow-code-generation-from-strings`. Repeating the probes from their frozen lockfiles reproduced each runtime’s results. All schemas were synthetic. A counting fetch stub rejected requests before they reached the network.

1. **Hyperjump 1.18.2** ran 25 checks across drafts 7, 2019-09 and 2020-12. We registered a string schema, referenced it from a required property on a parent object and compared a string with a number. Preparing the validator returned a promise. The prepared function ran synchronously and retained the tested behavior after unregistering the resources. Each draft rejected an invalid type and attempted a fetch for an unknown relative reference in an absent property. All three fetches were blocked. Duplicate registration threw. Reusing an ID after removal preserved the two prepared validators’ different rules. The recursive 2020-12 case passed. [Registration changes in 1.18.2](https://github.com/hyperjump-io/json-schema/releases/tag/v1.18.2)
2. **CFWorker 4.2.0** passed the same relative child checks and both recursive cases below. This changes the result for the [4.2.0 dynamic reference implementation](https://github.com/cfworker/cfworker/releases/tag/%40cfworker/json-schema%404.2.0). In all three drafts, construction accepted an invalid type and an unresolved reference under an optional property. Validation accepted the missing property and threw only when the property was supplied. A frozen schema failed construction. Separate validators could reuse an ID. No fetch occurred.
3. **Three synchronous candidates** ran the same 31 cases per library. For each draft we tried a local pointer, an embedded relative identifier and a registered dependency. All handled valid and invalid instances correctly. We then supplied an invalid type at the root and under an optional property, omitted a referenced resource, omitted a transitive dependency, and referenced a missing fragment of a known resource. The runtimes agreed and no fetch occurred.

For 2020-12, the recursive case used a root `$dynamicAnchor` and a child with `$dynamicRef` back to the root. A nested object missing its required value had to fail. A second case applied a strict outer anchor to a permissive recursive tree. It had to reject undeclared fields in both a root and a nested object, following [JSON Schema Core, Appendix C](https://json-schema.org/draft/2020-12/json-schema-core#appendix-C).

| Synchronous candidate | Preparation and results | Remaining work |
|---|---|---|
| [z-schema 12.10.0](https://github.com/zaggino/z-schema/releases/tag/v12.10.0) | `ZSchema.create({ safe: true, formatAssertions: false }).compile(schema)` rejected malformed types and missing direct and transitive resources. Both recursive cases passed. | A registered child plus `child#/missing` compiled even with strict reference settings. An absent property passed. Supplying it produced `REF_UNRESOLVED`. Check fragments independently. |
| [json-schema-library 11.6.16](https://github.com/sagold/json-schema-library/blob/bfc101953f038e2c9ec627f19b64a7aa41d62bd1/src/compileSchema.ts) | `compileSchema` with `throwOnInvalidSchema` and `throwOnInvalidRef` rejected malformed types and handled both recursive cases. | Missing resources and fragments could still escape preparation. Instance validation could throw. |
| [ata-validator 1.66.3](https://github.com/ata-core/ata-validator/blob/v1.66.3/README.md#options) | An explicit interpreter and a separate bundled meta-schema check rejected invalid types and handled both recursive cases. | Missing resources and fragments passed preparation. This check covered only interpreter mode. |

All three synchronous candidates accepted conflicting dependency identifiers. The later registration won. Separate roots prepared with the same identifier kept their different meanings. The results support an isolated resource set for each registration and explicit rejection of duplicate dependencies. The [z-schema compiler](https://github.com/zaggino/z-schema/blob/98e08b12c942884e5d48c9ff0f55621f1797efb7/src/schema-compiler.ts) treats a cached base resource differently from an absent resource. A valid base alone is insufficient evidence that a referenced location exists.

## Options and trade-offs

Hyperjump catches malformed declarations and missing resources early, with an asynchronous boundary and shared registration state. CFWorker is small and synchronous, with more work required to verify declarations. The three-way comparison favors z-schema because it catches missing resources during synchronous preparation and fits the existing host and MCP callbacks. It adds three direct dependencies. None of these results establishes full draft coverage, concurrency safety, diagnostic stability or isolate portability.

## Recommendation

Use z-schema 12.10.0 behind one Tuvren-owned implementation package. Validate the complete set of explicitly supplied resources, including fragments, before use. Reject ambiguous identities. Preserve user-supplied validators. Qualify the bundle on workerd and verify custom callbacks, schema reuse, mutation isolation and stable diagnostics before rollout.

## Downstream impact

The [owner interview](../reports/2026-12-28-interview-realign.md#od-23) closes the selection by ruling. [EPIC-M](../tasks/epics/EPIC-M-shared-schema-validation.yaml) takes over those three deferrals. KRT-M001 through KRT-M003 qualify the shared adapter and registration checks. KRT-M004 must exercise the real MCP and provider paths. KRT-M005 must show that plain SDK helpers validate immediately. The current production implementation remains in place until those changes land.
