# Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import json
from pathlib import Path

import pytest

from tuvren_kernel.backend import InMemoryBackend
from tuvren_kernel.errors import KernelRuntimeError
from tuvren_kernel.fault_injection import INJECTED_FAULT_CODE, FaultInjectingBackend
from tuvren_kernel.runtime import RuntimeKernel

FIXTURE = json.loads(
    (
        Path(__file__).resolve().parents[3]
        / "spec/conformance/kernel/fixtures/lineage/turn-order.json"
    ).read_text()
)
INPUT = FIXTURE["input"]
CASES = [(name, variant) for name, variants in INPUT["matrix"].items() for variant in variants]


def setup_kernel(now):
    kernel = RuntimeKernel(InMemoryBackend(now=now))
    kernel.schema.register(
        {
            "schemaId": "schema",
            "paths": [{"path": "messages", "collection": "ordered"}],
            "incorporationRules": [{"objectType": "message", "targetPath": "messages"}],
        }
    )
    thread = kernel.thread.create(INPUT["threadId"], "schema", "main")
    return kernel, thread["rootTurnNodeHash"]


def start(kernel, turn):
    kernel.run.create(
        turn["turnId"],
        turn["turnId"],
        turn["branchId"],
        "schema",
        turn["headTurnNodeHash"],
        [{"id": "step", "deterministic": False, "sideEffects": False}],
    )


@pytest.mark.parametrize(("name", "variant"), CASES)
def test_ordered_histories(name, variant):
    assert len(CASES) == 25
    now = 0
    kernel, root = setup_kernel(lambda: now)
    nodes = {"R": root}
    thread = INPUT["threadId"]
    ids = INPUT["variants"][variant]["ids"]
    expected = {}
    for action in INPUT["histories"][name]:
        now = INPUT["tieMs"] if INPUT["variants"][variant]["tied"] else action["atMs"]
        key = ids[action.get("slot", 0)]
        label = action["node"]
        try:
            match action["action"]:
                case "create":
                    parent = None if action["parent"] is None else ids[action["parent"]]
                    if name == "archived" and variant == "descending" and action["slot"] == 2:
                        ranked = max(
                            expected.values(), key=lambda t: (t["createdAtMs"], t["turnId"])
                        )
                        assert ranked["turnId"] != parent
                        with pytest.raises(KernelRuntimeError) as rejected:
                            kernel.turn.create(
                                key, thread, action["branch"], ranked["turnId"], nodes[label]
                            )
                        assert (
                            rejected.value.code
                            == "kernel_runtime_turn_parent_not_immediate_predecessor"
                        )
                        assert kernel.turn.get(key) is None
                    kernel.turn.create(key, thread, action["branch"], parent, nodes[label])
                    expected[key] = {
                        "turnId": key,
                        "threadId": thread,
                        "branchId": action["branch"],
                        "parentTurnId": parent,
                        "startTurnNodeHash": nodes[label],
                        "headTurnNodeHash": nodes[label],
                        "createdAtMs": now,
                        "updatedAtMs": now,
                    }
                case "checkpoint":
                    start(kernel, expected[key])
                    nodes[label] = kernel.run.complete_step(key, "step")["turnNodeHash"]
                    kernel.run.complete(key, "completed")
                    expected[key].update(headTurnNodeHash=nodes[label], updatedAtMs=now)
                case "fork":
                    kernel.branch.create("fork", thread, nodes[label])
                case "updateHead":
                    kernel.turn.update_head(key, nodes[label])
                case _:
                    pytest.fail(f"unexpected action {action}")
        except KernelRuntimeError as error:
            assert error.code == action["error"]
        else:
            assert "error" not in action
        assert kernel.backend.list_turns() == list(expected.values())
        for turn_id in ids:
            turn = kernel.turn.get(turn_id)
            if turn_id not in expected:
                assert turn is None
            else:
                assert turn == {
                    k: v
                    for k, v in expected[turn_id].items()
                    if k not in ("createdAtMs", "updatedAtMs")
                }
    assert [ids.index(t["turnId"]) for t in kernel.turn.list_by_thread(thread)] == FIXTURE[
        "expected"
    ]["committedSlots"][name]


def test_checkpoint_rejection_is_atomic():
    now = 10
    kernel, root = setup_kernel(lambda: now)
    backend = kernel.backend
    parent = kernel.turn.create("parent", INPUT["threadId"], "main", None, root)
    RuntimeKernel(backend).turn.create("child", INPUT["threadId"], "main", "parent", root)
    start(kernel, parent)
    kernel.staging.stage("parent", b"message", "task", "message", "completed")

    def snapshot():
        return (
            backend.list_turns(),
            backend.get_branch("main"),
            backend.get_run("parent"),
            backend.list_staged("parent"),
            backend.list_node_hashes(),
            backend.list_tree_hashes(),
            backend.list_object_hashes(),
        )

    before = snapshot()
    with pytest.raises(KernelRuntimeError) as error:
        kernel.run.complete_step("parent", "step")
    assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
    assert snapshot() == before
    now = 9
    with pytest.raises(KernelRuntimeError) as error:
        kernel.turn.update_head("child", root)
    assert error.value.code == "turn_updated_at_regressed"
    assert snapshot() == before
    now = 11
    kernel.turn.update_head("child", root)
    assert backend.get_turn("child")["updatedAtMs"] == 11


@pytest.mark.parametrize("blocked", [False, True])
def test_reconcile_revalidates_pending_turn(blocked):
    kernel, root = setup_kernel(lambda: 10)
    parent = kernel.turn.create("parent", INPUT["threadId"], "main", None, root)
    start(kernel, parent)
    kernel = RuntimeKernel(FaultInjectingBackend(kernel.backend, "midCommit"))
    with pytest.raises(KernelRuntimeError) as fault:
        kernel.run.complete_step("parent", "step")
    assert fault.value.code == INJECTED_FAULT_CODE
    pending = kernel.backend.get_run("parent")
    head = pending["pendingCheckpoint"]["nodeHash"]
    if blocked:
        kernel.turn.create("child", INPUT["threadId"], "main", "parent", root)
        with pytest.raises(KernelRuntimeError) as error:
            kernel.run.reconcile("parent")
        assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
        assert kernel.backend.get_run("parent") == pending
        head = root
    else:
        kernel.run.reconcile("parent")
    assert kernel.turn.get("parent")["headTurnNodeHash"] == head
    assert kernel.branch.get("main")["headTurnNodeHash"] == head
