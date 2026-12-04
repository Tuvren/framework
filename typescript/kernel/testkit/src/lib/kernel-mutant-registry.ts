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

import {
  markSpreadable,
  withSpreadableTransactions,
} from "./kernel-mutant-backend.js";
import { EXPIRED_LEASE_KERNEL_MUTANT } from "./kernel-mutant-expired-lease.js";
import { SHARED_WRITER_KERNEL_MUTANT } from "./kernel-mutant-shared-writer.js";
import type {
  KernelMutantDefinition,
  KernelMutantSeamName,
  KernelMutantSummary,
  SelectedKernelMutant,
} from "./kernel-mutant-types.js";
import { BACKEND_SPI_INVARIANT_MUTANTS } from "./kernel-mutants-backend-spi-invariants.js";
import { BACKEND_SPI_KERNEL_MUTANTS } from "./kernel-mutants-backend-spi.js";
import { CLOCK_KERNEL_MUTANTS } from "./kernel-mutants-clock.js";
import { CODEC_KERNEL_MUTANTS } from "./kernel-mutants-codec.js";
import { DURABLE_KERNEL_MUTANTS } from "./kernel-mutants-durable.js";
import { EDGE_KERNEL_MUTANTS } from "./kernel-mutants-edge.js";
import { LIVENESS_KERNEL_MUTANTS } from "./kernel-mutants-liveness.js";
import { LOGICAL_KERNEL_MUTANTS } from "./kernel-mutants-logical.js";
import { PROTOCOL_KERNEL_MUTANTS } from "./kernel-mutants-protocol.js";
import { REOPEN_KERNEL_MUTANTS } from "./kernel-mutants-reopen.js";
import { ROUND_TRIP_KERNEL_MUTANTS } from "./kernel-mutants-round-trip.js";
import { STORAGE_KERNEL_MUTANTS } from "./kernel-mutants-storage.js";

const KERNEL_MUTANTS: readonly KernelMutantDefinition[] = [
  ...BACKEND_SPI_KERNEL_MUTANTS,
  ...BACKEND_SPI_INVARIANT_MUTANTS,
  ...CLOCK_KERNEL_MUTANTS,
  ...CODEC_KERNEL_MUTANTS,
  ...PROTOCOL_KERNEL_MUTANTS,
  ...STORAGE_KERNEL_MUTANTS,
  ...DURABLE_KERNEL_MUTANTS,
  ...EDGE_KERNEL_MUTANTS,
  ...LIVENESS_KERNEL_MUTANTS,
  ...LOGICAL_KERNEL_MUTANTS,
  ...REOPEN_KERNEL_MUTANTS,
  ...ROUND_TRIP_KERNEL_MUTANTS,
  SHARED_WRITER_KERNEL_MUTANT,
  EXPIRED_LEASE_KERNEL_MUTANT,
].toSorted((left, right) => left.mutantId.localeCompare(right.mutantId));

const SEAM_NAMES: readonly KernelMutantSeamName[] = [
  "backend",
  "codec",
  "faultInjection",
  "kernel",
  "operationBackend",
];

const viaSpreadableTransactions = (
  backend: RuntimeBackend,
  wrap: (safe: RuntimeBackend) => RuntimeBackend | undefined
): RuntimeBackend => {
  const safe = withSpreadableTransactions(backend);
  const wrapped = wrap(safe);
  return wrapped === undefined || wrapped === safe
    ? backend
    : markSpreadable(wrapped);
};

const summarize = ({
  kind,
  mutantId,
  signal,
}: KernelMutantDefinition): KernelMutantSummary => ({ kind, mutantId, signal });

/** The registered test-only kernel mutants (ADR-0079), ordered by id. */
export const listKernelMutants = (): readonly KernelMutantSummary[] =>
  KERNEL_MUTANTS.map(summarize);

/**
 * Selects one mutant with a fresh activation counter. Only the selected
 * mutant's seams alter what they wrap; every other seam is the identity.
 *
 * @throws {Error} when `mutantId` is not registered.
 */
export const selectKernelMutant = (mutantId: string): SelectedKernelMutant => {
  const definition = KERNEL_MUTANTS.find(
    (candidate) => candidate.mutantId === mutantId
  );
  if (definition === undefined) {
    throw new Error(`unknown kernel mutant ${mutantId}`);
  }

  const summary = summarize(definition);
  const seams = definition.createSeams();
  let activationCount = 0;
  let guardBypassCount = 0;
  const activate = (diagnostic?: "guard-bypass"): void => {
    if (diagnostic === "guard-bypass") {
      guardBypassCount += 1;
      return;
    }
    activationCount += 1;
  };

  return Object.freeze({
    ...summary,
    readActivation: () => ({
      ...summary,
      activated: activationCount > 0,
      activationCount,
    }),
    readDiagnostics: () => ({ guardBypassCount }),
    seams: SEAM_NAMES.filter((name) => seams[name] !== undefined),
    wrapBackend: (backend, context = {}) =>
      viaSpreadableTransactions(backend, (safe) =>
        seams.backend?.(safe, context, activate)
      ),
    wrapCodec: (codec) => seams.codec?.(codec, activate) ?? codec,
    wrapFaultInjection: (factory) =>
      seams.faultInjection?.(factory, activate) ?? factory,
    wrapKernel: (kernel, backend) =>
      seams.kernel?.(kernel, backend, activate) ?? kernel,
    wrapOperationBackend: (backend, context) =>
      viaSpreadableTransactions(backend, (safe) =>
        seams.operationBackend?.(safe, context, activate)
      ),
  } satisfies SelectedKernelMutant);
};
