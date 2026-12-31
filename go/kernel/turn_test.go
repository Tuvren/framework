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
	"cmp"
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"testing"
	"time"

	kernel "github.com/tuvren/framework/go/kernel"
)

type turnAction struct {
	Action, Node, Branch, Error string
	Slot                        int
	Parent                      *int
	AtMs                        int64
}

func TestOrderedHistories(t *testing.T) {
	var fixture struct {
		Input struct {
			ThreadID string
			TieMs    int64
			Variants map[string]struct {
				IDs  []string
				Tied bool
			}
			Histories map[string][]turnAction
			Matrix    map[string][]string
		}
		Expected struct{ CommittedSlots map[string][]int }
	}
	data, err := os.ReadFile("../../spec/conformance/kernel/fixtures/lineage/turn-order.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	input := fixture.Input
	count := 0
	for name, variants := range input.Matrix {
		for _, variant := range variants {
			count++
			t.Run(name+"/"+variant, func(t *testing.T) {
				v := input.Variants[variant]
				clock := kernel.NewManualClock(0)
				k := kernel.NewKernel("scope", clock, kernel.NewInMemoryBackend(clock))
				must := func(err error) {
					t.Helper()
					if err != nil {
						t.Fatal(err)
					}
				}
				must(k.RegisterSchema(canonicalSchema()))
				thread, err := k.CreateThread(input.ThreadID, "schema_main", "main")
				must(err)
				nodes := map[string]string{"R": thread.RootTurnNodeHash}
				var expected []kernel.Turn
				for _, action := range input.Histories[name] {
					now := action.AtMs
					if v.Tied {
						now = input.TieMs
					}
					clock.SetMs(now)
					id := v.IDs[action.Slot]
					node := nodes[action.Node]
					var err error
					switch action.Action {
					case "create":
						parent := ""
						if action.Parent != nil {
							parent = v.IDs[*action.Parent]
						}
						if name == "archived" && variant == "descending" && action.Slot == 2 {
							ranked := slices.MaxFunc(expected, func(a, b kernel.Turn) int {
								return cmp.Or(cmp.Compare(a.CreatedAtMs, b.CreatedAtMs), cmp.Compare(a.TurnID, b.TurnID))
							})
							if ranked.TurnID == parent {
								t.Fatal("identifier control did not diverge")
							}
							requireErrCode(t, k.CreateTurn(id, input.ThreadID, action.Branch, ranked.TurnID, node), "kernel_runtime_turn_parent_not_immediate_predecessor")
						}
						err = k.CreateTurn(id, input.ThreadID, action.Branch, parent, node)
						if action.Error == "" {
							expected = append(expected, kernel.Turn{TurnID: id, ThreadID: input.ThreadID, BranchID: action.Branch, ParentTurnID: parent, StartTurnNodeHash: node, HeadTurnNodeHash: node, CreatedAtMs: now, UpdatedAtMs: now})
						}
					case "fork":
						err = k.CreateBranch("fork", input.ThreadID, node)
					case "checkpoint":
						turn := &expected[action.Slot]
						must(k.CreateRun(id, id, turn.BranchID, "schema_main", turn.HeadTurnNodeHash, []kernel.StepDeclaration{{ID: "step"}}))
						node, err = k.CompleteStep(id, "step", "", "")
						must(err)
						must(k.CompleteRun(id, ""))
						nodes[action.Node] = node
						turn.HeadTurnNodeHash, turn.UpdatedAtMs = node, now
					case "updateHead":
						err = k.UpdateTurnHead(id, node)
					default:
						t.Fatalf("unexpected action %q", action.Action)
					}
					if action.Error != "" {
						requireErrCode(t, err, action.Error)
					} else {
						must(err)
					}
					if observed := k.ListTurnsByThread(input.ThreadID); !reflect.DeepEqual(observed, expected) {
						t.Fatalf("%+v: got %+v, want %+v", action, observed, expected)
					}
					for index, key := range v.IDs {
						got, ok := k.GetTurn(key)
						if ok != (index < len(expected)) || ok && got != expected[index] {
							t.Fatalf("%s: %+v, present %v", key, got, ok)
						}
					}
				}
				var slots []int
				for _, turn := range k.ListTurnsByThread(input.ThreadID) {
					slots = append(slots, slices.Index(v.IDs, turn.TurnID))
				}
				if !slices.Equal(slots, fixture.Expected.CommittedSlots[name]) {
					t.Fatalf("committed slots %v", slots)
				}
			})
		}
	}
	if count != 25 {
		t.Fatalf("ran %d histories", count)
	}
}

func TestCheckpointCannotStrandChild(t *testing.T) {
	clock := kernel.NewManualClock(10)
	store := kernel.NewMemoryScopeStore()
	open := func(scope string) *kernel.Kernel {
		return kernel.NewKernel(scope, clock, kernel.NewScopedInMemoryBackend(clock, store, scope))
	}
	k, other := open("one"), open("one")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(k.RegisterSchema(canonicalSchema()))
	thread, err := k.CreateThread("thread", "schema_main", "main")
	must(err)
	root := thread.RootTurnNodeHash
	must(k.CreateTurn("parent", "thread", "main", "", root))
	must(other.CreateTurn("child", "thread", "main", "parent", root))
	if _, ok := open("two").GetTurn("parent"); ok {
		t.Fatal("turn escaped scope")
	}
	must(k.CreateRun("run", "parent", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
	staged := kernel.StagedResult{TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte{1}), Timestamp: 10, Status: kernel.StagedResultCompleted}
	must(k.StageResult("run", staged))
	before, _ := k.Backend.GetRun("run")
	_, err = k.CompleteStep("run", "step", "", "")
	requireErrCode(t, err, "kernel_runtime_turn_head_has_dependent_turns")
	recovery, err := k.RecoveryState("run")
	must(err)
	if !reflect.DeepEqual(recovery.UncommittedStagedResults, []kernel.StagedResult{staged}) {
		t.Fatal("rejection lost staged work")
	}
	after, _ := k.Backend.GetRun("run")
	branch, _ := k.Backend.GetBranch("main")
	turn, _ := other.GetTurn("parent")
	if !reflect.DeepEqual(before, after) || branch.HeadTurnNodeHash != root || turn.HeadTurnNodeHash != root || len(k.Backend.ListChildTurnNodes(root)) != 0 {
		t.Fatal("rejection partially committed")
	}
	clock.SetMs(9)
	requireErrCode(t, k.UpdateTurnHead("child", root), "turn_updated_at_regressed")
	clock.SetMs(11)
	must(k.UpdateTurnHead("child", root))
	if child, _ := other.GetTurn("child"); child.UpdatedAtMs != 11 {
		t.Fatal(child)
	}
}

func TestReconcileReservesPendingTurn(t *testing.T) {
	for _, distinct := range []bool{false, true} {
		clock := kernel.NewManualClock(10)
		backend := kernel.NewInMemoryBackend(clock)
		k := kernel.NewKernel("scope", clock, backend)
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		must(k.RegisterSchema(canonicalSchema()))
		thread, err := k.CreateThread("thread", "schema_main", "main")
		must(err)
		root := thread.RootTurnNodeHash
		steps := []kernel.StepDeclaration{{ID: "step"}}
		old := root
		if distinct {
			must(k.CreateTurn("first", "thread", "main", "", root))
			must(k.CreateRun("first", "first", "main", "schema_main", root, steps))
			old, err = k.CompleteStep("first", "step", "", "")
			must(err)
			must(k.CompleteRun("first", ""))
			must(k.SetBranchHead("main", root))
		}
		clock.SetMs(20)
		must(k.CreateTurn("turn", "thread", "main", "", root))
		must(k.UpdateTurnHead("turn", old))
		must(k.CreateRun("run", "turn", "main", "schema_main", root, steps))
		staged := kernel.StagedResult{TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte{1}), Timestamp: 20, Status: kernel.StagedResultCompleted}
		must(k.StageResult("run", staged))
		k.Backend = kernel.NewFaultInjectingBackend(backend, kernel.FaultPlan{Point: kernel.FaultPointMidCommit, Policy: kernel.FaultPolicyOnce})
		_, err = k.CompleteStep("run", "step", "", "")
		requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
		k = kernel.NewKernel("scope", clock, backend)
		pending, _ := backend.GetRun("run")
		want := pending.PendingCheckpointHash
		if want == "" {
			t.Fatal("missing pending checkpoint")
		}
		must(k.CreateBranch("fork", "thread", root))
		const conflict = "kernel_runtime_turn_head_has_dependent_turns"
		for _, branch := range []string{"main", "fork"} {
			requireErrCode(t, k.CreateTurn("child", "thread", branch, "turn", old), conflict)
		}
		requireErrCode(t, k.CreateTurn("arrival", "thread", "main", "", want), conflict)
		requireErrCode(t, k.UpdateTurnHead("turn", want), kernel.ErrRunPendingCheckpoint)
		if distinct {
			must(k.CreateTurn("independent", "thread", "fork", "first", old))
		}
		clock.SetMs(20 + kernel.LeaselessRunExpiryMs)
		_, err = k.Reclaim()
		must(err)
		if turn, ok := k.GetTurn("turn"); !ok || turn.HeadTurnNodeHash != old {
			t.Fatal("lost active Turn")
		}
		if run, _ := backend.GetRun("run"); !reflect.DeepEqual(run, pending) {
			t.Fatal("pending Run changed")
		}
		must(k.ReconcileRun("run"))
		must(k.ReconcileRun("run"))
		turn, _ := k.GetTurn("turn")
		branch, _ := backend.GetBranch("main")
		if turn.HeadTurnNodeHash != want || branch.HeadTurnNodeHash != want {
			t.Fatal("inconsistent checkpoint heads")
		}
		run, _ := backend.GetRun("run")
		state, err := k.RecoveryState("run")
		must(err)
		if run.PendingCheckpointHash != "" || !slices.Equal(run.CreatedTurnNodes, []string{want}) ||
			!reflect.DeepEqual(state.ConsumedStagedResults, []kernel.StagedResult{staged}) || len(state.UncommittedStagedResults) != 0 {
			t.Fatalf("recovery failed: %+v %+v", run, state)
		}
		must(k.CompleteRun("run", ""))
		must(k.CreateTurn("child", "thread", "main", "turn", want))
		if distinct {
			_, err = k.Reclaim()
			must(err)
			if _, ok := backend.GetTurnNode(old); ok {
				t.Fatal("retained archived head after releasing its active Turn")
			}
			must(k.CreateRun("first", "first", "fork", "schema_main", root, steps))
			_, err = k.CompleteStep("first", "step", "", "")
			must(err)
		}
	}
}

func TestLegacyRunDoesNotAdoptLaterTurn(t *testing.T) {
	k := newTestKernel()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(k.RegisterSchema(canonicalSchema()))
	thread, err := k.CreateThread("thread", "schema_main", "main")
	must(err)
	root := thread.RootTurnNodeHash
	must(k.CreateBranch("fork", "thread", root))
	must(k.CreateRun("run", "later", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
	must(k.CreateTurn("later", "thread", "fork", "", root))
	before, _ := k.GetTurn("later")
	hash, err := k.CompleteStep("run", "step", "", "")
	must(err)
	after, _ := k.GetTurn("later")
	main, _ := k.Backend.GetBranch("main")
	if before != after || main.HeadTurnNodeHash != hash || hash == root {
		t.Fatal("legacy checkpoint adopted an unrelated Turn")
	}
}

// Let the sibling win between the base check and publication.
type siblingBeforeSwap struct {
	*kernel.InMemoryBackend
	publish func(kernel.TurnNode, *kernel.TurnTree)
}

func (b *siblingBeforeSwap) CompareAndSwapBranchHead(branch, expected, head string, now int64) (bool, error) {
	if b.publish != nil {
		b.publish(kernel.TurnNode{}, nil)
		b.publish = nil
	}
	return b.InMemoryBackend.CompareAndSwapBranchHead(branch, expected, head, now)
}

func (b *siblingBeforeSwap) PublishCheckpoint(branch string, node kernel.TurnNode, tree *kernel.TurnTree, now int64) (bool, error) {
	if b.publish != nil {
		b.publish(node, tree)
		b.publish = nil
	}
	return b.InMemoryBackend.PublishCheckpoint(branch, node, tree, now)
}

func TestInterruptedTurnPublication(t *testing.T) {
	for _, scenario := range []string{
		"publication race", "shared draft", "published same", "published successor",
		"early", "late", "later staging", "same hash", "lost CAS to same hash",
		"rewind", "rewind during CAS", "sibling", "descendant", "already published", "rewound publication", "rewound publication with sibling",
	} {
		t.Run(scenario, func(t *testing.T) {
			clock := &archivalClock{ManualClock: kernel.NewManualClock(10)}
			backend := kernel.NewInMemoryBackend(clock)
			k := kernel.NewKernel("scope", clock, backend)
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(k.RegisterSchema(canonicalSchema()))
			thread, err := k.CreateThread("thread", "schema_main", "main")
			must(err)
			root := thread.RootTurnNodeHash
			must(k.CreateTurn("turn", "thread", "main", "", root))
			must(k.CreateRun("run", "turn", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
			clock.SetMs(20)
			staged := kernel.StagedResult{TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte{1}), Timestamp: 20, Status: kernel.StagedResultCompleted}
			must(k.StageResult("run", staged))
			second := staged
			second.TaskID, second.ObjectHash = "second", k.PutObject("text/plain", []byte{2})
			must(k.StageResult("run", second))
			if scenario == "published same" || scenario == "published successor" {
				sibling := kernel.NewKernel("scope", clock, backend)
				token, expires, err := k.AcquireLease("run", "owner", 20)
				must(err)
				var pending, winner string
				k.Backend = &siblingBeforeSwap{backend, func(node kernel.TurnNode, draft *kernel.TurnTree) {
					run, _ := backend.GetRun("run")
					pending = run.PendingCheckpointHash
					_, renewal := sibling.RenewLease("run", "owner", token, 100)
					requireErrCode(t, renewal, kernel.ErrRunPendingCheckpoint)
					requireErrCode(t, sibling.ReconcileRun("run"), kernel.ErrRunPendingCheckpoint)
					if _, ok := backend.GetTurnNode(pending); ok {
						t.Fatal("draft was public before the swap")
					}
					backend.PutTurnTree(*draft)
					winner, err = sibling.CommitSiblingCheckpoint("main", root, node)
					must(err)
					if winner != pending {
						t.Fatal("sibling did not publish the pending checkpoint")
					}
					if scenario == "published successor" {
						node.ConsumedStagedResults = nil
						winner, err = sibling.CommitSiblingCheckpoint("main", pending, node)
						must(err)
					}
				}}
				head, err := k.CompleteStep("run", "step", "", "")
				must(err)
				must(k.ReconcileRun("run"))
				run, _ := backend.GetRun("run")
				turn, _ := k.GetTurn("turn")
				branch, _ := backend.GetBranch("main")
				state, err := k.RecoveryState("run")
				must(err)
				original, _ := backend.GetTurnNode(head)
				clock.SetMs(30)
				must(backend.PutTurnNode(original))
				replay, _ := backend.GetTurnNode(head)
				if replay.CreatedAtMs != original.CreatedAtMs || len(backend.ListChildTurnNodes(root)) != 1 {
					t.Errorf("replayed node changed timestamp or child index")
				}
				if run.LeaseExpiresAtMs != expires {
					t.Fatal("lease changed during publication")
				}
				_, err = k.RenewLease("run", "owner", token, 100)
				must(err)
				if head != pending || branch.HeadTurnNodeHash != winner || turn.HeadTurnNodeHash != pending ||
					run.PendingCheckpointHash != "" || run.CurrentStepIndex != 1 || !slices.Equal(run.CreatedTurnNodes, []string{pending}) ||
					len(state.UncommittedStagedResults) != 0 || !reflect.DeepEqual(state.ConsumedStagedResults, []kernel.StagedResult{staged, second}) {
					t.Fatalf("failed to finish published checkpoint: %+v %+v", run, state)
				}
				return
			}
			if scenario == "publication race" || scenario == "shared draft" {
				token, expires, err := k.AcquireLease("run", "owner", 2)
				must(err)
				clock.SetMs(expires - 1)
				before, _ := backend.GetRun("run")
				turn, _ := k.GetTurn("turn")
				sibling := kernel.NewKernel("scope", clock, backend)
				later := staged
				later.TaskID = "later"
				var winner, lost, tree string
				k.Backend = &siblingBeforeSwap{backend, func(node kernel.TurnNode, draft *kernel.TurnTree) {
					marker, _ := backend.GetRun("run")
					lost = marker.PendingCheckpointHash
					tree = node.TurnTreeHash
					if _, ok := backend.GetTurnTree(tree); ok {
						t.Error("draft tree was public before the swap")
					}
					_, renewal := sibling.RenewLease("run", "owner", token, 100)
					requireErrCode(t, renewal, kernel.ErrRunPendingCheckpoint)
					requireErrCode(t, sibling.ReconcileRun("run"), kernel.ErrRunPendingCheckpoint)
					if scenario == "shared draft" {
						must(sibling.CreateBranch("other", "thread", root))
						backend.PutTurnTree(*draft)
						shared, err := sibling.CommitSiblingCheckpoint("other", root, node)
						must(err)
						if shared != lost {
							t.Fatal("independent publication used a different node")
						}
					}
					base, _ := backend.GetTurnNode(root)
					winner, err = sibling.CommitSiblingCheckpoint("main", root, base)
					must(err)
					backend.StageResult("run", later)
				}}
				_, err = k.CompleteStep("run", "step", "", "")
				requireErrCode(t, err, kernel.ErrCheckpointLateralConflict)
				if scenario == "shared draft" {
					other, _ := backend.GetBranch("other")
					node, ok := backend.GetTurnNode(lost)
					if !ok || other.HeadTurnNodeHash != lost || node.TurnTreeHash != tree {
						t.Fatal("independent node lost")
					}
					if _, ok := backend.GetTurnTree(tree); !ok {
						t.Fatal("independent tree lost")
					}
				} else {
					if _, ok := backend.GetTurnNode(lost); ok {
						t.Error("lost node readable")
					}
					if _, ok := backend.GetTurnTree(tree); ok {
						t.Error("lost tree readable")
					}
					requireErrCode(t, k.CreateBranch("lost", "thread", lost), "kernel_runtime_turn_node_not_found")

				}
				clock.SetMs(expires)
				requireErrCode(t, k.PreemptStaleRun("run", expires), kernel.ErrCheckpointLateralConflict)
				must(k.ReconcileRun("run"))
				after, _ := backend.GetRun("run")
				current, _ := k.GetTurn("turn")
				branch, _ := backend.GetBranch("main")
				state, err := k.RecoveryState("run")
				must(err)
				if winner == "" || branch.HeadTurnNodeHash != winner || !reflect.DeepEqual(before, after) || turn != current ||
					!reflect.DeepEqual(state.UncommittedStagedResults, []kernel.StagedResult{staged, second, later}) {
					t.Fatalf("CAS loss changed run, turn or staging: %+v %+v", after, state)
				}
				must(k.CreateTurn("child", "thread", "main", "turn", root))
				return
			}
			point := kernel.FaultPointMidCommit
			if scenario == "already published" || scenario == "rewound publication" || scenario == "rewound publication with sibling" {
				point = kernel.FaultPointAfterCommitBeforeAck
			}
			k.Backend = kernel.NewFaultInjectingBackend(backend, kernel.FaultPlan{Point: point, Policy: kernel.FaultPolicyOnce})
			_, err = k.CompleteStep("run", "step", "", "")
			requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
			k = kernel.NewKernel("scope", clock, backend)
			pending, _ := backend.GetRun("run")
			head := pending.PendingCheckpointHash
			node, _ := backend.GetTurnNode(head)
			clock.SetMs(25)
			wantHead := head
			var later []kernel.StagedResult
			switch scenario {
			case "rewound publication", "rewound publication with sibling":
				must(k.SetBranchHead("main", root))
				wantHead = root
				if scenario == "rewound publication with sibling" {
					base, _ := backend.GetTurnNode(root)
					wantHead, err = k.CommitSiblingCheckpoint("main", root, base)
					must(err)
				}
				later = []kernel.StagedResult{staged}
				must(k.StageResult("run", staged))
			case "later staging", "already published":
				// Identical later work must survive reconciliation and replay.
				later = []kernel.StagedResult{staged, second}
				for _, result := range later {
					must(k.StageResult("run", result))
				}
				state, err := k.RecoveryState("run")
				must(err)
				expected := later
				if scenario == "later staging" {
					expected = append([]kernel.StagedResult{staged, second}, later...)
				}
				if !reflect.DeepEqual(state.UncommittedStagedResults, expected) {
					t.Fatalf("unexpected staging before recovery: %+v", state)
				}
			case "descendant":
				_, err := k.CommitSiblingCheckpoint("main", root, node)
				must(err)
				node.ConsumedStagedResults = nil
				wantHead, err = k.CommitSiblingCheckpoint("main", head, node)
				must(err)
			case "rewind during CAS":
				sibling := kernel.NewKernel("scope", clock, backend)
				k.Backend = &siblingBeforeSwap{backend, func(kernel.TurnNode, *kernel.TurnTree) {
					node.ConsumedStagedResults = nil
					_, err := sibling.CommitSiblingCheckpoint("main", root, node)
					must(err)
					must(sibling.SetBranchHead("main", root))
				}}
				requireErrCode(t, k.ReconcileRun("run"), "branch_updated_at_regressed")
				branch, _ := backend.GetBranch("main")
				run, _ := backend.GetRun("run")
				turn, _ := k.GetTurn("turn")
				state, err := k.RecoveryState("run")
				must(err)
				if branch.HeadTurnNodeHash != root || branch.UpdatedAtMs != 25 || !reflect.DeepEqual(run, pending) ||
					turn.HeadTurnNodeHash != root || turn.UpdatedAtMs != 10 || !reflect.DeepEqual(state.UncommittedStagedResults, []kernel.StagedResult{staged, second}) {
					t.Fatal("intervening rewind changed pending state")
				}
			case "same hash", "lost CAS to same hash":
				sibling := kernel.NewKernel("scope", clock, backend)
				publish := func() {
					got, err := sibling.CommitSiblingCheckpoint("main", root, node)
					must(err)
					if got != head {
						t.Fatal("sibling did not publish the pending hash")
					}
				}
				if scenario == "same hash" {
					publish()
				} else {
					k.Backend = &siblingBeforeSwap{backend, func(kernel.TurnNode, *kernel.TurnTree) { publish() }}
				}
			case "rewind", "sibling":
				node.ConsumedStagedResults = nil
				base, _ := backend.GetTurnNode(root)
				node.TurnTreeHash = base.TurnTreeHash
				sibling, err := k.CommitSiblingCheckpoint("main", root, node)
				must(err)
				requireErrCode(t, k.CreateTurn("child", "thread", "main", "turn", root), "kernel_runtime_turn_head_has_dependent_turns")
				requireErrCode(t, k.UpdateTurnHead("turn", sibling), kernel.ErrRunPendingCheckpoint)
				must(k.CreateTurn("independent", "thread", "main", "", sibling))
				if scenario == "sibling" {
					later := staged
					later.Timestamp = 25
					later.TaskID, later.ObjectHash = "later", k.PutObject("text/plain", []byte{3})
					must(k.StageResult("run", later))
					check := func() {
						state, err := k.RecoveryState("run")
						must(err)
						if state.LastTurnNodeHash != root || len(state.ConsumedStagedResults) != 0 ||
							!reflect.DeepEqual(state.UncommittedStagedResults, []kernel.StagedResult{staged, second, later}) {
							t.Fatalf("lost staging: %+v", state)
						}
					}
					check()
					must(k.ReconcileRun("run"))
					check()
					_, err = k.CompleteStep("run", "step", "", "")
					requireErrCode(t, err, kernel.ErrCheckpointLateralConflict)
					requireErrCode(t, k.CompleteRun("run", staged.ObjectHash), kernel.ErrCheckpointLateralConflict)
					check()
					clock.SetMs(kernel.LeaselessRunExpiryMs + 5000)
					_, err = k.Reclaim()
					must(err)
					if _, ok := backend.GetTurnNode(head); ok || !k.HasObject(staged.ObjectHash) || !k.HasObject(second.ObjectHash) || !k.HasObject(later.ObjectHash) {
						t.Fatal("reclaim did not isolate the losing checkpoint")
					}
					check()
					must(k.ReconcileRun("run"))
					must(k.ReconcileRun("run"))
					check()
					run, _ := backend.GetRun("run")
					turn, _ := k.GetTurn("turn")
					branch, _ := backend.GetBranch("main")
					if run.PendingCheckpointHash != "" || run.CurrentStepIndex != 0 || len(run.CreatedTurnNodes) != 0 ||
						turn.HeadTurnNodeHash != root || turn.UpdatedAtMs != 10 || branch.HeadTurnNodeHash != sibling {
						t.Fatal("adopted another checkpoint")
					}
					must(k.CreateTurn("child", "thread", "main", "turn", root))
					return
				}
				must(k.SetBranchHead("main", root))
				clock.SetMs(24)
				requireErrCode(t, k.ReconcileRun("run"), "branch_updated_at_regressed")
				branch, _ := backend.GetBranch("main")
				run, _ := backend.GetRun("run")
				turn, _ := k.GetTurn("turn")
				if branch.HeadTurnNodeHash != root || branch.UpdatedAtMs != 25 || !reflect.DeepEqual(run, pending) || turn.HeadTurnNodeHash != root {
					t.Fatal("regressing recovery changed durable state")
				}
			}
			stateBefore, err := k.RecoveryState("run")
			must(err)
			switch scenario {
			case "same hash", "descendant", "already published", "rewound publication", "rewound publication with sibling":
				if stateBefore.LastTurnNodeHash != head || stateBefore.LastCompletedStepID != "step" ||
					!slices.Equal(stateBefore.ConsumedStagedResults, []kernel.StagedResult{staged, second}) ||
					!slices.Equal(stateBefore.UncommittedStagedResults, later) {
					t.Fatalf("incomplete checkpoint before reconciliation: %+v", stateBefore)
				}
			default:
				if stateBefore.LastTurnNodeHash != root || stateBefore.HasLastCompletedStepID ||
					len(stateBefore.ConsumedStagedResults) != 0 ||
					!slices.Equal(stateBefore.UncommittedStagedResults, append([]kernel.StagedResult{staged, second}, later...)) {
					t.Fatalf("unexpected checkpoint before publication: %+v", stateBefore)
				}
			}
			clock.SetMs(27)
			if scenario == "early" {
				clock.SetMs(9)
			}
			if scenario == "rewind" {
				var observed bool
				clock.observe = func() {
					turn, ok := k.GetTurn("turn")
					observed = ok && turn.HeadTurnNodeHash == root
				}
				must(writeWithClockCallback(t, func() error { return k.ReconcileRun("run") }))
				if !observed {
					t.Fatal("fresh recovery clock did not observe the previous Turn")
				}
			} else {
				must(k.ReconcileRun("run"))
			}
			if race, ok := k.Backend.(*siblingBeforeSwap); ok && race.publish != nil {
				t.Fatal("recovery skipped the expected CAS")
			}
			clock.SetMs(30)
			must(k.ReconcileRun("run"))
			run, _ := backend.GetRun("run")
			turn, _ := k.GetTurn("turn")
			branch, _ := backend.GetBranch("main")
			state, err := k.RecoveryState("run")
			must(err)
			wantBranchTime := int64(20)
			switch scenario {
			case "same hash", "descendant", "rewound publication", "rewound publication with sibling":
				wantBranchTime = 25
			case "lost CAS to same hash", "rewind", "rewind during CAS":
				wantBranchTime = 27
			}
			if branch.UpdatedAtMs != wantBranchTime || run.UpdatedAtMs != 20 || pending.UpdatedAtMs != 20 {
				t.Fatalf("unexpected stamps: branch %d, run %d, pending %d", branch.UpdatedAtMs, run.UpdatedAtMs, pending.UpdatedAtMs)
			}
			if turn.HeadTurnNodeHash != head || turn.UpdatedAtMs != 20 || branch.HeadTurnNodeHash != wantHead ||
				run.PendingCheckpointHash != "" || run.CurrentStepIndex != 1 || !slices.Equal(run.CreatedTurnNodes, []string{head}) ||
				!reflect.DeepEqual(state.ConsumedStagedResults, []kernel.StagedResult{staged, second}) || !reflect.DeepEqual(state.UncommittedStagedResults, later) {
				t.Fatalf("inconsistent checkpoint: %+v %+v", turn, run)
			}
			if scenario == "descendant" {
				requireErrCode(t, k.CompleteRun("run", staged.ObjectHash), kernel.ErrCheckpointLateralConflict)
				must(k.ReconcileRun("run"))
				after, _ := backend.GetRun("run")
				current, _ := k.GetTurn("turn")
				winner, _ := backend.GetBranch("main")
				children := backend.ListChildTurnNodes(head)
				if len(children) != 1 || children[0].Hash != wantHead || !reflect.DeepEqual(run, after) || current != turn || winner != branch {
					t.Fatal("reactive completion replaced the successor")
				}
			}
			must(k.CreateTurn("child", "thread", "main", "turn", head))
		})
	}
}

type observedPublisher struct {
	*kernel.InMemoryBackend
	onSnapshot func()
	before     func(kernel.TurnNode, *kernel.TurnTree) error
	after      func(string)
}

func (b *observedPublisher) GetBranch(id string) (kernel.Branch, bool) {
	branch, ok := b.InMemoryBackend.GetBranch(id)
	if observe := b.onSnapshot; observe != nil {
		b.onSnapshot = nil
		observe()
	}
	return branch, ok
}

func (b *observedPublisher) PublishCheckpoint(branch string, node kernel.TurnNode, tree *kernel.TurnTree, now int64) (bool, error) {
	if err := b.before(node, tree); err != nil {
		return false, err
	}
	ok, err := b.InMemoryBackend.PublishCheckpoint(branch, node, tree, now)
	if ok {
		b.after(node.Hash)
	}
	return ok, err
}

func TestCheckpointStagingPublication(t *testing.T) {
	for _, scenario := range []string{"retry", "shared node", "foreign winner", "same hash before reservation", "interrupted before swap"} {
		t.Run(scenario, func(t *testing.T) { checkCheckpointStaging(t, scenario) })
	}
}

func checkCheckpointStaging(t *testing.T, scenario string) {
	clock := kernel.NewManualClock(10)
	backend := &observedPublisher{InMemoryBackend: kernel.NewInMemoryBackend(clock)}
	k := kernel.NewKernel("scope", clock, backend)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(k.RegisterSchema(canonicalSchema()))
	thread, err := k.CreateThread("thread", "schema_main", "main")
	must(err)
	root := thread.RootTurnNodeHash
	must(k.CreateTurn("turn", "thread", "main", "", root))
	must(k.CreateRun("run", "turn", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
	staged := kernel.StagedResult{TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte{1}), Timestamp: 10, Status: kernel.StagedResultCompleted}
	must(k.StageResult("run", staged))
	check := func(head, position string, want ...kernel.StagedResult) {
		t.Helper()
		branch, _ := backend.GetBranch("main")
		state, err := k.RecoveryState("run")
		must(err)
		if position != root {
			if state.LastTurnNodeHash != position || !state.HasLastCompletedStepID ||
				state.LastCompletedStepID != "step" || !slices.Equal(state.ConsumedStagedResults, []kernel.StagedResult{staged}) {
				t.Errorf("missing committed checkpoint: %+v", state)
			}
		} else if state.LastTurnNodeHash != root || state.HasLastCompletedStepID || len(state.ConsumedStagedResults) != 0 {
			t.Errorf("unexpected checkpoint before publication: %+v", state)
		}
		if branch.HeadTurnNodeHash != head || !reflect.DeepEqual(state.UncommittedStagedResults, want) {
			t.Errorf("unexpected publication state: %+v %+v", branch, state)
		}
	}
	before, _ := backend.GetRun("run")
	clock.SetMs(20)
	if scenario == "same hash before reservation" || scenario == "interrupted before swap" {
		backend.before = func(kernel.TurnNode, *kernel.TurnTree) error { return nil }
		sibling := kernel.NewKernel("scope", clock, backend.InMemoryBackend)
		base, _ := backend.GetTurnNode(root)
		var winner string
		backend.onSnapshot = func() {
			current, _ := backend.GetRun("run")
			if current.PendingCheckpointHash != "" {
				t.Fatal("sibling must win before reservation")
			}
			winner, err = sibling.CommitSiblingCheckpoint("main", root, kernel.TurnNode{
				SchemaID: "schema_main", TurnTreeHash: base.TurnTreeHash,
				ConsumedStagedResults: []kernel.StagedResult{staged},
			})
			must(err)
		}
		want := kernel.ErrCheckpointLateralConflict
		if scenario == "interrupted before swap" {
			clock.SetMs(before.UpdatedAtMs)
			k.Backend = kernel.NewFaultInjectingBackend(backend, kernel.FaultPlan{Point: kernel.FaultPointMidCommit, Policy: kernel.FaultPolicyOnce})
			want = kernel.ErrPersistenceFaultInjected
		}
		_, err = k.CompleteStep("run", "step", "", base.TurnTreeHash)
		requireErrCode(t, err, want)
		k.Backend = backend
		must(k.ReconcileRun("run"))
		must(k.ReconcileRun("run"))
		check(winner, root, staged)
		run, _ := backend.GetRun("run")
		turn, _ := k.GetTurn("turn")
		if !reflect.DeepEqual(before, run) || turn.HeadTurnNodeHash != root {
			t.Fatal("the Run adopted the earlier sibling")
		}
		return
	}
	backend.before = func(kernel.TurnNode, *kernel.TurnTree) error {
		check(root, root, staged)
		return os.ErrPermission
	}
	if _, err := k.CompleteStep("run", "step", "", ""); err != os.ErrPermission {
		t.Fatalf("publisher error: %v", err)
	}
	check(root, root, staged)
	if run, _ := backend.GetRun("run"); !reflect.DeepEqual(before, run) {
		t.Errorf("publisher failure changed run: %+v", run)
	}
	must(k.ReconcileRun("run"))
	later := staged
	later.TaskID = "later"
	if scenario != "retry" {
		sibling := kernel.NewKernel("scope", clock, backend.InMemoryBackend)
		must(sibling.CreateBranch("other", "thread", root))
		var shared, winner string
		backend.before = func(node kernel.TurnNode, tree *kernel.TurnTree) error {
			backend.PutTurnTree(*tree)
			shared, err = sibling.CommitSiblingCheckpoint("other", root, node)
			must(err)
			check(root, root, staged)
			must(k.StageResult("run", later))
			if scenario == "foreign winner" {
				base, _ := backend.GetTurnNode(root)
				winner, err = sibling.CommitSiblingCheckpoint("main", root, base)
				must(err)
			}
			return os.ErrPermission
		}
		if _, err := k.CompleteStep("run", "step", "", ""); err != os.ErrPermission {
			t.Fatalf("publisher error: %v", err)
		}
		must(k.ReconcileRun("run"))
		must(k.ReconcileRun("run"))
		if scenario == "foreign winner" {
			check(winner, root, staged, later)
		} else {
			check(shared, shared, later)
		}
		return
	}
	backend.before = func(kernel.TurnNode, *kernel.TurnTree) error {
		check(root, root, staged)
		return k.StageResult("run", later)
	}
	backend.after = func(head string) { check(head, head, later) }
	head, err := k.CompleteStep("run", "step", "", "")
	must(err)
	must(k.ReconcileRun("run"))
	check(head, head, later)
	node, _ := backend.GetTurnNode(head)
	if !reflect.DeepEqual(node.ConsumedStagedResults, []kernel.StagedResult{staged}) {
		t.Fatalf("unexpected consumed staging: %+v", node)
	}
}

type archivalClock struct {
	*kernel.ManualClock
	observe func()
}

func (clock *archivalClock) NowMs() int64 {
	if observe := clock.observe; observe != nil {
		clock.observe = nil
		observe()
	}
	return clock.ManualClock.NowMs()
}

func writeWithClockCallback(t *testing.T, write func() error) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- write() }()
	select {
	case err := <-done:
		return err
	case <-time.After(2 * time.Second):
		t.Fatal("writer deadlocked during clock callback")
		return nil
	}
}

func TestRewindReleasesTrackedCheckpoint(t *testing.T) {
	for _, operation := range []string{"draft", "step", "sibling", "complete", "preempt", "checkpoint clock", "archive clock"} {
		t.Run(operation, func(t *testing.T) { checkArchivedCheckpoint(t, operation) })
	}
}

func checkArchivedCheckpoint(t *testing.T, operation string) {
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	clock := &archivalClock{ManualClock: kernel.NewManualClock(10)}
	backend := kernel.NewInMemoryBackend(clock)
	k := kernel.NewKernel("scope", clock, backend)
	must(k.RegisterSchema(canonicalSchema()))
	thread, err := k.CreateThread("thread", "schema_main", "main")
	must(err)
	root := thread.RootTurnNodeHash
	must(k.CreateTurn("first", "thread", "main", "", root))
	steps := []kernel.StepDeclaration{{ID: "a"}, {ID: "b"}, {ID: "c"}}
	must(k.CreateRun("old", "first", "main", "schema_main", root, steps))
	base, err := k.CompleteStep("old", "a", "", "")
	must(err)
	must(k.CreateTurn("second", "thread", "main", "", root))
	work := kernel.StagedResult{TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte{1}), Timestamp: 10, Status: kernel.StagedResultCompleted}
	must(k.StageResult("old", work))
	point := kernel.FaultPointAfterCommitBeforeAck
	if operation == "draft" || operation == "sibling" {
		point = kernel.FaultPointMidCommit
	}
	k.Backend = kernel.NewFaultInjectingBackend(backend, kernel.FaultPlan{Point: point, Policy: kernel.FaultPolicyOnce})
	switch operation {
	case "complete":
		err = k.CompleteRun("old", "")
	case "preempt":
		_, _, leaseErr := k.AcquireLease("old", "owner", 1)
		must(leaseErr)
		clock.SetMs(20)
		err = k.PreemptStaleRun("old", 20)
	default:
		_, err = k.CompleteStep("old", "b", "", "")
	}
	requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
	k.Backend = backend
	pending, _ := backend.GetRun("old")
	node, _ := backend.GetTurnNode(pending.PendingCheckpointHash)
	if operation == "sibling" {
		_, err = k.CommitSiblingCheckpoint("main", base, node)
		must(err)
	}
	nodes, last := []string{base}, "a"
	var consumed []kernel.StagedResult
	if operation != "draft" {
		nodes = append(nodes, pending.PendingCheckpointHash)
		consumed = []kernel.StagedResult{work}
		switch operation {
		case "complete":
			last = "c"
		case "step", "sibling", "checkpoint clock", "archive clock":
			last = "b"
		}
	}
	position := nodes[len(nodes)-1]
	checkProgress := func(uncommitted ...kernel.StagedResult) {
		t.Helper()
		state, err := k.RecoveryState("old")
		must(err)
		if state.LastTurnNodeHash != position || state.LastCompletedStepID != last ||
			!slices.Equal(state.ConsumedStagedResults, consumed) || !slices.Equal(state.UncommittedStagedResults, uncommitted) {
			t.Fatalf("wrong checkpoint for old Run: %+v", state)
		}
	}
	if operation == "draft" {
		checkProgress(work)
	} else {
		checkProgress()
	}
	clock.SetMs(30)
	if operation == "checkpoint clock" || operation == "archive clock" {
		other := kernel.NewKernel("scope", clock, backend)
		otherThread, err := other.CreateThread("other", "schema_main", "other")
		must(err)
		otherRoot := otherThread.RootTurnNodeHash
		must(other.CreateTurn("other", "other", "other", "", otherRoot))
		must(other.CreateRun("other", "other", "other", "schema_main", otherRoot, steps))
		rewind := func() error { return k.SetBranchHead("main", root) }
		complete := func() error {
			_, err := other.CompleteStep("other", "a", "", "")
			return err
		}
		var nested error
		called := false
		outer := complete
		clock.observe = func() {
			called = true
			nested = rewind()
		}
		if operation == "archive clock" {
			outer = rewind
			// The archive samples the Branch clock first and the Run clock second.
			clock.observe = func() {
				clock.observe = func() {
					called = true
					nested = complete()
				}
			}
		}
		must(writeWithClockCallback(t, outer))
		must(nested)
		state, err := other.RecoveryState("other")
		must(err)
		otherTurn, _ := other.GetTurn("other")
		otherBranch, _ := backend.GetBranch("other")
		if !called || state.LastCompletedStepID != "a" || state.LastTurnNodeHash == otherRoot ||
			otherTurn.HeadTurnNodeHash != state.LastTurnNodeHash || otherBranch.HeadTurnNodeHash != state.LastTurnNodeHash {
			t.Fatalf("independent checkpoint did not publish: %+v", state)
		}
	} else {
		must(k.SetBranchHead("main", root))
	}
	checkProgress()
	branch, _ := backend.GetBranch("main")
	branches := backend.ListBranchesByThread("thread")
	if branch.HeadTurnNodeHash != root || !slices.ContainsFunc(branches, func(b kernel.Branch) bool {
		return b.ArchivedFromBranchID == "main" && b.HeadTurnNodeHash == position
	}) {
		t.Fatal("incorrect archive or rewind target")
	}
	turn, _ := k.GetTurn("first")
	if turn.HeadTurnNodeHash != position || turn.UpdatedAtMs != pending.UpdatedAtMs {
		t.Fatalf("wrong archived Turn: %+v", turn)
	}
	must(k.SetBranchHead("main", base))
	old, _ := backend.GetRun("old")
	if old.Status != kernel.RunStatusFailed || old.PendingCheckpointHash != "" || old.PendingCheckpointKind != "" {
		t.Errorf("archived reservation survived: %+v", old)
	}
	if !slices.Equal(old.CreatedTurnNodes, nodes) || old.HasLease ||
		(operation == "preempt" && old.PreemptionReason != "stale_running_recovery") {
		t.Fatalf("incorrect archived Run: %+v", old)
	}
	must(k.CreateRun("new", "second", "main", "schema_main", base, steps))
	must(k.StageResult("new", work))
	head, err := k.CompleteStep("new", "a", node.EventHash, "")
	must(err)
	if head != pending.PendingCheckpointHash {
		t.Fatal("replacement must reproduce the pending hash")
	}
	state, err := k.RecoveryState("new")
	must(err)
	if len(state.UncommittedStagedResults) != 0 {
		t.Fatalf("replacement did not consume staging: %+v", state)
	}
	must(k.StageResult("new", work))
	for range 2 {
		must(k.ReconcileRun("old"))
		checkProgress()
		must(k.ReconcileRun("new"))
		state, err := k.RecoveryState("new")
		must(err)
		prior, _ := backend.GetRun("old")
		branch, _ := backend.GetBranch("main")
		if !reflect.DeepEqual(old, prior) || branch.HeadTurnNodeHash != head || state.LastTurnNodeHash != head ||
			!slices.Equal(state.ConsumedStagedResults, []kernel.StagedResult{work}) ||
			!slices.Equal(state.UncommittedStagedResults, []kernel.StagedResult{work}) {
			t.Fatalf("unexpected replacement recovery: %+v %+v", prior, state)
		}
	}
}

func TestPublishedCheckpointWithoutStaging(t *testing.T) {
	for _, operation := range []string{"step", "complete", "preempt"} {
		t.Run(operation, func(t *testing.T) {
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			clock := kernel.NewManualClock(10)
			backend := kernel.NewInMemoryBackend(clock)
			k := kernel.NewKernel("scope", clock, backend)
			must(k.RegisterSchema(canonicalSchema()))
			thread, err := k.CreateThread("thread", "schema_main", "main")
			must(err)
			root := thread.RootTurnNodeHash
			must(k.CreateTurn("turn", "thread", "main", "", root))
			must(k.CreateRun("run", "turn", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
			k.Backend = kernel.NewFaultInjectingBackend(backend, kernel.FaultPlan{Point: kernel.FaultPointAfterCommitBeforeAck, Policy: kernel.FaultPolicyOnce})
			switch operation {
			case "step":
				_, err = k.CompleteStep("run", "step", "", "")
			case "complete":
				err = k.CompleteRun("run", k.PutObject("text/plain", []byte{1}))
			case "preempt":
				_, _, leaseErr := k.AcquireLease("run", "owner", 1)
				must(leaseErr)
				clock.SetMs(20)
				err = k.PreemptStaleRun("run", 20)
			}
			requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
			branch, _ := backend.GetBranch("main")
			raw, _ := backend.GetRun("run")
			before, err := k.RecoveryState("run")
			must(err)
			if branch.HeadTurnNodeHash == root || before.LastTurnNodeHash != branch.HeadTurnNodeHash ||
				len(raw.CreatedTurnNodes) != 0 || raw.CurrentStepIndex != 0 ||
				before.HasLastCompletedStepID != (operation != "preempt") ||
				len(before.UncommittedStagedResults) != 0 || len(before.ConsumedStagedResults) != 0 {
				t.Fatalf("inconsistent publication: %+v %+v", raw, before)
			}
			k.Backend = backend
			must(k.ReconcileRun("run"))
			must(k.ReconcileRun("run"))
			after, err := k.RecoveryState("run")
			must(err)
			if !reflect.DeepEqual(before, after) {
				t.Fatalf("reconciliation changed recovery: %+v %+v", before, after)
			}
		})
	}
}

func TestMidCommitUsesAdmittedTime(t *testing.T) {
	for _, scenario := range []string{"draft tree", "existing tree"} {
		t.Run(scenario, func(t *testing.T) {
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			clock := kernel.NewManualClock(10)
			storageClock := &archivalClock{ManualClock: kernel.NewManualClock(10)}
			backend := kernel.NewInMemoryBackend(storageClock)
			k := kernel.NewKernel("scope", clock, backend)
			must(k.RegisterSchema(canonicalSchema()))
			thread, err := k.CreateThread("thread", "schema_main", "main")
			must(err)
			root := thread.RootTurnNodeHash
			must(k.CreateTurn("turn", "thread", "main", "", root))
			must(k.CreateRun("run", "turn", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
			staged := kernel.StagedResult{TaskID: "task", ObjectType: "message", ObjectHash: k.PutObject("text/plain", []byte{1}), Timestamp: 10, Status: kernel.StagedResultCompleted}
			must(k.StageResult("run", staged))
			var treeHash string
			wantTreeTime := int64(20)
			if scenario == "existing tree" {
				base, _ := backend.GetTurnNode(root)
				treeHash = base.TurnTreeHash
				wantTreeTime = 10
			}

			fault := kernel.NewFaultInjectingBackend(backend, kernel.FaultPlan{Point: kernel.FaultPointMidCommit, Policy: kernel.FaultPolicyOnce})
			k.Backend = fault
			clock.SetMs(20)
			storageClock.SetMs(30)
			storageClock.observe = func() { t.Error("mid-commit write sampled the backend clock") }
			_, err = k.CompleteStep("run", "step", "", treeHash)
			storageClock.observe = nil
			requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
			pending, _ := backend.GetRun("run")
			head := pending.PendingCheckpointHash
			node, found := backend.GetTurnNode(head)
			if !fault.Consumed() || !found || node.PreviousTurnNodeHash != root || node.CreatedAtMs != 20 {
				t.Fatalf("missing or incorrectly stamped pending checkpoint: %+v", node)
			}
			tree, found := backend.GetTurnTree(node.TurnTreeHash)
			if !found || tree.CreatedAtMs != wantTreeTime || (treeHash != "" && tree.Hash != treeHash) {
				t.Fatalf("unexpected pending tree: %+v", tree)
			}
			branch, _ := backend.GetBranch("main")
			turn, _ := k.GetTurn("turn")
			state, err := k.RecoveryState("run")
			must(err)
			if branch.HeadTurnNodeHash != root || turn.HeadTurnNodeHash != root || !slices.Equal(state.UncommittedStagedResults, []kernel.StagedResult{staged}) {
				t.Fatalf("interruption published the checkpoint: %+v %+v %+v", branch, turn, state)
			}

			clock.SetMs(40)
			k = kernel.NewKernel("scope", clock, backend)
			must(k.ReconcileRun("run"))
			must(k.ReconcileRun("run"))
			run, _ := backend.GetRun("run")
			branch, _ = backend.GetBranch("main")
			turn, _ = k.GetTurn("turn")
			state, err = k.RecoveryState("run")
			must(err)
			if run.PendingCheckpointHash != "" || !slices.Equal(run.CreatedTurnNodes, []string{head}) ||
				branch.HeadTurnNodeHash != head || turn.HeadTurnNodeHash != head || turn.UpdatedAtMs != 20 ||
				state.LastCompletedStepID != "step" || len(state.UncommittedStagedResults) != 0 || !slices.Equal(state.ConsumedStagedResults, []kernel.StagedResult{staged}) {
				t.Fatalf("unexpected recovered checkpoint: %+v %+v %+v %+v", run, branch, turn, state)
			}
		})
	}
}

func TestRunAdmissionAfterClockCallback(t *testing.T) {
	for _, scenario := range []string{"competing run", "reclaimed turn"} {
		t.Run(scenario, func(t *testing.T) {
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			clock := &archivalClock{ManualClock: kernel.NewManualClock(10)}
			backend := kernel.NewInMemoryBackend(clock)
			k := kernel.NewKernel("scope", clock, backend)
			must(k.RegisterSchema(canonicalSchema()))
			thread, err := k.CreateThread("thread", "schema_main", "main")
			must(err)
			root := thread.RootTurnNodeHash
			must(k.CreateTurn("turn", "thread", "main", "", root))
			start := func(id, turn string) error {
				return k.CreateRun(id, turn, "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}})
			}

			var callbackErr error
			want := kernel.ErrBranchAlreadyActive
			if scenario == "reclaimed turn" {
				must(start("source", "turn"))
				_, err = k.CompleteStep("source", "step", "", "")
				must(err)
				must(k.CompleteRun("source", ""))
				must(k.SetBranchHead("main", root))
				clock.observe = func() { _, callbackErr = k.Reclaim() }
				want = "kernel_runtime_missing_turn"
			} else {
				clock.observe = func() { callbackErr = start("winner", "turn") }
			}
			err = writeWithClockCallback(t, func() error { return start("attempt", "turn") })
			must(callbackErr)
			requireErrCode(t, err, want)
			if _, stored := backend.GetRun("attempt"); stored {
				t.Fatal("rejected run persisted")
			}
			_, retained := k.GetTurn("turn")
			if scenario == "reclaimed turn" {
				if retained {
					t.Fatal("unreachable turn survived reclamation")
				}
				must(start("attempt", "untracked"))
			} else {
				winner, ok := backend.GetRun("winner")
				if !retained || !ok || winner.Status != kernel.RunStatusRunning {
					t.Fatal("competing run lost its turn or active status")
				}
				must(k.CompleteRun("winner", ""))
				must(start("attempt", "turn"))
			}
		})
	}
}
