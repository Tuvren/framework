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

package kernel

import (
	"slices"
	"sync"
)

// Turn spans a lineage segment. An empty ParentTurnID means no predecessor.
type Turn struct {
	TurnID, ThreadID, BranchID, ParentTurnID string
	StartTurnNodeHash, HeadTurnNodeHash      string
	CreatedAtMs, UpdatedAtMs                 int64
}

// The stamp belongs to the Run's pending operation, independent of node
// reuse or later lease activity. It is read only while the marker is set.
type trackedTurn struct {
	id             string
	checkpointAtMs int64
}

// A Scope owns one explicit journal. Lock it before any individual Backend
// operation, including reclamation, to serialize validation and publication.
type turnJournal struct {
	sync.Mutex
	checkpointStorage
	writers     sync.Map // Run IDs currently owned by a native writer.
	entries     []Turn
	trackedRuns map[string]*trackedTurn
}

// Storage owns the short atomic swap. Recovery readers need no writer lock.
type checkpointStorage interface {
	storeInterruptedCheckpoint(TurnNode, *TurnTree, int64)
	createRunAt(Run, int64, bool) error
	commitRewind(Branch, string, map[string]bool, map[string]*rewindRun) error
	putObjectAt(string, string, []byte, int64) StoredObject
	updateRunAt(Run, int64, int) bool
	peekStaged(string) []StagedResult
	recoveryState(string) (RecoveryState, error)
	published(string) bool
}

func (b *InMemoryBackend) turnJournal() *turnJournal       { return &b.state().turns }
func (b *FaultInjectingBackend) turnJournal() *turnJournal { return journalFor(b.Backend) }

func journalFor(b Backend) *turnJournal {
	if owner, ok := b.(interface{ turnJournal() *turnJournal }); ok {
		return owner.turnJournal()
	}
	return nil
}

// The caller must revalidate shared state after the callback.
func (j *turnJournal) sampleUnlocked(clock Clock) int64 {
	j.Unlock()
	defer j.Lock()
	return clock.NowMs()
}

func (j *turnJournal) index(id string) int {
	return slices.IndexFunc(j.entries, func(t Turn) bool { return t.TurnID == id })
}

func validParent(prior []Turn, turn Turn) bool {
	matched, named := false, false
	for i := len(prior) - 1; i >= 0; i-- {
		candidate := prior[i]
		if candidate.ThreadID != turn.ThreadID || candidate.HeadTurnNodeHash != turn.StartTurnNodeHash {
			continue
		}
		if candidate.BranchID == turn.BranchID {
			return candidate.TurnID == turn.ParentTurnID
		}
		matched = true
		named = named || candidate.TurnID == turn.ParentTurnID
	}
	return named || (!matched && turn.ParentTurnID == "")
}

// CreateTurn appends a Turn in this Scope's creation order.
func (k *Kernel) CreateTurn(id, threadID, branchID, parentID, start string) error {
	j := journalFor(k.Backend)
	if j == nil {
		return newKernelError("kernel_capability_unsupported", "backend does not store turns")
	}
	now := k.Clock.NowMs()
	j.Lock()
	defer j.Unlock()
	if id == "" || j.index(id) >= 0 {
		return newKernelError("kernel_runtime_turn_exists", "turn ID must be non-empty and unique")
	}
	branch, ok := k.Backend.GetBranch(branchID)
	if !ok || branch.ThreadID != threadID {
		return newKernelError("kernel_runtime_branch_thread_mismatch", "branch %q does not belong to thread %q", branchID, threadID)
	}
	thread, ok := k.Backend.GetThread(threadID)
	if !ok || !k.turnNodeBelongsToThread(start, thread.RootTurnNodeHash) {
		return newKernelError(ErrTurnNodeThreadMismatch, "turn start does not belong to thread %q", threadID)
	}
	turn := Turn{TurnID: id, ThreadID: threadID, BranchID: branchID, ParentTurnID: parentID, StartTurnNodeHash: start, HeadTurnNodeHash: start, CreatedAtMs: now, UpdatedAtMs: now}
	if !validParent(j.entries, turn) {
		if parentID == "" {
			return newKernelError("kernel_runtime_turn_parent_required", "turn %q requires a predecessor", id)
		}
		return newKernelError("kernel_runtime_turn_parent_not_immediate_predecessor", "invalid predecessor for turn %q", id)
	}
	draft := append(j.entries, turn)
	if err := j.checkPendingMoves(k.Backend, draft, id, nil); err != nil {
		return err
	}
	j.entries = draft
	return nil
}

// GetTurn returns a copy of the current Turn, if present.
func (k *Kernel) GetTurn(id string) (Turn, bool) {
	j := journalFor(k.Backend)
	if j == nil {
		return Turn{}, false
	}
	j.Lock()
	defer j.Unlock()
	i := j.index(id)
	if i < 0 {
		return Turn{}, false
	}
	return j.entries[i], true
}

// ListTurnsByThread returns committed records in creation order.
func (k *Kernel) ListTurnsByThread(threadID string) []Turn {
	j := journalFor(k.Backend)
	if j == nil {
		return nil
	}
	j.Lock()
	defer j.Unlock()
	var result []Turn
	for _, t := range j.entries {
		if t.ThreadID == threadID {
			result = append(result, t)
		}
	}
	return result
}

// UpdateTurnHead permits only descendants that preserve every later link.
func (k *Kernel) UpdateTurnHead(id, head string) error {
	j := journalFor(k.Backend)
	if j == nil {
		return newKernelError("kernel_capability_unsupported", "backend does not store turns")
	}
	now := k.Clock.NowMs()
	j.Lock()
	defer j.Unlock()
	i := j.index(id)
	if i < 0 {
		return newKernelError("kernel_runtime_missing_turn", "unknown turn %q", id)
	}
	if !k.turnNodeBelongsToThread(head, j.entries[i].StartTurnNodeHash) {
		return newKernelError("turn_head_not_descendant", "head is outside turn %q", id)
	}
	publish, err := j.prepare(k.Backend, i, head, now, nil)
	if err != nil {
		return err
	}
	publish()
	return nil
}

// Check each reservation independently. Reconciliation may run in either order.
func (j *turnJournal) checkPendingMoves(backend Backend, turns []Turn, changedID string, recovering *Run) error {
	for runID, tracked := range j.trackedRuns {
		turnID := tracked.id
		if recovering != nil && recovering.RunID == runID && recovering.PendingCheckpointHash != "" {
			continue
		}
		run, ok := backend.GetRun(runID)
		if !ok || run.PendingCheckpointHash == "" {
			continue
		}
		node, ok := backend.GetTurnNode(run.PendingCheckpointHash)
		if !ok {
			continue
		}
		// A sibling can be archived before reconciliation, restoring the base.
		if turnID == changedID {
			return newKernelError(ErrRunPendingCheckpoint, "run %q has a pending checkpoint", runID)
		}
		index := j.index(turnID)
		if index < 0 {
			return newKernelError("kernel_runtime_missing_turn", "unknown turn %q", turnID)
		}
		if _, err := draftHeadMove(turns, index, node.Hash); err != nil {
			return err
		}
	}
	return nil
}

func draftHeadMove(turns []Turn, index int, head string) ([]Turn, error) {
	previous := turns[index].HeadTurnNodeHash
	draft := slices.Clone(turns)
	draft[index].HeadTurnNodeHash = head
	for i := index + 1; i < len(draft); i++ {
		child := draft[i]
		if child.ThreadID == draft[index].ThreadID && (child.StartTurnNodeHash == previous || child.StartTurnNodeHash == head) && !validParent(draft[:i], child) {
			return nil, newKernelError("kernel_runtime_turn_head_has_dependent_turns", "turn %q would lose its predecessor", child.TurnID)
		}
	}
	return draft, nil
}

// Prepare without publishing. A failed Branch write leaves the Turn intact.
func (j *turnJournal) prepare(backend Backend, i int, head string, now int64, recovering *Run) (func(), error) {
	next := j.entries[i]
	if now < next.UpdatedAtMs {
		return nil, newKernelError("turn_updated_at_regressed", "turn update time regressed")
	}
	draft, err := draftHeadMove(j.entries, i, head)
	if err != nil {
		return nil, err
	}
	draft[i].UpdatedAtMs = now
	if err := j.checkPendingMoves(backend, draft, next.TurnID, recovering); err != nil {
		return nil, err
	}
	return func() { j.entries[i] = draft[i] }, nil
}

func (k *Kernel) prepareCheckpointTurn(j *turnJournal, run Run, previous, head string, now int64) (func(), error) {
	if j == nil {
		return func() {}, nil
	}
	tracked := j.trackedRuns[run.RunID]
	if tracked == nil {
		// A Run admitted without a Turn stays legacy even if that ID appears later.
		return func() {}, nil
	}
	id := tracked.id
	i := j.index(id)
	if i < 0 || id != run.TurnID {
		return nil, newKernelError("kernel_runtime_missing_turn", "missing tracked turn %q", id)
	}
	turn := j.entries[i]
	if turn.BranchID != run.BranchID || !k.turnNodeBelongsToThread(previous, turn.StartTurnNodeHash) {
		return nil, newKernelError("turn_head_not_descendant", "checkpoint is outside turn %q", run.TurnID)
	}
	if run.PendingCheckpointHash != "" && turn.HeadTurnNodeHash == head && turn.UpdatedAtMs == now {
		return func() {}, nil
	}
	return j.prepare(k.Backend, i, head, now, &run)
}

// Claim a Run before taking a snapshot and release it after final bookkeeping.
// A nested recovery or lease write must not replace a live writer's marker.
func (k *Kernel) claimRun(runID string) (func(), error) {
	journal := journalFor(k.Backend)
	if journal == nil {
		return func() {}, nil
	}
	if _, busy := journal.writers.LoadOrStore(runID, struct{}{}); busy {
		return nil, newKernelError(ErrRunPendingCheckpoint, "retry after publication of run %q", runID)
	}
	return func() { journal.writers.Delete(runID) }, nil
}

// checkpointPublisher extends Turn storage without changing legacy Backend
// implementations. The swap consumes the matching pending staging prefix.
// A failed comparison must leave both drafts private and staging intact.
type checkpointPublisher interface {
	PublishCheckpoint(branchID string, node TurnNode, tree *TurnTree, updatedAtMs int64) (bool, error)
}

func publishCheckpoint(backend Backend, branchID string, node TurnNode, tree *TurnTree, now int64) (bool, error) {
	if publisher, ok := backend.(checkpointPublisher); ok {
		return publisher.PublishCheckpoint(branchID, node, tree, now)
	}
	if journalFor(backend) != nil || tree != nil {
		return false, newKernelError(ErrCapabilityUnsupported, "backend cannot publish tracked checkpoints")
	}
	// Legacy sibling writers have no tracked Turn or draft tree.
	if err := backend.PutTurnNode(node); err != nil {
		return false, err
	}
	return backend.CompareAndSwapBranchHead(branchID, node.PreviousTurnNodeHash, node.Hash, now)
}

// A claimed Run keeps its association throughout the operation. Release
// the journal before invoking a clock or an untracked backend writer.
func (k *Kernel) trackedJournal(runID string) *turnJournal {
	j := journalFor(k.Backend)
	if j != nil {
		j.Lock()
		defer j.Unlock()
		if j.trackedRuns[runID] != nil {
			return j
		}
	}
	return nil
}

func checkRunTime(run Run, now int64) error {
	if now < run.UpdatedAtMs {
		return newKernelError("run_updated_at_regressed", "run update time regressed")
	}
	return nil
}

func (k *Kernel) updateRun(run Run, sampled *int64) error {
	j := k.trackedJournal(run.RunID)
	if j == nil {
		k.Backend.UpdateRun(run)
		return nil
	}
	var now int64
	if sampled == nil {
		now = k.Clock.NowMs()
	} else {
		now = *sampled
	}
	if err := checkRunTime(run, now); err != nil {
		return err
	}
	j.updateRunAt(run, now, 0)
	return nil
}
