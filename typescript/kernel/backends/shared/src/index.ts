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

/* oxlint-disable jsdoc/check-tag-names -- Preserve the standard TypeScript package documentation tag on the public entrypoint. */
/**
 * Shared persistence-invariant logic for the Tuvren kernel backends.
 *
 * This package extracts the invariant surfaces that the memory, SQLite, and
 * PostgreSQL backends previously each hardcoded: record clone/equality/compare
 * helpers and immutability assertions ({@link createBackendInvariantRecordUtils}),
 * run-transition legality checks ({@link createBackendInvariantRunLogic}), the
 * reachability-based reclamation sweep ({@link reclaimBackendState}), and the
 * structural durable-state shape they all operate on ({@link BackendState}).
 *
 * The only backend-specific behavior threaded through these factories is the
 * error-code prefix (`memory` / `sqlite` / `postgres`) and backend-owned CBOR
 * lineage decoders, which are injected rather than imported so this package
 * never depends on a single backend's modules.
 *
 * @packageDocumentation
 */
/* oxlint-enable jsdoc/check-tag-names */

// Individual sub-factories/functions are exposed directly (rather than
// composed into a single umbrella factory) so a backend shim that only needs
// one invariant surface (e.g. reclamation alone) is not forced to also supply
// config fields it does not use, and so a shim never needs a reverse
// dependency on another backend-local module it does not otherwise need.
export type {
  BackendInvariantIntegrityAssertions,
  BackendInvariantIntegrityAssertionsConfig,
} from "./lib/backend-invariant-integrity-assertions.js";
export {
  assertTurnOrdinals,
  createTurnParentValidator,
  createBackendInvariantIntegrityAssertions,
  listTurnsByThread,
  ORDERED_PATH_CHUNK_SIZE,
} from "./lib/backend-invariant-integrity-assertions.js";
export type {
  PersistencePhase,
  PhaseObserver,
  PhaseSample,
  RecordingPhaseObserver,
} from "./lib/backend-invariant-phase-observer.js";
export {
  createRecordingPhaseObserver,
  NOOP_PHASE_OBSERVER,
} from "./lib/backend-invariant-phase-observer.js";
export type { BackendInvariantReclamationDeps } from "./lib/backend-invariant-reclamation.js";
export { reclaimBackendState } from "./lib/backend-invariant-reclamation.js";
export type {
  BackendInvariantReclamationValidation,
  BackendInvariantReclamationValidationConfig,
} from "./lib/backend-invariant-reclamation-validation.js";
export { createBackendInvariantReclamationValidation } from "./lib/backend-invariant-reclamation-validation.js";
export type {
  BackendInvariantRecordUtils,
  BackendInvariantRecordUtilsConfig,
} from "./lib/backend-invariant-record-utils.js";
export {
  createBackendInvariantRecordUtils,
  isExpiredLeaselessRunningRun,
  LEASELESS_RUN_EXPIRY_MS,
} from "./lib/backend-invariant-record-utils.js";
export type {
  BackendInvariantRunLogic,
  BackendInvariantRunLogicConfig,
} from "./lib/backend-invariant-run-logic.js";
export { createBackendInvariantRunLogic } from "./lib/backend-invariant-run-logic.js";
export type {
  BackendInvariantRunSpan,
  BackendInvariantRunSpanConfig,
  TurnNodeRelationship,
} from "./lib/backend-invariant-run-span.js";
export { createBackendInvariantRunSpan } from "./lib/backend-invariant-run-span.js";
export type { BackendState } from "./lib/backend-invariant-state.js";
export type {
  BackendTransactionAsyncContext,
  BackendTransactionGuard,
} from "./lib/backend-transaction-guard.js";
export { createBackendTransactionGuard } from "./lib/backend-transaction-guard.js";
export type {
  BackendInvariantStateValidation,
  BackendInvariantStateValidationConfig,
  ValidationHelpers,
} from "./lib/backend-invariant-state-validation.js";
export { createBackendInvariantStateValidation } from "./lib/backend-invariant-state-validation.js";
export type {
  BackendInvariantTurnNodeLineage,
  BackendInvariantTurnNodeLineageConfig,
  TurnNodeLineageIndex,
  TurnNodeLineagePosition,
} from "./lib/backend-invariant-turn-node-lineage.js";
export {
  createBackendInvariantTurnNodeLineage,
  createTurnNodeLineageIndex,
  resolveTurnNodeLineagePosition,
} from "./lib/backend-invariant-turn-node-lineage.js";

export { restoreBackendMaintenanceError } from "./lib/backend-maintenance-errors.js";
export type { ScopeOperation } from "./lib/backend-scope-lifecycle.js";
export {
  nextScopeState,
  readScopeState,
  runScopedTransaction,
} from "./lib/backend-scope-lifecycle.js";
