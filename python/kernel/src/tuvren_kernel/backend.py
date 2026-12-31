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

"""The storage seam `tuvren_kernel.runtime.RuntimeKernel` is built over.

`docs/KrakenKernelSpecification.md` Section 8.1 defines the kernel's
persistence requirements as *observable behavioral guarantees* (atomic
single/multi-entity writes, durable visibility, read-after-write
consistency), not as a dependency on a specific storage product. This module
is the Python port's seam for that: `RuntimeBackend` is the storage protocol
`tuvren_kernel.runtime.RuntimeKernel` is written against (mirroring the
TypeScript `@tuvren/kernel-protocol` `RuntimeBackend` interface's
decomposition into per-entity repositories), and `InMemoryBackend` is the
one implementation this milestone ships -- a plain-dict store that upholds
those guarantees trivially (everything is already atomic and durably
visible within one process) so later milestones can add `backend-sqlite` /
`backend-postgres` equivalents behind the same seam without touching
`runtime.py`.

The host binds each backend to a Scope and a clock. The runtime samples
that clock at checkpoint admission. Publishers must use the admitted time
for new content, including recoverable prefixes of interrupted writes.

- `scope` now drives genuine cross-Scope isolation (Section 2.3 / 9.4):
  `create_scoped_backend_pair` binds two `InMemoryBackend` handles with
  distinct `scope` identities to one shared `_SharedTables` substrate, and
  every read/write path below keys its physical storage by `(scope, id)` --
  never bare `id` -- so a handle constructed with scope B can never observe,
  enumerate, or overwrite scope A's durable state, and vice versa, even
  though both handles share the same underlying dicts.
- Every hash-addressed entity (`Object`, `TurnTree`, `TurnNode`) now also
  records its own creation timestamp (via `now()`), and every entity family
  gained `list_*_hashes` / `get_*_created_at` / `delete_*` primitives so
  `RuntimeKernel`'s Section 9.4 reachability-reclamation sweep (see
  `runtime.py`'s `MaintenanceOps`) can enumerate, timestamp-filter, and
  release durable state through this seam without ever reaching past it
  into backend-internal dict state.
- `compare_and_swap_branch_head` closes the read-compare-write race
  `RuntimeKernel.commit_checkpoint` used to have between reading a Branch's
  current head and writing its advanced head back: the whole
  compare-and-conditionally-write happens as one backend-owned atomic
  primitive instead.
"""

from __future__ import annotations

import copy
import threading
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

DEFAULT_SCOPE = "tuvren.scope.default"

_SCOPE_KEY_SEPARATOR = "\x1f"


def _default_clock() -> int:
    return 0


@runtime_checkable
class CheckpointPublisher(Protocol):
    """Publish drafts and consume the pending Run's staged prefix at the head swap."""

    def publication_read(self) -> AbstractContextManager[Any]:
        """Read Run, staging and node together without waiting for writer acknowledgement."""
        ...

    def run_write(self, run_id: str) -> AbstractContextManager[None]:
        """Serialize Run writers with Turn admission and reject same-Run reentry."""
        ...

    def publish_checkpoint(
        self, branch_id: str, node: dict[str, Any], tree: dict[str, Any] | None, admitted_at: int
    ) -> bool: ...


def require_checkpoint_publisher(backend: CheckpointPublisher) -> None:
    """Check forwarded methods too, including delegates that implement __getattr__."""
    from tuvren_kernel.errors import KernelRuntimeError

    for method in ("run_write", "publish_checkpoint", "publication_read"):
        if not callable(getattr(backend, method, None)):
            raise KernelRuntimeError(
                "kernel_capability_unsupported", f"backend requires a callable {method}"
            )


class RuntimeBackend(CheckpointPublisher, Protocol):
    """Storage protocol `RuntimeKernel` is written against.

    All backends and decorators must implement the CheckpointPublisher
    operations. The kernel checks them at construction, before accepting a
    Run. Storage owns atomic publication and coherent recovery reads. The
    kernel owns record validation and lifecycle decisions.

    Every getter (`get_*`, `list_*`) returns a copy of the stored record(s),
    never a live reference into backend-internal state: a caller (including
    `runtime.py`, which routinely mutates a fetched record in place before
    writing it back through the matching `put_*`) must not be able to
    corrupt durable state just by holding onto and mutating a returned
    value. `InMemoryBackend` upholds this with `copy.deepcopy` on every read
    path; a future `backend-sqlite`/`backend-postgres` port must uphold the
    same guarantee, deserializing a fresh value per call.

    Every method here is Scope-confined (Section 2.3): a backend handle only
    ever observes, enumerates, or mutates durable state that was written
    through a handle constructed with the same `scope` identity, even when
    two handles share one physical substrate (see `create_scoped_backend_pair`).
    """

    scope: str

    def now(self) -> int: ...

    def capabilities(self) -> dict[str, bool]: ...

    # --- Objects (Section 2) -------------------------------------------
    def put_object(self, data: bytes, *, admitted_at: int | None = None) -> str: ...
    def get_object(self, object_hash: str) -> bytes | None: ...
    def has_object(self, object_hash: str) -> bool: ...
    def get_object_created_at(self, object_hash: str) -> int | None: ...
    def list_object_hashes(self) -> list[str]: ...
    def delete_object(self, object_hash: str) -> None: ...

    # --- Schemas (Section 3.1) -------------------------------------------
    def put_schema(self, schema_id: str, schema: dict[str, Any]) -> None: ...
    def get_schema(self, schema_id: str) -> dict[str, Any] | None: ...

    # --- TurnTrees (Section 3.2) -----------------------------------------
    def put_tree(
        self, tree_hash: str, record: dict[str, Any], *, admitted_at: int | None = None
    ) -> None: ...
    def get_tree(self, tree_hash: str) -> dict[str, Any] | None: ...
    def get_tree_created_at(self, tree_hash: str) -> int | None: ...
    def list_tree_hashes(self) -> list[str]: ...
    def delete_tree(self, tree_hash: str) -> None: ...

    # --- TurnNodes (Section 3.3) -----------------------------------------
    def put_node(
        self, node_hash: str, record: dict[str, Any], *, admitted_at: int | None = None
    ) -> None: ...
    def get_node(self, node_hash: str) -> dict[str, Any] | None: ...
    def get_node_created_at(self, node_hash: str) -> int | None: ...
    def list_node_hashes(self) -> list[str]: ...
    def delete_node(self, node_hash: str) -> None: ...

    # --- Threads (Section 4.1) -------------------------------------------
    def put_thread(self, thread_id: str, record: dict[str, Any]) -> None: ...
    def get_thread(self, thread_id: str) -> dict[str, Any] | None: ...
    def list_threads(self) -> list[dict[str, Any]]: ...

    # --- Branches (Section 4.2) ------------------------------------------
    def put_branch(self, branch_id: str, record: dict[str, Any]) -> None: ...
    def get_branch(self, branch_id: str) -> dict[str, Any] | None: ...
    def list_branches(self, thread_id: str) -> list[dict[str, Any]]: ...
    def list_all_branches(self) -> list[dict[str, Any]]: ...
    def delete_branch(self, branch_id: str) -> None: ...
    def compare_and_swap_branch_head(
        self, branch_id: str, expected_head: str, new_head: str
    ) -> bool: ...

    # --- Turns (Section 5.3) ----------------------------------------------
    def turn_lock(self) -> threading.RLock: ...
    def list_turns(self) -> list[dict[str, Any]]: ...
    def retain_turns(self, keep_nodes: set[str]) -> None: ...
    def put_turn(self, turn_id: str, record: dict[str, Any]) -> None: ...
    def get_turn(self, turn_id: str) -> dict[str, Any] | None: ...

    # --- Runs (Section 5.2) ------------------------------------------------
    def put_run(self, run_id: str, record: dict[str, Any]) -> None: ...
    def get_run(self, run_id: str) -> dict[str, Any] | None: ...
    def list_runs_for_branch(self, branch_id: str) -> list[dict[str, Any]]: ...
    def list_all_runs(self) -> list[dict[str, Any]]: ...
    def delete_run(self, run_id: str) -> None: ...

    # --- Staging (Section 3.4) ---------------------------------------------
    def append_staged(self, run_id: str, staged_result: dict[str, Any]) -> None: ...
    def list_staged(self, run_id: str) -> list[dict[str, Any]]: ...
    def clear_staged(self, run_id: str) -> None: ...


@dataclass
class _SharedTables:
    """The physical substrate one or more `InMemoryBackend` handles bind to.

    A single `InMemoryBackend()` constructs its own private `_SharedTables`
    (the M2/M3 behavior: one backend, one substrate, no sharing). Section
    9.4/2.3 cross-Scope isolation instead constructs one `_SharedTables` and
    hands it to two `InMemoryBackend` handles with distinct `scope` values
    via `create_scoped_backend_pair` -- every key those handles write is
    Scope-prefixed (see `InMemoryBackend._key`), so the sharing is purely
    physical; logically the two handles observe disjoint state.

    The substrate lock serializes Turn admission, updates, checkpoints and
    reclamation across handles. A checkpoint reenters the same lock while
    comparing and swapping the Branch head.
    """

    objects: dict[str, bytes] = field(default_factory=dict)
    objects_created_at: dict[str, int] = field(default_factory=dict)
    schemas: dict[str, dict[str, Any]] = field(default_factory=dict)
    trees: dict[str, dict[str, Any]] = field(default_factory=dict)
    trees_created_at: dict[str, int] = field(default_factory=dict)
    nodes: dict[str, dict[str, Any]] = field(default_factory=dict)
    nodes_created_at: dict[str, int] = field(default_factory=dict)
    threads: dict[str, dict[str, Any]] = field(default_factory=dict)
    branches: dict[str, dict[str, Any]] = field(default_factory=dict)
    turns: dict[str, dict[str, Any]] = field(default_factory=dict)
    runs: dict[str, dict[str, Any]] = field(default_factory=dict)
    staged: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    turn_order: list[str] = field(default_factory=list)
    writing_runs: set[str] = field(default_factory=set)
    lock: threading.RLock = field(default_factory=threading.RLock)
    # Readers need only the storage write, never the surrounding Run callback.
    publication_lock: threading.RLock = field(default_factory=threading.RLock)


@dataclass
class InMemoryBackend:
    """The one first-party `RuntimeBackend` this milestone ships.

    All first-party backends advertise `thread.enumeration: true`
    (`docs/KrakenKernelSpecification.md` Section 9.2) and
    `maintenance.reclamation: true` (Section 9.4); this in-memory backend is
    no exception, so `RuntimeKernel.thread.list` / `RuntimeKernel.
    maintenance.reclaim` never reject against it with
    `kernel_capability_unsupported`.
    """

    scope: str = DEFAULT_SCOPE
    now: Callable[[], int] = field(default=_default_clock)
    _shared: _SharedTables = field(default_factory=_SharedTables)

    def capabilities(self) -> dict[str, bool]:
        return {"thread.enumeration": True, "maintenance.reclamation": True}

    # --- Scope-keying helpers ------------------------------------------------

    def _key(self, raw_id: str) -> str:
        return self._scope_prefix() + raw_id

    def _scope_prefix(self) -> str:
        # Scope and record names may both contain the separator.
        return f"{len(self.scope)}{_SCOPE_KEY_SEPARATOR}{self.scope}"

    def _own_scope_items(self, table: dict[str, Any]) -> list[tuple[str, Any]]:
        prefix = self._scope_prefix()
        return [(key, value) for key, value in table.items() if key.startswith(prefix)]

    # --- Objects -----------------------------------------------------------
    def put_object(self, data: bytes, *, admitted_at: int | None = None) -> str:
        from tuvren_kernel.identity import hash_raw_bytes

        object_hash = hash_raw_bytes(data)
        key = self._key(object_hash)
        # `store.put` is write-once and idempotent (Section 2.4): putting the
        # same content twice must not raise, overwrite, or re-stamp the
        # object's creation timestamp.
        if key not in self._shared.objects:
            self._shared.objects[key] = bytes(data)
            self._shared.objects_created_at[key] = (
                self.now() if admitted_at is None else admitted_at
            )
        return object_hash

    def get_object(self, object_hash: str) -> bytes | None:
        return self._shared.objects.get(self._key(object_hash))

    def has_object(self, object_hash: str) -> bool:
        return self._key(object_hash) in self._shared.objects

    def get_object_created_at(self, object_hash: str) -> int | None:
        return self._shared.objects_created_at.get(self._key(object_hash))

    def list_object_hashes(self) -> list[str]:
        prefix = self._scope_prefix()
        return [key[len(prefix) :] for key in self._shared.objects if key.startswith(prefix)]

    def delete_object(self, object_hash: str) -> None:
        key = self._key(object_hash)
        self._shared.objects.pop(key, None)
        self._shared.objects_created_at.pop(key, None)

    # --- Schemas -------------------------------------------------------------
    def put_schema(self, schema_id: str, schema: dict[str, Any]) -> None:
        self._shared.schemas[self._key(schema_id)] = copy.deepcopy(schema)

    def get_schema(self, schema_id: str) -> dict[str, Any] | None:
        return copy.deepcopy(self._shared.schemas.get(self._key(schema_id)))

    # --- TurnTrees -----------------------------------------------------------
    def put_tree(
        self, tree_hash: str, record: dict[str, Any], *, admitted_at: int | None = None
    ) -> None:
        now = self.now() if admitted_at is None else admitted_at
        with self.turn_lock(), self._shared.publication_lock:
            self._put_tree(tree_hash, record, now)

    def _put_tree(self, tree_hash: str, record: dict[str, Any], now: int) -> None:
        key = self._key(tree_hash)
        if key not in self._shared.trees:
            self._shared.trees[key] = copy.deepcopy(record)
            self._shared.trees_created_at[key] = now

    def get_tree(self, tree_hash: str) -> dict[str, Any] | None:
        with self._shared.publication_lock:
            return copy.deepcopy(self._shared.trees.get(self._key(tree_hash)))

    def get_tree_created_at(self, tree_hash: str) -> int | None:
        with self._shared.publication_lock:
            return self._shared.trees_created_at.get(self._key(tree_hash))

    def list_tree_hashes(self) -> list[str]:
        with self._shared.publication_lock:
            prefix = self._scope_prefix()
            return [key[len(prefix) :] for key in self._shared.trees if key.startswith(prefix)]

    def delete_tree(self, tree_hash: str) -> None:
        key = self._key(tree_hash)
        self._shared.trees.pop(key, None)
        self._shared.trees_created_at.pop(key, None)

    # --- TurnNodes -----------------------------------------------------------
    def put_node(
        self, node_hash: str, record: dict[str, Any], *, admitted_at: int | None = None
    ) -> None:
        now = self.now() if admitted_at is None else admitted_at
        with self.turn_lock(), self._shared.publication_lock:
            self._put_node(node_hash, record, now)

    def _put_node(self, node_hash: str, record: dict[str, Any], now: int) -> None:
        key = self._key(node_hash)
        if key not in self._shared.nodes:
            self._shared.nodes[key] = copy.deepcopy(record)
            self._shared.nodes_created_at[key] = now

    def get_node(self, node_hash: str) -> dict[str, Any] | None:
        with self._shared.publication_lock:
            return copy.deepcopy(self._shared.nodes.get(self._key(node_hash)))

    def get_node_created_at(self, node_hash: str) -> int | None:
        with self._shared.publication_lock:
            return self._shared.nodes_created_at.get(self._key(node_hash))

    def list_node_hashes(self) -> list[str]:
        with self._shared.publication_lock:
            prefix = self._scope_prefix()
            return [key[len(prefix) :] for key in self._shared.nodes if key.startswith(prefix)]

    def delete_node(self, node_hash: str) -> None:
        key = self._key(node_hash)
        self._shared.nodes.pop(key, None)
        self._shared.nodes_created_at.pop(key, None)

    # --- Threads -------------------------------------------------------------
    def put_thread(self, thread_id: str, record: dict[str, Any]) -> None:
        self._shared.threads[self._key(thread_id)] = copy.deepcopy(record)

    def get_thread(self, thread_id: str) -> dict[str, Any] | None:
        return copy.deepcopy(self._shared.threads.get(self._key(thread_id)))

    def list_threads(self) -> list[dict[str, Any]]:
        return copy.deepcopy([value for _, value in self._own_scope_items(self._shared.threads)])

    # --- Branches ------------------------------------------------------------
    def put_branch(self, branch_id: str, record: dict[str, Any]) -> None:
        self._shared.branches[self._key(branch_id)] = copy.deepcopy(record)

    def get_branch(self, branch_id: str) -> dict[str, Any] | None:
        with self._shared.publication_lock:
            return copy.deepcopy(self._shared.branches.get(self._key(branch_id)))

    def list_branches(self, thread_id: str) -> list[dict[str, Any]]:
        with self._shared.publication_lock:
            return copy.deepcopy(
                [
                    value
                    for _, value in self._own_scope_items(self._shared.branches)
                    if value["threadId"] == thread_id
                ]
            )

    def list_all_branches(self) -> list[dict[str, Any]]:
        with self._shared.publication_lock:
            return copy.deepcopy(
                [value for _, value in self._own_scope_items(self._shared.branches)]
            )

    def delete_branch(self, branch_id: str) -> None:
        self._shared.branches.pop(self._key(branch_id), None)

    def compare_and_swap_branch_head(
        self, branch_id: str, expected_head: str, new_head: str
    ) -> bool:
        return self._swap_head(branch_id, expected_head, new_head, None, None, 0)

    def publish_checkpoint(
        self, branch_id: str, node: dict[str, Any], tree: dict[str, Any] | None, admitted_at: int
    ) -> bool:
        return self._swap_head(
            branch_id, node["previousTurnNodeHash"], node["hash"], node, tree, admitted_at
        )

    def _swap_head(
        self,
        branch_id: str,
        expected_head: str,
        new_head: str,
        node: dict[str, Any] | None,
        tree: dict[str, Any] | None,
        now: int,
    ) -> bool:
        key = self._key(branch_id)
        with self.turn_lock(), self._shared.publication_lock:
            current = self._shared.branches.get(key)
            if current is None or current["headTurnNodeHash"] != expected_head:
                return False
            if node is not None:
                if tree is not None:
                    self._put_tree(node["turnTreeHash"], tree, now)
                self._put_node(new_head, node, now)
            # A sibling or recovery CAS can publish the very same checkpoint.
            # Only the pending Run on this Branch owns the consumed prefix.
            for run_key, run in self._own_scope_items(self._shared.runs):
                pending = run.get("pendingCheckpoint")
                if (
                    run["branchId"] == branch_id
                    and run["status"] in ("running", "paused")
                    and pending
                    and pending["nodeHash"] == new_head
                    and not pending.get("published")
                ):
                    consumed = pending["nodeIdentity"]["consumedStagedResults"]
                    staged = self._shared.staged.get(run_key)
                    if staged and consumed:
                        del staged[: len(consumed)]
                    pending["published"] = True
            self._shared.branches[key] = {**current, "headTurnNodeHash": new_head}
            return True

    # --- Turns -----------------------------------------------------------------
    def turn_lock(self) -> threading.RLock:
        return self._shared.lock

    @contextmanager
    def run_write(self, run_id: str) -> Iterator[None]:
        """Reject same-Run callbacks while the outer writer still owns its marker."""
        from tuvren_kernel.errors import KernelRuntimeError

        key = self._key(run_id)
        with self.turn_lock():
            if key in self._shared.writing_runs:
                raise KernelRuntimeError(
                    "kernel_runtime_run_pending_checkpoint", f"retry after run {run_id} publication"
                )
            self._shared.writing_runs.add(key)
            try:
                yield
            finally:
                self._shared.writing_runs.remove(key)

    def list_turns(self) -> list[dict[str, Any]]:
        prefix = self._scope_prefix()
        with self.turn_lock():
            return [
                copy.deepcopy(self._shared.turns[key])
                for key in self._shared.turn_order
                if key.startswith(prefix)
            ]

    def retain_turns(self, keep_nodes: set[str]) -> None:
        prefix = self._scope_prefix()
        with self.turn_lock():
            for key in self._shared.turn_order:
                if (
                    key.startswith(prefix)
                    and self._shared.turns[key]["headTurnNodeHash"] not in keep_nodes
                ):
                    del self._shared.turns[key]
            self._shared.turn_order = [
                key for key in self._shared.turn_order if key in self._shared.turns
            ]

    def put_turn(self, turn_id: str, record: dict[str, Any]) -> None:
        key = self._key(turn_id)
        with self.turn_lock():
            stored = copy.deepcopy(record)
            if key not in self._shared.turns:
                self._shared.turn_order.append(key)
            self._shared.turns[key] = stored

    def get_turn(self, turn_id: str) -> dict[str, Any] | None:
        with self.turn_lock():
            return copy.deepcopy(self._shared.turns.get(self._key(turn_id)))

    # --- Runs --------------------------------------------------------------------
    def publication_read(self) -> threading.RLock:
        return self._shared.publication_lock

    def put_run(self, run_id: str, record: dict[str, Any]) -> None:
        with self._shared.publication_lock:
            self._shared.runs[self._key(run_id)] = copy.deepcopy(record)

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        with self._shared.publication_lock:
            return copy.deepcopy(self._shared.runs.get(self._key(run_id)))

    def list_runs_for_branch(self, branch_id: str) -> list[dict[str, Any]]:
        return copy.deepcopy(
            [
                value
                for _, value in self._own_scope_items(self._shared.runs)
                if value["branchId"] == branch_id
            ]
        )

    def list_all_runs(self) -> list[dict[str, Any]]:
        # Milestone M3's run-liveness expiry listing (Section 5.2 / ADR-0050)
        # scans across every branch a run may live on -- `run.create`
        # already forbids two simultaneously-active runs sharing one branch
        # (Appendix B), so an expired-running run and an excluded paused run
        # can never coexist on the same branch, and this milestone's
        # conformance scenarios deliberately spread them across branches.
        return copy.deepcopy([value for _, value in self._own_scope_items(self._shared.runs)])

    def delete_run(self, run_id: str) -> None:
        """Section 9.4 reclamation-only primitive: drop a Run record and its
        staged pool together (mirrors the TS reference's `sweepRuns`, which
        deletes `state.runs` and `state.stagedResults` for the same runId in
        the same pass -- see `MaintenanceOps._sweep_runs` in `runtime.py`).
        """

        key = self._key(run_id)
        with self._shared.publication_lock:
            self._shared.runs.pop(key, None)
            self._shared.staged.pop(key, None)

    # --- Staging -------------------------------------------------------------------
    def append_staged(self, run_id: str, staged_result: dict[str, Any]) -> None:
        with self._shared.publication_lock:
            self._shared.staged.setdefault(self._key(run_id), []).append(
                copy.deepcopy(staged_result)
            )

    def list_staged(self, run_id: str) -> list[dict[str, Any]]:
        with self._shared.publication_lock:
            return copy.deepcopy(self._shared.staged.get(self._key(run_id), []))

    def clear_staged(self, run_id: str) -> None:
        with self._shared.publication_lock:
            self._shared.staged[self._key(run_id)] = []


def create_scoped_backend_pair(
    scope_a: str, scope_b: str, now: Callable[[], int] = _default_clock
) -> tuple[InMemoryBackend, InMemoryBackend]:
    """Two `InMemoryBackend` handles bound to one shared substrate.

    Section 2.3 / 9.4's cross-Scope isolation seam: `scope_a` and `scope_b`
    must differ (the conformance adapter's cross-scope probe always passes
    two distinct Scope identities), and every entity either handle writes is
    invisible to the other -- `store.has`/`store.get` report false/null,
    `thread.list` never enumerates the other Scope's Threads -- because
    every physical key both handles write through `InMemoryBackend._key` is
    Scope-prefixed against this one shared `_SharedTables`.
    """

    shared = _SharedTables()
    return (
        InMemoryBackend(scope=scope_a, now=now, _shared=shared),
        InMemoryBackend(scope=scope_b, now=now, _shared=shared),
    )
