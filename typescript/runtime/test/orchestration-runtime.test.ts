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
import { setImmediate } from "node:timers/promises";

import type { AgentConfig, TuvrenRuntime } from "@tuvren/core/execution";

import {
  createOrchestrationRuntime,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  observeSubtree,
  startNestedTurn,
} from "./orchestration-runtime-nested-helpers.ts";
import {
  createRunnerRegistry,
  createStaticRunner,
} from "./orchestration-runtime-runner-helpers.ts";
import {
  assistantText,
  collectEvents,
  createStaticExecutionHandle,
  createStubExecutionHandle,
  delay,
  detachTestPromise,
  fromSynchronousVariadicAwaited,
  settleWithin,
  startEventCapture,
  textSignal,
  toKrakenMessages,
  waitFor,
} from "./runtime-core-test-helpers.ts";

describe("orchestration-runtime", () => {
  test.each([
    "middle first",
    "descendant first",
    "root leaves",
    "child leaves",
  ])(
    "forwards recursive events through subtree completion: %s",
    async (schedule) => {
      const tree = await startNestedTurn();
      const root = observeSubtree(tree.root.allEvents());
      const child = observeSubtree(tree.child.allEvents());
      const threadId = await tree.threadId;
      await tree.rootSelf;
      expect(tree.root.status().phase).toBe("completed");

      if (schedule === "descendant first") {
        tree.releaseGrandchild();
        await tree.grandchild.awaitResult();
        expect(tree.child.status().phase).toBe("running");
      } else {
        tree.releaseChild();
        await tree.childSelf;
        expect(tree.child.status().phase).toBe("completed");
        expect(tree.grandchild.status().phase).toBe("running");
      }
      await setImmediate();
      expect(root.closed).toBe(false);
      expect(child.closed).toBe(false);

      const departures = new Map([
        ["root leaves", root],
        ["child leaves", child],
      ]);
      const departed = departures.get(schedule);
      if (departed !== undefined) {
        expect(await departed.leave()).toMatchObject({ done: true });
        await departed.done;
        expect(departed.closed).toBe(true);
      }
      tree.releaseChild();
      tree.releaseGrandchild();
      const result = await tree.grandchild.awaitResult();
      expect(result).toMatchObject({
        finalAssistantMessage: assistantText("worker-2 complete."),
        status: "completed",
      });
      const { childResults } = await tree.child.awaitResult();
      const [workerId] = Object.keys(childResults);
      expect(workerId).toBeTruthy();
      expect(Object.values(childResults)).toMatchObject([
        { status: "completed" },
      ]);
      await Promise.all([tree.childSelf, root.done, child.done]);
      expect(root.workerIds.size).toBe(2);
      const source = { agent: "worker-2", threadId, workerId };
      for (const observer of [root, child]) {
        const events = observer.grandchildEvents(threadId);
        if (observer === departed) {
          expect(events).toEqual([]);
          continue;
        }
        expect(events).toHaveLength(2);
        expect(events).toMatchObject([
          { source, text: "worker-2 complete.", type: "text.done" },
          { source, status: "completed", type: "turn.end" },
        ]);
      }
    }
  );

  test("settles recursive results without draining either ancestor stream", async () => {
    const tree = await startNestedTurn();
    const root = tree.root.allEvents()[Symbol.asyncIterator]();
    const child = tree.child.allEvents()[Symbol.asyncIterator]();
    await Promise.all([root.next(), child.next(), tree.threadId]);
    tree.releaseChild();
    await tree.childSelf;
    tree.releaseGrandchild();
    const results = await Promise.all([
      tree.root.awaitResult(),
      tree.child.awaitResult(),
    ]);
    for (const result of results) {
      expect(Object.values(result.childResults)).toMatchObject([
        { status: "completed" },
      ]);
    }
    await Promise.all([root.return?.(), child.return?.()]);
  });

  test("resolves awaitResult with status=failed when child execution fails", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            throw new Error("worker exploded");
          }

          await delay(20);
          return {
            messages: [assistantText("Parent finished.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    const subtree = collectEvents(handle.allEvents());
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("failure"),
    });
    const childEvents = collectEvents(childHandle.allEvents());
    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("failed");
    if (childResult.status !== "failed") {
      throw new Error("unreachable");
    }
    expect(childResult.error.message).toBe("worker exploded");
    const failedEvents = await settleWithin(childEvents, 1000);
    expect(
      Array.isArray(failedEvents) &&
        failedEvents.some(
          (event) => event.type === "turn.end" && event.status === "failed"
        )
    ).toBe(true);
    expect(
      await settleWithin(collectEvents(childHandle.events()), 100)
    ).toEqual([]);
    await expect(
      settleWithin(collectEvents(childHandle.events()), 100)
    ).rejects.toMatchObject({ code: "event_stream_already_consumed" });
    expect(await settleWithin(childHandle.awaitResult(), 100)).toEqual(
      childResult
    );
    const subtreeEvents = await settleWithin(subtree, 1000);
    expect(
      Array.isArray(subtreeEvents) &&
        subtreeEvents.some(
          (event) => event.type === "turn.end" && event.status === "completed"
        )
    ).toBe(true);
  });

  test("inherits the caller runnerId and explicit tools when spawning a child", async () => {
    const harness = createFakeKernelHarness();
    const defaultRunner = createStaticRunner(async (context) => {
      if (context.config.name === "worker") {
        return {
          messages: [assistantText("Default worker runner.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }

      await delay(20);
      return {
        messages: [assistantText("Default parent runner.")],
        resolution: {
          reason: "done",
          type: "end_turn",
        },
      };
    }, "default");
    const specialRunner = createStaticRunner(async (context) => {
      if (context.config.name === "worker") {
        const toolMessages = context.messages.filter(
          (message) => message.role === "tool"
        );

        if (toolMessages.length === 0) {
          return {
            messages: [
              {
                parts: [
                  {
                    callId: "call-research",
                    input: { query: "inherit" },
                    name: "research",
                    type: "tool_call",
                  },
                ],
                role: "assistant",
              },
            ],
            resolution: {
              type: "continue_iteration",
            },
          };
        }

        return {
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        };
      }

      await delay(20);
      return {
        messages: [assistantText("Special parent runner.")],
        resolution: {
          reason: "done",
          type: "end_turn",
        },
      };
    }, "special");
    const framework = createTuvrenRuntime({
      defaultRunnerId: "default",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([defaultRunner, specialRunner]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      runnerId: "special",
      signal: textSignal("Start root"),
      threadId: thread.threadId,
      tools: [
        {
          description: "Inherited research tool",
          execute() {
            return { status: "inherited" };
          },
          inputSchema: {
            properties: {
              query: { type: "string" },
            },
            required: ["query"],
            type: "object",
          },
          name: "research",
        },
      ],
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("research"),
    });
    const childEvents = await collectEvents(childHandle.events());
    const childResult = await childHandle.awaitResult();

    expect(
      childEvents.some(
        (event) =>
          event.type === "tool.result" &&
          event.source?.runner === "special" &&
          event.name === "research"
      )
    ).toBe(true);
    expect(childResult.status).toBe("completed");
  });

  test("inherits an explicit parent execution schema when spawning a child", async () => {
    const rootHandle = createStubExecutionHandle("running");
    const childHandle = createStaticExecutionHandle([], {
      activeAgent: "worker",
      iterationCount: 0,
      phase: "completed",
    });
    const createThreadInputs: { schemaId?: string }[] = [];
    const executeTurnInputs: {
      agentName: string;
      schemaId?: string;
      threadId: string;
    }[] = [];
    let executeCalls = 0;
    const framework: TuvrenRuntime = {
      createBranch: fromSynchronousVariadicAwaited(() => {
        throw new Error("createBranch was not expected");
      }),
      createThread: fromSynchronousVariadicAwaited(
        (input: Parameters<TuvrenRuntime["createThread"]>[0]) => {
          createThreadInputs.push(input);

          return {
            branchId: `branch-${createThreadInputs.length}`,
            rootTurnNodeHash: "0".repeat(64),
            rootTurnTreeHash: "1".repeat(64),
            threadId: `thread-${createThreadInputs.length}`,
          };
        }
      ),
      executeTurn(input) {
        executeCalls += 1;
        executeTurnInputs.push({
          agentName: input.config.name,
          schemaId: input.schemaId,
          threadId: input.threadId,
        });

        if (executeCalls === 1) {
          return rootHandle;
        }

        return childHandle;
      },
      getThread: fromSynchronousVariadicAwaited((threadId: string) => {
        if (threadId === "thread-root") {
          return {
            rootTurnNodeHash: "2".repeat(64),
            schemaId: "tuvren.agent.v1",
            threadId,
          };
        }

        return null;
      }),
      getTurnHistory() {
        throw new Error("getTurnHistory was not expected");
      },
      getTurnState: fromSynchronousVariadicAwaited(() => {
        throw new Error("getTurnState was not expected");
      }),
      listBranches: fromSynchronousVariadicAwaited(() => []),
      listThreads: fromSynchronousVariadicAwaited(() => ({ threads: [] })),
      maintenance: {
        purgeScope: fromSynchronousVariadicAwaited(() => {
          throw new Error("purgeScope was not expected");
        }),
        reclaim: fromSynchronousVariadicAwaited(() => {
          throw new Error("reclaim was not expected");
        }),
      },
      readBranchMessages: fromSynchronousVariadicAwaited(() => ({
        messages: [],
      })),
      setBranchHead: fromSynchronousVariadicAwaited(() => {
        throw new Error("setBranchHead was not expected");
      }),
    };
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: "branch-root",
      schemaId: "custom.agent.v1",
      signal: textSignal("root"),
      threadId: "thread-root",
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const spawnedChild = handle.spawn({
      agent: "worker",
      signal: textSignal("child"),
    });
    await spawnedChild.awaitResult();

    expect(createThreadInputs).toEqual([{ schemaId: "custom.agent.v1" }]);
    expect(executeTurnInputs).toEqual([
      {
        agentName: "primary",
        schemaId: "custom.agent.v1",
        threadId: "thread-root",
      },
      {
        agentName: "worker",
        schemaId: "custom.agent.v1",
        threadId: "thread-1",
      },
    ]);

    rootHandle.cancel();
    await expect(handle.awaitResult()).rejects.toMatchObject({
      code: "execution_cancelled",
    });
  });

  test("keeps live extension receiver state mutable during orchestrated execution", async () => {
    interface ReceiverExtension {
      beforeIteration: () => undefined;
      beforeTurn: () => undefined;
      beforeTurnCalls: number;
      name: string;
    }

    const harness = createFakeKernelHarness();
    const extension: ReceiverExtension = {
      beforeIteration() {
        if (this.beforeTurnCalls !== 1) {
          throw new Error(
            `expected beforeTurnCalls to be 1, received ${this.beforeTurnCalls}`
          );
        }
      },
      beforeTurn() {
        this.beforeTurnCalls += 1;
      },
      beforeTurnCalls: 0,
      name: "orchestration-mutable-receiver",
    };
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(() => ({
          messages: [assistantText("Hook receiver stayed mutable.")],
          resolution: {
            reason: "done",
            type: "end_turn",
          },
        })),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: {
          extensions: [extension],
          name: "primary",
        },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    const events = await collectEvents(handle.events());

    expect(handle.status().phase).toBe("completed");
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(
      toKrakenMessages(await harness.readBranchMessages(thread.branchId))
    ).toEqual([
      {
        parts: [{ text: "Start root", type: "text" }],
        role: "user",
      },
      {
        parts: [{ text: "Hook receiver stayed mutable.", type: "text" }],
        role: "assistant",
      },
    ]);
  });

  test("preserves handed-off child agent attribution on orchestration streams", async () => {
    const harness = createFakeKernelHarness();
    const agents: Record<string, AgentConfig> = {
      primary: { name: "primary" },
      reviewer: { name: "reviewer" },
      worker: { name: "worker" },
    };
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      resolveAgentConfig(agentName) {
        return agents[agentName];
      },
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            return {
              messages: [assistantText("Passing this to reviewer.")],
              resolution: {
                contextPlan: context.handoff.createContextPlan({
                  mode: "last_output_only",
                  reason: "review_handoff",
                  targetAgent: "reviewer",
                }),
                targetAgent: "reviewer",
                type: "handoff",
              },
            };
          }

          if (context.config.name === "reviewer") {
            return {
              messages: [assistantText("Reviewer done.")],
              resolution: {
                reason: "done",
                type: "end_turn",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents,
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });
    const rootCapture = startEventCapture(handle.allEvents());

    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("handoff child"),
    });
    const childEvents = await collectEvents(childHandle.events());
    const childResult = await childHandle.awaitResult();
    await rootCapture.done;

    const childReviewerEvent = childEvents.find(
      (event) => event.type === "text.done" && event.text === "Reviewer done."
    );
    const rootReviewerEvent = rootCapture.events.find(
      (event) =>
        event.type === "text.done" &&
        event.text === "Reviewer done." &&
        event.source?.workerId !== undefined
    );

    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [{ text: "Reviewer done.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
    expect(childReviewerEvent?.source?.agent).toBe("reviewer");
    expect(rootReviewerEvent?.source?.agent).toBe("reviewer");
  });

  test("preserves descendant thread and worker attribution when forwarding child streams", async () => {
    const rootHandle = createStubExecutionHandle("running");
    let executeCalls = 0;
    let nextThreadNumber = 0;
    const framework: TuvrenRuntime = {
      createBranch: fromSynchronousVariadicAwaited(() => {
        throw new Error("createBranch was not expected");
      }),
      createThread: fromSynchronousVariadicAwaited(() => {
        nextThreadNumber += 1;
        return {
          branchId: `branch-${nextThreadNumber}`,
          rootTurnNodeHash: "0".repeat(64),
          rootTurnTreeHash: "1".repeat(64),
          threadId: `thread-${nextThreadNumber}`,
        };
      }),
      executeTurn() {
        executeCalls += 1;

        if (executeCalls === 1) {
          return rootHandle;
        }

        return createStaticExecutionHandle(
          [
            {
              messageId: "nested-message",
              role: "assistant",
              source: {
                agent: "nested-worker",
                threadId: "thread-grandchild",
                workerId: "worker-grandchild",
              },
              timestamp: Date.now(),
              type: "message.start",
            },
            {
              messageId: "nested-message",
              source: {
                agent: "nested-worker",
                threadId: "thread-grandchild",
                workerId: "worker-grandchild",
              },
              text: "Nested worker done.",
              timestamp: Date.now(),
              type: "text.done",
            },
            {
              finishReason: "stop",
              messageId: "nested-message",
              source: {
                agent: "nested-worker",
                threadId: "thread-grandchild",
                workerId: "worker-grandchild",
              },
              timestamp: Date.now(),
              type: "message.done",
            },
          ],
          {
            activeAgent: "worker",
            iterationCount: 0,
            phase: "completed",
          }
        );
      },
      getThread: fromSynchronousVariadicAwaited((threadId: string) => {
        if (threadId === "thread-root") {
          return {
            rootTurnNodeHash: "2".repeat(64),
            schemaId: "tuvren.agent.v1",
            threadId,
          };
        }

        return null;
      }),
      getTurnHistory() {
        throw new Error("getTurnHistory was not expected");
      },
      getTurnState: fromSynchronousVariadicAwaited(() => {
        throw new Error("getTurnState was not expected");
      }),
      listBranches: fromSynchronousVariadicAwaited(() => []),
      listThreads: fromSynchronousVariadicAwaited(() => ({ threads: [] })),
      maintenance: {
        purgeScope: fromSynchronousVariadicAwaited(() => {
          throw new Error("purgeScope was not expected");
        }),
        reclaim: fromSynchronousVariadicAwaited(() => {
          throw new Error("reclaim was not expected");
        }),
      },
      readBranchMessages: fromSynchronousVariadicAwaited(() => ({
        messages: [],
      })),
      setBranchHead: fromSynchronousVariadicAwaited(() => {
        throw new Error("setBranchHead was not expected");
      }),
    };
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        worker: { name: "worker" },
      },
      framework,
    });
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: "branch-root",
      signal: textSignal("root"),
      threadId: "thread-root",
    });
    const subtreeCapture = startEventCapture(handle.allEvents());

    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("child"),
    });
    const childEvents = await collectEvents(childHandle.events());
    await waitFor(() =>
      subtreeCapture.events.some(
        (event) =>
          event.type === "text.done" && event.text === "Nested worker done."
      )
    );

    const childTextEvent = childEvents.find(
      (event) =>
        event.type === "text.done" && event.text === "Nested worker done."
    );
    const subtreeTextEvent = subtreeCapture.events.find(
      (event) =>
        event.type === "text.done" && event.text === "Nested worker done."
    );

    expect(childTextEvent?.source).toEqual({
      agent: "nested-worker",
      threadId: "thread-grandchild",
      workerId: "worker-grandchild",
    });
    expect(subtreeTextEvent?.source).toEqual({
      agent: "nested-worker",
      threadId: "thread-grandchild",
      workerId: "worker-grandchild",
    });

    rootHandle.cancel();
    await Promise.all([
      expect(handle.awaitResult()).rejects.toMatchObject({
        code: "execution_cancelled",
      }),
      subtreeCapture.done,
    ]);
  });

  test("snapshots orchestration agent configs at runtime creation", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker") {
            const toolMessages = context.messages.filter(
              (message) => message.role === "tool"
            );

            if (toolMessages.length > 0) {
              return {
                messages: [assistantText("Worker complete.")],
                resolution: {
                  reason: "done",
                  type: "end_turn",
                },
              };
            }

            return {
              messages: [
                {
                  parts: [
                    {
                      callId: "call-research",
                      input: { query: "snapshot" },
                      name: "research",
                      type: "tool_call",
                    },
                  ],
                  role: "assistant",
                },
              ],
              resolution: {
                type: "continue_iteration",
              },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: {
              reason: "done",
              type: "end_turn",
            },
          };
        }),
      ]),
    });
    const agents = {
      primary: { name: "primary" },
      worker: {
        name: "worker",
        tools: [
          {
            description: "Snapshot-sensitive research tool",
            execute() {
              return { status: "original" };
            },
            inputSchema: {
              properties: {
                query: { type: "string" },
              },
              required: ["query"],
              type: "object",
            },
            name: "research",
          },
        ],
      },
    };
    const orchestration = createOrchestrationRuntime({
      agents,
      framework,
    });
    const originalTool = agents.worker.tools?.[0];

    if (originalTool === undefined) {
      throw new Error("expected a worker research tool");
    }

    originalTool.description = "mutated";
    originalTool.execute = () => ({ status: "mutated" });

    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const childHandle = handle.spawn({
      agent: "worker",
      signal: textSignal("research"),
    });
    const childEvents = await collectEvents(childHandle.events());

    expect(
      childEvents.some(
        (event) =>
          event.type === "tool.result" &&
          event.name === "research" &&
          typeof event.output === "object" &&
          event.output !== null &&
          "status" in event.output &&
          event.output.status === "original"
      )
    ).toBe(true);
    const childResult = await childHandle.awaitResult();
    expect(childResult.status).toBe("completed");
    if (childResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(childResult.finalAssistantMessage).toEqual({
      parts: [{ text: "Worker complete.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
  });

  test("awaitResult aggregates childResults for parent-plus-two-children orchestration", async () => {
    const harness = createFakeKernelHarness();
    const framework = createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel: harness.kernel,
      runnerRegistry: createRunnerRegistry([
        createStaticRunner(async (context) => {
          if (context.config.name === "worker-alpha") {
            await delay(5);
            return {
              messages: [assistantText("Alpha complete.")],
              resolution: { reason: "done", type: "end_turn" },
            };
          }

          if (context.config.name === "worker-beta") {
            await delay(10);
            return {
              messages: [assistantText("Beta complete.")],
              resolution: { reason: "done", type: "end_turn" },
            };
          }

          await delay(20);
          return {
            messages: [assistantText("Parent complete.")],
            resolution: { reason: "done", type: "end_turn" },
          };
        }),
      ]),
    });
    const orchestration = createOrchestrationRuntime({
      agents: {
        primary: { name: "primary" },
        "worker-alpha": { name: "worker-alpha" },
        "worker-beta": { name: "worker-beta" },
      },
      framework,
    });
    const thread = await framework.createThread({});
    const handle = orchestration.executeTurn({
      agent: "primary",
      branchId: thread.branchId,
      signal: textSignal("Start root"),
      threadId: thread.threadId,
    });

    detachTestPromise(collectEvents(handle.events()));
    await delay(0);
    const alphaHandle = handle.spawn({
      agent: "worker-alpha",
      signal: textSignal("alpha"),
    });
    const betaHandle = handle.spawn({
      agent: "worker-beta",
      signal: textSignal("beta"),
    });

    const parentResult = await handle.awaitResult();

    expect(parentResult.status).toBe("completed");
    if (parentResult.status !== "completed") {
      throw new Error("unreachable");
    }
    expect(parentResult.finalAssistantMessage).toEqual({
      parts: [{ text: "Parent complete.", type: "text" }],
      providerMetadata: undefined,
      role: "assistant",
    });
    expect(Object.keys(parentResult.childResults)).toHaveLength(2);

    const childTexts = Object.values(parentResult.childResults)
      .flatMap((result) => {
        if (result.status !== "completed") {
          return [];
        }
        const message = result.finalAssistantMessage;
        if (message?.role !== "assistant") {
          return [];
        }
        const [part] = message.parts;
        return part?.type === "text" ? [part.text] : [];
      })
      .toSorted();

    expect(childTexts).toEqual(["Alpha complete.", "Beta complete."]);

    detachTestPromise(alphaHandle.awaitResult());
    detachTestPromise(betaHandle.awaitResult());
  });
});
