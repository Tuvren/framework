# Tuvren

Tuvren is an embeddable, durable agent framework over a kernel. [The product vision](.constitution/product/vision.md) and [architecture strategy](.constitution/architecture/strategy.md) define that posture. [ReAct](spec/runners/react/authority-packet.json) is one runner.

Tuvren checkpoints an agent's execution using content-addressed storage, parent-linked history, and movable references — the way Git tracks source history. With a durable backend, checkpoints survive process crashes and restarts. The in-memory backend keeps them only for the life of the process.

"Kraken" is the engine-internal name for the substrate underneath — durable turn/thread/branch state, deterministic hashing, backend capabilities — and never appears in consumer-facing APIs; host-developer APIs are always `Tuvren*`.

## Why

Most agent frameworks treat durability as an afterthought: state lives in process memory, and "resumability" means replaying a transcript against a fresh model call. Tuvren records execution steps as content-addressed writes:

- **Every turn is checkpointed, not just logged.** With a durable backend, an agent can resume after a mid-turn process crash from the last committed checkpoint, not from the start of the conversation.
- **Threads branch like Git branches.** Forking a conversation to explore an alternate path is a first-class kernel operation, not an application-level workaround.
- **The kernel knows nothing about agents.** It provides mechanism — immutable content storage, structured snapshots, a history DAG, write-ahead tracking — without policy. It doesn't know what a "model call" or a "tool" is. That separation is what lets the framework layer evolve (new runners, new providers) without touching the durability guarantee underneath it.
- **Cross-language semantics are defined once.** Language-neutral contracts and plans define kernel behavior, not another implementation's source. [Kernel support](#kernel-support) shows how many checks each implementation passes and which profile certificates it holds.

Read `docs/KrakenKernelSpecification.md` for the full kernel semantics and `docs/KrakenFrameworkSpecification.md` for the framework/runner layer built on top of it.

## First Turn

Start with [Install and run a first Turn](docs/guides/publishing-and-adopter-onboarding.md#2-install-and-run-a-first-turn).

## Architecture

Three layers, each with a narrower job than the one above it:

| Layer | Owns | Knows about |
|---|---|---|
| **Kernel** | Durable mechanism: content-addressed storage, the turn/thread/branch history DAG, checkpointing, backend capabilities | Nothing about agents — pure structural persistence |
| **Framework** | Shared runtime model: messages, tool calls, structured output, approvals, streaming event shapes, context assembly | The kernel's primitives, not any one runner's control flow |
| **Runner** | One concrete execution model over the shared framework and kernel (today: ReAct) | Iterative loop behavior, provider/tool feedback |

Everything crossing the kernel/framework boundary is data — serializable, schema-driven, inspectable. No callbacks from kernel to framework, no framework types leaking into the kernel.

TypeScript is the full framework implementation. Rust, Go, Python, and Dart are kernel ports under the [kernel authority packet](spec/kernel/authority-packet.json) and [implementation-line layout](.constitution/tech-spec/guidelines.md). There is no Rust framework implementation. [ADR-0033](.constitution/tech-spec/adrs/ADR-0033-typescript-freeze-uses-product-proof-platform-and-porta.md) requires an explicit later epic before that work starts.

**What's implemented on top of that, in the TypeScript reference implementation:**

- **Providers** — `bridge-ai-sdk` adapts any Vercel AI SDK model (OpenAI, Anthropic, Gemini, and the rest of the AI SDK's provider ecosystem) to the `TuvrenProvider` contract.
- **Runner** — `runners/react`, the reason-act agent loop.
- **Backends** — `memory` keeps sessions local to the process for tests and development. `sqlite` (single-node) and `postgres` provide durable session storage.
- **Streaming** — a shared stream-adapter core, projected onto Server-Sent Events (`streaming/sse`) and the AG-UI protocol (`streaming/agui`) for HTTP hosts.
- **Tools** — `tools/mcp-client` connects Model Context Protocol servers as Tuvren tool sources.
- **Telemetry** — an OpenTelemetry sink (`telemetry/otel`) bridging Tuvren events and spans onto OTel.
- **Host** — `host/repl`, an interactive REPL and CLI driving the above end to end.

## Repo map

- `spec/` — language-neutral authority: authority packets, CDDL/TypeSpec contracts, generated artifacts, and conformance plans/fixtures per port (`kernel`, `core`, `providers`, `tools`, `runners`, `streaming`, `host`, `telemetry`, `interop`, `extensions`).
- `typescript/` — the TypeScript reference implementation: kernel, runtime, providers, runners, streaming, tools/drivers, telemetry, and the host REPL, plus conformance adapters and certification wrappers. The framework wrappers cover multiple boundaries.
- `rust/` — the Rust kernel-port line: the kernel (`rust/kernel`), its gRPC service (`rust/kernel-grpc-service`), and both the kernel-specific and generic framework conformance adapter/certification pairs (`rust/kernel-conformance-adapter` + `rust/kernel-certification`, `rust/conformance-adapter` + `rust/certification`).
- `go/` and `python/` — the Go and Python kernel-port lines, following the same flat-per-unit shape as Rust: `<lang>/kernel`, `<lang>/kernel-conformance-adapter`, `<lang>/kernel-certification`, registered in the root `go.work` and `pyproject.toml`/`uv.lock` respectively.
- `dart/` — the Dart kernel-port line, following the same flat-per-unit shape: `dart/kernel`, `dart/kernel-conformance-adapter`, `dart/kernel-certification`, registered as members of the root `pubspec.yaml` pub workspace and pinned by the committed `pubspec.lock`.
- `tools/` — shared, language-neutral tooling: the semantic conformance engine (`tools/conformance/harness/run.ts`), the adapter protocol, certification discovery, codegen/validation scripts, and generators.
- `docs/` — human-authored specifications (`KrakenKernelSpecification.md`, `KrakenFrameworkSpecification.md`) and contributor guides (`docs/guides/`).

## Quickstart

```sh
# 0. One-time prerequisites: install Nix and devenv (as CI's setup-toolchain
#    action does), plus direnv for the local .envrc hook (CI enters the devenv
#    shell directly instead).
curl -fsSL https://install.determinate.systems/nix | sh -s -- install
# ... restart your shell so `nix` is on PATH, then:
nix profile install nixpkgs#devenv nixpkgs#direnv   # then enable direnv's shell hook

# 1. Load the repo toolchain (bun, cargo, go, uv/python, bazel, buf, weaver, postgres — via Nix/devenv)
direnv allow   # or: eval "$(devenv direnvrc)" && use devenv

# 2. Install workspace dependencies
bun install

# 3. Start PostgreSQL once per session before the first command that needs it.
#    Both kernel verification lanes and the full release gate require it.
#    `bun run check` needs it only when affected tests use PostgreSQL
#    (for example, in backend-postgres or host-repl).
bun run services:up

# 4. Fast inner-loop check
bun run check

# 5. Full release gate
bun run verify
```

### `bun run check`: unconditional workspace checks

- `bun run lint` — lint the whole workspace.
- `bun run format:check` — check formatting with Oxfmt (read-only), separately from lint's own format check.

The [inner-loop plan](tools/scripts/check.ts) prepares gRPC bindings, runs these checks alongside the authority gates, then runs `nx affected -t typecheck,test,lint`. Only this second lint pass is limited to affected projects. Use `--base=<ref>` to compare the working tree against a ref other than `master`.

Tools input changes add `bun run typecheck:tools` to the authority phase. Changes to Rust sources, Cargo manifests or lockfiles, or `rust-toolchain.toml` add `cargo fmt --all -- --check` before affected targets and workspace Clippy and tests afterward. If Git cannot list changes, both sets of checks run.

Narrower lanes exist for iterating on the kernel boundary specifically: `bun run verify:kernel` (cached) and `bun run verify:kernel:fresh` (forced through uncached Nx targets).

### Reproducing a CI job

The [CI workflow](.github/workflows/ci.yml) runs the [verification plan](tools/scripts/verify-ci.ts) in parallel checkouts. The aggregate `verify` job succeeds only when every group passes. To reproduce a failure, run `bun tools/scripts/verify-ci.ts <group>` from the repository root with the group name shown in the failed job. Start PostgreSQL first for groups that use it. Run `bun run verify` for the complete local gate.

### PostgreSQL startup

Start PostgreSQL yourself with `bun run services:up` only when needed. Scripts, Nx targets, test harnesses and verification runners must not start it. Raw startup can return too early or fail on a repeat. The helper treats an “already running” diagnostic as a no-op and checks readiness even on repeat calls.

The helper confirms readiness only when `pg_isready` reports that PostgreSQL accepts connections. It checks up to 30 times, sleeping one second after each failure. If all checks fail, it exits nonzero and points to `devenv processes` logs. If `pg_isready` is missing, it warns and exits successfully without checking readiness. Confirm readiness separately before proceeding.

Other startup failures exit nonzero. If a stale daemon blocks startup, run `bun run services:down` and retry. Use the same command to stop services at session end.

Check your local CLI with `devenv version`. `devenv.lock` pins project inputs, not the CLI or its diagnostic wording. CI checks its own CLI version in `.github/actions/setup-toolchain/action.yml`. `devenv.nix` lists Bun archives for Apple Silicon, ARM64 Linux and x86-64 Linux.

## The certification model

Discovery checks Nx projects tagged `layer:certification` against the [runner inventory](tools/conformance/certification/certified-projects.json). The [shared engine](tools/conformance/harness/run.ts), not the adapter, grades the applicable checks in the selected plans. A passing result alone is not a certificate. Each kernel profile requires a complete run and matching negative controls for that implementation and backend.

### Kernel support

Adapters select the [canonical](spec/kernel/authority-packet.json) packet and, during migration, may also select the [legacy](spec/kernel/legacy/authority-packet.json) packet. Legacy checks do not certify a profile. See the [compatibility matrix](reports/compatibility/compatibility-matrix.json) for check IDs, evidence paths and undetected claims. N/A means not applicable.

<!-- BEGIN generated kernel support -->

| Implementation | Selected packets | Raw result | Profile certificates |
|---|---|---|---|
| [dart-kernel](dart/kernel-conformance-adapter/adapter.json) | canonical + legacy | 68 passed (legacy only), 241 N/A | None |
| [go-kernel](go/kernel-conformance-adapter/adapter.json) | canonical + legacy | 68 passed (legacy only), 241 N/A | None |
| [python-kernel](python/kernel-conformance-adapter/adapter.json) | canonical + legacy | 68 passed (legacy only), 241 N/A | None |
| [rust-kernel](rust/kernel-conformance-adapter/adapter.json) | canonical | 146 passed, 91 N/A | None |
| [typescript-kernel-memory](typescript/kernel/conformance-adapter/adapter.json) | canonical | 217 passed, 20 N/A | `kernel.backend-spi`, `kernel.backend-spi.reclamation`, `kernel.backend-spi.scope-removal`, `kernel.backend-spi.thread-enumeration`, `kernel.backend-spi.transaction-clock`, `kernel.memory` |
| [typescript-kernel-postgres](typescript/kernel/conformance-adapter/adapter-postgres.json) | canonical | 237 passed, 0 N/A | `kernel.backend-spi`, `kernel.backend-spi.persistent-reopen`, `kernel.backend-spi.reclamation`, `kernel.backend-spi.scope-removal`, `kernel.backend-spi.thread-enumeration`, `kernel.backend-spi.transaction-clock`, `kernel.memory`, `kernel.persistent-reopen`, `kernel.process-crash`, `kernel.shared-backend` |
| [typescript-kernel-sqlite](typescript/kernel/conformance-adapter/adapter-sqlite.json) | canonical | 235 passed, 2 N/A | `kernel.backend-spi`, `kernel.backend-spi.persistent-reopen`, `kernel.backend-spi.reclamation`, `kernel.backend-spi.scope-removal`, `kernel.backend-spi.thread-enumeration`, `kernel.backend-spi.transaction-clock`, `kernel.memory`, `kernel.persistent-reopen`, `kernel.process-crash` |

<!-- END generated kernel support -->

## Guides

- [How conformance works](docs/guides/how-conformance-works.md)
- [Streaming and events](docs/guides/streaming-and-events.md)
- [Adding a new implementation language](docs/guides/add-a-language.md)
- [Adding a new driver](docs/guides/add-a-driver.md)
- [Adding a new runner](docs/guides/add-a-runner.md)
- [Adding a new kernel backend](docs/guides/add-a-kernel-backend.md)
- [Publishing and adopter onboarding](docs/guides/publishing-and-adopter-onboarding.md)
- [Kernel Specification](docs/KrakenKernelSpecification.md)
- [Framework Specification](docs/KrakenFrameworkSpecification.md)

## License

Apache License 2.0 — see [LICENSE](LICENSE).
