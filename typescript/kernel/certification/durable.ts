import process from "node:process";

import type { BackendCertificationConfig } from "@tuvren/backend-testkit";
import { deriveKernelSubstrateProfiles } from "@tuvren/backend-testkit";
import {
  createNodeProcessBoundary,
  serveNodeBackendCertification,
} from "@tuvren/backend-testkit/node";
import type { RuntimeBackend } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { validateAdapterIdentity } from "./adapter-identity.ts";
import { runCertification } from "./runner.ts";

export const durableCapabilities = [
  "kernel-protocol.thread.enumeration",
  "kernel.backend-spi.scope-removal",
  "kernel.backend-spi.transaction-clock",
  "kernel.barrier",
  "kernel.codec",
  "kernel.edge-validation",
  "kernel.fault-injection",
  "kernel.logical",
  "kernel.persistence.durable",
  "kernel.protocol",
  "kernel.reclamation",
  "kernel.restart-recovery",
  "kernel.run-liveness",
  "kernel.scope-isolation",
  "kernel.syscall",
] as const;

/** Freeze the host-facing port while the live backend retains its connection state. */
export const freezeBackendPort = (backend: RuntimeBackend): RuntimeBackend => {
  const reclaim = backend.reclaim?.bind(backend);
  const getScopeState = backend.getScopeState?.bind(backend);
  const beginScopeClosure = backend.beginScopeClosure?.bind(backend);
  const retireScope = backend.retireScope?.bind(backend);
  const purgeScope = backend.purgeScope?.bind(backend);
  return Object.freeze({
    capabilities: backend.capabilities.bind(backend),
    health: backend.health.bind(backend),
    transact: backend.transact.bind(backend),
    ...(reclaim === undefined ? {} : { reclaim }),
    ...(getScopeState === undefined ? {} : { getScopeState }),
    ...(beginScopeClosure === undefined ? {} : { beginScopeClosure }),
    ...(retireScope === undefined ? {} : { retireScope }),
    ...(purgeScope === undefined ? {} : { purgeScope }),
  });
};

export const certifyDurable = async (
  substrate: BackendCertificationConfig["substrate"],
  entrypoint: URL
): Promise<void> => {
  const config: BackendCertificationConfig = {
    createKernel: createRuntimeKernel,
    substrate: {
      ...substrate,
      processBoundary: createNodeProcessBoundary({
        entrypoint,
        args: ["--certification-child"],
      }),
    },
    environment: {
      backendVersion: "workspace",
      fingerprint: substrate.implementationId,
      toolchainVersion: process.version,
    },
  };
  const requested = process.argv.slice(2);
  if (requested[0] === "--certification-child") {
    await serveNodeBackendCertification(config);
    return;
  }
  const validated = await validateAdapterIdentity(config, requested);
  if (validated.checkOnly) {
    return;
  }
  const profiles =
    validated.profiles.length === 0
      ? deriveKernelSubstrateProfiles(config)
      : validated.profiles;
  // Reopen and cross-process profiles exercise the independent child. The other
  // profiles use the same Node runtime and durable storage through the core entry.
  const supervised = new Set([
    "kernel.persistent-reopen",
    "kernel.process-crash",
    "kernel.shared-backend",
  ]);
  await runCertification(
    config,
    profiles.filter((profile) => supervised.has(profile))
  );
  await runCertification(
    { ...config, substrate },
    profiles.filter((profile) => !supervised.has(profile))
  );
};
