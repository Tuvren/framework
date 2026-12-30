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

"""A fault-injecting `RuntimeBackend` decorator for milestone M3's restart-
recovery conformance surface.

The in-memory backend normally publishes the tree, node and Branch head
in one swap. This decorator can deliberately persist only the immutable
prefix to simulate an interruption during publication.

- `beforeCommit` fires before `put_node` is even attempted: the checkpoint's
  TurnNode is never written, so recovery afterward sees the checkpoint as
  entirely absent.
- `midCommit` fires immediately after `put_node` durably commits, before
  the head advances or staging clears. This leaves genuinely partial backend
  state -- the TurnNode object exists, but the branch head has not advanced
  and staging has not cleared -- for `RunOps.reconcile` to roll forward.
- `afterCommitBeforeAck` fires after checkpoint publication completes, i.e. after all
  three checkpoint writes are durable: backend state is already fully
  committed: only the caller's acknowledgment (returning from
  `RunOps.complete_step`, and `RunOps` finishing its own run-record
  bookkeeping) never happens.

Every other `RuntimeBackend` method passes straight through to `inner`
unmodified.
"""

from __future__ import annotations

import threading
from contextlib import AbstractContextManager, nullcontext
from typing import Any, Literal

from tuvren_kernel.backend import CheckpointPublisher, RuntimeBackend
from tuvren_kernel.errors import KernelRuntimeError

FaultPoint = Literal["beforeCommit", "midCommit", "afterCommitBeforeAck"]
FaultPolicy = Literal["once", "always"]

# Normative per the M3 worker brief and both restart-recovery conformance
# plans' `injectedErrorCode` assertions.
INJECTED_FAULT_CODE = "kernel_persistence_fault_injected"


class FaultInjectingBackend:
    """Wraps a `RuntimeBackend`, injecting `kernel_persistence_fault_injected`
    at a chosen point in the Section 5.5 checkpoint write sequence.

    `policy="once"` (the default every conformance operation in this port
    uses) injects the fault on the first matching write and lets every
    later write through unmodified; `policy="always"` keeps injecting on
    every matching write.
    """

    def __init__(
        self,
        inner: RuntimeBackend,
        fault_point: FaultPoint,
        policy: FaultPolicy = "once",
    ) -> None:
        self._inner = inner
        self._fault_point = fault_point
        self._policy = policy
        self._fired = False

    @property
    def scope(self) -> str:
        return self._inner.scope

    def now(self) -> int:
        return self._inner.now()

    def _maybe_fire(self, point: FaultPoint) -> None:
        if point != self._fault_point:
            return
        if self._fired and self._policy == "once":
            return
        self._fired = True
        raise KernelRuntimeError(
            INJECTED_FAULT_CODE, f"fault injected at checkpoint write point: {point}"
        )

    # --- Objects -------------------------------------------------------------
    def put_object(self, data: bytes) -> str:
        return self._inner.put_object(data)

    def get_object(self, object_hash: str) -> bytes | None:
        return self._inner.get_object(object_hash)

    def has_object(self, object_hash: str) -> bool:
        return self._inner.has_object(object_hash)

    def get_object_created_at(self, object_hash: str) -> int | None:
        return self._inner.get_object_created_at(object_hash)

    def list_object_hashes(self) -> list[str]:
        return self._inner.list_object_hashes()

    def delete_object(self, object_hash: str) -> None:
        self._inner.delete_object(object_hash)

    # --- Schemas ---------------------------------------------------------------
    def put_schema(self, schema_id: str, schema: dict[str, Any]) -> None:
        self._inner.put_schema(schema_id, schema)

    def get_schema(self, schema_id: str) -> dict[str, Any] | None:
        return self._inner.get_schema(schema_id)

    # --- TurnTrees -----------------------------------------------------------
    def put_tree(self, tree_hash: str, record: dict[str, Any]) -> None:
        self._inner.put_tree(tree_hash, record)

    def get_tree(self, tree_hash: str) -> dict[str, Any] | None:
        return self._inner.get_tree(tree_hash)

    def get_tree_created_at(self, tree_hash: str) -> int | None:
        return self._inner.get_tree_created_at(tree_hash)

    def list_tree_hashes(self) -> list[str]:
        return self._inner.list_tree_hashes()

    def delete_tree(self, tree_hash: str) -> None:
        self._inner.delete_tree(tree_hash)

    # --- TurnNodes: the beforeCommit / midCommit fault points -------------------
    def put_node(self, node_hash: str, record: dict[str, Any]) -> None:
        self._maybe_fire("beforeCommit")
        self._inner.put_node(node_hash, record)
        self._maybe_fire("midCommit")

    def get_node(self, node_hash: str) -> dict[str, Any] | None:
        return self._inner.get_node(node_hash)

    def get_node_created_at(self, node_hash: str) -> int | None:
        return self._inner.get_node_created_at(node_hash)

    def list_node_hashes(self) -> list[str]:
        return self._inner.list_node_hashes()

    def delete_node(self, node_hash: str) -> None:
        self._inner.delete_node(node_hash)

    # --- Threads ---------------------------------------------------------------
    def put_thread(self, thread_id: str, record: dict[str, Any]) -> None:
        self._inner.put_thread(thread_id, record)

    def get_thread(self, thread_id: str) -> dict[str, Any] | None:
        return self._inner.get_thread(thread_id)

    def list_threads(self) -> list[dict[str, Any]]:
        return self._inner.list_threads()

    # --- Branches ---------------------------------------------------------------
    def put_branch(self, branch_id: str, record: dict[str, Any]) -> None:
        self._inner.put_branch(branch_id, record)

    def get_branch(self, branch_id: str) -> dict[str, Any] | None:
        return self._inner.get_branch(branch_id)

    def list_branches(self, thread_id: str) -> list[dict[str, Any]]:
        return self._inner.list_branches(thread_id)

    def list_all_branches(self) -> list[dict[str, Any]]:
        return self._inner.list_all_branches()

    def delete_branch(self, branch_id: str) -> None:
        self._inner.delete_branch(branch_id)

    def compare_and_swap_branch_head(
        self, branch_id: str, expected_head: str, new_head: str
    ) -> bool:
        return self._inner.compare_and_swap_branch_head(branch_id, expected_head, new_head)

    def _publisher(self) -> CheckpointPublisher:
        if not isinstance(self._inner, CheckpointPublisher):
            raise KernelRuntimeError(
                "kernel_capability_unsupported", "backend cannot publish tracked checkpoints"
            )
        return self._inner

    def publish_checkpoint(
        self, branch_id: str, node: dict[str, Any], tree: dict[str, Any] | None
    ) -> bool:
        publisher = self._publisher()
        self._maybe_fire("beforeCommit")
        if self._fault_point == "midCommit" and (not self._fired or self._policy != "once"):
            # Deliberately materialize only the recoverable prefix.
            if tree is not None:
                self._inner.put_tree(node["turnTreeHash"], tree)
            self._inner.put_node(node["hash"], node)
            self._maybe_fire("midCommit")
        return publisher.publish_checkpoint(branch_id, node, tree)

    def run_write(self, run_id: str) -> AbstractContextManager[None]:
        return self._publisher().run_write(run_id)

    # --- Turns -----------------------------------------------------------------
    def turn_lock(self) -> threading.RLock:
        return self._inner.turn_lock()

    def list_turns(self) -> list[dict[str, Any]]:
        return self._inner.list_turns()

    def retain_turns(self, keep_nodes: set[str]) -> None:
        self._inner.retain_turns(keep_nodes)

    def put_turn(self, turn_id: str, record: dict[str, Any]) -> None:
        self._inner.put_turn(turn_id, record)

    def get_turn(self, turn_id: str) -> dict[str, Any] | None:
        return self._inner.get_turn(turn_id)

    # --- Runs --------------------------------------------------------------------
    def put_run(self, run_id: str, record: dict[str, Any]) -> None:
        self._inner.put_run(run_id, record)

    def _publication_lock(self) -> AbstractContextManager[Any]:
        return getattr(self._inner, "_publication_lock", nullcontext)()

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        return self._inner.get_run(run_id)

    def list_runs_for_branch(self, branch_id: str) -> list[dict[str, Any]]:
        return self._inner.list_runs_for_branch(branch_id)

    def list_all_runs(self) -> list[dict[str, Any]]:
        return self._inner.list_all_runs()

    def delete_run(self, run_id: str) -> None:
        self._inner.delete_run(run_id)

    # --- Staging: the afterCommitBeforeAck fault point ---------------------------
    def append_staged(self, run_id: str, staged_result: dict[str, Any]) -> None:
        self._inner.append_staged(run_id, staged_result)

    def list_staged(self, run_id: str) -> list[dict[str, Any]]:
        return self._inner.list_staged(run_id)

    def clear_staged(self, run_id: str) -> None:
        self._inner.clear_staged(run_id)
        self.after_commit_before_ack()

    def after_commit_before_ack(self) -> None:
        self._maybe_fire("afterCommitBeforeAck")

    def capabilities(self) -> dict[str, bool]:
        return self._inner.capabilities()  # type: ignore[attr-defined]
