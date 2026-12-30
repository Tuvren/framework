// Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// This file implements the M3 restart-recovery capability's reconciliation
// step (docs/KrakenKernelSpecification.md §5 recovery protocol) and the
// single-writer checkpoint-commit primitive concurrent checkpoint attempts
// use to detect a lateral conflict.
package kernel

// ReconcileRun repairs runID's in-memory run record forward when a
// checkpoint's durable writes (PutTurnNode, UpdateBranchHead) already
// succeeded but the caller that attempted the checkpoint never got to
// persist the run record's own advance — the observable aftermath of a
// FaultPointMidCommit or FaultPointAfterCommitBeforeAck fault (see
// fault_injecting_backend.go and Kernel.CompleteStep's error-handling
// comment). It reconciles from the run's own durably-recorded
// PendingCheckpointHash (Kernel.checkpointRun, kernel_runtime.go) — the
// exact node hash that checkpoint attempt was committing — rather than
// rediscovering a pending node by structure, since structural discovery
// (for example listing every child of the run's previously-active turn
// node) cannot distinguish this run's own pending commit from an unrelated
// sibling node a different run or branch wrote against the same base head.
// When a pending checkpoint is found, it appends the pending node hash to
// CreatedTurnNodes and finishes the transition per the marker's
// PendingCheckpointKind (Kernel.checkpointRun, kernel_runtime.go /
// runtime.go): PendingCheckpointKindStep advances CurrentStepIndex by one
// (capped at len(StepSequence), the historical behavior);
// PendingCheckpointKindComplete finishes the run to "completed" with
// CurrentStepIndex set to len(StepSequence) and the lease cleared;
// PendingCheckpointKindPreempt finishes the run to "failed" with
// preemptionReason "stale_running_recovery" and the lease cleared, without
// bumping CurrentStepIndex. Either way PendingCheckpointHash/Kind are
// cleared and the result persisted. This is also what makes
// Kernel.checkpointRun's own ErrRunPendingCheckpoint refusal meaningful
// rather than a permanent dead end: a caller that hits it must call
// ReconcileRun exactly once to fold the torn commit in, and can then retry
// (or move on) normally. A no-op (returns nil without writing) when the run
// has no pending checkpoint and the branch head already matches the run's
// active turn node — the common case, since only a fault-interrupted
// checkpoint ever leaves them disagreeing in the first place.
func (k *Kernel) ReconcileRun(runID string) error {
	release, claimErr := k.claimRun(runID)
	if claimErr != nil {
		return claimErr
	}
	defer release()
	var tracked *trackedTurn
	journal := journalFor(k.Backend)
	if journal != nil {
		journal.Lock()
		defer journal.Unlock()
		tracked = journal.trackedRuns[runID]
	}
	run, ok := k.Backend.GetRun(runID)
	if !ok {
		return newKernelError("kernel_runtime_run_not_found", "run %q not found", runID)
	}
	branch, ok := k.Backend.GetBranch(run.BranchID)
	if !ok {
		return newKernelError("kernel_runtime_branch_not_found", "branch %q not found", run.BranchID)
	}

	activeHash := activeTurnNodeHash(run)

	if run.PendingCheckpointHash != "" {
		pendingHash := run.PendingCheckpointHash
		pendingNode, ok := k.Backend.GetTurnNode(pendingHash)
		if !ok && tracked != nil {
			// Publication stopped after admission and before any node write.
			run.PendingCheckpointHash = ""
			run.PendingCheckpointKind = ""
			journal.updateRunAt(run, run.UpdatedAtMs, 0)
			return nil
		}
		if !ok {
			return newKernelError("kernel_runtime_turn_node_not_found", "run %q's pending checkpoint turn node %q not found", runID, pendingHash)
		}

		// A sibling can publish this exact hash before or during the CAS.
		// Prepare before moving the Branch and publish only for the winning hash.
		published := func() bool {
			// A later archival rewind can remove this Run's committed node
			// from the live lineage without undoing its publication.
			return branch.HeadTurnNodeHash == pendingHash ||
				(tracked != nil && (journal.published(runID) || k.isStrictAncestor(branch.HeadTurnNodeHash, pendingHash)))
		}
		var publishTurn func()
		if tracked != nil && (branch.HeadTurnNodeHash == pendingNode.PreviousTurnNodeHash || published()) {
			var err error
			publishTurn, err = k.prepareCheckpointTurn(journal, run, pendingNode.PreviousTurnNodeHash, pendingHash, tracked.checkpointAtMs)
			if err != nil {
				return err
			}
		}
		// A recorded swap followed by a rewind leaves the Branch at the
		// same base as a torn write. Only the torn write needs a CAS.
		if branch.HeadTurnNodeHash == pendingNode.PreviousTurnNodeHash && (tracked == nil || !journal.published(runID)) {
			// Genuine torn checkpoint (FaultPointMidCommit): the pending
			// node is durable, but the head move never happened. Move it
			// now, CAS'd from exactly the head the pending node was
			// minted against — never a blind unconditional write — so a
			// concurrent reconcile/retry racing this one is still safe.
			var now int64
			if tracked != nil && branch.UpdatedAtMs <= tracked.checkpointAtMs {
				now = tracked.checkpointAtMs
			} else {
				// An archival rewind can restore the base with a newer stamp.
				// Moving that Branch again is a new write.
				now = k.Clock.NowMs()
			}
			swapped, err := k.Backend.CompareAndSwapBranchHead(run.BranchID, pendingNode.PreviousTurnNodeHash, pendingHash, now)
			if err != nil {
				return err
			}
			if swapped {
				branch.HeadTurnNodeHash = pendingHash
			} else {
				branch, ok = k.Backend.GetBranch(run.BranchID)
				if !ok {
					return newKernelError("kernel_runtime_branch_not_found", "branch %q not found", run.BranchID)
				}
			}
		}

		// A successor proves the pending node committed. Fold only that node
		// into the Run and leave the successor on the Branch.
		if published() {
			if publishTurn != nil {
				publishTurn()
			}
			run.CreatedTurnNodes = append(run.CreatedTurnNodes, pendingHash)
			switch run.PendingCheckpointKind {
			case PendingCheckpointKindComplete:
				// Mirrors CompleteRun's own non-torn success path: finish to
				// "completed" with CurrentStepIndex set (not incremented) to
				// len(StepSequence) and the lease cleared. No step-attribution
				// bookkeeping — a reactive completion checkpoint is not a
				// declared step.
				run.Status = RunStatusCompleted
				run.CurrentStepIndex = len(run.StepSequence)
				run.HasLease = false
				run.LeaseOwnerID = ""
				run.LeaseToken = ""
				run.LeaseExpiresAtMs = 0
			case PendingCheckpointKindPreempt:
				// Mirrors PreemptStaleRun's own non-torn success path:
				// finish to "failed" with the stale-preemption reason and
				// the lease cleared, WITHOUT bumping CurrentStepIndex — a
				// preemption's reactive checkpoint is not a completed step
				// either.
				run.Status = RunStatusFailed
				run.PreemptionReason = "stale_running_recovery"
				run.HasLease = false
				run.LeaseOwnerID = ""
				run.LeaseToken = ""
				run.LeaseExpiresAtMs = 0
			default:
				// PendingCheckpointKindStep (or, defensively, an unset/
				// unrecognized kind): today's ordinary step-advance
				// behavior.
				run.CurrentStepIndex++
				if run.CurrentStepIndex > len(run.StepSequence) {
					run.CurrentStepIndex = len(run.StepSequence)
				}
			}
			run.PendingCheckpointHash = ""
			run.PendingCheckpointKind = ""
			if tracked != nil {
				// Fold the marker into its Run without changing its activity time.
				journal.updateRunAt(run, run.UpdatedAtMs, 0)
			} else {
				k.Backend.UpdateRun(run)
			}
			return nil
		}
		// A foreign winner leaves this checkpoint off-lineage. Release
		// the marker while keeping all staged work in its original order.
		run.PendingCheckpointHash = ""
		run.PendingCheckpointKind = ""
		if tracked != nil {
			journal.updateRunAt(run, run.UpdatedAtMs, 0)
		} else {
			k.Backend.UpdateRun(run)
		}
		return nil
	}

	// Tracked Runs record each checkpoint explicitly. A foreign successor
	// left after a lost CAS is never evidence of a completed step.
	if tracked != nil {
		return nil
	}
	if branch.HeadTurnNodeHash == activeHash {
		return nil
	}

	// Invariant: the head-to-active backward walk below only ever
	// reconstructs *this* run's own missed checkpoint nodes when run is
	// still "running". The single-active-run-per-branch invariant
	// (activeRunOnBranch, kernel_runtime.go) guarantees that whenever a
	// run is "running" it is the only run on its branch that could have
	// checkpointed since its active turn node, so every node between the
	// branch head and that active node is provably this run's own. A
	// "completed" or "failed" run's active turn node, by contrast, is a
	// fixed point in that branch's history: the head is free to move past
	// it once a later run starts and checkpoints on the same branch, and
	// reconciling the older, terminal run must never misattribute that
	// later run's nodes to it. So a terminal run here means the branch
	// simply moved on without it — leave it untouched.
	if run.Status != RunStatusRunning {
		return nil
	}

	var chain []string
	cursor := branch.HeadTurnNodeHash
	for depth := 0; depth < maxLineageWalkDepth; depth++ {
		if cursor == activeHash {
			break
		}
		node, ok := k.Backend.GetTurnNode(cursor)
		if !ok {
			return newKernelError("kernel_runtime_turn_node_not_found", "turn node %q not found while reconciling run %q", cursor, runID)
		}
		chain = append(chain, cursor)
		if node.PreviousTurnNodeHash == "" {
			return newKernelError(ErrBackwardLineageMismatch, "run %q's active turn node %q is not an ancestor of branch %q's head %q", runID, activeHash, run.BranchID, branch.HeadTurnNodeHash)
		}
		cursor = node.PreviousTurnNodeHash
	}

	// chain was collected head-to-active; reverse it to active-to-head
	// (commit order) before appending.
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}

	run.CreatedTurnNodes = append(run.CreatedTurnNodes, chain...)
	run.CurrentStepIndex += len(chain)
	if run.CurrentStepIndex > len(run.StepSequence) {
		run.CurrentStepIndex = len(run.StepSequence)
	}
	k.Backend.UpdateRun(run)
	return nil
}

// CommitSiblingCheckpoint appends node (whose PreviousTurnNodeHash must
// already be set to expectedHead) onto branchID as a checkpoint, but only
// if branchID's current head still equals expectedHead at commit time —
// the kernel's single-writer-per-checkpoint compare-and-swap. When a second
// writer's CommitSiblingCheckpoint call loses this race (the branch head
// already moved because a first writer's call won), it is rejected with
// ErrCheckpointLateralConflict rather than silently overwriting or
// stacking behind the winner. On success, node.Hash is computed (must be
// the empty string on input — this function mints it), the node is
// persisted, and the branch head advances to it.
func (k *Kernel) CommitSiblingCheckpoint(branchID, expectedHead string, node TurnNode) (string, error) {
	branch, ok := k.Backend.GetBranch(branchID)
	if !ok {
		return "", newKernelError("kernel_runtime_branch_not_found", "branch %q not found", branchID)
	}
	if branch.HeadTurnNodeHash != expectedHead {
		return "", newKernelError(ErrCheckpointLateralConflict, "branch %q's head is %q, not the expected base %q: a concurrent checkpoint already committed", branchID, branch.HeadTurnNodeHash, expectedHead)
	}

	node.PreviousTurnNodeHash = expectedHead
	hash, err := HashRecord(turnNodeIdentityRecord(node))
	if err != nil {
		return "", err
	}
	node.Hash = hash

	if hook, ok := k.Backend.(interface{ beforeCheckpoint() error }); ok {
		if err := hook.beforeCheckpoint(); err != nil {
			return "", err
		}
	}
	swapped, err := publishCheckpoint(k.Backend, branchID, node, nil, k.Clock.NowMs())
	if err != nil {
		return hash, err
	}
	if !swapped {
		return "", newKernelError(ErrCheckpointLateralConflict, "branch %q's head is no longer %q: a concurrent checkpoint already committed", branchID, expectedHead)
	}
	return hash, nil
}
