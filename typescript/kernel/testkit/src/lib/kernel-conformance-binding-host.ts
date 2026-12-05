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

import {
  deriveKernelSubstrateProfiles,
  resolveKernelBindingCapabilities,
  validateKernelConformanceBindingConfig,
} from "./kernel-binding-substrate.js";
import type { KernelConformanceBindingConfig } from "./kernel-binding-substrate.js";
import type {
  KernelBindingAdapterCapabilities,
  KernelBindingAdapterErrorEnvelope,
  KernelBindingOperationOutcome,
} from "./kernel-conformance-binding-types.js";
import { createKernelSyscallBindings } from "./kernel-conformance-binding.js";

export const MUTANT_ACTIVATION_OPERATION = "kernel.mutant.activation";

const createErrorEnvelope = (
  error: unknown,
  code = "adapter_operation_failed"
): KernelBindingAdapterErrorEnvelope => ({
  code,
  message: error instanceof Error ? error.message : String(error),
});

/** Creates the transport-neutral adapter-method binding over one substrate. */
export const createKernelConformanceBinding = (
  config: KernelConformanceBindingConfig
) => {
  validateKernelConformanceBindingConfig(config);
  const capabilities = resolveKernelBindingCapabilities(config);
  const adapterId = config.adapterId ?? config.substrate.implementationId;
  let notificationSink:
    | ((
        method: "faultReached",
        params: { token: string; processEpoch: number; phase: string }
      ) => Promise<void>)
    | undefined;
  const syscalls = createKernelSyscallBindings(config, async (receipt) => {
    const epoch = config.processEpoch?.() ?? 1;
    if (
      !Number.isSafeInteger(epoch) ||
      epoch < 1 ||
      notificationSink === undefined
    ) {
      throw new Error(
        "supervisor process epoch and notification transport are required for blocking faults"
      );
    }
    await notificationSink("faultReached", { ...receipt, processEpoch: epoch });
  });

  return {
    armFault: async (params: Record<string, unknown>) =>
      await syscalls.protocolControl("armFault", params),
    awaitOperation: syscalls.awaitOperation,
    cancelOperation: syscalls.cancelOperation,
    createInstance: syscalls.createInstance,
    destroyInstance: syscalls.destroyInstance,
    dispatch: async (
      operation: string,
      input: unknown,
      _controls: unknown,
      instance?: unknown
    ): Promise<KernelBindingOperationOutcome> => {
      if (syscalls.has(operation)) {
        return await syscalls.dispatch(operation, input, instance);
      }
      if (
        operation === MUTANT_ACTIVATION_OPERATION &&
        config.mutant !== undefined
      ) {
        try {
          return {
            kind: "result",
            value: {
              result: { activation: config.mutant.readActivation() },
            },
          };
        } catch (error: unknown) {
          return {
            error: createErrorEnvelope(error),
            kind: "error",
          };
        }
      }
      return {
        error: {
          code: "adapter_operation_not_implemented",
          message: `${adapterId} does not implement ${operation}`,
        },
        kind: "error",
      };
    },
    initialize: (
      packetId: string,
      planVersion: string
    ): KernelBindingAdapterCapabilities => ({
      adapterId,
      capabilities,
      packetId,
      planVersion,
      profiles:
        config.mutant === undefined
          ? [...(config.profiles ?? deriveKernelSubstrateProfiles(config))]
          : [],
      protocolVersion: "0.2.0",
      storageKinds: [
        config.protocolStorageKind ?? config.substrate.storageKind,
      ],
    }),
    isLosslessRequest: (method: string, params: unknown) =>
      method === "awaitOperation" ||
      (typeof params === "object" &&
        params !== null &&
        "operation" in params &&
        typeof params.operation === "string" &&
        syscalls.has(params.operation)),
    openInstance: syscalls.openInstance,
    setClock: async (params: Record<string, unknown>) =>
      await syscalls.protocolControl("setClock", params),
    setNotificationSink: (
      sink: (
        method: "faultReached",
        params: { token: string; processEpoch: number; phase: string }
      ) => Promise<void>
    ) => {
      notificationSink = sink;
    },
    shutdown: syscalls.shutdown,
    startOperation: syscalls.startOperation,
  };
};
