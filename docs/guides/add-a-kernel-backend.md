# Add a kernel backend

Use `@tuvren/backend-testkit` in your backend's test project to run Tuvren's published kernel conformance checks and certify a profile. The testkit bundles the machine-readable authority and verifier for its release. Review the [kernel authority packet](../../spec/kernel/authority-packet.json) for the plans and fixtures that define portable behavior.

## Implement the backend contract

Implement `RuntimeBackend` from `@tuvren/kernel-protocol`. Return the backend's capabilities from `capabilities()` and its health from `health()`. In `transact(work)`, expose the record repositories through `RuntimeBackendTx`. Commit the entire transaction when `work` succeeds and discard its writes on failure. Keep each attachment bound to its supplied scope, including when two scopes store an object with the same hash. Implement the clock, scope removal, reclamation, and enumeration contracts for the capabilities you advertise. See the [kernel specification](../KrakenKernelSpecification.md) for transaction, scope, lease, and capability semantics.

Use the exact `invariantRejections` identifier for the rejecting operation as the error's machine-readable `code`. For example, report `branch_head_lateral_move` when the branch repository rejects a sideways move. A message can add context independently of the code. The testkit forwards the code so the published negative control can recognize the rejection and prove it intercepted the intended behavior. See the [kernel operation catalogue](../../spec/conformance/kernel/operations.json).

## Protect transaction ownership

To advertise `kernel.backend-spi.scope-removal`, implement all four [lifecycle operations](../../spec/kernel/bindings/typescript.md#backend-spi). Serialize `beginScopeClosure()` with application writes. Inspect the bound Scope with `getScopeState()`. Once closure commits, reject every repository mutation with `scope_write_closed`, even from older attachments. Keep reads and maintenance available. Call `retireScope()` after closure. Calling it while open fails with `scope_not_closing`. These methods return the current state after the operation. Retrying closure on a retired Scope returns `retired`.

Keep `purgeScope()` callable from any state. Retire and delete all application content atomically, leaving enough durable state to prevent reuse. SQLite retains its file. Release the connection after use. On lost confirmation, inspect the same substrate through a fresh attachment and retry the operation. Retry purge even if already retired. Upgrade all writers together before enabling the profile. Older writers cannot honor the cutoff. Host policy and key destruction remain separate.

Reject nested `transact`, `reclaim`, `getScopeState`, `beginScopeClosure`, `retireScope` and `purgeScope` calls on the same backend, including after the callback resumes from an `await`. SQLite and PostgreSQL also guard `health` and `fsck`. Return `{ ok: false, reason }` for these nested probes before queuing or reserving a connection. Independent callers must still queue and run in order. Reject access to live transaction repositories from unrelated tasks. Use the handle only within `work`. Await every repository write. The first-party stores drain outstanding mutations before releasing the lock and reject an otherwise successful callback with `scope_write_pending` if it returns while a write is still pending. Invalidate it before commit or rollback completes, including in tasks started inside the callback that outlive it.

For Node.js and Bun, supply a dedicated causal context at the host boundary. Pass the constructed backend to `createTuvren`. The SQLite and PostgreSQL backends already install their own tracking.

```ts
import { AsyncLocalStorage } from "node:async_hooks";
import { createMemoryBackend } from "@tuvren/backend-memory";

const backend = createMemoryBackend({ asyncContext: new AsyncLocalStorage() });
```

A custom context must implement `run(store, callback)` and `getStore()`. Construction checks that the callback sees the supplied store and the caller's previous store is restored. The host must ensure propagation across suspension and isolation of unrelated tasks. Test both with a suspended transaction and an independent caller in the target runtime.

On a portable host without causal tracking, select `createMemoryBackend({ asyncContext: "limited" })` explicitly. Omitting the choice fails construction. Limited mode rejects synchronous nesting and expires handles at transaction settlement. It permits unrelated access to live handles and cannot distinguish post-suspension nesting from independent work. Never share a live handle or await nested work. A queued call that needs the owner's lock will wait forever if the owner awaits it. Finish the outer transaction before awaiting queued work.

## Connect the test substrate

Supply a `KernelBackendSubstrate` and a `createKernel` factory to `createBackendCertification(config)`. You can use `createRuntimeKernel` from `@tuvren/kernel-runtime` for the factory. Set `implementationId` to the identity you want recorded in evidence, and set `environment` with `toolchainVersion`, `backendVersion`, and a fingerprint of the configuration under test.

- `provision()` creates fresh storage for one check and returns its `storageRef`.
- `open(storage, options)` creates a fresh attachment to that storage. Bind the backend to `options.scope` and use `options.now` as the supplied host clock where applicable.
- `close(instance)` closes the attachment while preserving its data for a later open.
- `release(storage)` removes the check's storage after the runner finishes.
- `readServerClockMs(storage)` measures the storage server's clock. Provide it for the shared-backend profile and declare `concurrentAttachment` when the storage supports simultaneous attachments.

Declare the substrate's `storageKind`, `durability`, and `capabilities`. The testkit wraps your backend's transaction seam to exercise faults such as `before-commit` and `after-commit-before-ack`. Keep the fault control in the testkit. Your production backend only needs its normal transaction API.

For the process-crash profile on Node.js, set `substrate.processBoundary` to `createNodeProcessBoundary({ entrypoint })` from `@tuvren/backend-testkit/node`. In the child entry point, call `serveNodeBackendCertification({ substrate, createKernel })` from the same subpath. Use the same backend identity, capabilities, configuration, and storage attachment code in both processes. Send any child diagnostics to standard error so the driver can use standard input and output for protocol frames. The Node driver observes a real forced exit after the armed fault reaches its hold, then starts a fresh process against the retained storage. Other hosts can supply a `KernelSubstrateProcessBoundary` that observes hard termination independently of the request to kill.

The Node process boundary requires `ps` on the supervising host's `PATH` to enumerate descendants during cleanup. It checks this prerequisite before starting a child and fails the check if descendant enumeration later fails.

## Choose a profile

A profile defines a set of claims and the capabilities needed to evaluate them. Request one profile per certification run. Use `inventory({ profile })` to inspect the selection in advance. See the [certification profiles](../../spec/conformance/kernel/profiles.json).

| Profile | Behavior covered |
| --- | --- |
| `kernel.memory` | The foundational kernel behavior, including same-instance observations, scope isolation, and in-process fault recovery. |
| `kernel.backend-spi` | The backend service provider interface (SPI), including transaction handles, record repositories, and invariant rejections. |
| `kernel.persistent-reopen` | Kernel operations after closing and reopening the same durable storage. |
| `kernel.process-crash` | Durable crash recovery through an independently supervised process. |
| `kernel.shared-backend` | Concurrent durable attachments in independent runtimes with a measured storage-server clock. Supply a process boundary that can fork independent runtimes; hard termination is not required. |
| `kernel.backend-spi.transaction-clock` | The optional backend transaction clock. |
| `kernel.backend-spi.scope-removal` | Scope closure, application write cutoff, retirement, purge and non-reuse. |
| `kernel.backend-spi.reclamation` | The optional backend reclamation operation. |
| `kernel.backend-spi.thread-enumeration` | The optional backend thread enumeration operation. |
| `kernel.backend-spi.persistent-reopen` | Direct backend record round trips through a durable reopen. |

The inventory records `applicable` or `not_applicable` with a reason. A required check reported as `not_applicable` prevents certification for the requested profile. For example, the crash profile requires a boundary that can observe forced death. A fault point outside the transaction seam is `unsupported` with a reason. Profiles require reachable fault points, so those unsupported points do not fail a profile.

## Run checks and certify

Call `certify(config, { profile })` for a complete profile run. For regular test-runner feedback, call `await createBackendCertification(config).register({ describe, test }, { profile })` with the API from `node:test` or `bun:test`. Registration adds one test per applicable check and an inventory test. Use `certify()` for a certificate with matched control evidence. See the [compiling example](../../typescript/kernel/testkit/README.md).

## Read evidence and diagnose failures

Check `certificate.status` for `certified` and `certificate.complete` for a complete run. Retain the profile, `implementationId` and `implementationProvenance`, environment, `transport`, `processBoundary` when present, adapter manifest and digests, selection, inventory, and per-check results. The identity is host-declared. `undetectedClaims` lists each remaining claim and its reason, or an empty list when the profile has no remaining gaps.

The verifier runs the profile's published negative controls over the implementation under test in its own backend runtime and configuration. It checks that each required control activates and causes the designated failure, with passing unmutated checks before and after the batch. A linked certificate includes `negativeControlRunId` and `controlRunExecution: "in-process"`. The verifier matches the implementation identity, adapter-manifest digest, and verifier-authority digests before assigning the link.

Inspect `inventory.controls.run` and `inventory.controls.failure` when the positive checks pass and the certificate remains `uncertified`. For example, a backend that rejects a lateral branch move under a private error code can pass the positive rejection check. The published control cannot recognize that code, so its activation remains unproved, its outcome is invalid, and the certificate has no linked control run. A surviving control also withholds certification. The testkit runs a reference-memory diagnostic only when host controls fail. Read `inventory.controls.referenceMemory` or `referenceMemoryFailure` to diagnose the verifier separately. The reference run uses its own implementation and can only diagnose the failure. Certification still requires a passing control run linked to your implementation.

For a failed check, retain its `checkResults` entry and `failure` artifact. The artifact includes a preliminary classification and replay hint. Depending on where the check failed, it can include resolved arguments, the raw observation, expected and actual operands with paths, protocol frames, child exit or standard error, fault state, and storage identity. Use the check ID and selected profile to rerun `certify(config, { profile, checks: [checkId] })` with the same implementation and environment. This filtered replay reproduces the check for diagnosis. Rerun the unfiltered profile to earn a certificate. See [ADR-0081 on evidence and triage](../../.constitution/tech-spec/adrs/ADR-0081-certification-profiles-evidence-bundles-and-triage.md).
