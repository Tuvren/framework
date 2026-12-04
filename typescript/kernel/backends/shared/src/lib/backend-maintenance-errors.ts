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

import { TuvrenPersistenceError } from "@tuvren/core";

// Only invariant codes changed by the backend SPI migration belong here.
// Maintenance is outside the catalogue's write and commit operations.
const migratedInvariantCodes = new Set([
  "active_run_branch_head_mismatch",
  "active_run_turn_head_mismatch",
  "backward_branch_move_missing_archive",
  "branch_archive_head_mismatch",
  "branch_archive_thread_mismatch",
  "branch_archive_without_backward_move",
  "branch_head_lateral_move",
  "immutable_record_conflict",
  "missing_object_reference",
  "missing_turn_reference",
  "multiple_active_runs",
  "run_branch_mismatch",
  "run_created_turn_nodes_not_contiguous",
  "run_schema_mismatch",
  "staged_result_run_not_running",
  "thread_lineage_mismatch",
  "thread_root_not_genesis",
  "thread_schema_mismatch",
  "turn_branch_thread_mismatch",
  "turn_parent_required",
  "turn_parent_start_turn_node_mismatch",
  "turn_tree_manifest_path_mismatch",
]);

/** Restore the pre-SPI code for an invariant raised during maintenance. */
export const restoreBackendMaintenanceError = (
  error: unknown,
  errorPrefix: string
): unknown => {
  if (
    !(error instanceof TuvrenPersistenceError) ||
    !migratedInvariantCodes.has(error.code)
  ) {
    return error;
  }

  // These two distinct invariants share a canonical SPI code, but had
  // different maintenance diagnostics before the SPI migration.
  const suffix =
    error.code === "staged_result_run_not_running" &&
    error.message ===
      "stored terminal or paused runs must not retain staged results"
      ? "run_has_terminal_staged_results"
      : error.code;
  const restored = new TuvrenPersistenceError(error.message, {
    cause: error.cause,
    code: `${errorPrefix}_backend_${suffix}`,
    details: error.details,
  });
  restored.stack = error.stack;
  return restored;
};
