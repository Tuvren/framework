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

import type {
  KernelMutantKernel,
  SelectedKernelMutant,
} from "./kernel-mutant-types.js";

export type KernelSubstrateDurability = "process" | "durable";
export type KernelSubstrateStorageKind =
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

/** Portable description of a host process boundary owned by the substrate. */
export interface KernelSubstrateProcessBoundary {
  readonly start: (binding: unknown) => Promise<unknown>;
  readonly kill: (
    process: unknown,
    signal?: string
  ) => Promise<{ epoch: number; signal: string | null }>;
}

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
  readonly processBoundary?: KernelSubstrateProcessBoundary;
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
  readonly processEpoch?: () => number;
}

export class KernelBindingConfigurationError extends Error {
  readonly code = "kernel_binding_configuration_invalid" as const;

  constructor(message: string) {
    super(message);
    this.name = "KernelBindingConfigurationError";
  }
}

export const deriveKernelSubstrateProfiles = (
  substrate: Pick<KernelBackendSubstrate, "durability" | "readServerClockMs">
): readonly string[] => {
  if (substrate.durability === "process") {
    return ["kernel.memory"];
  }
  return [
    "kernel.persistent-reopen",
    "kernel.process-crash",
    ...(substrate.readServerClockMs === undefined
      ? []
      : (["kernel.shared-backend"] as const)),
    "kernel.memory",
  ];
};

export const validateKernelConformanceBindingConfig = (
  config: KernelConformanceBindingConfig
): void => {
  const capabilities = config.capabilities ?? config.substrate.capabilities;
  const profiles =
    config.profiles ?? deriveKernelSubstrateProfiles(config.substrate);
  const claimsServerClock =
    capabilities.includes("clock.backend-server") ||
    profiles.includes("kernel.shared-backend");

  if (claimsServerClock && config.substrate.readServerClockMs === undefined) {
    throw new KernelBindingConfigurationError(
      "clock.backend-server and kernel.shared-backend require a substrate server-clock reader"
    );
  }
};
