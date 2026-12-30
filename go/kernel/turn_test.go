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

func TestReconcileRevalidatesPendingTurn(t *testing.T) {
	for _, blocked := range []bool{false, true} {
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
		must(k.CreateTurn("turn", "thread", "main", "", root))
		must(k.CreateRun("run", "turn", "main", "schema_main", root, []kernel.StepDeclaration{{ID: "step"}}))
		k.Backend = kernel.NewFaultInjectingBackend(k.Backend, kernel.FaultPlan{Point: kernel.FaultPointMidCommit, Policy: kernel.FaultPolicyOnce})
		_, err = k.CompleteStep("run", "step", "", "")
		requireErrCode(t, err, kernel.ErrPersistenceFaultInjected)
		pending, _ := k.Backend.GetRun("run")
		if pending.PendingCheckpointHash == "" {
			t.Fatal("missing pending checkpoint")
		}
		want := pending.PendingCheckpointHash
		if blocked {
			must(k.CreateTurn("child", "thread", "main", "turn", root))
			requireErrCode(t, k.ReconcileRun("run"), "kernel_runtime_turn_head_has_dependent_turns")
			if run, _ := k.Backend.GetRun("run"); !reflect.DeepEqual(run, pending) {
				t.Fatal("rejected reconciliation modified run")
			}
			want = root
		} else {
			must(k.ReconcileRun("run"))
		}
		turn, _ := k.GetTurn("turn")
		branch, _ := k.Backend.GetBranch("main")
		if turn.HeadTurnNodeHash != want || branch.HeadTurnNodeHash != want {
			t.Fatal("inconsistent checkpoint heads")
		}
	}
}
