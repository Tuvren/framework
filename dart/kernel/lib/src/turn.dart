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

import 'errors.dart';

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

/// Scoped storage. All operations are synchronous within the owning isolate.
final class TurnJournal {
  final List<Turn> _entries = [];

  Turn? get(String id) => _entries.where((t) => t.turnId == id).firstOrNull;
  List<Turn> list(String threadId) =>
      _entries.where((t) => t.threadId == threadId).toList();
  void retain(Set<String> nodes) =>
      _entries.removeWhere((t) => !nodes.contains(t.headTurnNodeHash));

  void append(Turn turn) {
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
    _entries.add(turn);
  }

  /// Defer publication until the Branch write succeeds.
  void Function() prepare(Turn turn, String head, int now) {
    if (now < turn.updatedAtMs) {
      throw KernelException(
        'turn_updated_at_regressed',
        'turn update time regressed',
      );
    }
    final index = _entries.indexOf(turn);
    final next = (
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
      final draft = List.of(_entries)..[index] = next;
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
    return () {
      _entries[index] = next;
    };
  }
}
