import path from "node:path";
import { fileURLToPath } from "node:url";

import { serveStdioAdapter } from "../../../../tools/conformance/adapter-protocol/stdio-host.js";
import { validatePrecompiledAdapterDefinition } from "../../../../tools/conformance/harness/precompiled-adapter-protocol.js";
import { ProcessSupervisor } from "../../../../tools/conformance/harness/process-supervisor.js";
import type { BackendCertificationConfig } from "./lib/backend-certification.js";
import type {
  KernelProcessBinding,
  KernelSubstrateProcessBoundary,
} from "./lib/kernel-binding-substrate.js";
import { resolveKernelBindingCapabilities } from "./lib/kernel-binding-substrate.js";
import { createKernelConformanceBinding } from "./lib/kernel-conformance-binding-host.js";
import { selectKernelMutant } from "./lib/kernel-mutant-registry.js";

const BINDING_ENV = "TUVREN_BACKEND_CERTIFICATION_BINDING";
const EPOCH_ENV = "TUVREN_CONFORMANCE_PROCESS_EPOCH";

export interface NodeProcessBoundaryOptions {
  /** Host-owned ESM entry that calls serveNodeBackendCertification. */
  readonly entrypoint: URL;
  /** Absolute Node executable path. Defaults to the current process executable. */
  readonly executable?: string;
  readonly cwd?: string;
  readonly args?: readonly string[];
}

/** Start and supervise an independent operating-system process over stdio. */
export const createNodeProcessBoundary = ({
  entrypoint,
  executable = process.execPath,
  cwd = process.cwd(),
  args = [],
}: NodeProcessBoundaryOptions): KernelSubstrateProcessBoundary => {
  const entryPath = fileURLToPath(entrypoint);
  if (!path.isAbsolute(executable)) {
    throw new Error(
      "the backend certification executable must be an absolute path"
    );
  }
  return {
    kind: "node-child-process",
    description:
      "Operating-system child process supervised over JSON-RPC stdio",
    transport: "stdio",
    start: async ({ binding, packetId, planVersion, validateHandshake }) =>
      await ProcessSupervisor.start({
        executable,
        args: [entryPath, ...args],
        cwd,
        env: { [BINDING_ENV]: JSON.stringify(binding) },
        packetId,
        planVersion,
        validateDefinition: validatePrecompiledAdapterDefinition,
        validateHandshake,
        deferHandshake: true,
      }),
    kill: async (supervisor) => {
      await supervisor.kill();
      return {
        epoch: supervisor.current.epoch,
        signal: supervisor.current.signal,
      };
    },
  };
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((entry: unknown) => typeof entry === "string");

const readBinding = (): KernelProcessBinding => {
  const json = process.env[BINDING_ENV];
  const value: unknown = json === undefined ? undefined : JSON.parse(json);
  if (
    typeof value !== "object" ||
    value === null ||
    !("adapterId" in value) ||
    typeof value.adapterId !== "string" ||
    !("implementationId" in value) ||
    typeof value.implementationId !== "string" ||
    !("capabilities" in value) ||
    !isStringArray(value.capabilities) ||
    !("profiles" in value) ||
    !isStringArray(value.profiles)
  ) {
    throw new Error(
      "missing or invalid supervised backend certification binding"
    );
  }
  const mutantId = "mutantId" in value ? value.mutantId : undefined;
  if (mutantId !== undefined && typeof mutantId !== "string") {
    throw new Error("invalid supervised backend certification control");
  }
  return {
    adapterId: value.adapterId,
    implementationId: value.implementationId,
    capabilities: value.capabilities,
    profiles: value.profiles,
    ...(mutantId === undefined ? {} : { mutantId }),
  };
};

/** Serve the host's backend inside the child process started by the Node driver. */
export const serveNodeBackendCertification = async (
  config: BackendCertificationConfig
): Promise<void> => {
  const binding = readBinding();
  const actualCapabilities = [
    ...resolveKernelBindingCapabilities(config),
  ].toSorted();
  if (
    binding.implementationId !== config.substrate.implementationId ||
    binding.capabilities.length !== actualCapabilities.length ||
    binding.capabilities.some(
      (capability, index) => capability !== actualCapabilities[index]
    )
  ) {
    throw new Error(
      "supervised backend identity or capabilities differ from the parent substrate"
    );
  }
  const epoch = Number(process.env[EPOCH_ENV]);
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error("missing supervised backend certification process epoch");
  }
  await serveStdioAdapter(
    createKernelConformanceBinding({
      ...config,
      adapterId: binding.adapterId,
      capabilities: binding.capabilities,
      profiles: binding.profiles,
      protocolStorageKind: "host",
      processBoundary: { kind: "supervised" },
      processEpoch: () => epoch,
      ...(binding.mutantId === undefined
        ? {}
        : { mutant: selectKernelMutant(binding.mutantId) }),
    })
  );
};
