import type { RuntimeBackend, RuntimeBackendTx } from "@tuvren/kernel-protocol";

import {
  decorateBackend,
  decorateTransactions,
  readErrorCode,
} from "./kernel-mutant-backend.js";
import type {
  KernelMutantActivate,
  KernelMutantDefinition,
} from "./kernel-mutant-types.js";

type Invariants = string | readonly string[];

type WriteOperation =
  | "branches.set"
  | "runs.set"
  | "stagedResults.set"
  | "threads.put"
  | "turnNodes.put"
  | "turns.set";

const matchesRejection = (error: unknown, invariants: Invariants): boolean =>
  (typeof invariants === "string" ? [invariants] : invariants).some(
    (invariant) => matchesInvariantRejection(error, invariant)
  );

const matchesInvariantRejection = (
  error: unknown,
  invariant: string
): boolean => {
  const code = readErrorCode(error);
  return (
    code === invariant ||
    code?.endsWith(`_backend_${invariant}`) === true ||
    (invariant === "run_initial_status_invalid" &&
      code?.endsWith("_backend_invalid_initial_run_status") === true) ||
    (invariant === "staged_result_run_not_running" &&
      code?.endsWith("_backend_run_has_terminal_staged_results") === true)
  );
};

const ignoreSelectedWriteRejection = (
  tx: RuntimeBackendTx,
  operation: WriteOperation,
  invariant: Invariants,
  activate: KernelMutantActivate
): RuntimeBackendTx => {
  const acknowledge =
    <RecordType>(write: (record: RecordType) => Promise<void>) =>
    async (record: RecordType): Promise<void> => {
      try {
        await write(record);
      } catch (error: unknown) {
        if (!matchesRejection(error, invariant)) {
          throw error;
        }
        activate();
      }
    };
  switch (operation) {
    case "branches.set": {
      return {
        ...tx,
        branches: {
          ...tx.branches,
          set: acknowledge(tx.branches.set.bind(tx.branches)),
        },
      };
    }
    case "runs.set": {
      return {
        ...tx,
        runs: {
          ...tx.runs,
          set: acknowledge(tx.runs.set.bind(tx.runs)),
        },
      };
    }
    case "stagedResults.set": {
      return {
        ...tx,
        stagedResults: {
          ...tx.stagedResults,
          set: acknowledge(tx.stagedResults.set.bind(tx.stagedResults)),
        },
      };
    }
    case "threads.put": {
      return {
        ...tx,
        threads: {
          ...tx.threads,
          put: acknowledge(tx.threads.put.bind(tx.threads)),
        },
      };
    }
    case "turnNodes.put": {
      return {
        ...tx,
        turnNodes: {
          ...tx.turnNodes,
          put: acknowledge(tx.turnNodes.put.bind(tx.turnNodes)),
        },
      };
    }
    case "turns.set": {
      return {
        ...tx,
        turns: {
          ...tx.turns,
          set: acknowledge(tx.turns.set.bind(tx.turns)),
        },
      };
    }
    default: {
      return tx;
    }
  }
};

const ignoreCommitRejection = (
  backend: RuntimeBackend,
  invariant: Invariants,
  activate: KernelMutantActivate
): RuntimeBackend =>
  decorateBackend(backend, {
    transact: async <T>(work: (tx: RuntimeBackendTx) => Promise<T>) => {
      let completed: { value: T } | undefined;
      try {
        return await backend.transact(async (tx) => {
          const value = await work(tx);
          completed = { value };
          return value;
        });
      } catch (error: unknown) {
        if (completed === undefined || !matchesRejection(error, invariant)) {
          throw error;
        }
        activate();
        return completed.value;
      }
    },
  });

const invariantMutant = (
  name: string,
  operation: WriteOperation | "transaction.commit",
  invariant: Invariants
): KernelMutantDefinition => ({
  kind: "implementation",
  mutantId: `kernel.backend-spi.${name}`,
  signal: `mutant.backend-spi.${name}.entered`,
  createSeams: () => ({
    backend: (backend, _context, activate) =>
      ignoreCommitRejection(
        operation === "transaction.commit"
          ? backend
          : decorateTransactions(backend, (tx) =>
              ignoreSelectedWriteRejection(tx, operation, invariant, activate)
            ),
        invariant,
        activate
      ),
  }),
});

export const BACKEND_SPI_INVARIANT_MUTANTS: readonly KernelMutantDefinition[] =
  [
    invariantMutant(
      "ignore-cross-thread-branch-head-rejection",
      "branches.set",
      "thread_lineage_mismatch"
    ),
    invariantMutant(
      "ignore-cross-thread-archive-source-rejection",
      "branches.set",
      "branch_archive_thread_mismatch"
    ),
    invariantMutant(
      "ignore-thread-root-schema-rejection",
      "transaction.commit",
      "thread_schema_mismatch"
    ),
    invariantMutant(
      "ignore-turn-node-identity-rejection",
      "turnNodes.put",
      "invalid_stored_turn_node_hash"
    ),
    invariantMutant(
      "ignore-turn-branch-thread-rejection",
      "turns.set",
      "turn_branch_thread_mismatch"
    ),
    invariantMutant(
      "ignore-run-turn-branch-rejection",
      "runs.set",
      "run_branch_mismatch"
    ),
    invariantMutant(
      "ignore-initial-run-status-rejection",
      "runs.set",
      "run_initial_status_invalid"
    ),
    invariantMutant(
      "ignore-run-schema-rejection",
      "runs.set",
      "run_schema_mismatch"
    ),
    invariantMutant(
      "ignore-run-start-head-rejection",
      "runs.set",
      "run_start_turn_node_mismatch"
    ),
    invariantMutant(
      "ignore-run-created-lineage-rejection",
      "transaction.commit",
      "run_created_turn_nodes_not_contiguous"
    ),
    invariantMutant("ignore-active-run-head-rejection", "transaction.commit", [
      "active_run_branch_head_mismatch",
      "active_run_turn_head_mismatch",
    ]),
    invariantMutant(
      "ignore-multiple-active-runs-rejection",
      "transaction.commit",
      "multiple_active_runs"
    ),
    invariantMutant(
      "ignore-stage-only-running-runs-rejection",
      "stagedResults.set",
      "staged_result_run_not_running"
    ),
    invariantMutant(
      "ignore-immutable-staged-result-rejection",
      "stagedResults.set",
      "immutable_record_conflict"
    ),
    invariantMutant(
      "ignore-turn-parent-required-rejection",
      "transaction.commit",
      "turn_parent_required"
    ),
    invariantMutant(
      "ignore-turn-parent-exists-rejection",
      "turns.set",
      "missing_turn_reference"
    ),
    invariantMutant(
      "ignore-turn-parent-predecessor-rejection",
      "transaction.commit",
      "turn_parent_start_turn_node_mismatch"
    ),
    invariantMutant(
      "ignore-branch-time-monotonic-rejection",
      "branches.set",
      "branch_updated_at_regressed"
    ),
    invariantMutant(
      "ignore-turn-time-monotonic-rejection",
      "turns.set",
      "turn_updated_at_regressed"
    ),
    invariantMutant(
      "ignore-run-time-monotonic-rejection",
      "runs.set",
      "run_updated_at_regressed"
    ),
    invariantMutant(
      "ignore-genesis-thread-root-rejection",
      "threads.put",
      "thread_root_not_genesis"
    ),
    invariantMutant(
      "ignore-consumed-result-object-exists-rejection",
      "turnNodes.put",
      "missing_object_reference"
    ),
    invariantMutant(
      "ignore-tree-manifest-path-agreement-rejection",
      "transaction.commit",
      "turn_tree_manifest_path_mismatch"
    ),
    invariantMutant(
      "ignore-archive-copies-head-rejection",
      "transaction.commit",
      "branch_archive_head_mismatch"
    ),
    invariantMutant(
      "ignore-archive-requires-rewind-rejection",
      "transaction.commit",
      "branch_archive_without_backward_move"
    ),
    invariantMutant(
      "ignore-rewind-requires-archive-rejection",
      "transaction.commit",
      "backward_branch_move_missing_archive"
    ),
    invariantMutant(
      "ignore-lateral-branch-move-rejection",
      "branches.set",
      "branch_head_lateral_move"
    ),
  ];
