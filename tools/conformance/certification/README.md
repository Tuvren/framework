# Certify the kernels

Positive certification runs the full applicable suite. For each profile, the negative-control runner selects the checks containing each implementation mutant's designated assertions. For observation and instrumentation controls it follows the declared claims. The same unmutated checks run before and after the batch, including the profile's conditional assertions. Each mutant runs in a fresh harness process. Its collateral failures describe only the selected checks. The report includes the replay command for that selection.

CI assigns adapters to jobs using their persistence and shared lease clock capabilities. Each job runs all of the adapter's profiles, checks the complementary conditional branches on a local peer when required, and produces its own control report. The durable bundle contract runs once per storage model in CI and exercises both together locally. No job consumes a certificate or control report from a different runner.

Run these commands from the repository root with the worktree environment loaded. The build targets produce the kernel backends, the TypeScript kernel adapter bundle, and the Rust adapter executable.

```sh
bun run nx run backend-memory:build
bun run nx run kernel-typescript-conformance-adapter:build
bun run nx run kernel-rust-certification:build
bun tools/conformance/meta-conformance/negative-controls.ts --port kernel --profile kernel.memory --report-out .cache/kernel-memory-controls.json
bun tools/conformance/harness/run.ts --adapter typescript/kernel/conformance-adapter/adapter.json --control-report .cache/kernel-memory-controls.json --concurrency 4 --evidence-out .cache/typescript-memory-certificate.json
bun tools/conformance/harness/run.ts --adapter rust/kernel-conformance-adapter/adapter.json --control-report .cache/kernel-memory-controls.json --concurrency 4 --evidence-out .cache/rust-memory-certificate.json
```

The `kernel.memory` profile selects four control configurations: the TypeScript memory adapter, the Rust adapter, and the SQLite and PostgreSQL adapters. The adapter build above produces the TypeScript kernel runtime, testkit, and all three kernel backends through its build dependencies, so the durable configurations need no extra build step, but they do need a running PostgreSQL service. Start services once per session with `bun run services:up` before the control command; without it the PostgreSQL configurations fail. The control report must contain a passing fleet run. Each certificate checks its implementation and adapter digests and every verifier digest against that report. A filtered or sharded run, a missing or changed control report, an incomplete profile, or changed inputs leave the result uncertified.

To certify the durable backends, build the SQLite and PostgreSQL backends and the TypeScript kernel adapter. The `--port kernel` run selects every kernel profile, including the PostgreSQL configurations, so the PostgreSQL service must already be running via `bun run services:up` at session start. Then run the full kernel control fleet and each durable adapter:

```sh
bun run nx run-many -t build -p backend-sqlite,backend-postgres,kernel-runtime,kernel-typescript-conformance-adapter
bun tools/conformance/meta-conformance/negative-controls.ts --port kernel --report-out .cache/kernel-controls.json
bun tools/conformance/harness/run.ts --adapter typescript/kernel/conformance-adapter/adapter-sqlite.json --control-report .cache/kernel-controls.json --require-certified --concurrency 4 --evidence-out .cache/sqlite/run.json
bun tools/conformance/harness/run.ts --adapter typescript/kernel/conformance-adapter/adapter-postgres.json --control-report .cache/kernel-controls.json --require-certified --concurrency 4 --evidence-out .cache/postgres/run.json
```

The runner writes each claimed and certified profile to the `certificates/` directory beside the run evidence. Bundles from the same run share a run ID and digests. Each bundle links to the passing control run for its own profile.

The Rust implementation digest hashes the supervised executable. The TypeScript digest covers the TypeScript workspace and installed dependency files, including built outputs. The verifier-authority digest covers the repository's authority files and schemas. These snapshots include additional files, so unrelated changes can require a fresh control run.

Run `bun run nx run kernel-rust-certification:certificate-contract` to exercise the control gate, certificate validation, digest mismatch handling, claim coverage, and disagreement report.
