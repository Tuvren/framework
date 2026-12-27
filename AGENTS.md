# Repository Guidelines

## Structure
Keep this architecture-first, multi-language runtime monorepo organized by port, not by language.

- Put language-neutral runtime authority under `spec/<port>/` (`core`, `extensions`, `host`, `interop`, `kernel`, `providers`, `runners`, `streaming`, `telemetry`, `tools`) and shared conformance authority under `spec/conformance/<port>/`.
- Put language-specific packages only under `typescript/<area>/`, `rust/<area>/`, `go/<area>/`, `python/<area>/`, and `dart/<area>/`.
- Use `typescript/core`, `typescript/sdk`, `typescript/runtime`, `typescript/kernel`, `typescript/providers`, `typescript/streaming`, `typescript/telemetry`, `typescript/runners`, `typescript/tools`, and `typescript/host` for their named runtime areas only; use `rust/kernel-grpc-service` and sibling `rust/<area>` packages for the Rust equivalents; use flat `go/<area>` modules (root `go.work`), `python/<area>` uv workspace members (root `pyproject.toml` + `uv.lock`), and `dart/<area>` pub workspace members (root `pubspec.yaml` + committed `pubspec.lock`) for the Go, Python, and Dart kernel-port lines.
- Put implementation testkits only under `<lang>/testkit/` or `<lang>/<area>/testkit/` (for example `typescript/testkit`, `typescript/kernel/testkit`, `typescript/providers/testkit`).
- Put conformance adapter hosts under `<lang>/conformance-adapter/` or `<lang>/<area>/conformance-adapter/` (for example `typescript/conformance-adapter`, `typescript/kernel/conformance-adapter`, `typescript/providers/conformance-adapter`, `rust/conformance-adapter`, `rust/kernel-conformance-adapter`, `go/kernel-conformance-adapter`, `python/kernel-conformance-adapter`, `dart/kernel-conformance-adapter`).
- Put implementation `certification` wrapper projects under `<lang>/certification*/` or `<lang>/<area>/certification*/` (for example `typescript/certification`, `typescript/kernel/certification`, `typescript/providers/certification`, `rust/certification`, `rust/kernel-certification`, `go/kernel-certification`, `python/kernel-certification`, `dart/kernel-certification`).
- Do not put `package.json`, `Cargo.toml`, `src/`, `dist/`, `test/`, `bench/`, `smoke/`, `tsconfig*.json`, generated bindings, or language tooling output under `spec/` roots.

## Authority
Treat machine-readable authority as the source of cross-language truth.

- Read `docs/KrakenKernelSpecification.md` before changing kernel behavior.
- Read `docs/KrakenFrameworkSpecification.md` before changing framework behavior.
- Treat `.constitution/` as the directory-based constitutional framework. Its staged authority chain is `.constitution/product/` (product) → `.constitution/architecture/` (logical) → `.constitution/tech-spec/` (physical) → `.constitution/tasks/` (execution), each governed by its own `changelog.yaml`. Keep them aligned with implementation scope.
- Framework v0.1.0 / constitution schema v2 renamed Stage 1 from `prd` to `product`. Current operational references use `.constitution/product/`. Historical evidence, completed-epic narratives, interview contents, commit messages, and git history may still mention `prd`; do not rewrite those historical records. A live machine-readable `prd` reference on a current branch indicates an incomplete layout migration.
- Treat `.constitution/reports/` as generated diagnostic/support artifacts and `.constitution/archived/` plus `.constitution/tasks/completed/` as historical context only. `.constitution/tech-spec/contracts/` and `.constitution/tech-spec/data-models/` are pointer indexes into boundary-owned authority; the constitution is never the cross-implementation oracle.
- Keep `contracts/`, `conformance/`, `interop/`, generated artifacts, and compatibility evidence aligned when semantics change.
- Do not make Markdown, implementation source, or runner code the oracle for cross-implementation behavior.
- Cite or derive semantic claims from authority packets, generated artifacts, conformance plans, interop assets, or measured evidence.
- Add or extend an authority packet when a surface lacks one; do not invent cross-language truth in an implementation path.

## Tooling
Use native tools as ecosystem truth and Nx as a wrapper.

- Use `bun` for package management and TypeScript runtime entry points.
- Use Cargo for Rust workspace truth.
- Use Buf for protobuf governance.
- Use TypeSpec, Weaver, and other generator CLIs for their artifact families.
- Use Nx for target routing and developer ergonomics, not as the canonical contract authority.
- Prefer native commands behind Nx targets when adding cross-language build, test, codegen, or interop lanes.
- Make generators leave checked-in artifacts formatter-clean; do not rely on a one-off manual format after regeneration.
- Encode generated-artifact prerequisites in Nx targets when source imports gitignored or derived files.
- Use Nx cache deliberately: keep generated outputs such as `dist/`, `.tmp*`, coverage, and `*.tsbuildinfo` out of target inputs, declare real outputs on cacheable targets, and do not add broad `^build` prerequisites to read-only checks like `typecheck` unless the command actually imports generated files.
- Keep TypeScript `typecheck` targets source-only; declaration config validation (`tsconfig.dts.json`) belongs to `build` because it may depend on generated `dist/*.d.ts` from package dependencies.
- Prefer cached iteration commands first (`bun run typecheck`, `bun run verify:kernel`); use explicit fresh lanes such as `bun run verify:kernel:fresh` only when proving uncached behavior or refreshing evidence.
- When an Nx lane feels slow, inspect the task graph and cache hits before changing semantics: compare repeated runs, check whether generated files are poisoning inputs, and keep shared command logic in scripts rather than duplicating long shell snippets across `project.json` files.

## Commands
- Iterate with the lane ladder, narrowest first: `bun run check` (fast inner loop) → `bun run verify:kernel` (kernel boundary) → `bun run verify` (full release gate).
- `bun run check` always runs these workspace checks before affected targets:
  - `bun run lint` — workspace lint
  - `bun run format:check` — Oxfmt formatting check (read-only)
- The format check is separate from the lint runner's own format check. The [inner-loop plan](tools/scripts/check.ts) first prepares generated gRPC bindings, then runs both workspace checks alongside read-only machine authority guardrails and the authority gates (docs and API freezes, portability, host imports, gap-plan freshness, authority packets, conformance plans, adapter protocol, certification discovery, test coverage, harness meta-conformance and vocabulary).
- The subsequent `nx affected -t typecheck,test,lint` limits its lint pass to affected projects. Pass `--base=<ref>` to compare the working tree with a base other than `master`.
- Changes to tools inputs add `bun run typecheck:tools` to the authority phase. Changes to Rust sources, Cargo manifests or lockfiles, or `rust-toolchain.toml` add `cargo fmt --all -- --check` before affected targets and workspace Clippy and tests afterward. If Git cannot list changes, both sets of checks run.
- Run `bun run lint`, `format`, `typecheck`, `codegen`, `interop-smoke`, and `verify` for repo checks.
- Run `bun run conformance` for active conformance lanes.
- Run `bun run compatibility:evidence` only to refresh checked-in compatibility evidence, including intentional red lanes.
- `verify` runs in phases with intra-phase parallelism and a per-phase worktree-purity guard; set `VERIFY_SERIAL=1` to force fully-serial execution when bisecting a drift failure.
- Run `bun run verify:kernel` for the cached fast kernel lane before broader verification when working on kernel-owned behavior.
- Run `bun run verify:kernel:fresh` when you need the same kernel lane forced through uncached Nx targets.
- Both kernel verify lanes include PostgreSQL conformance. After direnv loads the repo environment, run `bun run services:up` once per session before either lane or the full `bun run verify`.
- Run `bun run verify` before claiming broad workspace readiness.
- Run `bun run nx run <project>:test`, `:typecheck`, or `:build` for narrow TypeScript checks.
- Keep Cargo operations sharing `target/` sequential, and keep artifact regeneration separate from checks that read those artifacts. Independent checkouts own their outputs and services separately.
- Let the phase engine own its child commands. Cancellation stops queued steps and terminates owned POSIX process groups, escalating after a grace period. Commands must not detach background work from their owned process group. Owned commands run in their own session without a controlling terminal and write to files, so steps see non-TTY output; a hang-up or repeated signal abandons log replay and exits with the signal status once logs are finalized; a coordinator crash or SIGKILL cannot clean up owned groups.
- Verification writes each step's combined output directly to a unique run directory under `.cache/verification`. Each step prints its log path when it starts; use `tail -f` on that file for live progress. By default, full output replays after each serial step or in plan order after a parallel phase.
- Use `bun run verify --compact` for the same gate with ordered step statuses and durations instead of full replay. Failed and cancelled steps show their log path and up to the first and last 4 KiB of command output. Check the retained log for omitted diagnostics.
- Set `VERIFY_LOG_DIR` to relocate verification logs to an ignored directory or a directory outside the checkout. Successful runs remove their logs; failed and interrupted runs print the retained location. Cleanup retains at most 20 inactive runs for seven days and preserves active runs and unrelated directories.

## Services
Load the toolchain through direnv, and manage long-lived devenv services only when a command actually needs them.

- Let `.envrc` / direnv provide the repository environment before running Bun, Cargo, Buf, TypeSpec, Weaver, Nx, or validation commands.
- Only the caller runs `bun run services:up`, once before the first command that needs PostgreSQL. Never start services from scripts, Nx targets, test harnesses or verification runners.
- Raw startup can return before PostgreSQL is ready or fail on a repeat. The helper treats an “already running” diagnostic as a no-op and checks readiness on both new and existing daemons. Other startup failures exit nonzero. If a stale daemon blocks startup, run `bun run services:down` and retry. Use the same shutdown command at session end.
- The helper makes up to 30 `pg_isready` checks, sleeping one second after each failure. It confirms readiness only when PostgreSQL accepts connections. If all checks fail, it exits nonzero; inspect `devenv processes` logs. If `pg_isready` is missing, it warns and exits successfully without checking readiness. Confirm readiness separately before proceeding.
- Check your local CLI with `devenv version`. `devenv.lock` pins project inputs, not the CLI or its diagnostic wording. CI checks its own CLI version in `.github/actions/setup-toolchain/action.yml`. `devenv.nix` lists Bun archives for Apple Silicon, ARM64 Linux and x86-64 Linux.

## Code
Keep public naming and boundaries clean.

- Use `Tuvren` for product and host-developer APIs.
- Use `Kraken` for engine internals only.
- Do not make ordinary library consumers type `Kraken*`.
- Keep host/framework controls above the kernel transport seam.
- Keep kernel interop protocol-only and data-only.
- Derive generated TypeScript and Rust helpers from owned sources.
- Keep package entrypoints small and explicit.

## Conformance
Keep semantic decisions in shared plans and shared runner code.

- Use `tools/conformance/harness/run.ts` as the shared semantic conformance engine.
- Put adapter hosts under `<lang>/conformance-adapter/` or `<lang>/<area>/conformance-adapter/` (for example `typescript/conformance-adapter`, `typescript/kernel/conformance-adapter`, `typescript/providers/conformance-adapter`, `rust/conformance-adapter`, `rust/kernel-conformance-adapter`, `go/kernel-conformance-adapter`, `python/kernel-conformance-adapter`, `dart/kernel-conformance-adapter`).
- Keep implementation `certification/` projects as wrappers only.
- Do not add assertions, pass/fail grading, required-evidence grading, compatibility evidence writing, check IDs, or check-scoped evidence to adapters or implementation runners.
- Do not let adapters receive `checkId`, call `emitEvidence`, decide pass/fail, replay fixtures as implementation proof, or map adapter/protocol failures into `$.result.error`.
- Select promoted checks by capability or surface requirement, not by language, adapter ID, implementation ID, or runner name.
- Treat every conformance plan `evidence` entry as required evidence.
- Keep ReAct-specific behavior in ReAct authority packets and plans, not neutral runner plans.
- Keep authority fixture validation separate from implementation conformance.
- Use implementation-emitted events for event-stream conformance.
- Make assertion names match the data source the runner actually evaluates; do not claim evidence coverage from an assertion that reads events, state, result, or fixture data instead.
- Fail normal `conformance`, `codegen`, and `verify` gates when structured evidence has `status: "fail"`.
- Compute canonical encodings (CBOR bytes, hash digests, schema signatures) with the TypeScript reference implementation and commit the result under `spec/conformance/<area>/fixtures/`. The committed JSON is authority; the generator is tooling. Cross-validate against another language's reference encoder before promotion once a second implementation exists, and prefer agreement between implementations over single-language computation.

## Tests And PRs
Validate the narrowest relevant target first, then broaden.

- Keep package-local tests near the package they verify.
- Keep reusable behavioral assets under boundary-owned `conformance/` or `interop/`.
- Do not make root `tests/` an authority home or reusable semantic fixture source.
- Give every claimed scenario matrix an automated check path.
- Validate public behavior and durable state, not object existence or generic completion.
- Align specs, contracts, implementations, tests, docs, and constitution together when review exposes a mismatch.
- Use disposable state or explicit cleanup for persistent smoke targets.
- Keep `AGENTS.md` durable; remove branch-specific guidance before merge.
