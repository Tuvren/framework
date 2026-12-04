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
  createKernelConformanceBinding,
  selectKernelMutant,
} from "@tuvren/backend-testkit";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { serveStdioAdapter } from "../../../../tools/conformance/adapter-protocol/stdio-host.js";
import type { StdioConformanceAdapter } from "../../../../tools/conformance/adapter-protocol/stdio-host.js";
import type { KernelAdapterConfig } from "./host-scenario-support.js";
import { createFirstPartyKernelSubstrate } from "./host-substrates.js";

const MUTANT_ENV = "TUVREN_KERNEL_MUTANT";

const readAdapterConfig = (args: readonly string[]): KernelAdapterConfig => {
  const capabilities: string[] = [];
  let adapterId = "typescript-kernel-memory";
  let backend: KernelAdapterConfig["backend"] = "memory";
  let mutantId: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--adapter-id") {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error("--adapter-id requires a value");
      }
      adapterId = value;
      index += 1;
      continue;
    }

    if (arg === "--backend") {
      const value = args[index + 1];
      if (value !== "memory" && value !== "postgres" && value !== "sqlite") {
        throw new Error("--backend must be memory, postgres, or sqlite");
      }
      backend = value;
      index += 1;
      continue;
    }

    if (arg === "--mutant") {
      mutantId = args[index + 1];
      if (mutantId === undefined) {
        throw new Error("--mutant requires a value");
      }
      index += 1;
      continue;
    }

    if (arg === "--mutant-from-env") {
      mutantId = process.env[MUTANT_ENV];
      if (mutantId === undefined || mutantId.length === 0) {
        throw new Error(`--mutant-from-env requires ${MUTANT_ENV}`);
      }
      continue;
    }

    if (arg === "--capability") {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error("--capability requires a value");
      }
      capabilities.push(value);
      index += 1;
    }
  }

  return Object.freeze({
    adapterId,
    backend,
    capabilities: Object.freeze(capabilities),
    ...(mutantId === undefined ? {} : { mutant: selectKernelMutant(mutantId) }),
  });
};

const ADAPTER_CONFIG = readAdapterConfig(process.argv.slice(2));
const binding = createKernelConformanceBinding({
  adapterId: ADAPTER_CONFIG.adapterId,
  ...(ADAPTER_CONFIG.capabilities.length === 0
    ? {}
    : { capabilities: ADAPTER_CONFIG.capabilities }),
  createKernel: createRuntimeKernel,
  mutant: ADAPTER_CONFIG.mutant,
  processBoundary: { kind: "supervised" },
  processEpoch: () => Number(process.env.TUVREN_CONFORMANCE_PROCESS_EPOCH),
  substrate: createFirstPartyKernelSubstrate(ADAPTER_CONFIG.backend),
});

await serveStdioAdapter(binding satisfies StdioConformanceAdapter);
