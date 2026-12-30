/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { assertKernelRecord, TuvrenPersistenceError } from "@tuvren/core";
import type { HashString } from "@tuvren/core";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { ContextManifest } from "@tuvren/core/execution";
import { ENVELOPE_MAGIC, IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { TuvrenMessage } from "@tuvren/core/messages";
import type { RuntimeRunner } from "@tuvren/core/runner";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import {
  createContextManifest,
  createRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { readRecoveredRuntimeStatus } from "../src/lib/runtime-core-head-state.ts";
import { prepareExpiredToolBatch } from "./runtime-core-cold-recovery-test-helpers.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  extractTurnId,
  fromSynchronousVariadicAwaited,
  overwriteBranchSinglePath,
  readBranchCheckpointEventTypes,
  readBranchContextManifest,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

const runGrowingTurn = async (size: number, withHook: boolean) => {
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
  });
  type Phase =
    | "startup"
    | "policy"
    | "runner"
    | "iteration"
    | "afterTurn"
    | "status"
    | "handle";
  const reads: Record<Phase, HashString[]> = {
    startup: [],
    policy: [],
    runner: [],
    iteration: [],
    afterTurn: [],
    status: [],
    handle: [],
  };
  let phase: Phase = "startup";
  const finalPhase = withHook ? "afterTurn" : "status";
  let iteration = 0;
  let policyMessagePaths = 0;
  let policyHistoryWalks = 0;
  let policyNodes = 0;
  const decisions: ContextManifest[] = [];
  const inputs: TuvrenMessage[][] = [];
  const hooks: TuvrenMessage[][] = [];
  const runner = {
    execute: fromSynchronousVariadicAwaited((context) => {
      phase = "iteration";
      inputs.push([...context.messages]);
      iteration += 1;
      return {
        messages: [assistantText(`answer ${iteration}`)],
        resolution:
          iteration === size - 1
            ? { reason: "done", type: "end_turn" }
            : { type: "continue_iteration" },
      };
    }),
    id: "fake",
  } satisfies RuntimeRunner;
  const runtime = createTuvrenRuntime({
    defaultRunnerId: runner.id,
    kernel,
    runnerRegistry: createRunnerRegistry([runner]),
    telemetry: {
      event(event) {
        if (event.kind === "state.checkpoint") {
          if (iteration === 0) {
            phase = "policy";
          } else if (phase === "status") {
            phase = "handle";
          }
        }
      },
      span(span) {
        if (span.kind === "iteration") {
          phase = iteration < size - 1 ? "policy" : finalPhase;
        }
      },
    },
  });
  const { branchId, threadId } = await runtime.createThread({});
  const { get } = kernel.store;
  const { resolve } = kernel.tree;
  const { get: getNode, walkBack } = kernel.node;
  kernel.node.get = async (hash) => {
    if (phase === "policy") {
      policyNodes += 1;
    }
    return await getNode(hash);
  };
  kernel.node.walkBack = (...args) => {
    if (phase === "policy") {
      policyHistoryWalks += 1;
    }
    return walkBack(...args);
  };
  kernel.store.get = async (hash) => {
    reads[phase].push(hash);
    return await get(hash);
  };
  kernel.tree.resolve = async (hash, path) => {
    if (phase === "policy" && path === "messages") {
      policyMessagePaths += 1;
    }
    return await resolve(hash, path);
  };
  const handle = runtime.executeTurn({
    branchId,
    config: {
      contextPolicy: {
        evaluate(manifest) {
          decisions.push(manifest);
          phase = "runner";
          return { action: "none" };
        },
      },
      extensions: withHook
        ? [
            {
              afterTurn({ messages }) {
                hooks.push(messages);
                phase = "status";
              },
              name: "audit",
            },
          ]
        : [],
      name: "primary",
    },
    signal: textSignal("grow"),
    threadId,
  });
  const result = await handle.awaitResult();
  kernel.store.get = get;
  kernel.tree.resolve = resolve;
  kernel.node.get = getNode;
  kernel.node.walkBack = walkBack;
  const { paths: tree, turnTreeHash } = await runtime.getTurnState({
    branchId,
    threadId,
  });
  const hashes = tree.messages;
  const hasMessageHashes = Array.isArray(hashes);
  if (!hasMessageHashes) {
    throw new Error("missing active message hashes");
  }
  const bodyReads = (key: Phase) =>
    reads[key].filter((hash) => hashes.includes(hash));
  const observations = {
    bodyReads,
    decisions,
    hashes,
    hooks,
    inputs,
    policyMessagePaths,
    policyHistoryWalks,
    policyNodes,
    reads,
    result,
    tree,
  };
  const { messages } = await runtime.readBranchMessages({ branchId });
  return {
    ...observations,
    durable: toKrakenMessages(messages),
    manifest: await readBranchContextManifest(kernel, branchId),
    status: handle.status(),
    storedStatus: await readRecoveredRuntimeStatus(kernel, turnTreeHash),
  };
};

test("a same-turn checkpoint during beforeIteration refreshes policy metadata before runner hydration", async () => {
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
  });
  const { get } = kernel.store;
  const reads: HashString[] = [];
  const manifests: ContextManifest[] = [];
  const inputs: TuvrenMessage[][] = [];
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel,
    runnerRegistry: createRunnerRegistry([
      {
        id: "fake",
        execute: fromSynchronousVariadicAwaited(({ manifest, messages }) => {
          manifests.push(manifest);
          inputs.push([...messages]);
          return {
            messages: [assistantText("answer")],
            resolution: { type: "end_turn", reason: "done" },
          };
        }),
      },
    ]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  const branch = { branchId, threadId };
  const extensions = { audit: { updated: true } };
  const handle = runtime.executeTurn({
    ...branch,
    signal: textSignal("first"),
    config: {
      name: "primary",
      extensions: [
        {
          name: "audit",
          async beforeIteration({ manifest, turnId }) {
            manifests.push(manifest);
            const updated = { ...manifest, extensions };
            assertKernelRecord(updated, "same-turn manifest");
            await overwriteBranchSinglePath(
              kernel,
              branchId,
              turnId,
              "context.manifest",
              updated
            );
            kernel.store.get = async (hash) => {
              reads.push(hash);
              return await get(hash);
            };
          },
        },
      ],
      contextPolicy: {
        evaluate(manifest) {
          kernel.store.get = get;
          manifests.push(manifest);
          return { action: "none" };
        },
      },
    },
  });
  expect(await handle.awaitResult()).toMatchObject({ status: "completed" });
  const stored = await runtime.getTurnState(branch);
  const { messages } = await runtime.readBranchMessages({ branchId });
  const durable = toKrakenMessages(messages);
  const input = durable.slice(0, -1);
  const current = createContextManifest(input, extensions);
  expect(inputs).toEqual([input]);
  expect(manifests).toEqual([createContextManifest(input), current, current]);
  expect(reads).toHaveLength(2);
  const hashes = stored.paths.messages;
  expect(
    reads.some((hash) => Array.isArray(hashes) && hashes.includes(hash))
  ).toBe(false);
  expect(stored.manifest).toEqual(createContextManifest(durable, extensions));
  expect(handle.status()).toMatchObject({
    phase: "completed",
    manifest: stored.manifest,
  });
});

test.each([
  "input checkpoint",
  "beforeTurn",
  "beforeIteration",
  "continuing afterIteration",
  "terminal afterIteration",
  "handoff checkpoint",
  "handoff hydration",
  "handoff run creation",
  "afterTurn",
])(
  "a foreign turn winning during %s keeps its head and is not consumed by the losing turn",
  async (hook) => {
    const kernel = createRuntimeKernel({
      backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
    });
    const prelude = hook === "input checkpoint";
    const before =
      prelude || hook === "beforeTurn" || hook === "beforeIteration";
    const continuing = hook === "continuing afterIteration";
    const handoff = hook.startsWith("handoff");
    const calls: string[] = [];
    const makeRuntime = (name: string) =>
      createTuvrenRuntime({
        defaultRunnerId: "fake",
        kernel,
        resolveAgentConfig: (agent) => ({ name: agent }),
        runnerRegistry: createRunnerRegistry([
          {
            execute: fromSynchronousVariadicAwaited((context) => {
              const { iterationCount } = context;
              calls.push(name);
              if (handoff && name === "outer" && iterationCount === 1) {
                return {
                  messages: [assistantText(name)],
                  resolution: {
                    type: "handoff",
                    targetAgent: "reviewer",
                    contextPlan: context.handoff.createContextPlan({
                      reason: "review",
                      targetAgent: "reviewer",
                    }),
                  },
                };
              }
              return {
                messages: [assistantText(name)],
                resolution:
                  name === "outer" && continuing && iterationCount === 1
                    ? { type: "continue_iteration" }
                    : { type: "end_turn", reason: "done" },
              };
            }),
            id: "fake",
          },
        ]),
      });
    const runtime = makeRuntime("outer");
    const other = makeRuntime("winner");
    const { branchId, threadId } = await runtime.createThread({});
    const branch = { branchId, threadId };
    const { get } = kernel.store;
    const reads: HashString[] = [];
    const hooks: TuvrenMessage[][] = [];
    const readMessages = async () => {
      const { messages } = await runtime.readBranchMessages({ branchId });
      return toKrakenMessages(messages);
    };
    const runOther = (text: string) =>
      other.executeTurn({
        ...branch,
        config: { name: "other" },
        signal: textSignal(text),
      });
    let winningHead: HashString | undefined;
    const advance = async (context?: {
      messages: TuvrenMessage[];
    }): Promise<undefined> => {
      if (context !== undefined) {
        hooks.push(context.messages);
      }
      const result = await runOther("second").awaitResult();
      if (result.status === "completed") {
        ({ turnNodeHash: winningHead } = await other.getTurnState(branch));
      }
      kernel.store.get = async (hash) => {
        reads.push(hash);
        return await get(hash);
      };
    };
    if (hook === "handoff run creation") {
      const { create } = kernel.run;
      kernel.run.create = async (...args) => {
        if (args[5][0]?.id === "handoff_context") {
          kernel.run.create = create;
          await advance();
        }
        return await create(...args);
      };
    } else if (prelude || handoff) {
      const { updateHead } = kernel.turn;
      let checkpoints = 0;
      kernel.turn.updateHead = async (...args) => {
        await updateHead(...args);
        checkpoints += 1;
        if (checkpoints === (prelude ? 1 : 2)) {
          kernel.turn.updateHead = updateHead;
          if (hook === "handoff hydration") {
            const { get: getBranch } = kernel.branch;
            kernel.branch.get = async (id) => {
              const guarded = await getBranch(id);
              kernel.branch.get = getBranch;
              await advance();
              return guarded;
            };
          } else {
            await advance();
          }
        }
      };
    }
    const observe = ({
      messages,
    }: {
      messages: TuvrenMessage[];
    }): undefined => {
      hooks.push(messages);
    };
    const beforeTurn = hook === "beforeTurn" ? advance : undefined;
    const handle = runtime.executeTurn({
      ...branch,
      signal: textSignal("first"),
      config: {
        name: "primary",
        contextPolicy: {
          evaluate() {
            calls.push("policy");
            return { action: "none" };
          },
        },
        extensions: [
          {
            name: "audit",
            beforeTurn: prelude ? observe : beforeTurn,
            beforeIteration: hook === "beforeIteration" ? advance : observe,
            afterIteration:
              continuing || hook === "terminal afterIteration"
                ? advance
                : undefined,
            afterTurn: hook === "afterTurn" ? advance : observe,
          },
        ],
      },
    });
    const events = await collectEvents(handle.events());
    kernel.store.get = get;
    expect(calls).toEqual(before ? ["winner"] : ["policy", "outer", "winner"]);
    expect(await handle.awaitResult()).toMatchObject({
      status: "failed",
      error: { code: "kernel_runtime_run_branch_head_mismatch" },
    });
    const errors = events.filter((event) => event.type === "error");
    expect(errors.map((event) => event.fatal)).toEqual([true]);
    expect(events.some((event) => event.type === "turn.end")).toBe(false);
    const stored = await runtime.getTurnState(branch);
    expect(winningHead).toBe(stored.turnNodeHash);
    const hashes = stored.paths.messages;
    expect(
      reads.filter((hash) => Array.isArray(hashes) && hashes.includes(hash))
    ).toEqual([]);
    const durable = await readMessages();
    expect(durable).toHaveLength(before ? 3 : 4);
    const own = durable.slice(0, -2);
    const expectedHooks = before ? [] : [own.slice(0, 1)];
    if (!(prelude || handoff)) {
      expectedHooks.push(own);
    }
    expect(hooks).toEqual(expectedHooks);
    expect(durable.at(-1)).toEqual(assistantText("winner"));
    expect(stored.manifest).toEqual(createContextManifest(durable));
    expect(handle.status()).toMatchObject({
      phase: "failed",
      manifest: createContextManifest(own),
    });
    expect(
      await readRecoveredRuntimeStatus(kernel, stored.turnTreeHash)
    ).toMatchObject({
      state: "completed",
      activeAgent: "other",
    });
    if (handoff) {
      const following = await runOther("third").awaitResult();
      expect(following.status).toBe("completed");
      expect(await readMessages()).toEqual([
        ...durable,
        { ...textSignal("third"), role: "user" },
        assistantText("winner"),
      ]);
    }
  }
);

const createMemoryRuntime = (
  kernel: ReturnType<typeof createRuntimeKernel>,
  inputs: TuvrenMessage[][]
) =>
  createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel,
    runnerRegistry: createRunnerRegistry([
      {
        id: "fake",
        execute: fromSynchronousVariadicAwaited(({ messages }) => {
          inputs.push([...messages]);
          return {
            messages: [assistantText(`answer ${inputs.length}`)],
            resolution: { type: "end_turn", reason: "done" },
          };
        }),
      },
    ]),
  });

test("a failed tool batch does not rewind a winner after the failed run closes", async () => {
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
  });
  const winner = createMemoryRuntime(kernel, []);
  const branch = await winner.createThread({});
  const call = { callId: "call-fault", input: {}, name: "missing" };
  const loser = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel,
    runnerRegistry: createRunnerRegistry([
      {
        id: "fake",
        execute: fromSynchronousVariadicAwaited(() => ({
          messages: [assistantToolCalls([call])],
          resolution: { type: "continue_iteration" as const },
          toolExecutionMode: "sequential" as const,
        })),
      },
    ]),
  });
  const { stage } = kernel.staging;
  kernel.staging.stage = async (...args) => {
    if (args[2].endsWith(`_${call.callId}`)) {
      kernel.staging.stage = stage;
      throw new Error("tool result staging failed");
    }
    return await stage(...args);
  };
  let winningHead: HashString | undefined;
  const { complete } = kernel.run;
  kernel.run.complete = async (...args) => {
    const result = await complete(...args);
    if (args[1] === "failed" && args[2] === undefined) {
      kernel.run.complete = complete;
      const next = winner.executeTurn({
        ...branch,
        config: { name: "winner" },
        signal: textSignal("second"),
      });
      const outcome = await next.awaitResult();
      if (outcome.status === "completed") {
        ({ turnNodeHash: winningHead } = await winner.getTurnState(branch));
      }
    }
    return result;
  };
  const handle = loser.executeTurn({
    ...branch,
    config: { name: "loser" },
    signal: textSignal("first"),
  });
  expect(await handle.awaitResult()).toMatchObject({
    status: "failed",
    error: { code: "kernel_runtime_run_branch_head_mismatch" },
  });
  const stored = await winner.getTurnState(branch);
  expect(winningHead).toBe(stored.turnNodeHash);
  expect(
    await readRecoveredRuntimeStatus(kernel, stored.turnTreeHash)
  ).toMatchObject({ state: "completed", activeAgent: "winner" });
});

test.each(["starts", "finishes"])(
  "a successor %s before the finalized handle settles",
  async (schedule) => {
    const kernel = createRuntimeKernel({
      backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
    });
    const inputs: TuvrenMessage[][] = [];
    const first = createMemoryRuntime(kernel, inputs);
    const next = createMemoryRuntime(kernel, inputs);
    const { branchId, threadId } = await first.createThread({});
    const branch = { branchId, threadId };
    const config = { name: "primary" };
    const outer = first.executeTurn({
      ...branch,
      config,
      signal: textSignal("first"),
    });
    const started: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const successor = next.executeTurn({
      ...branch,
      config: {
        ...config,
        extensions: [
          {
            name: "gate",
            async beforeTurn() {
              started.resolve();
              if (schedule === "starts") {
                await release.promise;
              }
            },
          },
        ],
      },
      signal: textSignal("next"),
    });
    const { updateHead } = kernel.turn;
    let finalized: HashString | undefined;
    kernel.turn.updateHead = async (...args) => {
      await updateHead(...args);
      const [checkpoint] = await readBranchCheckpointEventTypes(
        kernel,
        branchId
      );
      if (checkpoint === "turn_status_finalized") {
        kernel.turn.updateHead = updateHead;
        [, finalized] = args;
        const done = successor.awaitResult();
        await (schedule === "starts" ? started.promise : done);
      }
    };
    const events = await collectEvents(outer.events());
    release.resolve();
    expect(await successor.awaitResult()).toMatchObject({
      status: "completed",
    });
    expect(await outer.awaitResult()).toMatchObject({ status: "completed" });
    expect(events.at(-1)).toMatchObject({
      type: "turn.end",
      status: "completed",
    });
    const turn = await kernel.turn.get(extractTurnId(events));
    expect(turn?.headTurnNodeHash).toBe(finalized);
    const { messages } = await first.readBranchMessages({ branchId });
    const durable = toKrakenMessages(messages);
    expect(durable).toHaveLength(4);
    expect(inputs).toEqual([durable.slice(0, 1), durable.slice(0, 3)]);
    expect(outer.status()).toMatchObject({
      phase: "completed",
      manifest: createContextManifest(durable.slice(0, 2)),
    });
    const successorStatus = successor.status();
    const { manifest } = await next.getTurnState(branch);
    expect(successorStatus).toMatchObject({ phase: "completed", manifest });
  }
);

test("recovered history reaches policy, runner and afterTurn in durable order", async () => {
  const signal = "recover";
  const { harness, kernel, thread } = await prepareExpiredToolBatch(
    "head_reads",
    signal,
    [
      assistantToolCalls([{ callId: "lookup-1", input: {}, name: "lookup" }]),
      {
        role: "tool",
        parts: [
          {
            callId: "lookup-1",
            name: "lookup",
            output: { value: 1 },
            type: "tool_result",
          },
        ],
      },
    ]
  );
  const policies: ContextManifest[] = [];
  const inputs: TuvrenMessage[][] = [];
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel,
    now: () => 21,
    runLiveness: { executionOwnerId: "recover-head", leaseDurationMs: 50_000 },
    runnerRegistry: createRunnerRegistry([
      {
        execute: fromSynchronousVariadicAwaited((context) => {
          inputs.push([...context.messages]);
          return {
            messages: [assistantText("done")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }),
        id: "fake",
      },
    ]),
  });
  const { branchId, threadId } = thread;
  const handle = runtime.executeTurn({
    branchId,
    threadId,
    signal: textSignal(signal),
    config: {
      name: "primary",
      contextPolicy: {
        evaluate(manifest) {
          policies.push(manifest);
          return { action: "none" };
        },
      },
      extensions: [
        {
          name: "audit",
          afterTurn({ messages }) {
            inputs.push(messages);
          },
        },
      ],
    },
  });
  expect(await handle.awaitResult()).toMatchObject({ status: "completed" });
  const durable = toKrakenMessages(await harness.readBranchMessages(branchId));
  expect(durable.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "tool",
    "assistant",
  ]);
  const recovered = durable.slice(0, -1);
  expect(inputs).toEqual([recovered, durable]);
  expect(policies[0]).toEqual(createContextManifest(recovered));
  expect(handle.status().manifest).toEqual(
    await readBranchContextManifest(kernel, branchId)
  );
  expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
    state: "completed",
  });
});

const failurePrefix = (
  consumer: string,
  nextTurn: boolean,
  afterTurn: string
) => {
  const expected: TuvrenStreamEvent["type"][] =
    consumer === "resume" ? [] : ["turn.start"];
  if (!nextTurn && consumer !== "resume") {
    expected.push("state.checkpoint", "state.snapshot", "iteration.start");
  }
  if (consumer === afterTurn) {
    expected.push(
      "message.start",
      "text.delta",
      "text.done",
      "message.done",
      "state.checkpoint",
      "state.snapshot",
      "iteration.end"
    );
  }
  return expected;
};

for (const code of [
  "missing_message",
  "kernel_payload_erased",
  "execution_failed",
  "storage_unavailable",
]) {
  const deferred =
    "OD-45: body loss after the terminal iteration without afterTurn allows completion; the next turn fails";
  const afterTurn =
    "OD-45: afterTurn requires the terminal iteration's content";
  const typed = code === "missing_message" || code === "kernel_payload_erased";
  test.each([
    "runner",
    "rewrite",
    afterTurn,
    "resume",
    "fresh input",
    ...(typed ? [deferred] : []),
  ])(
    `%s: unreadable content preserves the branch (${code})`,
    async (consumer) => {
      const kernel = createRuntimeKernel({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
      });
      const beforeRunner = consumer === "runner" || consumer === "rewrite";
      const nextTurn = consumer === "fresh input" || consumer === deferred;
      const calls: string[] = [];
      const runtime = createTuvrenRuntime({
        defaultRunnerId: "fake",
        kernel,
        payloadCodec: {
          ...IDENTITY_PAYLOAD_CODEC,
          decrypt: fromSynchronousVariadicAwaited(() => {
            if (code === "execution_failed") {
              throw new Error("key service unavailable");
            }
            return {
              keyRef: "gone",
              reason: "key destroyed",
              status: "erased" as const,
            };
          }),
        },
        runnerRegistry: createRunnerRegistry([
          {
            execute: fromSynchronousVariadicAwaited(() => {
              calls.push("runner");
              if (consumer === "resume") {
                return {
                  messages: [
                    assistantToolCalls([
                      { callId: "a", name: "probe", input: {} },
                    ]),
                  ],
                  resolution: { type: "continue_iteration" },
                  toolExecutionMode: "sequential",
                };
              }
              return {
                messages: [assistantText("done")],
                resolution: { reason: "done", type: "end_turn" },
              };
            }),
            id: "fake",
          },
        ]),
      });
      const { branchId, threadId } = await runtime.createThread({});
      const branch = { branchId, threadId };
      let unavailable: HashString | undefined;
      let expectedHead: HashString | undefined;
      let failedReads = 0;
      const removeBody = async (): Promise<undefined> => {
        const { paths, turnNodeHash } = await runtime.getTurnState(branch);
        expectedHead = turnNodeHash;
        if (Array.isArray(paths.messages)) {
          unavailable = paths.messages.at(-1);
        }
      };
      const { get } = kernel.store;
      kernel.store.get = async (hash) => {
        if (hash === unavailable) {
          failedReads += 1;
          if (code === "storage_unavailable") {
            throw new TuvrenPersistenceError("store unavailable", { code });
          }
          return code === "missing_message" ? null : ENVELOPE_MAGIC;
        }
        return await get(hash);
      };
      let handle = runtime.executeTurn({
        branchId,
        threadId,
        signal: textSignal("check"),
        config: {
          name: "primary",
          contextPolicy: {
            evaluate() {
              if (consumer !== "rewrite") {
                return { action: "none" };
              }
              return {
                action: "drop",
                execute() {
                  calls.push("rewrite");
                  return [];
                },
              };
            },
          },
          tools: [
            {
              approval: true,
              name: "probe",
              description: "probe",
              inputSchema: { type: "object" },
              execute() {
                calls.push("tool");
                return {};
              },
            },
          ],
          extensions: [
            {
              name: "probe",
              beforeTurn: beforeRunner ? removeBody : undefined,
              afterIteration:
                consumer === afterTurn || consumer === deferred
                  ? removeBody
                  : undefined,
              afterTurn: nextTurn
                ? undefined
                : () => {
                    calls.push("afterTurn");
                  },
            },
          ],
        },
      });
      if (nextTurn) {
        const initial = await collectEvents(handle.events());
        expect(initial.at(-1)).toMatchObject({
          type: "turn.end",
          status: "completed",
        });
        expect(await handle.awaitResult()).toMatchObject({
          status: "completed",
        });
        expect(failedReads).toBe(0);
        if (consumer === deferred) {
          expect(unavailable).toBeDefined();
          const current = await kernel.branch.get(branchId);
          expectedHead = current?.headTurnNodeHash;
        } else {
          await removeBody();
        }
        handle = runtime.executeTurn({
          ...branch,
          signal: textSignal("next"),
          config: { name: "primary" },
        });
      } else if (consumer === "resume") {
        await collectEvents(handle.events());
        expect(handle.status().phase).toBe("paused");
        await removeBody();
        handle = handle.resolveApproval({
          decisions: [{ callId: "a", type: "approve" }],
        });
      }
      const events = await collectEvents(handle.events());
      expect(unavailable).toBeDefined();
      expect(calls).toEqual(beforeRunner ? [] : ["runner"]);
      expect(await handle.awaitResult()).toMatchObject({
        status: "failed",
        error: typed ? { code, details: { hash: unavailable } } : { code },
      });
      const expected = failurePrefix(consumer, nextTurn, afterTurn);
      expect(events.map((event) => event.type)).toEqual([
        ...expected,
        "error",
        "error",
      ]);
      expect(events.slice(-2)).toMatchObject([
        { fatal: true },
        { fatal: false },
      ]);
      expect(failedReads).toBeGreaterThan(0);
      const stored = await runtime.getTurnState(branch);
      const status = await readRecoveredRuntimeStatus(
        kernel,
        stored.turnTreeHash
      );
      if (consumer === "resume") {
        expect(stored).toMatchObject({ previousTurnNodeHash: expectedHead });
        const [checkpoint] = await readBranchCheckpointEventTypes(
          kernel,
          branchId
        );
        expect(checkpoint).toBe("paused_run_resolved");
        expect(status?.state).toBe("paused");
      } else {
        expect(expectedHead).toBe(stored.turnNodeHash);
        expect(status?.state).toBe(nextTurn ? "completed" : "running");
      }
    }
  );
}

for (const size of [2, 4, 8]) {
  describe(`executeTurn with ${size} active messages`, () => {
    for (const withHook of [false, true]) {
      test(`finalization reads only afterTurn inputs (hook=${withHook})`, async () => {
        const turn = await runGrowingTurn(size, withHook);
        const { bodyReads, hashes, reads, tree } = turn;
        expect(turn.result.status).toBe("completed");
        expect(hashes).toHaveLength(size);
        expect(new Set(hashes).size).toBe(size);
        expect([
          bodyReads("afterTurn").length,
          bodyReads("status").length,
          bodyReads("handle").length,
        ]).toEqual([withHook ? size : 0, 0, 0]);
        expect(bodyReads("afterTurn")).toEqual(withHook ? hashes : []);
        const metadata = [
          tree["context.manifest"],
          tree["turn.lineage"],
        ].filter((hash) => typeof hash === "string");
        expect(metadata).toHaveLength(2);
        expect(reads.afterTurn).toEqual(
          withHook ? [...metadata, ...hashes] : []
        );
        expect(reads.status).toEqual(metadata);
        expect(reads.handle).toEqual([]);
        expect(turn.hooks).toEqual(withHook ? [turn.durable] : []);
        expect(turn.status.manifest).toEqual(turn.manifest);
        expect(turn.manifest.messageCount).toBe(size);
        expect(turn.status.phase).toBe("completed");
        expect(turn.storedStatus).toEqual({
          activeAgent: "primary",
          state: "completed",
        });
      });
    }
    test("manifest policy precedes active-path resolution and body reads", async () => {
      const turn = await runGrowingTurn(size, false);
      const { bodyReads, decisions, durable, hashes, inputs } = turn;
      expect(turn.result.status).toBe("completed");
      expect(bodyReads("policy")).toEqual([]);
      expect(turn.policyMessagePaths).toBe(0);
      expect(turn.policyHistoryWalks).toBe(0);
      expect(turn.policyNodes).toBeLessThanOrEqual(size);
      expect(inputs).toHaveLength(size - 1);
      expect(bodyReads("runner")).toEqual(
        inputs.flatMap((messages) => hashes.slice(0, messages.length))
      );
      for (const [index, messages] of inputs.entries()) {
        expect(messages).toEqual(durable.slice(0, index + 1));
        expect(decisions[index]).toEqual(createContextManifest(messages));
      }
    });
  });
}
