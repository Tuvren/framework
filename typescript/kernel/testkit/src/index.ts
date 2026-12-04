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

/**
 * Fixtures, fault controls, mutants, and conformance binding for kernel backends.
 *
 * {@link createFaultInjectingBackend} wraps a `RuntimeBackend` so its next
 * matching transaction fails at a chosen {@link FaultPoint} per a
 * {@link FaultPlan}, for exercising crash-recovery behavior.
 *
 * {@link selectKernelMutant} selects one test-only negative-control mutant
 * (ADR-0079) that wraps the reference backend, kernel, codec, or fault seam
 * and records its activation. Production packages must never import it.
 *
 * The `create*` and `delay` exports from `kernel-test-fixtures.js` build
 * canonical `Stored*` records and small deterministic helpers (hash
 * sequences, incrementing clocks) for package-local tests.
 */

export type { FaultPlan, FaultPoint } from "./lib/fault-injecting-backend.js";
export { createFaultInjectingBackend } from "./lib/fault-injecting-backend.js";
export { createDurableFaultControl } from "./lib/durable-fault-control.js";
export {
  listKernelMutants,
  selectKernelMutant,
} from "./lib/kernel-mutant-registry.js";
export type {
  FaultInjectingBackendFactory,
  KernelMutantActivation,
  KernelMutantBackendContext,
  KernelMutantCodec,
  KernelMutantKernel,
  KernelMutantKind,
  KernelMutantSeamName,
  KernelMutantSummary,
  SelectedKernelMutant,
} from "./lib/kernel-mutant-types.js";
export {
  createCanonicalKernelTestSchema,
  createCanonicalTurnTreePaths,
  createHashFromIndex,
  createHashSequence,
  createIncrementingClock,
  createStoredObjectRecord,
  createStoredOrderedPathChunkRecord,
  createStoredSchemaRecord,
  createStoredTurnNodeRecord,
  createStoredTurnTreeRecord,
  delay,
} from "./lib/kernel-test-fixtures.js";

export {
  createKernelTestClock,
  createKernelFaultControl,
} from "./lib/kernel-test-controls.js";

export { createKernelBarrierControl } from "./lib/kernel-barrier-control.js";
export type {
  CreateKernelConformanceRuntime,
  KernelBackendSubstrate,
  KernelConformanceBindingConfig,
  KernelSubstrateInstance,
  KernelSubstrateOpenOptions,
  KernelProcessBoundary,
  KernelSubstrateProcessBoundary,
  KernelSupervisedProcessBoundary,
  KernelSubstrateStorage,
  KernelSubstrateStorageKind,
  KernelSubstrateDurability,
} from "./lib/kernel-binding-substrate.js";
export {
  deriveKernelSubstrateProfiles,
  KernelBindingConfigurationError,
  validateKernelConformanceBindingConfig,
} from "./lib/kernel-binding-substrate.js";
export { KernelBindingProtocolError } from "./lib/kernel-conformance-binding-types.js";
export { createKernelConformanceBinding } from "./lib/kernel-conformance-binding-host.js";
export { createKernelSyscallBindings } from "./lib/kernel-conformance-binding.js";

export {
  certify,
  createBackendCertification,
} from "./lib/backend-certification.js";
export type {
  BackendCertification,
  BackendCertificationConfig,
  BackendCertificationEvidence,
  BackendCertificationEnvironment,
  BackendCertificationOptions,
  BackendCertificationTestRunner,
} from "./lib/backend-certification.js";
export type {
  BackendCertificationCheck,
  BackendCertificationFaultPoint,
  BackendCertificationInventory,
  BackendCheckApplicability,
} from "./lib/backend-certification-inventory.js";
export type {
  KernelProcessBinding,
  KernelProcessStart,
} from "./lib/kernel-binding-substrate.js";
export type {
  StepExecutionHostExit,
  StepExecutionEpoch,
  StepExecutionSupervisor,
} from "../../../../tools/conformance/harness/core/step-execution.js";
