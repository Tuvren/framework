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

class _CallbackClock implements Clock {
  void Function()? onRead;
  int now = 10;

  @override
  int nowMs() {
    onRead?.call();
    return now;
  }
}

// Let the sibling win between the base check and publication.
class _SiblingBeforeSwap extends InMemoryBackend {
  void Function()? onEvent;

  @override
  void putEventAt(String mediaType, List<int> bytes, int now) {
    onEvent?.call();
    super.putEventAt(mediaType, bytes, now);
  }

  _SiblingBeforeSwap(super.clock);

  void Function(TurnNode?, TurnTree?)? publish;
  void Function(String)? afterPublish;
  void Function()? onSnapshot;

  @override
  Branch? getBranch(String id) {
    final branch = super.getBranch(id);
    final observe = onSnapshot;
    onSnapshot = null;
    observe?.call();
    return branch;
  }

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
    final swapped = super.publishCheckpoint(branchId, node, tree, now);
    if (swapped) afterPublish?.call(node.hash);
    return swapped;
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
  for (final storageTime in [5, 1000]) {
    test('tracked Run uses kernel time with storage at $storageTime', () {
      final clock = ManualClock(100);
      final storage = InMemoryBackend(ManualClock(storageTime));
      final kernel = Kernel('scope', clock, storage);
      kernel.registerSchema(canonicalSchema());
      final root =
          kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
      kernel.createTurn('turn', thread, 'main', null, root);
      if (storageTime > 200) {
        kernel.backend = FaultInjectingBackend(
          storage,
          const FaultPlan(
            point: FaultPoint.afterCommitBeforeAck,
            policy: FaultPolicy.once,
          ),
        );
      }
      clock.setMs(200);
      kernel.createRun('run', 'turn', 'main', 'schema_main', root, steps);
      final created = storage.getRun('run')!;
      expect(created.createdAtMs, 200);
      expect(created.updatedAtMs, 200);
      clock.setMs(210);
      void step() => kernel.completeStep('run', 'step', '', '');
      if (storageTime > 200) {
        expectKernelError(step, errPersistenceFaultInjected);
        clock.setMs(190);
        kernel.reconcileRun('run');
      } else {
        step();
      }
      final run = storage.getRun('run')!;
      expect(run.createdAtMs, 200);
      expect(run.updatedAtMs, 210);
      expect(run.currentStepIndex, 1);
      expect(kernel.getTurn('turn')!.updatedAtMs, 210);
      expect(
        storage.getTurnNode(run.createdTurnNodes.single)!.createdAtMs,
        210,
      );
    });
  }

  test('Run admission sees a competing writer in the clock callback', () {
    final clock = _CallbackClock();
    final backend = InMemoryBackend(ManualClock(5));
    final kernel = Kernel('scope', clock, backend);
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    kernel.createTurn('turn', thread, 'main', null, root);
    void start(String id) =>
        kernel.createRun(id, 'turn', 'main', 'schema_main', root, steps);
    clock.onRead = () {
      clock.onRead = null;
      start('winner');
    };
    expectKernelError(() => start('loser'), errBranchAlreadyActive);
    expect(backend.getRun('loser'), isNull);
    expect(backend.listRunsByBranch('main').single.runId, 'winner');
  });
  for (final operation in ['step', 'complete', 'empty', 'renew', 'preempt']) {
    test('reject regressing Run before $operation', () {
      final clock = ManualClock(100);
      final backend = InMemoryBackend(clock);
      final kernel = Kernel('scope', clock, backend);
      kernel.registerSchema(canonicalSchema());
      final root =
          kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
      final turn = kernel.createTurn('a', thread, 'main', null, root);
      clock.setMs(200);
      kernel.createRun('run', 'a', 'main', 'schema_main', root, steps);
      final (token, _) = kernel.acquireLease('run', 'owner', 100);
      final staged = StagedResult(
        taskId: 'task',
        objectHash: kernel.putObject('text/plain', [1]),
        objectType: 'message',
        timestamp: 200,
        status: StagedResultStatus.completed,
      );
      if (operation != 'empty') kernel.stageResult('run', staged);
      void write() {
        switch (operation) {
          case 'step':
            kernel.completeStep('run', 'step', '', '');
          case 'renew':
            kernel.renewLease('run', 'owner', token, 200);
          case 'preempt':
            kernel.preemptStaleRun('run', 300);
          default:
            kernel.completeRun('run', '');
        }
      }

      clock.setMs(150);
      expectKernelError(write, 'run_updated_at_regressed');
      final run = backend.getRun('run')!;
      expect(run.status, RunStatus.running);
      expect(run.leaseExpiresAtMs, 300);
      expect(run.updatedAtMs, 200);
      expect(run.currentStepIndex, 0);
      expect(run.createdTurnNodes, isEmpty);
      expect(run.pendingCheckpointHash, isEmpty);
      expect(backend.getBranch('main')!.headTurnNodeHash, root);
      expect(kernel.getTurn('a'), turn);
      expect(backend.listChildTurnNodes(root), isEmpty);
      expect(
        backend.peekStagedResults('run'),
        operation == 'empty' ? [] : [staged],
      );
      expect(backend.getObject(staged.objectHash)!.bytes, [1]);
      clock.setMs(200);
      write();
      expect(backend.getRun('run')!.updatedAtMs, 200);
      if (operation == 'renew') {
        expect(backend.getRun('run')!.leaseExpiresAtMs, 400);
      } else if (operation == 'empty') {
        expect(backend.getRun('run')!.status, RunStatus.completed);
      } else {
        expect(kernel.getTurn('a')!.headTurnNodeHash, isNot(root));
      }
    });
  }

  test('reject a regressing Run before creating an archive', () {
    final clock = ManualClock(100);
    final backend = InMemoryBackend(clock);
    final kernel = Kernel('scope', clock, backend);
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    kernel.createTurn('a', thread, 'main', null, root);
    kernel.createRun('run', 'a', 'main', 'schema_main', root, steps);
    final head = kernel.completeStep('run', 'step', '', '');
    clock.setMs(200);
    kernel.acquireLease('run', 'owner', 100);
    clock.setMs(150);
    expectKernelError(
      () => kernel.setBranchHead('main', root),
      'run_updated_at_regressed',
    );
    expect(backend.listBranchesByThread(thread).single.headTurnNodeHash, head);
    expect(backend.getRun('run')!.status, RunStatus.running);
    expect(backend.getRun('run')!.updatedAtMs, 200);
    clock.setMs(200);
    kernel.setBranchHead('main', root);
    expect(backend.getRun('run')!.status, RunStatus.failed);
    expect(backend.getBranch('main')!.headTurnNodeHash, root);
  });

  test('retained Turn keeps archive', () {
    final clock = ManualClock(100);
    final backend = InMemoryBackend(clock);
    final kernel = Kernel('scope', clock, backend);
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    Branch rewind(String id) {
      kernel.createTurn(id, thread, 'main', null, root);
      kernel.createRun(id, id, 'main', 'schema_main', root, steps);
      kernel.completeRun(id, kernel.putObject('text/plain', id.codeUnits));
      final tip = backend.getBranch('main')!.headTurnNodeHash;
      kernel.setBranchHead('main', root);
      return backend
          .listBranchesByThread(thread)
          .singleWhere((b) => b.headTurnNodeHash == tip);
    }

    final orphan = rewind('orphan');
    final archive = rewind('a');
    final b = kernel.createTurn('b', thread, archive.branchId, null, root);
    final c = kernel.createTurn('c', thread, 'main', 'b', root);
    for (var i = 0; i < 2; i++) {
      kernel.reclaim();
      expect(kernel.getTurn('b'), b);
      expect(kernel.getTurn('c'), c);
      expect(
        backend.getBranch(b.branchId)?.headTurnNodeHash,
        archive.headTurnNodeHash,
      );
      final node = backend.getTurnNode(archive.headTurnNodeHash)!;
      expect(node.previousTurnNodeHash, root);
      expect(backend.getObject(node.eventHash)!.bytes, 'a'.codeUnits);
      expect(backend.getBranch(orphan.branchId), isNull);
      expect(backend.getTurnNode(orphan.headTurnNodeHash), isNull);
    }
    kernel.createTurn('d', thread, 'main', 'c', root);
  });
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

  test('preemption reserves the Turn before writing the event', () {
    final clock = _CallbackClock();
    final backend = _SiblingBeforeSwap(clock);
    final kernel = Kernel('scope', clock, backend);
    kernel.registerSchema(canonicalSchema());
    final root =
        kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
    kernel.createTurn('turn', thread, 'main', null, root);
    kernel.createRun('run', 'turn', 'main', 'schema_main', root, steps);
    kernel.acquireLease('run', 'owner', 5);
    clock.now = 20;
    var reads = 0;
    var attempted = false;
    clock.onRead = () => reads++;
    backend.onEvent = () {
      attempted = true;
      clock.onRead = null;
      expectKernelError(
        () => kernel.createTurn('child', thread, 'main', 'turn', root),
        'kernel_runtime_turn_head_has_dependent_turns',
      );
      clock.now = 5;
      clock.onRead = () => reads++;
    };
    kernel.preemptStaleRun('run', 20);
    expect(attempted, isTrue);
    expect(reads, 1);
    expect(backend.getRun('run')!.updatedAtMs, 20);
    final node =
        backend.getTurnNode(backend.getBranch('main')!.headTurnNodeHash)!;
    expect(node.createdAtMs, 20);
    expect(backend.getObject(node.eventHash)!.createdAtMs, 20);
    expect(kernel.getTurn('child'), isNull);
    final head = backend.getBranch('main')!.headTurnNodeHash;
    expect(head, isNot(root));
    expect(kernel.getTurn('turn')!.headTurnNodeHash, head);
  });

  for (final operation in ['step', 'complete', 'preempt']) {
    test('published $operation checkpoint without staging', () {
      final clock = ManualClock(10);
      final backend = InMemoryBackend(clock);
      final kernel = Kernel('scope', clock, backend);
      kernel.registerSchema(canonicalSchema());
      final root =
          kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
      kernel.createTurn('turn', thread, 'main', null, root);
      kernel.createRun('run', 'turn', 'main', 'schema_main', root, steps);
      kernel.backend = FaultInjectingBackend(
        backend,
        const FaultPlan(
          point: FaultPoint.afterCommitBeforeAck,
          policy: FaultPolicy.once,
        ),
      );
      expectKernelError(() {
        switch (operation) {
          case 'step':
            kernel.completeStep('run', 'step', '', '');
          case 'complete':
            kernel.completeRun('run', kernel.putObject('text/plain', [1]));
          case 'preempt':
            kernel.acquireLease('run', 'owner', 1);
            clock.setMs(20);
            kernel.preemptStaleRun('run', 20);
        }
      }, errPersistenceFaultInjected);
      final head = backend.getBranch('main')!.headTurnNodeHash;
      expect(head, isNot(root));
      expect(backend.getRun('run')!.createdTurnNodes, isEmpty);
      expect(backend.getRun('run')!.currentStepIndex, 0);
      void check() {
        final state = kernel.recoveryState('run');
        expect(state.lastTurnNodeHash, head);
        expect(
          state.lastCompletedStepId,
          operation == 'preempt' ? null : 'step',
        );
        expect(state.consumedStagedResults, isEmpty);
        expect(state.uncommittedStagedResults, isEmpty);
      }

      check();
      kernel.backend = backend;
      kernel.reconcileRun('run');
      kernel.reconcileRun('run');
      check();
    });
  }

  for (final operation in [
    'draft',
    'step',
    'sibling',
    'complete',
    'preempt',
    'reconcile',
  ]) {
    test(
      'archival rewind retires the failed Run reservation for $operation',
      () {
        final clock = _CallbackClock();
        final backend = InMemoryBackend(clock);
        final kernel = Kernel('scope', clock, backend);
        kernel.registerSchema(canonicalSchema());
        final root =
            kernel.createThread(thread, 'schema_main', 'main').rootTurnNodeHash;
        kernel.createTurn('first', thread, 'main', null, root);
        kernel.createRun('old', 'first', 'main', 'schema_main', root, const [
          ...steps,
          StepDeclaration(id: 'next', deterministic: false, sideEffects: false),
          StepDeclaration(id: 'last', deterministic: false, sideEffects: false),
        ]);
        final base = kernel.completeStep('old', 'step', '', '');
        kernel.createTurn('second', thread, 'main', null, root);
        final work = StagedResult(
          taskId: 'task',
          objectType: 'message',
          objectHash: kernel.putObject('text/plain', [1]),
          timestamp: 10,
          status: StagedResultStatus.completed,
        );
        kernel.stageResult('old', work);
        final point =
            operation == 'draft' || operation == 'sibling'
                ? FaultPoint.midCommit
                : FaultPoint.afterCommitBeforeAck;
        kernel.backend = FaultInjectingBackend(
          backend,
          FaultPlan(point: point, policy: FaultPolicy.once),
        );
        expectKernelError(() {
          switch (operation) {
            case 'complete':
              kernel.completeRun('old', '');
            case 'preempt':
              kernel.acquireLease('old', 'owner', 1);
              clock.now = 20;
              kernel.preemptStaleRun('old', 20);
            default:
              kernel.completeStep('old', 'next', '', '');
          }
        }, errPersistenceFaultInjected);
        kernel.backend = backend;
        final marker = backend.getRun('old')!;
        final pending = marker.pendingCheckpointHash;
        final node = backend.getTurnNode(pending)!;
        if (operation == 'sibling') {
          kernel.commitSiblingCheckpoint('main', base, node);
        }
        final published = operation != 'draft';
        final position = published ? pending : base;
        final lastStep = switch (operation) {
          'complete' => 'last',
          'step' || 'sibling' || 'reconcile' => 'next',
          _ => 'step',
        };
        void checkProgress([List<StagedResult> uncommitted = const []]) {
          final state = kernel.recoveryState('old');
          expect(state.lastTurnNodeHash, position);
          expect(state.lastCompletedStepId, lastStep);
          expect(state.uncommittedStagedResults, uncommitted);
          expect(state.consumedStagedResults, published ? [work] : []);
        }

        checkProgress(published ? [] : [work]);
        clock.now = 30;
        var reconciled = false;
        if (operation == 'reconcile') {
          clock.onRead = () {
            clock.onRead = null;
            kernel.reconcileRun('old');
            expect(backend.getRun('old')!.pendingCheckpointHash, isEmpty);
            checkProgress();
            reconciled = true;
          };
        }
        kernel.setBranchHead('main', root);
        expect(reconciled, operation == 'reconcile');
        checkProgress();
        expect(backend.getBranch('main')!.headTurnNodeHash, root);
        final archive = backend
            .listBranchesByThread(thread)
            .singleWhere((b) => b.archivedFromBranchId == 'main');
        expect(archive.headTurnNodeHash, position);
        expect(kernel.getTurn('first')!.headTurnNodeHash, position);
        expect(kernel.getTurn('first')!.updatedAtMs, marker.updatedAtMs);
        kernel.setBranchHead('main', base);
        kernel.createRun('new', 'second', 'main', 'schema_main', base, steps);
        kernel.stageResult('new', work);
        final head = kernel.completeStep('new', 'step', node.eventHash, '');
        expect(head, pending);
        expect(kernel.recoveryState('new').uncommittedStagedResults, isEmpty);
        kernel.stageResult('new', work);
        for (var attempt = 0; attempt < 2; attempt++) {
          kernel.reconcileRun('old');
          kernel.reconcileRun('new');
          final old = backend.getRun('old')!;
          expect(old.status, RunStatus.failed);
          expect(old.pendingCheckpointHash, isEmpty);
          expect(old.pendingCheckpointKind, isNull);
          expect(old.pendingTurnUpdatedAtMs, isNull);
          checkProgress();
          expect(old.createdTurnNodes, [base, if (published) pending]);
          expect(old.hasLease, isFalse);
          if (operation == 'preempt') {
            expect(old.preemptionReason, 'stale_running_recovery');
          }
          expect(backend.getBranch('main')!.headTurnNodeHash, head);
          final state = kernel.recoveryState('new');
          expect(state.lastTurnNodeHash, head);
          expect(state.consumedStagedResults, [work]);
          expect(state.uncommittedStagedResults, [work]);
        }
      },
    );
  }

  for (final scenario in [
    'same hash before reservation',
    'interrupted before swap',
    'staging visibility',
    'first write failure',
    'shared node failure',
    'foreign winner failure',
    'reserved draft',
    'publication race',
    'shared draft',
    'published same',
    'published successor',
    'early',
    'late',
    'later staging',
    'same hash',
    'lost CAS to same hash',
    'rewind',
    'rewind during CAS',
    'descendant',
    'sibling',
    'already published',
    'rewound publication',
    'rewound publication with sibling',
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
      if (scenario == 'same hash before reservation' ||
          scenario == 'interrupted before swap') {
        final sibling = Kernel('scope', clock, backend);
        final tree = backend.getTurnNode(root)!.turnTreeHash;
        final before = backend.getRun('run')!;
        late String winner;
        backend.onSnapshot = () {
          expect(backend.getRun('run')!.pendingCheckpointHash, isEmpty);
          winner = sibling.commitSiblingCheckpoint(
            'main',
            root,
            TurnNode(
              hash: '',
              schemaId: 'schema_main',
              turnTreeHash: tree,
              consumedStagedResults: [staged, second],
            ),
          );
        };
        var expected = errCheckpointLateralConflict;
        if (scenario == 'interrupted before swap') {
          clock.setMs(before.updatedAtMs);
          kernel.backend = FaultInjectingBackend(
            backend,
            const FaultPlan(
              point: FaultPoint.midCommit,
              policy: FaultPolicy.once,
            ),
          );
          expected = errPersistenceFaultInjected;
        }
        expectKernelError(
          () => kernel.completeStep('run', 'step', '', tree),
          expected,
        );
        kernel.backend = backend;
        kernel.reconcileRun('run');
        kernel.reconcileRun('run');
        expect(backend.getBranch('main')!.headTurnNodeHash, winner);
        expect(kernel.getTurn('turn')!.headTurnNodeHash, root);
        final run = backend.getRun('run')!;
        expect(run.pendingCheckpointHash, isEmpty);
        expect(run.updatedAtMs, before.updatedAtMs);
        expect(run.createdTurnNodes, isEmpty);
        final state = kernel.recoveryState('run');
        expect(state.lastTurnNodeHash, root);
        expect(state.lastCompletedStepId, isNull);
        expect(state.consumedStagedResults, isEmpty);
        expect(state.uncommittedStagedResults, [staged, second]);
        return;
      }
      if (scenario == 'reserved draft') {
        backend.publish = (_, _) {
          expectKernelError(
            () => kernel.createTurn('child', thread, 'main', 'turn', root),
            'kernel_runtime_turn_head_has_dependent_turns',
          );
          expectKernelError(
            () => kernel.updateTurnHead('turn', root),
            errRunPendingCheckpoint,
          );
        };
        final head = kernel.completeStep('run', 'step', '', '');
        expect(kernel.getTurn('child'), isNull);
        kernel.createTurn('child', thread, 'main', 'turn', head);
        return;
      }
      if (scenario == 'shared node failure' ||
          scenario == 'foreign winner failure') {
        kernel.createBranch('other', thread, root);
        late String shared;
        String? winner;
        backend.publish = (node, tree) {
          backend.putTurnTree(tree!);
          shared = kernel.commitSiblingCheckpoint('other', root, node!);
          expect(kernel.recoveryState('run').uncommittedStagedResults, [
            staged,
            second,
          ]);
          kernel.stageResult('run', staged);
          if (scenario == 'foreign winner failure') {
            winner = kernel.commitSiblingCheckpoint(
              'main',
              root,
              backend.getTurnNode(root)!,
            );
          }
          throw StateError('publication failed');
        };
        expect(
          () => kernel.completeStep('run', 'step', '', ''),
          throwsStateError,
        );
        kernel.reconcileRun('run');
        kernel.reconcileRun('run');
        expect(backend.getBranch('main')!.headTurnNodeHash, winner ?? shared);
        expect(kernel.recoveryState('run').uncommittedStagedResults, [
          if (winner != null) ...[staged, second],
          staged,
        ]);
        return;
      }
      if (scenario == 'staging visibility' ||
          scenario == 'first write failure') {
        void check(String head, List<StagedResult> expected) {
          expect(backend.getBranch('main')!.headTurnNodeHash, head);
          final state = kernel.recoveryState('run');
          expect(state.uncommittedStagedResults, expected);
          expect(state.lastTurnNodeHash, head);
          expect(state.lastCompletedStepId, head == root ? null : 'step');
          expect(
            state.consumedStagedResults,
            head == root ? [] : [staged, second],
          );
        }

        if (scenario == 'first write failure') {
          backend.publish = (_, _) => throw StateError('first write');
          expect(
            () => kernel.completeStep('run', 'step', '', ''),
            throwsStateError,
          );
          expect(backend.getRun('run')!.pendingCheckpointHash, isEmpty);
          expect(backend.getRun('run')!.updatedAtMs, 10);
          check(root, [staged, second]);
          kernel.reconcileRun('run');
        }
        backend.publish = (_, _) {
          check(root, [staged, second]);
          kernel.stageResult('run', staged);
        };
        backend.afterPublish = (head) => check(head, [staged]);
        final head = kernel.completeStep('run', 'step', '', '');
        kernel.reconcileRun('run');
        check(head, [staged]);
        expect(backend.getTurnNode(head)!.consumedStagedResults, [
          staged,
          second,
        ]);
        return;
      }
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
              scenario == 'already published' ||
                      scenario == 'rewound publication' ||
                      scenario == 'rewound publication with sibling'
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
      final remaining = <StagedResult>[];
      if (scenario == 'rewound publication' ||
          scenario == 'rewound publication with sibling') {
        recovered.setBranchHead('main', root);
        wantHead =
            scenario == 'rewound publication with sibling'
                ? recovered.commitSiblingCheckpoint('main', root, foreign)
                : root;
        remaining.add(staged);
        recovered.stageResult('run', staged);
      } else if (scenario == 'later staging' ||
          scenario == 'already published') {
        remaining.addAll([staged, second]);
        for (final result in remaining) {
          recovered.stageResult('run', result);
        }
        expect(recovered.recoveryState('run').uncommittedStagedResults, [
          if (scenario == 'later staging') ...[staged, second],
          ...remaining,
        ]);
      } else if (scenario == 'descendant') {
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
        expect(recovered.recoveryState('run').uncommittedStagedResults, [
          staged,
          second,
        ]);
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

          check();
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
      final stateBefore = recovered.recoveryState('run');
      final published = const [
        'same hash',
        'descendant',
        'already published',
        'rewound publication',
        'rewound publication with sibling',
      ].contains(scenario);
      expect(stateBefore.lastTurnNodeHash, published ? head : root);
      expect(stateBefore.lastCompletedStepId, published ? 'step' : null);
      expect(
        stateBefore.consumedStagedResults,
        published ? [staged, second] : [],
      );
      expect(stateBefore.uncommittedStagedResults, [
        if (!published) ...[staged, second],
        ...remaining,
      ]);
      clock.setMs(scenario == 'early' ? 9 : 27);
      recovered.reconcileRun('run');
      expect(backend.publish, isNull);
      clock.setMs(30);
      recovered.reconcileRun('run');
      expect(recovered.getTurn('turn')!.headTurnNodeHash, head);
      expect(recovered.getTurn('turn')!.updatedAtMs, 20);
      expect(backend.getBranch('main')!.headTurnNodeHash, wantHead);
      final branchTime = switch (scenario) {
        'same hash' ||
        'descendant' ||
        'rewound publication' ||
        'rewound publication with sibling' => 25,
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
      expect(state.uncommittedStagedResults, remaining);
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
