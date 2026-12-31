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
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from tuvren_kernel.backend import InMemoryBackend, RuntimeBackend, create_scoped_backend_pair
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


def setup_kernel(now, backend=None):
    kernel = RuntimeKernel(backend or InMemoryBackend(now=now))
    kernel.schema.register(
        {
            "schemaId": "schema",
            "paths": [{"path": "messages", "collection": "ordered"}],
            "incorporationRules": [{"objectType": "message", "targetPath": "messages"}],
        }
    )
    thread = kernel.thread.create(INPUT["threadId"], "schema", "main")
    return kernel, thread["rootTurnNodeHash"]


def start(kernel, turn, lease_duration_ms=None):
    kernel.run.create(
        turn["turnId"],
        turn["turnId"],
        turn["branchId"],
        "schema",
        turn["headTurnNodeHash"],
        [{"id": "step", "deterministic": False, "sideEffects": False}],
        lease_duration_ms=lease_duration_ms,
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


def test_opaque_scope_and_turn_keys_remain_disjoint_through_reclamation():
    left, right = create_scoped_backend_pair("a", "a\x1fb")
    a, root_a = setup_kernel(left.now, left)
    b, root_b = setup_kernel(right.now, right)
    thread = INPUT["threadId"]
    opaque = "b\x1fc"
    right_turn = b.turn.create("c", thread, "main", None, root_b)
    assert a.turn.get(opaque) is None
    assert a.turn.list_by_thread(thread) == []
    left_turn = a.turn.create(opaque, thread, "main", None, root_a)
    start(b, right_turn)
    head = b.run.complete_step("c", "step")["turnNodeHash"]
    b.run.complete("c", "completed")
    a.maintenance.reclaim()
    assert a.turn.list_by_thread(thread) == [left_turn]
    assert a.turn.get(opaque) == left_turn
    assert b.turn.list_by_thread(thread) == [{**right_turn, "headTurnNodeHash": head}]
    assert b.turn.get("c")["headTurnNodeHash"] == head
    assert right.get_node(head) is not None


def test_reject_empty_identifiers_before_publication():
    kernel, root = setup_kernel(lambda: 10)
    for key, parent, code in [
        ("", None, "invalid_turn_id"),
        ("child", "", "invalid_parent_turn_id"),
    ]:
        with pytest.raises(KernelRuntimeError) as error:
            kernel.turn.create(key, INPUT["threadId"], "main", parent, root)
        assert error.value.code == code
        assert kernel.backend.list_turns() == []
    kernel.turn.create(" ", INPUT["threadId"], "main", None, root)


class InterruptedTurnBackend(InMemoryBackend):
    interrupt = False
    publish = None

    def publish_checkpoint(self, branch_id, node, tree, admitted_at):
        publish, self.publish = self.publish, None
        if publish is not None:
            publish(node, tree)
        return super().publish_checkpoint(branch_id, node, tree, admitted_at)

    def put_turn(self, turn_id, record):
        if self.interrupt:
            self.interrupt = False
            raise OSError("interrupted Turn write")
        super().put_turn(turn_id, record)


@pytest.mark.parametrize("winner_kind", ["sibling", "shared", "same", "successor"])
def test_checkpoint_publication_race(winner_kind):
    now = 10
    backend = InterruptedTurnBackend(now=lambda: now)
    kernel, root = setup_kernel(backend.now, backend)
    thread = INPUT["threadId"]
    turn = kernel.turn.create("parent", thread, "main", None, root)
    start(kernel, turn, lease_duration_ms=5)
    staged = [
        kernel.staging.stage("parent", task.encode(), task, "message", "completed")["stagedResult"]
        for task in ("first", "second")
    ]
    before = backend.get_run("parent")
    now = 11
    winner = None
    pending = None

    def publish(node, tree):
        nonlocal winner, pending
        pending = backend.get_run("parent")["pendingCheckpoint"]
        with pytest.raises(KernelRuntimeError) as renewal:
            kernel.run.renew_lease("parent", "owner:parent", before["lease"]["token"], 100)
        assert renewal.value.code == "kernel_runtime_run_pending_checkpoint"
        with pytest.raises(KernelRuntimeError) as recovery:
            kernel.run.reconcile("parent")
        assert recovery.value.code == "kernel_runtime_run_pending_checkpoint"
        assert kernel.node.get(pending["nodeHash"]) is None
        assert backend.get_tree(node["turnTreeHash"]) is None
        if winner_kind != "sibling":
            branch = (
                kernel.branch.create("other", thread, root)
                if winner_kind == "shared"
                else kernel.branch.get("main")
            )
            backend.put_tree(node["turnTreeHash"], tree)
            winner = kernel.checkpoint(
                {"runId": "other", "schemaId": "schema"},
                branch,
                node["turnTreeHash"],
                node["eventHash"],
                node["consumedStagedResults"],
            )
            assert winner == pending["nodeHash"]
            if winner_kind == "same":
                return
        winner = kernel.checkpoint(
            {"runId": "other", "schemaId": "schema"},
            kernel.branch.get("main"),
            backend.get_node(root)["turnTreeHash"],
            kernel.store.put(b"sibling"),
            [],
        )

    backend.publish = publish
    if winner_kind in ("same", "successor"):
        head = kernel.run.complete_step("parent", "step")["turnNodeHash"]
        assert not kernel.run.reconcile("parent")["reconciled"]
        run = backend.get_run("parent")
        assert run["pendingCheckpoint"] is None
        assert run["currentStepIndex"] == 1
        assert run["createdTurnNodes"] == [head]
        assert kernel.branch.get("main")["headTurnNodeHash"] == winner
        assert kernel.turn.get("parent")["headTurnNodeHash"] == head
        assert kernel.staging.current("parent") == []
        assert backend.get_node(head)["consumedStagedResults"] == staged
        assert run["lease"] == before["lease"]
        renewed = kernel.run.renew_lease("parent", "owner:parent", before["lease"]["token"], 100)
        assert renewed["expiresAtMs"] == 111
        return
    for attempt in (
        lambda: kernel.run.complete_step("parent", "step"),
        lambda: kernel.run.preempt_stale("parent"),
    ):
        with pytest.raises(KernelRuntimeError) as error:
            attempt()
        assert error.value.code == "kernel_runtime_checkpoint_lateral_conflict"
        assert not kernel.run.reconcile("parent")["reconciled"]
        assert backend.get_run("parent") == before
        now = 20
        if winner_kind == "shared":
            assert kernel.branch.get("other")["headTurnNodeHash"] == pending["nodeHash"]
            assert kernel.node.get(pending["nodeHash"])["consumedStagedResults"] == staged
            assert backend.get_tree(pending["nodeIdentity"]["turnTreeHash"]) is not None
        else:
            with pytest.raises(KernelRuntimeError) as missing:
                kernel.branch.create("lost", thread, pending["nodeHash"])
            assert missing.value.code == "kernel_runtime_missing_turn_node"
            assert kernel.node.get(pending["nodeHash"]) is None
            assert backend.get_tree(pending["nodeIdentity"]["turnTreeHash"]) is None
        assert kernel.branch.get("main")["headTurnNodeHash"] == winner
        assert kernel.turn.get("parent") == turn
        assert kernel.staging.current("parent") == staged
    kernel.turn.create("child", thread, "main", "parent", root)


@pytest.mark.parametrize("after_branch", [False, True])
@pytest.mark.parametrize("distinct", [False, True])
def test_reconcile_reserves_pending_turn_after_reclamation(after_branch, distinct):
    now = 10
    backend = InterruptedTurnBackend(now=lambda: now)
    kernel, root = setup_kernel(backend.now, backend)
    thread = INPUT["threadId"]
    old = root
    if distinct:
        first = kernel.turn.create("first", thread, "main", None, root)
        start(kernel, first)
        old = kernel.run.complete_step("first", "step")["turnNodeHash"]
        kernel.run.complete("first", "completed")
        kernel.branch.set_head("main", root)
    now = 20
    parent = kernel.turn.create("parent", thread, "main", None, root)
    kernel.turn.update_head("parent", old)
    start(kernel, parent)
    staged = kernel.staging.stage("parent", b"message", "task", "message", "completed")
    if after_branch:
        backend.interrupt = True
        with pytest.raises(OSError, match="interrupted Turn write"):
            kernel.run.complete_step("parent", "step")
    else:
        faulting = RuntimeKernel(FaultInjectingBackend(backend, "midCommit"))
        with pytest.raises(KernelRuntimeError) as fault:
            faulting.run.complete_step("parent", "step")
        assert fault.value.code == INJECTED_FAULT_CODE
    pending = backend.get_run("parent")
    head = pending["pendingCheckpoint"]["nodeHash"]
    assert kernel.branch.get("main")["headTurnNodeHash"] == (head if after_branch else root)
    assert kernel.turn.get("parent")["headTurnNodeHash"] == old
    for retry in (
        lambda: kernel.run.complete_step("parent", "step"),
        lambda: kernel.staging.stage("parent", b"late", "late", "message", "completed"),
    ):
        with pytest.raises(KernelRuntimeError) as error:
            retry()
        assert error.value.code == "kernel_runtime_run_pending_checkpoint"
    kernel.branch.create("fork", thread, root)
    for branch in ("main", "fork"):
        with pytest.raises(KernelRuntimeError) as error:
            kernel.turn.create("child", thread, branch, "parent", old)
        assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
    with pytest.raises(KernelRuntimeError) as error:
        kernel.turn.create("arrival", thread, "main", None, head)
    assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
    with pytest.raises(KernelRuntimeError) as error:
        kernel.turn.update_head("parent", head)
    assert error.value.code == "kernel_runtime_run_pending_checkpoint"
    if distinct:
        kernel.turn.create("independent", thread, "fork", "first", old)
    orphan = kernel.store.put(b"unrelated")
    now += 100_000_000
    kernel.maintenance.reclaim()
    assert not backend.has_object(orphan)
    assert backend.has_object(staged["objectHash"])
    assert backend.get_run("parent") == pending
    assert kernel.turn.get("parent")["headTurnNodeHash"] == old
    assert kernel.staging.current("parent") == ([] if after_branch else [staged["stagedResult"]])
    assert kernel.run.reconcile("parent")["pendingMessageCommitted"]
    assert not kernel.run.reconcile("parent")["reconciled"]
    assert kernel.turn.get("parent")["headTurnNodeHash"] == head
    assert kernel.branch.get("main")["headTurnNodeHash"] == head
    assert kernel.staging.current("parent") == []
    assert backend.get_node(head)["consumedStagedResults"] == [staged["stagedResult"]]
    assert backend.get_run("parent")["createdTurnNodes"] == [head]
    assert backend.get_run("parent")["pendingCheckpoint"] is None
    kernel.staging.stage("parent", b"next", "next", "message", "completed")
    kernel.run.complete("parent", "completed")
    final = kernel.turn.get("parent")["headTurnNodeHash"]
    kernel.turn.create("child", thread, "main", "parent", final)
    if distinct:
        kernel.maintenance.reclaim()
        assert backend.get_node(old) is None


@pytest.mark.parametrize(
    "scenario",
    [
        "early",
        "late",
        "same hash",
        "descendant",
        "rewind",
        "sibling",
        "after branch",
        "already published",
    ],
)
def test_interrupted_turn_publication(scenario):
    now = 10
    backend = InterruptedTurnBackend(now=lambda: now)
    kernel, root = setup_kernel(backend.now, backend)
    thread = INPUT["threadId"]
    turn = kernel.turn.create("parent", thread, "main", None, root)
    start(kernel, turn)
    now = 20
    staged = kernel.staging.stage("parent", b"message", "task", "message", "completed")
    if scenario == "after branch":
        backend.interrupt = True
        with pytest.raises(OSError, match="interrupted Turn write"):
            kernel.run.complete_step("parent", "step")
    else:
        point = "afterCommitBeforeAck" if scenario == "already published" else "midCommit"
        faulting = RuntimeKernel(FaultInjectingBackend(backend, point))
        with pytest.raises(KernelRuntimeError) as fault:
            faulting.run.complete_step("parent", "step")
        assert fault.value.code == INJECTED_FAULT_CODE
    head = backend.get_run("parent")["pendingCheckpoint"]["nodeHash"]
    now = 25
    expected_head = head
    if scenario in ("same hash", "descendant", "rewind", "sibling"):
        node = backend.get_node(head)
        sibling = kernel.checkpoint(
            {"runId": "other", "schemaId": node["schemaId"]},
            kernel.branch.get("main"),
            node["turnTreeHash"],
            node["eventHash"],
            node["consumedStagedResults"] if scenario in ("same hash", "descendant") else [],
        )
        if scenario in ("same hash", "descendant"):
            assert sibling == head
            if scenario == "descendant":
                expected_head = kernel.checkpoint(
                    {"runId": "other", "schemaId": node["schemaId"]},
                    kernel.branch.get("main"),
                    node["turnTreeHash"],
                    None,
                    [],
                )
                assert expected_head != head
        else:
            with pytest.raises(KernelRuntimeError) as error:
                kernel.turn.create("child", thread, "main", "parent", root)
            assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
            with pytest.raises(KernelRuntimeError) as error:
                kernel.turn.update_head("parent", sibling)
            assert error.value.code == "kernel_runtime_run_pending_checkpoint"
            kernel.turn.create("independent", thread, "main", None, sibling)
            if scenario == "sibling":
                state = kernel.run.recover("parent")
                assert state["lastTurnNodeHash"] == root
                assert state["lastCompletedStepId"] is None
                assert state["consumedStagedResults"] == []
                assert state["uncommittedStagedResults"] == [staged["stagedResult"]]
                assert not kernel.run.reconcile("parent")["pendingMessageCommitted"]
                assert not kernel.run.reconcile("parent")["reconciled"]
                run = backend.get_run("parent")
                assert run["pendingCheckpoint"] is None
                assert run["currentStepIndex"] == 0
                assert run["createdTurnNodes"] == []
                with pytest.raises(KernelRuntimeError) as error:
                    kernel.run.complete_step("parent", "step")
                assert error.value.code == "kernel_runtime_checkpoint_lateral_conflict"
                assert backend.get_run("parent") == run
                assert kernel.turn.get("parent") == turn
                assert kernel.branch.get("main")["headTurnNodeHash"] == sibling
                assert kernel.staging.current("parent") == [staged["stagedResult"]]
                kernel.turn.create("child", thread, "main", "parent", root)
                return
            kernel.branch.set_head("main", root)
    state = kernel.run.recover("parent")
    published = scenario in ("same hash", "descendant", "after branch", "already published")
    assert state["lastTurnNodeHash"] == (head if published else root)
    assert state["lastCompletedStepId"] == ("step" if published else None)
    assert state["consumedStagedResults"] == ([staged["stagedResult"]] if published else [])
    assert state["uncommittedStagedResults"] == ([] if published else [staged["stagedResult"]])
    # A second write after lost acknowledgement would trip the interrupt.
    backend.interrupt = scenario == "already published"
    now = 9 if scenario == "early" else 27
    assert kernel.run.reconcile("parent")["pendingMessageCommitted"]
    now = 30
    assert not kernel.run.reconcile("parent")["reconciled"]
    assert kernel.turn.get("parent")["headTurnNodeHash"] == head
    assert backend.get_turn("parent")["updatedAtMs"] == 20
    assert kernel.branch.get("main")["headTurnNodeHash"] == expected_head
    run = backend.get_run("parent")
    assert run["pendingCheckpoint"] is None
    assert run["currentStepIndex"] == 1
    assert run["createdTurnNodes"] == [head]
    assert kernel.staging.current("parent") == []
    assert backend.get_node(head)["consumedStagedResults"] == [staged["stagedResult"]]
    backend.interrupt = False
    if scenario == "descendant":
        nodes = set(backend.list_node_hashes())
        with pytest.raises(KernelRuntimeError) as error:
            kernel.run.complete("parent", "completed", kernel.store.put(b"event"))
        assert error.value.code == "kernel_runtime_checkpoint_lateral_conflict"
        assert not kernel.run.reconcile("parent")["reconciled"]
        assert backend.get_run("parent") == run
        assert set(backend.list_node_hashes()) == nodes
        assert kernel.turn.get("parent")["headTurnNodeHash"] == head
        assert kernel.branch.get("main")["headTurnNodeHash"] == expected_head
    kernel.turn.create("child", thread, "main", "parent", head)


def test_publisher_cannot_invalidate_live_checkpoint():
    attempted = False

    def publish(node, tree):
        nonlocal attempted
        assert kernel.backend.get_run("parent")["pendingCheckpoint"]
        attempted = True
        with pytest.raises(KernelRuntimeError) as error:
            kernel.turn.create("child", INPUT["threadId"], "main", "parent", root)
        assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
        with pytest.raises(KernelRuntimeError) as error:
            kernel.turn.update_head("parent", root)
        assert error.value.code == "kernel_runtime_run_pending_checkpoint"

    backend = InterruptedTurnBackend(now=lambda: 10)
    kernel, root = setup_kernel(backend.now, backend)
    parent = kernel.turn.create("parent", INPUT["threadId"], "main", None, root)
    start(kernel, parent)
    backend.publish = publish
    head = kernel.run.complete_step("parent", "step")["turnNodeHash"]
    assert attempted
    assert kernel.turn.get("child") is None
    assert kernel.turn.get("parent")["headTurnNodeHash"] == head
    kernel.turn.create("child", INPUT["threadId"], "main", "parent", head)


def test_staging_and_head_are_published_together():
    class ObservedBackend(InMemoryBackend):
        def publish_checkpoint(self, branch_id, node, tree, admitted_at):
            assert kernel.branch.get(branch_id)["headTurnNodeHash"] == root
            assert kernel.staging.current("parent") == [staged]
            before = kernel.run.recover("parent")
            assert before["lastTurnNodeHash"] == root
            assert before["lastCompletedStepId"] is None
            assert before["consumedStagedResults"] == []
            assert before["uncommittedStagedResults"] == [staged]
            assert super().publish_checkpoint(branch_id, node, tree, admitted_at)

            def observe():
                assert kernel.branch.get(branch_id)["headTurnNodeHash"] == node["hash"]
                assert kernel.staging.current("parent") == []
                state = kernel.run.recover("parent")
                assert state["uncommittedStagedResults"] == []
                assert state["lastTurnNodeHash"] == node["hash"]
                assert state["lastCompletedStepId"] == "step"
                assert state["consumedStagedResults"] == [staged]
                assert kernel.node.get(node["hash"])["consumedStagedResults"] == [staged]

            reader.submit(observe).result(timeout=5)
            return True

    backend = ObservedBackend(now=lambda: 10)
    kernel, root = setup_kernel(backend.now, backend)
    parent = kernel.turn.create("parent", INPUT["threadId"], "main", None, root)
    start(kernel, parent)
    staged = kernel.staging.stage("parent", b"one", "task", "message", "completed")["stagedResult"]
    with ThreadPoolExecutor(max_workers=1) as reader:
        kernel.run.complete_step("parent", "step")


@pytest.mark.parametrize("interrupted", [False, True])
def test_matching_sibling_before_reservation_preserves_staging(interrupted):
    armed = False
    winner = None

    def clock():
        nonlocal armed, winner
        if armed:
            armed = False
            assert backend.get_run("parent")["pendingCheckpoint"] is None
            winner = kernel.checkpoint(
                {"runId": "other", "schemaId": "schema"},
                kernel.branch.get("main"),
                tree,
                None,
                [staged],
            )
        return 10

    backend = InMemoryBackend(now=clock)
    kernel, root = setup_kernel(clock, backend)
    parent = kernel.turn.create("parent", INPUT["threadId"], "main", None, root)
    start(kernel, parent)
    staged = kernel.staging.stage("parent", b"one", "task", "message", "completed")["stagedResult"]
    tree = backend.get_node(root)["turnTreeHash"]
    before = backend.get_run("parent")
    armed = True
    writer = RuntimeKernel(FaultInjectingBackend(backend, "midCommit")) if interrupted else kernel
    with pytest.raises(KernelRuntimeError) as error:
        writer.run.complete_step("parent", "step", tree_hash=tree)
    if interrupted:
        assert error.value.code == INJECTED_FAULT_CODE
    else:
        assert error.value.code == "kernel_runtime_checkpoint_lateral_conflict"
    for _ in range(2):
        kernel.run.reconcile("parent")
        assert backend.get_run("parent") == before
        assert kernel.branch.get("main")["headTurnNodeHash"] == winner
        assert kernel.turn.get("parent")["headTurnNodeHash"] == root
        state = kernel.run.recover("parent")
        assert state["lastTurnNodeHash"] == root
        assert state["consumedStagedResults"] == []
        assert state["uncommittedStagedResults"] == [staged]


def test_clock_child_before_admission_prevents_checkpoint():
    armed = False

    def clock():
        nonlocal armed
        if armed:
            armed = False
            kernel.turn.create("child", INPUT["threadId"], "main", "parent", root)
        return 10

    kernel, root = setup_kernel(clock)
    parent = kernel.turn.create("parent", INPUT["threadId"], "main", None, root)
    start(kernel, parent)
    armed = True
    with pytest.raises(KernelRuntimeError) as error:
        kernel.run.complete_step("parent", "step")
    assert error.value.code == "kernel_runtime_turn_head_has_dependent_turns"
    assert kernel.turn.get("child")["parentTurnId"] == "parent"
    assert kernel.turn.get("parent") == parent
    assert kernel.branch.get("main")["headTurnNodeHash"] == root
    assert kernel.backend.get_run("parent")["pendingCheckpoint"] is None


@pytest.mark.parametrize("task", ["first", "later"])
@pytest.mark.parametrize("sibling", [None, "same", "distinct"])
def test_reconciliation_after_rewind_keeps_later_work(task, sibling):
    class RewindingBackend(InMemoryBackend):
        interrupted = False

        def publish_checkpoint(self, branch_id, node, tree, admitted_at):
            assert super().publish_checkpoint(branch_id, node, tree, admitted_at)
            if self.interrupted:
                return True
            self.interrupted = True
            self.append_staged("parent", later)
            kernel.branch.set_head(branch_id, root)
            raise OSError("lost acknowledgement")

    backend = RewindingBackend(now=lambda: 10)
    kernel, root = setup_kernel(backend.now, backend)
    start(kernel, kernel.turn.create("parent", INPUT["threadId"], "main", None, root))
    first = kernel.staging.stage("parent", b"one", "first", "message", "completed")["stagedResult"]
    later = {**first, "taskId": task}
    with pytest.raises(OSError, match="lost acknowledgement"):
        kernel.run.complete_step("parent", "step")
    assert kernel.staging.current("parent") == [later]
    head = backend.get_run("parent")["pendingCheckpoint"]["nodeHash"]
    expected = root
    if sibling == "same":
        assert backend.compare_and_swap_branch_head("main", root, head)
        expected = head
    elif sibling == "distinct":
        expected = kernel.checkpoint(
            {"runId": "other", "schemaId": "schema"},
            kernel.branch.get("main"),
            backend.get_node(root)["turnTreeHash"],
            None,
            [],
        )
        assert expected != head
    for attempt in range(2):
        result = kernel.run.reconcile("parent")
        assert result["reconciled"] == (attempt == 0)
        assert result["pendingMessageCommitted"] is (True if attempt == 0 else None)
        state = kernel.run.recover("parent")
        assert kernel.branch.get("main")["headTurnNodeHash"] == expected
        assert kernel.turn.get("parent")["headTurnNodeHash"] == head
        assert state["lastTurnNodeHash"] == head
        assert state["lastCompletedStepId"] == "step"
        assert state["consumedStagedResults"] == [first]
        assert state["uncommittedStagedResults"] == [later]


@pytest.mark.parametrize("operation", ["step", "complete", "preempt"])
def test_published_checkpoint_without_staging(operation):
    now = 10
    backend = InMemoryBackend(now=lambda: now)
    kernel, root = setup_kernel(backend.now, backend)
    start(kernel, kernel.turn.create("parent", INPUT["threadId"], "main", None, root), 1)
    faulting = RuntimeKernel(FaultInjectingBackend(backend, "afterCommitBeforeAck"))
    with pytest.raises(KernelRuntimeError) as fault:
        if operation == "step":
            faulting.run.complete_step("parent", "step")
        elif operation == "complete":
            faulting.run.complete("parent", "completed", kernel.store.put(b"event"))
        else:
            now = 20
            faulting.run.preempt_stale("parent")
    assert fault.value.code == INJECTED_FAULT_CODE
    head = kernel.branch.get("main")["headTurnNodeHash"]
    assert head != root
    assert backend.get_run("parent")["createdTurnNodes"] == []
    assert backend.get_run("parent")["currentStepIndex"] == 0
    state = faulting.run.recover("parent")
    assert state["lastTurnNodeHash"] == head
    assert state["lastCompletedStepId"] == ("step" if operation == "step" else None)
    assert state["consumedStagedResults"] == []
    assert state["uncommittedStagedResults"] == []
    assert kernel.run.reconcile("parent")["pendingMessageCommitted"]
    assert not kernel.run.reconcile("parent")["reconciled"]
    assert kernel.run.recover("parent") == state


@pytest.mark.parametrize("operation", ["step", "complete", "empty", "renew"])
def test_reject_regressing_run_before_commit(operation):
    now = 100
    kernel, root = setup_kernel(lambda: now)
    backend = kernel.backend
    turn = kernel.turn.create("a", INPUT["threadId"], "main", None, root)
    now = 200
    start(kernel, turn, 100)
    if operation != "empty":
        kernel.staging.stage("a", b"message", "task", "message", "completed")

    def snapshot():
        return (
            backend.list_turns(),
            backend.get_branch("main"),
            backend.get_run("a"),
            backend.list_staged("a"),
            backend.list_node_hashes(),
            backend.list_tree_hashes(),
            backend.list_object_hashes(),
        )

    def write():
        if operation == "step":
            return kernel.run.complete_step("a", "step")
        if operation == "renew":
            lease = backend.get_run("a")["lease"]
            return kernel.run.renew_lease("a", lease["ownerId"], lease["token"], 200)
        return kernel.run.complete("a", "completed")

    before = snapshot()
    now = 150
    with pytest.raises(KernelRuntimeError) as error:
        write()
    assert error.value.code == "run_updated_at_regressed"
    assert snapshot() == before
    now = 200
    write()
    assert backend.get_run("a")["updatedAtMs"] == 200
    assert snapshot() != before


@pytest.mark.parametrize("operation", ["step", "complete", "preempt"])
def test_single_checkpoint_stamp(operation):
    samples = []
    kernel, root = setup_kernel(lambda: samples.pop(0) if samples else 100)
    backend = kernel.backend
    start(kernel, kernel.turn.create("a", INPUT["threadId"], "main", None, root), 1)
    kernel.staging.stage("a", b"message", "task", "message", "completed")
    samples.extend([120, 115, 80])
    if operation == "step":
        kernel.run.complete_step("a", "step")
    elif operation == "complete":
        kernel.run.complete("a", "completed")
    else:
        kernel.run.preempt_stale("a")
    head = backend.get_branch("main")["headTurnNodeHash"]
    node = backend.get_node(head)
    assert head != root
    assert backend.get_node_created_at(head) == 120
    assert backend.get_tree_created_at(node["turnTreeHash"]) == 120
    assert backend.get_run("a")["updatedAtMs"] == 120
    assert backend.get_turn("a")["updatedAtMs"] == 120
    if operation == "preempt":
        assert backend.get_object_created_at(node["eventHash"]) == 120
    assert samples == [115, 80]


def test_retained_turn_keeps_archive():
    kernel, root = setup_kernel(lambda: 100)
    thread = INPUT["threadId"]

    def rewind(key):
        start(kernel, kernel.turn.create(key, thread, "main", None, root))
        event = kernel.store.put(key.encode())
        kernel.run.complete(key, "completed", event)
        return kernel.branch.set_head("main", root)["archiveBranch"]

    orphan = rewind("orphan")
    archive = rewind("a")
    b = kernel.turn.create("b", thread, archive["branchId"], None, root)
    c = kernel.turn.create("c", thread, "main", "b", root)
    for _ in range(2):
        kernel.maintenance.reclaim()
        assert kernel.turn.get("c") == c
        assert kernel.turn.get("b") == b
        assert kernel.branch.get(b["branchId"]) == archive
        node = kernel.backend.get_node(archive["headTurnNodeHash"])
        assert node["previousTurnNodeHash"] == root
        assert kernel.backend.get_object(node["eventHash"]) == b"a"
        assert kernel.backend.get_branch(orphan["branchId"]) is None
        assert kernel.backend.get_node(orphan["headTurnNodeHash"]) is None
    kernel.turn.create("d", thread, "main", "c", root)


class ProtocolDelegate:
    def __init__(self, inner, missing=None):
        self.inner = inner
        self.missing = missing

    def __getattr__(self, name):
        if (
            name.startswith("_")
            or name == self.missing
            or (name != "scope" and not hasattr(RuntimeBackend, name))
        ):
            raise AttributeError(name)
        return getattr(self.inner, name)


@pytest.mark.parametrize("interrupt", [False, True])
def test_structural_backend_lifecycle(interrupt):
    now = 100
    backend = ProtocolDelegate(InMemoryBackend(now=lambda: now))
    kernel, root = setup_kernel(backend.now, backend)
    start(kernel, kernel.turn.create("a", INPUT["threadId"], "main", None, root))
    staged = kernel.staging.stage("a", b"work", "task", "message", "completed")["stagedResult"]
    now = 120
    if interrupt:
        writer = RuntimeKernel(FaultInjectingBackend(backend, "midCommit"))
        with pytest.raises(KernelRuntimeError) as fault:
            writer.run.complete_step("a", "step")
        assert fault.value.code == INJECTED_FAULT_CODE
        head = backend.get_run("a")["pendingCheckpoint"]["nodeHash"]
        assert writer.run.recover("a")["uncommittedStagedResults"] == [staged]
        now = 80
        assert kernel.run.reconcile("a")["pendingMessageCommitted"]
        assert not kernel.run.reconcile("a")["reconciled"]
    else:
        head = kernel.run.complete_step("a", "step")["turnNodeHash"]
    assert backend.get_run("a")["updatedAtMs"] == 120
    assert backend.get_turn("a")["updatedAtMs"] == 120
    assert backend.get_node_created_at(head) == 120
    assert backend.get_tree_created_at(backend.get_node(head)["turnTreeHash"]) == 120
    state = kernel.run.recover("a")
    assert state["lastTurnNodeHash"] == head
    assert state["consumedStagedResults"] == [staged]
    assert state["uncommittedStagedResults"] == []
    now = 120
    kernel.run.complete("a", "completed")
    assert backend.get_run("a")["status"] == "completed"


@pytest.mark.parametrize("method", ["publish_checkpoint", "run_write", "publication_read"])
@pytest.mark.parametrize("non_callable", [False, True])
def test_missing_publisher_rejected_at_configuration(method, non_callable):
    inner = InMemoryBackend()
    backend = ProtocolDelegate(inner, method)
    if non_callable:
        setattr(backend, method, 1)
    for construct in [RuntimeKernel, lambda b: FaultInjectingBackend(b, "midCommit")]:
        with pytest.raises(KernelRuntimeError) as error:
            construct(backend)
        assert error.value.code == "kernel_capability_unsupported"
    assert inner.list_all_runs() == []


@pytest.mark.parametrize("reclaim", [False, True], ids=["competing-run", "reclaimed-turn"])
def test_run_admission_after_clock_callback(reclaim):
    armed = False

    def clock():
        nonlocal armed
        if armed:
            armed = False
            if reclaim:
                kernel.maintenance.reclaim()
            else:
                create("winner")
        return 10

    kernel, root = setup_kernel(clock)
    kernel.turn.create("turn", INPUT["threadId"], "main", None, root)

    def create(run_id):
        steps = [{"id": "step", "deterministic": False, "sideEffects": False}]
        return kernel.run.create(run_id, "turn", "main", "schema", root, steps)

    if reclaim:
        create("source")
        kernel.run.complete_step("source", "step")
        kernel.run.complete("source", "completed")
        kernel.branch.set_head("main", root)

    armed = True
    with pytest.raises(KernelRuntimeError) as caught:
        create("attempt")
    assert caught.value.code == (
        "kernel_runtime_missing_turn" if reclaim else "kernel_runtime_branch_already_active"
    )
    assert kernel.backend.get_run("attempt") is None
    active = [
        run["runId"]
        for run in kernel.backend.list_runs_for_branch("main")
        if run["status"] == "running"
    ]
    assert active == ([] if reclaim else ["winner"])
    if reclaim:
        assert kernel.turn.get("turn") is None
        kernel.turn.create("turn", INPUT["threadId"], "main", None, root)
    else:
        kernel.run.complete("winner", "completed")
    assert create("attempt")["status"] == "running"
