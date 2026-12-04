# Conformance Adapter Protocol

The Conformance Adapter Protocol is the neutral process seam between the shared
semantic runner and one implementation under test. The machine contracts are
`adapter-manifest.schema.json` and `protocol.schema.json`; this prose explains
the contract but does not replace it. Product semantics, operation inputs,
assertions, required evidence, check IDs, and pass/fail decisions come only from
authority packets and their conformance plans.

```text
JSON-RPC 2.0 request/response framing over line-delimited stdio. The `error`
member intentionally carries the Tuvren `ErrorEnvelope` shape below rather than
third-party JSON-RPC numeric error objects:

initialize({ packetId, planVersion }) -> AdapterCapabilities
createInstance({ input }) -> InstanceHandle | null
dispatch({ operation, input, controls, instance? }) -> OperationOutcome
events({ operation, input, controls, instance? }) -> JsonValue[]
inspectState({ query, instance? }) -> StateView | null
destroyInstance({ instance }) -> null
shutdown({}) -> null

AdapterCapabilities ::= {
  adapterId: string,
  capabilities: string[],
  packetId: string,
  planVersion: string
}

OperationOutcome ::=
  | { kind: "result", value: AdapterObservation }
  | { kind: "error", error: ErrorEnvelope }

AdapterObservation ::= {
  result?: JsonValue,
  events?: JsonValue[],
  state?: JsonValue,
  evidence?: JsonValue,
  diagnostics?: JsonValue
}

ErrorEnvelope ::= {
  code: string,
  message: string,
  details?: JsonValue,
  cause?: ErrorEnvelope
}
```

## Version 0.2.0

Version 0.2.0 keeps every 0.1.0 method and adds operation handles, live subscriptions, storage attachment, fault arming, and clock control (ADR-0076, ADR-0077). A manifest declares the version in `protocol.version`; the schemas accept `0.1.0` and `0.2.0`.

```text
initialize(...) -> AdapterCapabilities & {
  protocolVersion?, profiles?: string[], storageKinds?: StorageKind[]
}
createInstance({ input, storageRef?, scope?, clock? }) -> InstanceHandle
openInstance({ storageRef, scope? }) -> InstanceHandle
startOperation({ operation, arguments, instance }) -> { operationHandle }
awaitOperation({ operationHandle }) -> OperationOutcome
cancelOperation({ operationHandle, reason })
subscribe({ instance, channel, operationHandle? }) -> { subscription }
pull({ subscription, credit })
armFault({ instance, point, selector, occurrence, mode: "throw" | "block" }) -> { token }
setClock({ instance, domain: "backend" | "worker", source?: "injected", nowMs })
setClock({ instance, domain: "backend", source: "server" })

notification event({ subscription, sequence, event })
notification eventsEnd({ subscription, terminal })
notification faultReached({ token, processEpoch, phase })

StorageKind ::= "none" | "sqlite-directory" | "postgres-database"
```

Handles (`operationHandle`, `subscription`, `token`, `storageRef`) are opaque strings. Hosts keep processing requests while started operations run. A `throw` fault outcome carries the arming `token`. The adapter manifest adds `storage` (one `StorageKind`), `profiles[]`, and an `executable` the supervisor launches directly. The harness owns storage, clocks, process lifecycle, scheduling, and every verdict; see `.constitution/tech-spec/contracts/conformance-certification.md`.

A `start` plan step can declare `handleCapture: "NAME"`. The runner validates the receipt against `StartOperationResult` in `protocol.schema.json` and exposes its opaque string as `{"$ref": "capture.NAME"}` only to later argument projections. Start and cancel receipts never enter observation, assertion, capture, trace, or required-evidence contexts. The compiler rejects observation captures, state inspection, and nonempty assertions on start and cancel steps. Checks with start, await, or cancel actions require a manifest protocol version of at least `0.2.0`; selection records the reason when excluding older adapters.

The injected clock source is the default and requires `nowMs`. The server source omits `nowMs` and applies only to the backend domain. Adapters that lack `clock.backend-server` return `clock_source_unsupported` for the server source. PostgreSQL uses its server clock when this source is selected.

An armed barrier holds each started operation that reaches its seam in the adapter instance. Barrier participants name start step IDs, and each participant must declare `handleCapture`. The runner resolves those handles, requires an entry receipt for every participant, and sends handles in the plan's release order. The `kernel.barrier.release` entry in `spec/conformance/kernel/operations.json` defines the release-order guarantee and its scope. Start arguments must match the catalogued native operation input.

For a multi-process trace, `spawn` starts a named supervisor and `openInstance` attaches that process to the same storage reference. Steps select a process with `process`, which defaults to `primary`. Await and cancel actions follow the process that owns the operation handle. The runner arms each participant process, records each entry receipt with its process, and releases only after all receipts arrive. Across processes, release order does not determine the winner.

The runner synthesizes `kernel.harness.collect` from earlier await steps. Each outcome retains the await step ID, process, resolved start arguments, and native result or error. The `outcomes` array and the `byKind` groups preserve participant order. The compiler and runner reject collection unless each participant reached an armed barrier before release.

A cancel step must follow a matching `kernel.barrier.wait` entry receipt for the started operation while its barrier remains held. The compiler rejects cancellation before that receipt, after release, or against another participant's receipt. Live event cancellation requires a migrated event-observation path; subscribe acknowledgements alone cannot establish entry.

If cancellation prevents entry into the native syscall, every await returns a JSON-RPC error with code `operation_cancelled_before_entry` and the cancellation reason as its message. This outcome is not an `OperationOutcome` or `$.result.error`. Cancellation after completion preserves the native outcome. At the reviewed dependency gate, cancellation interrupts held work and each await returns an outer JSON-RPC `adapter_host_error`; the runner releases the gate before checking the outcome and classifies this failure as `adapter_protocol`. No current plan uses a cancel step.

The TypeScript and Rust stdio hosts preserve arrival order for `dispatch`, `createInstance`, `events`, `inspectState`, `setClock`, `armFault`, `destroyInstance`, and `shutdown`. Started operations and their awaits remain concurrent. A destroy or shutdown request waiting on blocking work has a 1000 ms deadline and returns the protocol error `adapter_instance_busy` if that work remains active. The TypeScript kernel bridge also tracks dispatches, closes owned barriers during destruction, and waits up to 1000 ms for in-flight work before cleanup. It refuses cleanup on expiry, so the backend remains available to active work. The host's `isLosslessRequest(method, params)` callback identifies catalogued frames; negative-zero rejection during serialization applies only to those frames.

A binding that exposes backend transaction handles reports a second open, an unknown or finished handle, and an instance operation attempted while a handle is open as the protocol error `backend_transaction_state`. This outcome is not an `OperationOutcome` or `$.result.error`.

Malformed responses with a parseable numeric request ID reject only that pending request. Lossless frame validation uses that request's mode. Uncorrelatable malformed frames fail the session and reject later requests explicitly.

Adapter stdout must contain protocol frames only. Diagnostics belong on stderr
or in `AdapterObservation.diagnostics`. JSON-RPC failures, malformed frames,
process exits, timeouts, and adapter protocol errors are runner-owned adapter
failures; adapters must not map those failures into `$.result.error`.

A long-lived adapter must emit exactly one response frame per request even
when its own response value fails to serialize (a non-JSON-encodable
projection, NaN, and similar): rather than writing no frame — which would
hang the runner on that request id — the adapter falls back to a minimal
JSON-RPC error frame whose ErrorEnvelope code is
`adapter_response_serialization_failed`, and logs details to stderr.

Adapters bridge to language-native functions, promises, async iterables,
tokens, byte buffers, and errors internally. Those binding shapes belong only in
binding appendices or adapter-local source. Adapters do not receive `checkId`,
do not expose `emitEvidence`, and do not decide pass/fail.
