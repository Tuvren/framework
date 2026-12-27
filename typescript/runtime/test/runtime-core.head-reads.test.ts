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

import type { HashString } from "@tuvren/core";
import type { ContextManifest } from "@tuvren/core/execution";
import { ENVELOPE_MAGIC, IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { TuvrenMessage } from "@tuvren/core/messages";
import type { RuntimeRunner } from "@tuvren/core/runner";

import {
  createContextManifest,
  createRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { prepareExpiredToolBatch } from "./runtime-core-cold-recovery-test-helpers.ts";
import {
  assistantText,
  assistantToolCalls,
  collectEvents,
  fromSynchronousVariadicAwaited,
  readBranchContextManifest,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

const runGrowingTurn = async (size: number, withHook: boolean) => {
  const harness = createFakeKernelHarness();
  const { kernel } = harness;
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
  const tree = await harness.readBranchManifest(branchId);
  const hashes = tree.messages;
  if (!Array.isArray(hashes)) {
    throw new Error("missing active message hashes");
  }
  const bodyReads = (key: Phase) =>
    reads[key].filter((hash) => hashes.includes(hash));
  return {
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
    durable: toKrakenMessages(await harness.readBranchMessages(branchId)),
    manifest: await readBranchContextManifest(kernel, branchId),
    status: handle.status(),
    storedStatus: await harness.readBranchRuntimeStatus(branchId),
  };
};

test("status and handle follow a head advanced during afterTurn", async () => {
  const harness = createFakeKernelHarness();
  const { kernel } = harness;
  const runtime = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel,
    runnerRegistry: createRunnerRegistry([
      {
        execute: fromSynchronousVariadicAwaited(() => ({
          messages: [assistantText("answer")],
          resolution: { type: "end_turn", reason: "done" },
        })),
        id: "fake",
      },
    ]),
  });
  const { branchId, threadId } = await runtime.createThread({});
  let advanced: HashString | undefined;
  const hooks: TuvrenMessage[][] = [];
  const handle = runtime.executeTurn({
    branchId,
    threadId,
    signal: textSignal("first"),
    config: {
      name: "primary",
      extensions: [
        {
          name: "audit",
          async afterTurn({ messages }) {
            hooks.push(messages);
            const next = runtime.executeTurn({
              branchId,
              threadId,
              signal: textSignal("second"),
              config: { name: "primary" },
            });
            await next.awaitResult();
            advanced = (await kernel.branch.get(branchId))?.headTurnNodeHash;
            return undefined;
          },
        },
      ],
    },
  });
  expect(await handle.awaitResult()).toMatchObject({ status: "completed" });
  const durable = toKrakenMessages(await harness.readBranchMessages(branchId));
  expect(durable).toHaveLength(4);
  expect(hooks).toEqual([durable.slice(0, 2)]);
  expect(advanced).toBeDefined();
  const runs = await harness.readBranchRuns(branchId);
  expect(runs.at(-1)?.startTurnNodeHash).toBe(advanced);
  const stored = await readBranchContextManifest(kernel, branchId);
  expect(stored.messageCount).toBe(4);
  expect(handle.status()).toMatchObject({
    phase: "completed",
    manifest: stored,
  });
  expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
    state: "completed",
  });
});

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

for (const code of ["missing_message", "kernel_payload_erased"]) {
  test.each(["runner", "rewrite", "afterTurn", "resume"])(
    `required %s content fails closed on ${code}`,
    async (consumer) => {
      const harness = createFakeKernelHarness();
      const { kernel } = harness;
      const beforeRunner = consumer === "runner" || consumer === "rewrite";
      const calls: string[] = [];
      const runtime = createTuvrenRuntime({
        defaultRunnerId: "fake",
        kernel,
        payloadCodec: {
          ...IDENTITY_PAYLOAD_CODEC,
          decrypt: fromSynchronousVariadicAwaited(() => ({
            keyRef: "gone",
            reason: "key destroyed",
            status: "erased" as const,
          })),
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
      let unavailable: HashString | undefined;
      const removeBody = async () => {
        const { messages } = await harness.readBranchManifest(branchId);
        if (Array.isArray(messages)) {
          unavailable = messages.at(-1);
        }
        return undefined;
      };
      const { get } = kernel.store;
      kernel.store.get = async (hash) => {
        if (hash === unavailable) {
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
              afterIteration: consumer === "afterTurn" ? removeBody : undefined,
              afterTurn() {
                calls.push("afterTurn");
              },
            },
          ],
        },
      });
      if (consumer === "resume") {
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
        error: { code, details: { hash: unavailable } },
      });
      expect(events.some((event) => event.type === "turn.end")).toBe(false);
      if (consumer === "resume") {
        expect(events.some((event) => event.type === "turn.start")).toBe(false);
      }
      expect(await harness.readBranchRuntimeStatus(branchId)).toMatchObject({
        state: consumer === "resume" ? "paused" : "running",
      });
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
        expect(reads.status).toEqual(
          withHook ? metadata : [...metadata, ...metadata]
        );
        expect(reads.handle).toEqual(metadata);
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
