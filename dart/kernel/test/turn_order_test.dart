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

import 'dart:convert';
import 'dart:io';

import 'package:test/test.dart';
import 'package:tuvren_kernel/tuvren_kernel.dart';

import 'support/kernel_fixtures.dart';

const steps = [
  StepDeclaration(id: 'step', deterministic: false, sideEffects: false),
];

typedef Json = Map<String, dynamic>;

// Let the sibling win between the base check and publication.
class _SiblingBeforeSwap extends InMemoryBackend {
  _SiblingBeforeSwap(super.clock);

  void Function(TurnNode?, TurnTree?)? publish;

  @override
  bool publishCheckpoint(
    String branchId,
    TurnNode node,
    TurnTree? tree,
    int now,
  ) {
    final sibling = publish;
    publish = null;
    sibling?.call(node, tree);
    return super.publishCheckpoint(branchId, node, tree, now);
  }

  @override
  bool compareAndSwapBranchHead(
    String branchId,
    String expectedHead,
    String newHead,
    int updatedAtMs,
  ) {
    final sibling = publish;
    publish = null;
    sibling?.call(null, null);
    return super.compareAndSwapBranchHead(
      branchId,
      expectedHead,
      newHead,
      updatedAtMs,
    );
  }
}

void main() {
  final fixture =
      jsonDecode(
            File(
              '../../spec/conformance/kernel/fixtures/lineage/turn-order.json',
            ).readAsStringSync(),
          )
          as Json;
  final input = fixture['input'] as Json;
  final thread = input['threadId'] as String;
  var count = 0;
  for (final entry in (input['matrix'] as Json).entries) {
    final name = entry.key;
    for (final variant in (entry.value as List).cast<String>()) {
      count++;
      test('$name/$variant', () {
        final clock = ManualClock(0);
        final kernel = Kernel('scope', clock, InMemoryBackend(clock));
        kernel.registerSchema(canonicalSchema());
        final root =
            kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
        final nodes = {'R': root};
        final data = input['variants'][variant] as Json;
        final ids = (data['ids'] as List).cast<String>();
        final expected = <Turn>[];
        for (final action in (input['histories'][name] as List).cast<Json>()) {
          final now =
              (data['tied'] == true ? input['tieMs'] : action['atMs']) as int;
          clock.setMs(now);
          final slot = action['slot'] as int? ?? 0;
          final id = ids[slot];
          final label = action['node'] as String;
          void apply() {
            switch (action['action']) {
              case 'create':
                final branch = action['branch'] as String;
                final parent =
                    action['parent'] == null
                        ? null
                        : ids[action['parent'] as int];
                final node = nodes[label]!;
                if (name == 'archived' &&
                    variant == 'descending' &&
                    slot == 2) {
                  final ranked = List.of(expected)..sort(
                    (a, b) =>
                        a.createdAtMs == b.createdAtMs
                            ? a.turnId.compareTo(b.turnId)
                            : a.createdAtMs.compareTo(b.createdAtMs),
                  );
                  expect(ranked.last.turnId, isNot(parent));
                  expectKernelError(
                    () => kernel.createTurn(
                      id,
                      thread,
                      branch,
                      ranked.last.turnId,
                      node,
                    ),
                    'kernel_runtime_turn_parent_not_immediate_predecessor',
                  );
                  expect(kernel.getTurn(id), isNull);
                }
                kernel.createTurn(id, thread, branch, parent, node);
                expected.add((
                  turnId: id,
                  threadId: thread,
                  branchId: branch,
                  parentTurnId: parent,
                  startTurnNodeHash: node,
                  headTurnNodeHash: node,
                  createdAtMs: now,
                  updatedAtMs: now,
                ));
              case 'fork':
                kernel.createBranch('fork', thread, nodes[label]!);
              case 'checkpoint':
                final turn = expected[slot];
                kernel.createRun(
                  id,
                  id,
                  turn.branchId,
                  'schema_main',
                  turn.headTurnNodeHash,
                  steps,
                );
                final hash = kernel.completeStep(id, 'step', '', '');
                kernel.completeRun(id, '');
                nodes[label] = hash;
                expected[slot] = (
                  turnId: id,
                  threadId: thread,
                  branchId: turn.branchId,
                  parentTurnId: turn.parentTurnId,
                  startTurnNodeHash: turn.startTurnNodeHash,
                  headTurnNodeHash: hash,
                  createdAtMs: turn.createdAtMs,
                  updatedAtMs: now,
                );
              case 'updateHead':
                kernel.updateTurnHead(id, nodes[label]!);
              default:
                fail('unexpected action $action');
            }
          }

          if (action['error'] case String code) {
            expectKernelError(apply, code);
          } else {
            apply();
          }
          expect(kernel.listTurnsByThread(thread), expected);
          for (final (i, key) in ids.indexed) {
            expect(
              kernel.getTurn(key),
              i < expected.length ? expected[i] : null,
            );
          }
        }
        expect(
          kernel
              .listTurnsByThread(thread)
              .map((turn) => ids.indexOf(turn.turnId)),
          fixture['expected']['committedSlots'][name],
        );
      });
    }
  }
  test('all histories run', () => expect(count, 25));
  test('checkpoint rejection leaves stored state intact across handles', () {
    final clock = ManualClock(10);
    final store = MemoryScopeStore();
    Kernel open(String scope) =>
        Kernel(scope, clock, InMemoryBackend.scoped(clock, store, scope));
    final kernel = open('one');
    final other = open('one');
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    final parent = kernel.createTurn('parent', thread, 'main', null, root);
    final child = other.createTurn('child', thread, 'main', 'parent', root);
    expect(open('two').getTurn('parent'), isNull);
    kernel.createRun('run', 'parent', 'main', 'schema_main', root, steps);
    final staged = StagedResult(
      taskId: 'task',
      objectHash: kernel.putObject('text/plain', [1]),
      objectType: 'message',
      timestamp: 10,
      status: StagedResultStatus.completed,
    );
    kernel.stageResult('run', staged);
    expectKernelError(
      () => kernel.completeStep('run', 'step', '', ''),
      'kernel_runtime_turn_head_has_dependent_turns',
    );
    final run = kernel.backend.getRun('run')!;
    expect(kernel.recoveryState('run').uncommittedStagedResults, [staged]);
    expect(run.currentStepIndex, 0);
    expect(run.pendingCheckpointHash, isEmpty);
    expect(run.createdTurnNodes, isEmpty);
    expect(kernel.backend.getBranch('main')!.headTurnNodeHash, root);
    expect(kernel.backend.listChildTurnNodes(root), isEmpty);
    expect(other.getTurn('parent'), parent);
    clock.setMs(9);
    expectKernelError(
      () => kernel.updateTurnHead('child', root),
      'turn_updated_at_regressed',
    );
    expect(other.getTurn('child'), child);
    clock.setMs(11);
    kernel.updateTurnHead('child', root);
    expect(other.getTurn('child')!.updatedAtMs, 11);
  });
  test('empty Turn identifiers never publish', () {
    final clock = ManualClock(10);
    final kernel = Kernel('scope', clock, InMemoryBackend(clock));
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    expectKernelError(
      () => kernel.createTurn('', thread, 'main', null, root),
      'invalid_turn_id',
    );
    expectKernelError(
      () => kernel.createTurn('child', thread, 'main', '', root),
      'invalid_parent_turn_id',
    );
    expect(kernel.listTurnsByThread(thread), isEmpty);
    kernel.createTurn(' ', thread, 'main', null, root);
  });

  test('a legacy Run never adopts a later Turn with the same ID', () {
    final clock = ManualClock(10);
    final kernel = Kernel('scope', clock, InMemoryBackend(clock));
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    kernel.createBranch('fork', thread, root);
    kernel.createRun('run', 'later', 'main', 'schema_main', root, steps);
    final turn = kernel.createTurn('later', thread, 'fork', null, root);
    final hash = kernel.completeStep('run', 'step', '', '');
    expect(hash, isNot(root));
    expect(kernel.backend.getBranch('main')!.headTurnNodeHash, hash);
    expect(kernel.getTurn('later'), turn);
  });

  for (final distinct in [true, false]) {
    test(
      'reconcile reserves the pending move with distinct head $distinct',
      () {
        final clock = ManualClock(10);
        final backend = InMemoryBackend(clock);
        final kernel = Kernel('scope', clock, backend);
        kernel.registerSchema(canonicalSchema());
        final root =
            kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
        var old = root;
        if (distinct) {
          kernel.createTurn('first', thread, 'main', null, root);
          kernel.createRun(
            'first',
            'first',
            'main',
            'schema_main',
            root,
            steps,
          );
          old = kernel.completeStep('first', 'step', '', '');
          kernel.completeRun('first', '');
          kernel.setBranchHead('main', root);
        }
        clock.setMs(20);
        kernel.createTurn('parent', thread, 'main', null, root);
        kernel.updateTurnHead('parent', old);
        kernel.createRun('run', 'parent', 'main', 'schema_main', root, steps);
        final staged = StagedResult(
          taskId: 'task',
          objectHash: kernel.putObject('text/plain', [1]),
          objectType: 'message',
          timestamp: 20,
          status: StagedResultStatus.completed,
        );
        kernel.stageResult('run', staged);
        kernel.backend = FaultInjectingBackend(
          backend,
          const FaultPlan(
            point: FaultPoint.midCommit,
            policy: FaultPolicy.once,
          ),
        );
        expectKernelError(
          () => kernel.completeStep('run', 'step', '', ''),
          errPersistenceFaultInjected,
        );
        final pending = backend.getRun('run')!.pendingCheckpointHash;
        expect(pending, isNotEmpty);
        final recovered = Kernel('scope', clock, backend);
        recovered.createBranch('fork', thread, root);
        const conflict = 'kernel_runtime_turn_head_has_dependent_turns';
        for (final branch in ['main', 'fork']) {
          expectKernelError(
            () => recovered.createTurn('child', thread, branch, 'parent', old),
            conflict,
          );
        }
        expectKernelError(
          () => recovered.createTurn('arrival', thread, 'main', null, pending),
          conflict,
        );
        expectKernelError(
          () => recovered.updateTurnHead('parent', pending),
          errRunPendingCheckpoint,
        );
        if (distinct) {
          recovered.createTurn('independent', thread, 'fork', 'first', old);
        }
        clock.setMs(20 + leaselessRunExpiryMs);
        recovered.reclaim();
        expect(recovered.getTurn('parent')!.headTurnNodeHash, old);
        expect(backend.getRun('run')!.pendingCheckpointHash, pending);
        recovered.reconcileRun('run');
        recovered.reconcileRun('run');
        expect(recovered.getTurn('parent')!.headTurnNodeHash, pending);
        expect(backend.getBranch('main')!.headTurnNodeHash, pending);
        expect(backend.getRun('run')!.pendingCheckpointHash, isEmpty);
        expect(backend.getRun('run')!.createdTurnNodes, [pending]);
        final state = recovered.recoveryState('run');
        expect(state.consumedStagedResults, [staged]);
        expect(state.uncommittedStagedResults, isEmpty);
        recovered.completeRun('run', '');
        recovered.createTurn('child', thread, 'main', 'parent', pending);
        if (distinct) {
          recovered.reclaim();
          expect(backend.getTurnNode(old), isNull);
          recovered.createRun(
            'first',
            'first',
            'fork',
            'schema_main',
            root,
            steps,
          );
          recovered.completeStep('first', 'step', '', '');
        }
      },
    );
  }

  for (final scenario in [
    'publication race',
    'shared draft',
    'published same',
    'published successor',
    'early',
    'late',
    'same hash',
    'lost CAS to same hash',
    'rewind',
    'rewind during CAS',
    'descendant',
    'sibling',
    'already published',
  ]) {
    test('interrupted Turn publication: $scenario', () {
      final clock = ManualClock(10);
      final backend = _SiblingBeforeSwap(clock);
      final kernel = Kernel('scope', clock, backend);
      kernel.registerSchema(canonicalSchema());
      final root =
          kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
      kernel.createTurn('turn', thread, 'main', null, root);
      kernel.createRun('run', 'turn', 'main', 'schema_main', root, steps);
      clock.setMs(20);
      final staged = StagedResult(
        taskId: 'task',
        objectHash: kernel.putObject('text/plain', [1]),
        objectType: 'message',
        timestamp: 20,
        status: StagedResultStatus.completed,
      );
      kernel.stageResult('run', staged);
      final second = StagedResult(
        taskId: 'second',
        objectHash: kernel.putObject('text/plain', [2]),
        objectType: 'message',
        timestamp: 20,
        status: StagedResultStatus.completed,
      );
      kernel.stageResult('run', second);
      if (scenario == 'published same' || scenario == 'published successor') {
        final (token, expires) = kernel.acquireLease('run', 'owner', 20);
        late String pending;
        late String winner;
        backend.publish = (draft, treeDraft) {
          pending = backend.getRun('run')!.pendingCheckpointHash;
          expectKernelError(
            () => kernel.renewLease('run', 'owner', token, 100),
            errRunPendingCheckpoint,
          );
          expectKernelError(
            () => kernel.reconcileRun('run'),
            errRunPendingCheckpoint,
          );
          expect(backend.getTurnNode(pending), isNull);
          final node = draft!;
          backend.putTurnTree(treeDraft!);
          winner = kernel.commitSiblingCheckpoint('main', root, node);
          expect(winner, pending);
          if (scenario == 'published successor') {
            winner = kernel.commitSiblingCheckpoint(
              'main',
              pending,
              backend.getTurnNode(root)!,
            );
          }
        };
        final head = kernel.completeStep('run', 'step', '', '');
        expect(head, pending);
        final original = backend.getTurnNode(head)!;
        clock.setMs(30);
        backend.putTurnNode(original);
        expect(backend.getTurnNode(head)!.createdAtMs, original.createdAtMs);
        expect(backend.listChildTurnNodes(root), hasLength(1));
        kernel.reconcileRun('run');
        final run = backend.getRun('run')!;
        expect(run.pendingCheckpointHash, isEmpty);
        expect(run.currentStepIndex, 1);
        expect(run.createdTurnNodes, [pending]);
        expect(run.leaseExpiresAtMs, expires);
        expect(kernel.renewLease('run', 'owner', token, 100), 130);
        expect(kernel.getTurn('turn')!.headTurnNodeHash, pending);
        expect(backend.getBranch('main')!.headTurnNodeHash, winner);
        final state = kernel.recoveryState('run');
        expect(state.uncommittedStagedResults, isEmpty);
        expect(state.consumedStagedResults, [staged, second]);
        return;
      }
      if (scenario == 'publication race' || scenario == 'shared draft') {
        final (token, expires) = kernel.acquireLease('run', 'owner', 2);
        clock.setMs(expires - 1);
        final before = backend.getRun('run')!;
        final turn = kernel.getTurn('turn');
        final later = StagedResult(
          taskId: 'later',
          objectHash: staged.objectHash,
          objectType: 'message',
          timestamp: expires,
          status: StagedResultStatus.completed,
        );
        late String winner;
        late String lost;
        late String tree;
        backend.publish = (draft, treeDraft) {
          lost = backend.getRun('run')!.pendingCheckpointHash;
          tree = draft!.turnTreeHash;
          expect(backend.getTurnTree(tree), isNull);
          expectKernelError(
            () => kernel.reconcileRun('run'),
            errRunPendingCheckpoint,
          );
          if (scenario == 'shared draft') {
            kernel.createBranch('other', thread, root);
            backend.putTurnTree(treeDraft!);
            expect(kernel.commitSiblingCheckpoint('other', root, draft), lost);
          }
          expectKernelError(
            () => kernel.renewLease('run', 'owner', token, 100),
            errRunPendingCheckpoint,
          );
          winner = kernel.commitSiblingCheckpoint(
            'main',
            root,
            backend.getTurnNode(root)!,
          );
          backend.stageResult('run', later);
        };
        expectKernelError(
          () => kernel.completeStep('run', 'step', '', ''),
          errCheckpointLateralConflict,
        );
        if (scenario == 'shared draft') {
          expect(backend.getBranch('other')!.headTurnNodeHash, lost);
          expect(backend.getTurnNode(lost)!.turnTreeHash, tree);
          expect(backend.getTurnTree(tree), isNotNull);
        } else {
          expect(backend.getTurnNode(lost), isNull);
          expect(backend.getTurnTree(tree), isNull);
          expectKernelError(
            () => kernel.createBranch('lost', thread, lost),
            'kernel_runtime_turn_node_not_found',
          );
        }
        clock.setMs(expires);
        expectKernelError(
          () => kernel.preemptStaleRun('run', expires),
          errCheckpointLateralConflict,
        );
        kernel.reconcileRun('run');
        final after = backend.getRun('run')!;
        expect(after.updatedAtMs, before.updatedAtMs);
        expect(after.leaseToken, token);
        expect(after.leaseExpiresAtMs, expires);
        expect(after.status, RunStatus.running);
        expect(after.currentStepIndex, 0);
        expect(after.createdTurnNodes, isEmpty);
        expect(after.pendingCheckpointHash, isEmpty);
        expect(after.pendingTurnUpdatedAtMs, isNull);
        expect(kernel.getTurn('turn'), turn);
        expect(backend.getBranch('main')!.headTurnNodeHash, winner);
        expect(kernel.recoveryState('run').uncommittedStagedResults, [
          staged,
          second,
          later,
        ]);
        kernel.createTurn('child', thread, 'main', 'turn', root);
        return;
      }
      kernel.backend = FaultInjectingBackend(
        backend,
        FaultPlan(
          point:
              scenario == 'already published'
                  ? FaultPoint.afterCommitBeforeAck
                  : FaultPoint.midCommit,
          policy: FaultPolicy.once,
        ),
      );
      expectKernelError(
        () => kernel.completeStep('run', 'step', '', ''),
        errPersistenceFaultInjected,
      );
      final recovered = Kernel('scope', clock, backend);
      expect(backend.getRun('run')!.updatedAtMs, 20);
      final head = backend.getRun('run')!.pendingCheckpointHash;
      final node = backend.getTurnNode(head)!;
      clock.setMs(25);
      var wantHead = head;
      final foreign = TurnNode(
        hash: '',
        schemaId: node.schemaId,
        turnTreeHash: backend.getTurnNode(root)!.turnTreeHash,
      );
      if (scenario == 'descendant') {
        expect(recovered.commitSiblingCheckpoint('main', root, node), head);
        wantHead = recovered.commitSiblingCheckpoint('main', head, foreign);
      } else if (scenario == 'rewind during CAS') {
        backend.publish = (_, _) {
          recovered.commitSiblingCheckpoint('main', root, foreign);
          recovered.setBranchHead('main', root);
        };
        expectKernelError(
          () => recovered.reconcileRun('run'),
          'branch_updated_at_regressed',
        );
        expect(backend.getBranch('main')!.headTurnNodeHash, root);
        expect(backend.getBranch('main')!.updatedAtMs, 25);
        expect(backend.getRun('run')!.pendingCheckpointHash, head);
        expect(backend.getRun('run')!.updatedAtMs, 20);
        expect(recovered.getTurn('turn')!.headTurnNodeHash, root);
        expect(recovered.getTurn('turn')!.updatedAtMs, 10);
        expect(
          recovered.recoveryState('run').uncommittedStagedResults,
          isEmpty,
        );
      } else if (scenario == 'same hash') {
        expect(recovered.commitSiblingCheckpoint('main', root, node), head);
      } else if (scenario == 'lost CAS to same hash') {
        backend.publish = (_, _) {
          expect(recovered.commitSiblingCheckpoint('main', root, node), head);
        };
      } else if (scenario == 'rewind' || scenario == 'sibling') {
        final sibling = recovered.commitSiblingCheckpoint(
          'main',
          root,
          foreign,
        );
        expectKernelError(
          () => recovered.createTurn('child', thread, 'main', 'turn', root),
          'kernel_runtime_turn_head_has_dependent_turns',
        );
        expectKernelError(
          () => recovered.updateTurnHead('turn', sibling),
          errRunPendingCheckpoint,
        );
        recovered.createTurn('independent', thread, 'main', null, sibling);
        if (scenario == 'sibling') {
          final later = StagedResult(
            taskId: 'later',
            objectHash: recovered.putObject('text/plain', [3]),
            objectType: 'message',
            timestamp: 25,
            status: StagedResultStatus.completed,
          );
          recovered.stageResult('run', later);
          void check() {
            final state = recovered.recoveryState('run');
            expect(state.lastTurnNodeHash, root);
            expect(state.consumedStagedResults, isEmpty);
            expect(state.uncommittedStagedResults, [staged, second, later]);
          }

          recovered.reconcileRun('run');
          check();
          expectKernelError(
            () => recovered.completeStep('run', 'step', '', ''),
            errCheckpointLateralConflict,
          );
          expectKernelError(
            () => recovered.completeRun('run', staged.objectHash),
            errCheckpointLateralConflict,
          );
          check();
          clock.setMs(leaselessRunExpiryMs + 5000);
          recovered.reclaim();
          expect(backend.getTurnNode(head), isNull);
          for (final result in [staged, second, later]) {
            expect(recovered.hasObject(result.objectHash), isTrue);
          }
          check();
          recovered.reconcileRun('run');
          recovered.reconcileRun('run');
          check();
          final run = backend.getRun('run')!;
          expect(run.pendingCheckpointHash, isEmpty);
          expect(run.currentStepIndex, 0);
          expect(run.createdTurnNodes, isEmpty);
          expect(recovered.getTurn('turn')!.headTurnNodeHash, root);
          expect(recovered.getTurn('turn')!.updatedAtMs, 10);
          expect(backend.getBranch('main')!.headTurnNodeHash, sibling);
          recovered.createTurn('child', thread, 'main', 'turn', root);
          return;
        }
        recovered.setBranchHead('main', root);
        clock.setMs(24);
        expectKernelError(
          () => recovered.reconcileRun('run'),
          'branch_updated_at_regressed',
        );
        expect(backend.getBranch('main')!.headTurnNodeHash, root);
        expect(backend.getBranch('main')!.updatedAtMs, 25);
        expect(backend.getRun('run')!.pendingCheckpointHash, head);
        expect(backend.getRun('run')!.updatedAtMs, 20);
        expect(recovered.getTurn('turn')!.headTurnNodeHash, root);
      }
      clock.setMs(scenario == 'early' ? 9 : 27);
      recovered.reconcileRun('run');
      expect(backend.publish, isNull);
      clock.setMs(30);
      recovered.reconcileRun('run');
      expect(recovered.getTurn('turn')!.headTurnNodeHash, head);
      expect(recovered.getTurn('turn')!.updatedAtMs, 20);
      expect(backend.getBranch('main')!.headTurnNodeHash, wantHead);
      final branchTime = switch (scenario) {
        'same hash' || 'descendant' => 25,
        'lost CAS to same hash' || 'rewind' || 'rewind during CAS' => 27,
        _ => 20,
      };
      expect(backend.getBranch('main')!.updatedAtMs, branchTime);
      final run = backend.getRun('run')!;
      expect(run.updatedAtMs, 20);
      expect(run.pendingCheckpointHash, isEmpty);
      expect(run.currentStepIndex, 1);
      expect(run.createdTurnNodes, [head]);
      final state = recovered.recoveryState('run');
      expect(state.consumedStagedResults, [staged, second]);
      expect(state.uncommittedStagedResults, isEmpty);
      if (scenario == 'descendant') {
        expectKernelError(
          () => recovered.completeRun('run', staged.objectHash),
          errCheckpointLateralConflict,
        );
        recovered.reconcileRun('run');
        final after = backend.getRun('run')!;
        expect(after.status, RunStatus.running);
        expect(after.updatedAtMs, run.updatedAtMs);
        expect(after.pendingCheckpointHash, isEmpty);
        expect(after.createdTurnNodes, [head]);
        expect(backend.listChildTurnNodes(head).single.hash, wantHead);
        expect(recovered.getTurn('turn')!.headTurnNodeHash, head);
        expect(backend.getBranch('main')!.headTurnNodeHash, wantHead);
      }
      recovered.createTurn('child', thread, 'main', 'turn', head);
    });
  }
}
