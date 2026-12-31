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

package kernel_test

import (
	"reflect"
	"slices"
	"testing"
	"time"

	kernel "github.com/tuvren/framework/go/kernel"
)

func requireSuccess(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func startThread(t *testing.T, k *kernel.Kernel) string {
	t.Helper()
	requireSuccess(t, k.RegisterSchema(canonicalSchema()))
	thread, err := k.CreateThread("thread", "schema_main", "main")
	requireSuccess(t, err)
	return thread.RootTurnNodeHash
}

func stageMessage(t *testing.T, k *kernel.Kernel, run string) kernel.StagedResult {
	t.Helper()
	work := kernel.StagedResult{
		TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte("message")),
		Timestamp: 10, Status: kernel.StagedResultCompleted,
	}
	requireSuccess(t, k.StageResult(run, work))
	return work
}

// Let another attachment commit after the rewinder has read the affected Runs.
type rewindSnapshot struct {
	*kernel.InMemoryBackend
	reads             int
	snapshot, release chan struct{}
}

func (b *rewindSnapshot) ListRunsByBranch(id string) []kernel.Run {
	runs := b.InMemoryBackend.ListRunsByBranch(id)
	if b.snapshot != nil {
		b.reads++
		if b.reads == 2 {
			close(b.snapshot)
			<-b.release
		}
	}
	return runs
}

func TestRewindChecksSharedStateAtCommit(t *testing.T) {
	for _, winner := range []string{"tracked", "legacy", "sibling", "rewind", "timestamp", "new run", "staging", "publication"} {
		t.Run(winner, func(t *testing.T) {
			store := kernel.NewMemoryScopeStore()
			clock := kernel.NewManualClock(10)
			first := &rewindSnapshot{InMemoryBackend: kernel.NewScopedInMemoryBackend(clock, store, "scope")}
			rewinder := kernel.NewKernel("scope", clock, first)
			later := kernel.NewManualClock(40)
			second := kernel.NewScopedInMemoryBackend(later, store, "scope")
			writer := kernel.NewKernel("scope", later, second)
			root := startThread(t, rewinder)
			steps := []kernel.StepDeclaration{{ID: "step"}, {ID: "later"}}
			requireSuccess(t, rewinder.CreateTurn("first", "thread", "main", "", root))
			requireSuccess(t, rewinder.CreateRun("first", "first", "main", "schema_main", root, steps))
			clock.SetMs(20)
			base, err := rewinder.CompleteStep("first", "step", "", "")
			requireSuccess(t, err)
			requireSuccess(t, rewinder.CompleteRun("first", ""))
			requireSuccess(t, rewinder.CreateBranch("keeper", "thread", base))
			if winner == "staging" {
				requireSuccess(t, rewinder.CreateRun("next", "legacy", "main", "schema_main", base, steps))
			}
			if winner == "publication" {
				requireSuccess(t, rewinder.CreateTurn("next", "thread", "main", "first", base))
				requireSuccess(t, rewinder.CreateRun("next", "next", "main", "schema_main", base, steps))
				stageMessage(t, rewinder, "next")
				rewinder.Backend = kernel.NewFaultInjectingBackend(first, kernel.FaultPlan{Point: kernel.FaultPointMidCommit, Policy: kernel.FaultPolicyOnce})
				_, err = rewinder.CompleteStep("next", "step", "", "")
				requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
				rewinder.Backend = first
			}
			var staged kernel.StagedResult
			var head string
			code := kernel.ErrCheckpointLateralConflict
			clock.SetMs(30)
			first.snapshot = make(chan struct{})
			first.release = make(chan struct{})
			done := make(chan error, 1)
			go func() { done <- rewinder.SetBranchHead("main", root) }()
			select {
			case <-first.snapshot:
			case <-time.After(3 * time.Second):
				t.Fatal("rewind did not read the final Run snapshot")
			}
			switch winner {
			case "rewind":
				requireSuccess(t, writer.SetBranchHead("main", root))
			case "timestamp":
				_, err := second.UpdateBranchHead("main", base, 40)
				requireSuccess(t, err)
				code = "branch_updated_at_regressed"
			case "sibling":
				node, _ := second.GetTurnNode(base)
				head, err = writer.CommitSiblingCheckpoint("main", base, node)
				requireSuccess(t, err)
			case "publication":
				run, _ := second.GetRun("next")
				node, _ := second.GetTurnNode(run.PendingCheckpointHash)
				head, err = writer.CommitSiblingCheckpoint("main", base, node)
				requireSuccess(t, err)
				staged = stageMessage(t, writer, "next")
			case "staging":
				staged = stageMessage(t, writer, "next")
				code = kernel.ErrRunPendingCheckpoint
			default:
				if winner == "tracked" {
					requireSuccess(t, writer.CreateTurn("next", "thread", "main", "first", base))
				}
				requireSuccess(t, writer.CreateRun("next", "next", "main", "schema_main", base, steps))
				if winner == "new run" {
					code = kernel.ErrRunPendingCheckpoint
				} else {
					head, err = writer.CompleteStep("next", "step", "", "")
					requireSuccess(t, err)
				}
				staged = stageMessage(t, writer, "next")
			}
			wantBranches := second.ListBranchesByThread("thread")
			wantRun, _ := second.GetRun("next")
			wantTurn, _ := writer.GetTurn("next")
			close(first.release)
			requireErrCode(t, <-done, code)
			if len(wantBranches) == 0 || len(second.ListBranchesByThread("thread")) != len(wantBranches) {
				t.Fatal("stale rewind changed the Branch set")
			}
			for _, want := range wantBranches {
				if got, _ := second.GetBranch(want.BranchID); got != want {
					t.Fatalf("rewind changed winner %v to %v", want, got)
				}
			}
			if wantRun.RunID != "" {
				got, _ := second.GetRun("next")
				turn, _ := writer.GetTurn("next")
				state, err := writer.RecoveryState("next")
				requireSuccess(t, err)
				if !reflect.DeepEqual(got, wantRun) || turn != wantTurn || !slices.Equal(state.UncommittedStagedResults, []kernel.StagedResult{staged}) {
					t.Fatalf("rewind changed the winning Run, Turn or staging %v %v %v", got, turn, state)
				}
			}
			if head != "" {
				clock.SetMs(50)
				requireSuccess(t, rewinder.SetBranchHead("main", root))
				if !slices.ContainsFunc(second.ListBranchesByThread("thread"), func(b kernel.Branch) bool {
					return b.ArchivedFromBranchID == "main" && b.HeadTurnNodeHash == head
				}) {
					t.Fatal("later rewind did not archive the winner")
				}
				if wantRun.RunID != "" {
					_, err := writer.CompleteStep("next", "later", "", "")
					requireErrCode(t, err, kernel.ErrRunNotActive)
					state, err := writer.RecoveryState("next")
					requireSuccess(t, err)
					run, _ := second.GetRun("next")
					branch, _ := second.GetBranch("main")
					if run.Status != kernel.RunStatusFailed || run.UpdatedAtMs != 50 ||
						state.LastTurnNodeHash != head || len(state.UncommittedStagedResults) != 0 || branch.HeadTurnNodeHash != root {
						t.Fatalf("rewind did not preserve the failed Run's progress %v %v", run, state)
					}
				}
			}
		})
	}
}

func TestReclaimRetainsTurnBranchAndContent(t *testing.T) {
	clock := kernel.NewManualClock(10)
	k := kernel.NewKernel("scope", clock, kernel.NewInMemoryBackend(clock))
	root := startThread(t, k)
	requireSuccess(t, k.CreateTurn("A", "thread", "main", "", root))
	requireSuccess(t, k.CreateRun("run", "A", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
	work := stageMessage(t, k, "run")
	event := k.PutObject("text/plain", []byte("event"))
	head, err := k.CompleteStep("run", "step", event, "")
	requireSuccess(t, err)
	requireSuccess(t, k.CompleteRun("run", ""))
	requireSuccess(t, k.SetBranchHead("main", root))
	var archive kernel.Branch
	for _, b := range k.Backend.ListBranchesByThread("thread") {
		if b.ArchivedFromBranchID == "main" && b.HeadTurnNodeHash == head {
			archive = b
		}
	}
	requireSuccess(t, k.CreateTurn("B", "thread", archive.BranchID, "", root))
	requireSuccess(t, k.CreateTurn("C", "thread", "main", "B", root))
	before := k.ListTurnsByThread("thread")
	clock.SetMs(1000)
	for range 2 {
		summary, err := k.Reclaim()
		requireSuccess(t, err)
		kept, ok := k.Backend.GetBranch(archive.BranchID)
		node, _ := k.Backend.GetTurnNode(head)
		tree, _ := k.Backend.GetTurnTree(node.TurnTreeHash)
		if !ok || kept != archive || !slices.Equal(k.ListTurnsByThread("thread"), before) ||
			node.PreviousTurnNodeHash != root || node.EventHash != event || !k.HasObject(event) ||
			!slices.Equal(tree.Manifest["messages"].Ordered, []string{work.ObjectHash}) || !k.HasObject(work.ObjectHash) {
			t.Fatalf("lost reachable archive or history after reclamation %+v", summary)
		}
	}
	requireSuccess(t, k.CreateTurn("D", "thread", archive.BranchID, "B", root))
	order := k.ListTurnsByThread("thread")
	if len(order) != 4 || !slices.Equal(order[:3], before) || order[3].TurnID != "D" {
		t.Fatalf("unexpected Turn order %v", order)
	}
}

func TestTrackedRunClock(t *testing.T) {
	for _, operation := range []string{"step", "completion", "preemption", "empty completion", "pause", "lease", "renew"} {
		t.Run(operation, func(t *testing.T) {
			clock := kernel.NewManualClock(100)
			storage := kernel.NewManualClock(100)
			backend := kernel.NewInMemoryBackend(storage)
			k := kernel.NewKernel("scope", clock, backend)
			root := startThread(t, k)
			requireSuccess(t, k.CreateTurn("turn", "thread", "main", "", root))
			clock.SetMs(200)
			if operation == "step" {
				storage.SetMs(200)
			} else {
				storage.SetMs(900)
			}
			requireSuccess(t, k.CreateRun("run", "turn", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
			var token string
			if operation == "preemption" || operation == "renew" {
				var err error
				token, _, err = k.AcquireLease("run", "owner", 100)
				requireSuccess(t, err)
			}
			checkpoint := operation == "step" || operation == "completion" || operation == "preemption"
			if checkpoint {
				stageMessage(t, k, "run")
			}
			apply := func() error {
				switch operation {
				case "step":
					_, err := k.CompleteStep("run", "step", "", "")
					return err
				case "preemption":
					return k.PreemptStaleRun("run", 300)
				case "pause":
					return k.PauseRun("run")
				case "lease":
					_, _, err := k.AcquireLease("run", "owner", 100)
					return err
				case "renew":
					_, err := k.RenewLease("run", "owner", token, 150)
					return err
				default:
					return k.CompleteRun("run", "")
				}
			}
			before, _ := backend.GetRun("run")
			branch, _ := backend.GetBranch("main")
			turn, _ := k.GetTurn("turn")
			state, err := k.RecoveryState("run")
			requireSuccess(t, err)
			if checkpoint {
				clock.SetMs(99)
				requireErrCode(t, apply(), "branch_updated_at_regressed")
			}
			clock.SetMs(150)
			requireErrCode(t, apply(), "run_updated_at_regressed")
			got, _ := backend.GetRun("run")
			current, _ := backend.GetBranch("main")
			actual, _ := k.GetTurn("turn")
			after, err := k.RecoveryState("run")
			requireSuccess(t, err)
			if !reflect.DeepEqual(got, before) || branch != current || actual != turn ||
				!reflect.DeepEqual(state, after) || len(backend.ListChildTurnNodes(root)) != 0 {
				t.Fatalf("rejected update left durable effects %v %v %v %v", got, current, actual, after)
			}
			clock.SetMs(200)
			storage.SetMs(1)
			requireSuccess(t, apply())
			got, _ = backend.GetRun("run")
			if got.CreatedAtMs != 200 || got.UpdatedAtMs != 200 || got.PendingCheckpointHash != "" {
				t.Fatalf("wrong final Run stamp or marker %+v", got)
			}
			if checkpoint {
				current, _ = backend.GetBranch("main")
				actual, _ = k.GetTurn("turn")
				node, _ := backend.GetTurnNode(current.HeadTurnNodeHash)
				tree, _ := backend.GetTurnTree(node.TurnTreeHash)
				if node.PreviousTurnNodeHash != root || current.UpdatedAtMs != 200 || actual.UpdatedAtMs != 200 ||
					actual.HeadTurnNodeHash != node.Hash || node.CreatedAtMs != 200 || tree.CreatedAtMs != 200 ||
					!slices.Equal(got.CreatedTurnNodes, []string{node.Hash}) {
					t.Fatalf("inconsistent publication %v %v %v %v", got, actual, node, tree)
				}
				if operation == "preemption" {
					event, ok := backend.GetObject(node.EventHash)
					if !ok || event.CreatedAtMs != 200 {
						t.Fatalf("wrong preemption event stamp %+v", event)
					}
				}
			}
		})
	}
}

func TestRewindWinsBeforeRunInsertion(t *testing.T) {
	store := kernel.NewMemoryScopeStore()
	clock := kernel.NewManualClock(10)
	first := &observedPublisher{InMemoryBackend: kernel.NewScopedInMemoryBackend(clock, store, "scope")}
	writer := kernel.NewKernel("scope", clock, first)
	second := kernel.NewScopedInMemoryBackend(clock, store, "scope")
	rewinder := kernel.NewKernel("scope", clock, second)
	root := startThread(t, writer)
	node, _ := second.GetTurnNode(root)
	base, err := rewinder.CommitSiblingCheckpoint("main", root, node)
	requireSuccess(t, err)
	requireSuccess(t, writer.CreateTurn("turn", "thread", "main", "", base))
	first.onSnapshot = func() { requireSuccess(t, rewinder.SetBranchHead("main", root)) }
	err = writer.CreateRun("run", "turn", "main", "schema_main", base, nil)
	requireErrCode(t, err, kernel.ErrRunBranchHeadMismatch)
	branch, _ := second.GetBranch("main")
	if _, ok := second.GetRun("run"); ok || branch.HeadTurnNodeHash != root {
		t.Fatal("Run admission ignored the winning rewind")
	}
}

func TestReclaimFollowsArchiveSources(t *testing.T) {
	clock := kernel.NewManualClock(10)
	k := kernel.NewKernel("scope", clock, kernel.NewInMemoryBackend(clock))
	root := startThread(t, k)
	node, _ := k.Backend.GetTurnNode(root)
	head, err := k.CommitSiblingCheckpoint("main", root, node)
	requireSuccess(t, err)
	archive := func(id string) string {
		t.Helper()
		requireSuccess(t, k.SetBranchHead(id, root))
		for _, b := range k.Backend.ListBranchesByThread("thread") {
			if b.ArchivedFromBranchID == id && b.HeadTurnNodeHash == head {
				return b.BranchID
			}
		}
		t.Fatalf("missing archive of %q", id)
		return ""
	}
	first := archive("main")
	second := archive(first)
	third := archive(second)
	requireSuccess(t, k.CreateTurn("turn", "thread", third, "", root))
	// Only the source links reach the new, unrelated tips.
	want := map[string]string{third: head}
	for _, id := range []string{first, second} {
		node.EventHash = k.PutObject("text/plain", []byte(id))
		want[id], err = k.CommitSiblingCheckpoint(id, root, node)
		requireSuccess(t, err)
	}
	for range 2 {
		_, err = k.Reclaim()
		requireSuccess(t, err)
		for id, hash := range want {
			b, _ := k.Backend.GetBranch(id)
			n, _ := k.Backend.GetTurnNode(hash)
			if b.HeadTurnNodeHash != hash || n.PreviousTurnNodeHash != root || !k.HasObject(n.EventHash) {
				t.Fatalf("lost source Branch %q or its contents", id)
			}
		}
	}
}
