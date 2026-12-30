/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { RuntimeBackend } from "@tuvren/kernel-protocol";

import type { AdapterCapabilities } from "../../../../../tools/conformance/harness/core/adapter-protocol.js";
import type {
  StepExecutionHostExit,
  StepExecutionSupervisor,
} from "../../../../../tools/conformance/harness/core/step-execution.js";
import type {
  KernelMutantKernel,
  SelectedKernelMutant,
} from "./kernel-mutant-types.js";

export type KernelSubstrateDurability = "process" | "durable";
export type KernelSubstrateStorageKind =
  | "host"
  | "none"
  | "postgres-database"
  | "sqlite-directory";

/** Opaque storage object handed back to the substrate that created it. */
export interface KernelSubstrateStorage {
  readonly storageRef: string;
}

export interface KernelSubstrateOpenOptions {
  readonly now?: () => number;
  readonly scope?: string;
}

export interface KernelSubstrateInstance {
  readonly backend: RuntimeBackend;
  readonly close?: () => Promise<void>;
}

export interface KernelProcessBinding {
  readonly adapterId: string;
  readonly implementationId: string;
  readonly capabilities: readonly string[];
  readonly profiles: readonly string[];
  readonly mutantId?: string;
}

export interface KernelProcessStart {
  readonly binding: KernelProcessBinding;
  readonly packetId: string;
  readonly planVersion: string;
  readonly validateHandshake: (capabilities: AdapterCapabilities) => void;
}

/** A supervisor for an independent binding runtime with optional forced termination. */
export interface KernelSubstrateProcessBoundary {
  readonly kind: string;
  readonly description: string;
  readonly transport: "stdio" | "host";
  readonly start: (
    options: KernelProcessStart
  ) => Promise<StepExecutionSupervisor>;
  readonly kill?: (
    supervisor: StepExecutionSupervisor
  ) => Promise<{ epoch: number; signal?: string | null }>;
  /** Subscribe to the independent runtime's native exit event before requesting termination. The observed disposition must come from the supervising host, not from the request or the adapter. Hard termination must discard the runtime's memory and connections. */
  readonly observeExit?: (
    supervisor: StepExecutionSupervisor
  ) => Promise<StepExecutionHostExit>;
}

/** Declares that a host supervisor can terminate the process hosting the binding. */
export interface KernelSupervisedProcessBoundary {
  readonly kind: "supervised";
}

export type KernelProcessBoundary =
  | KernelSubstrateProcessBoundary
  | KernelSupervisedProcessBoundary;

/**
 * Host-supplied storage substrate behind the transport-neutral kernel binding.
 * The binding never sees plans, fixtures, check identifiers, or expectations.
 */
export interface KernelBackendSubstrate {
  readonly implementationId: string;
  readonly durability: KernelSubstrateDurability;
  readonly storageKind: KernelSubstrateStorageKind;
  readonly capabilities: readonly string[];
  readonly concurrentAttachment?: boolean;
  readonly processBoundary?: KernelProcessBoundary;
  readonly provision: () => Promise<KernelSubstrateStorage>;
  readonly open: (
    storage: KernelSubstrateStorage,
    options: KernelSubstrateOpenOptions
  ) => Promise<KernelSubstrateInstance>;
  readonly close: (instance: KernelSubstrateInstance) => Promise<void>;
  readonly release: (storage: KernelSubstrateStorage) => Promise<void>;
  readonly readServerClockMs?: (
    storage: KernelSubstrateStorage
  ) => Promise<number>;
}

export type CreateKernelConformanceRuntime = (options: {
  backend: RuntimeBackend;
  now: () => number;
}) => KernelMutantKernel;

export interface KernelConformanceBindingConfig {
  readonly adapterId?: string;
  readonly substrate: KernelBackendSubstrate;
  readonly createKernel: CreateKernelConformanceRuntime;
  readonly capabilities?: readonly string[];
  readonly profiles?: readonly string[];
  readonly mutant?: SelectedKernelMutant;
  readonly processBoundary?: KernelProcessBoundary;
  readonly managedStorageProvisioning?: boolean;
  readonly protocolStorageKind?: "host";
  readonly processEpoch?: () => number;
}

export class KernelBindingConfigurationError extends Error {
  readonly code = "kernel_binding_configuration_invalid" as const;

  constructor(message: string) {
    super(message);
    this.name = "KernelBindingConfigurationError";
  }
}

type KernelProfileInputs = Pick<
  KernelConformanceBindingConfig,
  "capabilities" | "processBoundary" | "substrate"
>;

const BACKEND_SPI_CAPABILITY = "kernel.backend-spi";
const BACKEND_SPI_REOPEN = "kernel.backend-spi.persistent-reopen";
const DURABLE_PERSISTENCE = "kernel.persistence.durable";
const BACKEND_SPI_TRANSACTION_CLOCK = "kernel.backend-spi.transaction-clock";
const BACKEND_SPI_SCOPE_PURGE = "kernel.backend-spi.scope-removal";

const RECLAMATION = "kernel.reclamation";
const THREAD_ENUMERATION = "kernel-protocol.thread.enumeration";

const optionalSpiProfiles = [
  {
    capability: BACKEND_SPI_TRANSACTION_CLOCK,
    profileId: BACKEND_SPI_TRANSACTION_CLOCK,
  },
  { capability: BACKEND_SPI_SCOPE_PURGE, profileId: BACKEND_SPI_SCOPE_PURGE },
  { capability: RECLAMATION, profileId: "kernel.backend-spi.reclamation" },
  {
    capability: THREAD_ENUMERATION,
    profileId: "kernel.backend-spi.thread-enumeration",
  },
] as const;

export const validateBackendSpiMembers = async (
  backend: RuntimeBackend,
  declared: readonly string[]
): Promise<void> => {
  if (declared.includes(BACKEND_SPI_SCOPE_PURGE)) {
    for (const method of [
      "purgeScope",
      "getScopeState",
      "beginScopeClosure",
      "retireScope",
    ] as const) {
      if (typeof backend[method] !== "function") {
        throw new KernelBindingConfigurationError(
          `kernel.backend-spi.scope-removal requires RuntimeBackend.${method}`
        );
      }
    }
  }
  if (declared.includes(RECLAMATION) && typeof backend.reclaim !== "function") {
    throw new KernelBindingConfigurationError(
      "kernel.reclamation requires RuntimeBackend.reclaim"
    );
  }

  const checkClock = declared.includes(BACKEND_SPI_TRANSACTION_CLOCK);
  const checkThreadList = declared.includes(THREAD_ENUMERATION);
  if (checkClock || checkThreadList) {
    const { hasClock, hasThreadList } = await backend.transact(
      async (tx) =>
        await Promise.resolve({
          hasClock: typeof tx.now === "function",
          hasThreadList: typeof tx.threads.list === "function",
        })
    );
    if (checkClock && !hasClock) {
      throw new KernelBindingConfigurationError(
        "kernel.backend-spi.transaction-clock requires RuntimeBackendTx.now"
      );
    }
    if (checkThreadList && !hasThreadList) {
      throw new KernelBindingConfigurationError(
        "kernel-protocol.thread.enumeration requires ThreadRepository.list"
      );
    }
  }
};

export const resolveKernelBindingCapabilities = (
  config: KernelProfileInputs
): readonly string[] =>
  config.capabilities ?? [
    ...new Set([...config.substrate.capabilities, BACKEND_SPI_CAPABILITY]),
  ];

const supportsProcessCrash = (config: KernelProfileInputs): boolean => {
  const boundary = config.processBoundary ?? config.substrate.processBoundary;
  return (
    boundary !== undefined &&
    ("start" in boundary
      ? typeof boundary.kill === "function" &&
        (boundary.transport !== "host" ||
          typeof boundary.observeExit === "function")
      : true)
  );
};

const supportsSharedBackend = (config: KernelProfileInputs): boolean => {
  const boundary = config.processBoundary ?? config.substrate.processBoundary;
  return (
    config.substrate.readServerClockMs !== undefined &&
    config.substrate.concurrentAttachment === true &&
    boundary !== undefined &&
    (!("start" in boundary) ||
      boundary.transport !== "host" ||
      typeof boundary.observeExit === "function") &&
    resolveKernelBindingCapabilities(config).includes("clock.backend-server")
  );
};

const supportsBackendSpiReopen = (
  config: KernelProfileInputs,
  capabilities: readonly string[]
): boolean =>
  config.substrate.durability === "durable" &&
  capabilities.includes(BACKEND_SPI_CAPABILITY) &&
  capabilities.includes(DURABLE_PERSISTENCE);

export const deriveKernelSubstrateProfiles = (
  config: KernelProfileInputs
): readonly string[] => {
  const capabilities = resolveKernelBindingCapabilities(config);
  const backendSpi = capabilities.includes(BACKEND_SPI_CAPABILITY)
    ? [
        BACKEND_SPI_CAPABILITY,
        ...optionalSpiProfiles
          .filter(({ capability }) => capabilities.includes(capability))
          .map(({ profileId }) => profileId),
      ]
    : [];
  if (config.substrate.durability === "process") {
    return ["kernel.memory", ...backendSpi];
  }
  return [
    "kernel.persistent-reopen",
    ...(supportsBackendSpiReopen(config, capabilities)
      ? [BACKEND_SPI_REOPEN]
      : []),
    ...(supportsProcessCrash(config) ? ["kernel.process-crash"] : []),
    ...(supportsSharedBackend(config) ? ["kernel.shared-backend"] : []),
    "kernel.memory",
    ...backendSpi,
  ];
};

interface ProfileRequirement {
  readonly capabilities?: readonly string[];
  readonly durable?: true;
  readonly processBoundary?: true;
  readonly sharedBackend?: true;
}

const PROFILE_REQUIREMENTS: Readonly<Record<string, ProfileRequirement>> = {
  "kernel.memory": {},
  "kernel.persistent-reopen": { durable: true },
  [BACKEND_SPI_CAPABILITY]: { capabilities: [BACKEND_SPI_CAPABILITY] },
  [BACKEND_SPI_REOPEN]: {
    capabilities: [BACKEND_SPI_CAPABILITY, DURABLE_PERSISTENCE],
    durable: true,
  },
  "kernel.process-crash": { durable: true, processBoundary: true },
  "kernel.shared-backend": { durable: true, sharedBackend: true },
  ...Object.fromEntries(
    optionalSpiProfiles.map(({ capability, profileId }) => [
      profileId,
      { capabilities: [BACKEND_SPI_CAPABILITY, capability] },
    ])
  ),
};

const describeUnmetRequirement = (
  requirement: ProfileRequirement,
  config: KernelConformanceBindingConfig,
  capabilities: readonly string[]
): string | undefined => {
  if (
    requirement.durable === true &&
    config.substrate.durability !== "durable"
  ) {
    return "a durable substrate";
  }
  const missing = (requirement.capabilities ?? []).find(
    (capability) => !capabilities.includes(capability)
  );
  if (missing !== undefined) {
    return `the ${missing} capability`;
  }
  if (requirement.processBoundary === true && !supportsProcessCrash(config)) {
    return "a killable process boundary";
  }
  if (requirement.sharedBackend === true && !supportsSharedBackend(config)) {
    return "an independent process boundary, a server-clock reader, concurrent attachment, and the clock.backend-server capability";
  }
  return undefined;
};

export const validateKernelConformanceBindingConfig = (
  config: KernelConformanceBindingConfig
): void => {
  const capabilities = resolveKernelBindingCapabilities(config);
  const profiles = config.profiles ?? deriveKernelSubstrateProfiles(config);
  const hasSpi = capabilities.includes(BACKEND_SPI_CAPABILITY);
  for (const profile of profiles) {
    const requirement = Object.hasOwn(PROFILE_REQUIREMENTS, profile)
      ? PROFILE_REQUIREMENTS[profile]
      : undefined;
    if (requirement === undefined) {
      throw new KernelBindingConfigurationError(
        `${profile} is not a profile this binding can advertise`
      );
    }
    const unmet = describeUnmetRequirement(requirement, config, capabilities);
    if (unmet !== undefined) {
      throw new KernelBindingConfigurationError(`${profile} requires ${unmet}`);
    }
  }
  for (const { capability, profileId } of optionalSpiProfiles) {
    if (
      capabilities.includes(capability) &&
      (!config.substrate.capabilities.includes(capability) ||
        (profileId === capability && !hasSpi))
    ) {
      throw new KernelBindingConfigurationError(
        `${capability} requires a matching substrate declaration${profileId === capability ? " and kernel.backend-spi" : ""}`
      );
    }
  }
  const claimsServerClock =
    capabilities.includes("clock.backend-server") ||
    profiles.includes("kernel.shared-backend");

  if (claimsServerClock && config.substrate.readServerClockMs === undefined) {
    throw new KernelBindingConfigurationError(
      "clock.backend-server and kernel.shared-backend require a substrate server-clock reader"
    );
  }
};
