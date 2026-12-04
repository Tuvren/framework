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

import { createKernelSyscallBindings } from "@tuvren/backend-testkit";

import type { KernelAdapterConfig } from "./host-scenario-support.js";
import { createFirstPartyKernelSubstrate } from "./host-substrates.js";
import * as hostSupport from "./host-support.js";

/** Compatibility facade over the transport-neutral testkit syscall binding. */
export const createSyscallBindings = (
  config: KernelAdapterConfig,
  reached: (receipt: {
    token: string;
    phase: string;
  }) => Promise<void> = async () => {
    await Promise.reject(
      new Error("fault notification transport is unavailable")
    );
  }
): ReturnType<typeof createKernelSyscallBindings> =>
  createKernelSyscallBindings(
    {
      adapterId: config.adapterId,
      capabilities: config.capabilities,
      createKernel: (options) =>
        hostSupport.createConformanceRuntimeKernel({}, options),
      mutant: config.mutant,
      substrate: createFirstPartyKernelSubstrate(config.backend),
    },
    reached
  );
