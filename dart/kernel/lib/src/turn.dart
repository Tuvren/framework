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

import 'backend.dart';
import 'errors.dart';
import 'validate.dart';

/// Immutable native Turn. The storage journal owns the creation order.
typedef Turn =
    ({
      String turnId,
      String threadId,
      String branchId,
      String? parentTurnId,
      String startTurnNodeHash,
      String headTurnNodeHash,
      int createdAtMs,
      int updatedAtMs,
    });

/// Legacy backends storing only Run IDs need not implement this extension.
abstract interface class TurnStorage {
  TurnJournal? get turnJournal;
}

TurnJournal? journalFor(Object backend) =>
    backend is TurnStorage ? backend.turnJournal : null;

bool _validParent(Iterable<Turn> earlier, Turn subject) {
  Turn? sameBranch;
  var matched = false;
  var named = false;
  for (final prior in earlier) {
    if (prior.threadId != subject.threadId ||
        prior.headTurnNodeHash != subject.startTurnNodeHash) {
      continue;
    }
    matched = true;
    if (prior.turnId == subject.parentTurnId) named = true;
    if (prior.branchId == subject.branchId) sameBranch = prior;
  }
  if (sameBranch != null) return sameBranch.turnId == subject.parentTurnId;
  return named || (!matched && subject.parentTurnId == null);
}

final class _TrackedRun {
  _TrackedRun(this.turnId);

  final String turnId;
  int? reserved;
  bool published = false;
}

/// Scoped storage. All operations are synchronous within the owning isolate.
final class TurnJournal {
  final List<Turn> _entries = [];
  final Map<String, _TrackedRun> _trackedRuns = {};

  // Only live calls own drafts. Interrupted operations use durable markers.
  final Map<String, TurnNode?> publishing = {};

  void requireIdle(String runId) {
    if (publishing.containsKey(runId)) {
      throw KernelException(
        errRunPendingCheckpoint,
        'retry after publication of run "$runId"',
      );
    }
  }

  void track(String runId, String turnId) =>
      _trackedRuns[runId] = _TrackedRun(turnId);

  void reserveStaging(String runId, int? count) {
    final tracked = _trackedRuns[runId];
    if (tracked == null) return;
    tracked.reserved = count;
    tracked.published = false;
  }

  bool published(String runId) => _trackedRuns[runId]?.published ?? false;

  void consumeStaging(String runId, List<StagedResult>? staged) {
    final tracked = _trackedRuns[runId];
    final count = tracked?.reserved;
    if (tracked == null || count == null || tracked.published) return;
    if (count > 0) staged?.removeRange(0, count);
    tracked.published = true;
  }

  void retainRuns(Map<String, Run> runs) =>
      _trackedRuns.removeWhere((id, _) => !runs.containsKey(id));

  Turn? trackedTurn(String runId) {
    final id = _trackedRuns[runId]?.turnId;
    if (id == null) return null;
    return get(id) ??
        (throw KernelException(
          'kernel_runtime_missing_turn',
          'missing tracked Turn',
        ));
  }

  Turn? get(String id) => _entries.where((t) => t.turnId == id).firstOrNull;
  List<Turn> list(String threadId) =>
      _entries.where((t) => t.threadId == threadId).toList();
  Iterable<Turn> get entries sync* {
    yield* _entries;
  }

  void retain(Set<String> nodes) =>
      _entries.removeWhere((t) => !nodes.contains(t.headTurnNodeHash));

  void append(Backend backend, Turn turn) {
    if (turn.turnId.isEmpty) {
      throw KernelException('invalid_turn_id', 'Turn ID must not be empty');
    }
    if (turn.parentTurnId == '') {
      throw KernelException(
        'invalid_parent_turn_id',
        'parent ID must not be empty',
      );
    }
    if (get(turn.turnId) != null) {
      throw KernelException('kernel_runtime_turn_exists', 'duplicate turn ID');
    }
    if (!_validParent(_entries, turn)) {
      throw KernelException(
        turn.parentTurnId == null
            ? 'kernel_runtime_turn_parent_required'
            : 'kernel_runtime_turn_parent_not_immediate_predecessor',
        'invalid Turn predecessor',
      );
    }
    _checkPendingMoves(backend, [..._entries, turn], turn.turnId);
    _entries.add(turn);
  }

  // A pending checkpoint must be able to roll forward independently
  // of which other Run is reconciled first.
  void _checkPendingMoves(
    Backend backend,
    List<Turn> turns,
    String changedId, {
    String? recovering,
  }) {
    for (final entry in _trackedRuns.entries) {
      if (entry.key == recovering) continue;
      final draft = publishing[entry.key];
      final pending = backend.getRun(entry.key)?.pendingCheckpointHash;
      final node =
          draft ??
          (pending == null || pending.isEmpty
              ? null
              : backend.getTurnNode(pending));
      if (node == null) continue;
      // A sibling can be archived before reconciliation, restoring the base.
      if (entry.value.turnId == changedId) {
        throw KernelException(
          errRunPendingCheckpoint,
          'Turn has a pending checkpoint',
        );
      }
      final index = turns.indexWhere(
        (turn) => turn.turnId == entry.value.turnId,
      );
      _draftMove(turns, index, node.hash, turns[index].updatedAtMs);
    }
  }

  List<Turn> _draftMove(List<Turn> turns, int index, String head, int now) {
    final turn = turns[index];
    final draft = List.of(turns);
    draft[index] = (
      turnId: turn.turnId,
      threadId: turn.threadId,
      branchId: turn.branchId,
      parentTurnId: turn.parentTurnId,
      startTurnNodeHash: turn.startTurnNodeHash,
      headTurnNodeHash: head,
      createdAtMs: turn.createdAtMs,
      updatedAtMs: now,
    );
    if (head != turn.headTurnNodeHash) {
      for (var i = index + 1; i < draft.length; i++) {
        final child = draft[i];
        if ((child.startTurnNodeHash == head ||
                child.startTurnNodeHash == turn.headTurnNodeHash) &&
            !_validParent(draft.take(i), child)) {
          throw KernelException(
            'kernel_runtime_turn_head_has_dependent_turns',
            'head movement invalidates a later Turn',
          );
        }
      }
    }
    return draft;
  }

  /// Defer publication until the Branch write succeeds.
  void Function() prepare(
    Backend backend,
    Turn turn,
    String head,
    int now, {
    String? recovering,
  }) {
    if (now < turn.updatedAtMs) {
      throw KernelException(
        'turn_updated_at_regressed',
        'turn update time regressed',
      );
    }
    final index = _entries.indexOf(turn);
    final draft = _draftMove(_entries, index, head, now);
    _checkPendingMoves(backend, draft, turn.turnId, recovering: recovering);
    return () {
      _entries[index] = draft[index];
    };
  }
}

/// Optional storage extension. Publish the drafts, conditional Branch move
/// and consumption of the matching Run's staged prefix together.
abstract interface class CheckpointPublisher {
  void putEventAt(String mediaType, List<int> bytes, int now);
  void putDraftAt(TurnNode node, TurnTree? tree, int now);
  bool putRunAt(Run run, int now);
  bool updateRunAt(Run run, int now);

  List<StagedResult> peekStagedResults(String runId);

  bool publishCheckpoint(
    String branchId,
    TurnNode node,
    TurnTree? tree,
    int now,
  );
}

abstract interface class BeforeCheckpointHook {
  void beforeCheckpoint();
}

bool publishCheckpointOn(
  Backend backend,
  String branchId,
  TurnNode node,
  TurnTree? tree,
  int now,
) {
  if (backend case CheckpointPublisher publisher) {
    return publisher.publishCheckpoint(branchId, node, tree, now);
  }
  if (journalFor(backend) != null || tree != null) {
    throw KernelException(
      errCapabilityUnsupported,
      'backend cannot publish tracked checkpoints',
    );
  }
  // Legacy sibling writers have no tracked Turn or draft tree.
  backend.putTurnNode(node);
  return backend.compareAndSwapBranchHead(
    branchId,
    node.previousTurnNodeHash,
    node.hash,
    now,
  );
}
