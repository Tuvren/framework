# Tuvren backend testkit

Use `@tuvren/backend-testkit` to verify and certify a TypeScript implementation of the Tuvren kernel backend contract. Install it as a development dependency in your backend's test project.

```sh
bun add --dev @tuvren/backend-testkit
```

Implement `RuntimeBackend` from `@tuvren/kernel-protocol`. Supply a `KernelBackendSubstrate` with `provision()`, `open(storage, options)`, `close(instance)`, and `release(storage)`. Bind each opened backend to its scope and retain storage across closes so a fresh attachment can recover it. Provide `createKernel` (for example, `createRuntimeKernel` from `@tuvren/kernel-runtime`), your implementation identity, and the environment versions and configuration fingerprint. Use each operation's exact `invariantRejections` identifier as the error `code`. See the [kernel operation catalogue](https://github.com/Tuvren/framework/blob/master/spec/conformance/kernel/operations.json) and the [backend author guide](https://github.com/Tuvren/framework/blob/master/docs/guides/add-a-kernel-backend.md).

Run a profile with `certify(config, { profile })`. The guide lists the complete profile set, including `kernel.memory`, `kernel.backend-spi`, `kernel.persistent-reopen`, `kernel.process-crash`, and `kernel.shared-backend`. Use `createBackendCertification(config).inventory({ profile })` to inspect applicability. A required check reported as `not_applicable` prevents certification. Fault points outside the testkit's transaction seam are reported as `unsupported` with a reason. The testkit supplies fault injection around the normal production transaction API.

To certify forced process death on Node.js, supply a boundary from `createNodeProcessBoundary({ entrypoint })` and call `serveNodeBackendCertification({ substrate, createKernel })` from that child entry point. Both functions are available from `@tuvren/backend-testkit/node`. The parent and child must use the same implementation and configuration. The driver matches the activation receipt to the observed forced exit and starts a fresh process to recover the same storage.

The example runs a full profile, collects evidence for diagnosis, replays an individual check, and registers checks in a test runner. Pass `{ describe, test }` from `node:test` or `bun:test` to `registerChecks`.

```ts
import { certify, createBackendCertification } from "@tuvren/backend-testkit";
import type {
  BackendCertificationConfig,
  BackendCertificationTestRunner,
} from "@tuvren/backend-testkit";

export const checkBackend = async (
  config: BackendCertificationConfig,
  profile = "kernel.memory"
) => {
  const evidence = await certify(config, { profile });
  const { controls } = evidence.inventory;
  return {
    certificate: evidence.certificate,
    inventory: evidence.inventory,
    undetectedClaims: evidence.undetectedClaims,
    controlIdentity: {
      implementationId: evidence.implementationId,
      adapterManifest: evidence.digests?.adapterManifest,
      verifierAuthority: evidence.digests?.verifierAuthority,
      runId: evidence.negativeControlRunId,
      execution: evidence.controlRunExecution,
    },
    invalidControls: controls?.run?.mutants.filter(
      ({ outcome }) => outcome === "invalid" || outcome === "survived"
    ),
    controlFailure: controls?.failure,
    referenceMemoryDiagnostic:
      controls?.referenceMemory ?? controls?.referenceMemoryFailure,
    failures: evidence.checkResults.flatMap(({ checkId, failure }) =>
      failure === undefined ? [] : [{ checkId, ...failure }]
    ),
  };
};

export const diagnoseCheck = async (
  config: BackendCertificationConfig,
  profile: string,
  checkId: string
) => await certify(config, { profile, checks: [checkId] });

export const registerChecks = async (
  config: BackendCertificationConfig,
  runner: BackendCertificationTestRunner,
  profile: string
) => {
  await createBackendCertification(config).register(runner, { profile });
};
```

Read `certificate.complete` and `certificate.status` to confirm certification. Retain the evidence with its inventory, implementation identity, transport, process boundary where applicable, environment, manifest and digests, and `undetectedClaims` with reasons. The linked control run must match the host implementation, adapter-manifest digest, and verifier-authority digests. It runs controls inside the backend's own runtime and brackets the mutations with passing unmutated checks.

A passing check run can still have an `uncertified` result. For example, an undocumented rejection code can leave a required control unactivated and invalid, so the verifier withholds the certificate link. On control failure, the testkit runs the reference-memory controls for diagnosis. That diagnostic belongs to a different implementation, so it cannot grant certification to your backend.

For a check failure, save its artifact and use the check ID and profile to replay it with the same backend configuration. Inspect its classification, resolved inputs, observation, operands, frames, process exit, and fault and storage details when available. A filtered replay is diagnostic. Run the complete profile to obtain a certificate.
