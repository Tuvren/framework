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

import type { TuvrenStreamEvent } from "@tuvren/core/events";

import {
  createOrchestrationRuntime,
  createTuvrenRuntime,
} from "../src/index.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import {
  createRunnerRegistry,
  createStaticRunner,
} from "./orchestration-runtime-runner-helpers.ts";
import {
  assistantText,
  collectEvents,
  textSignal,
} from "./runtime-core-test-helpers.ts";

export const startNestedTurn = async () => {
  const middle = Promise.withResolvers<null>();
  const leaf = Promise.withResolvers<null>();
  const threadId = Promise.withResolvers<string>();
  const framework = createTuvrenRuntime({
    defaultRunnerId: "fake",
    kernel: createFakeKernelHarness().kernel,
    runnerRegistry: createRunnerRegistry([
      createStaticRunner(async (context) => {
        const { name } = context.config;
        if (name === "worker") {
          await middle.promise;
        } else if (name === "worker-2") {
          threadId.resolve(context.threadId);
          await leaf.promise;
        }
        return {
          messages: [assistantText(`${name} complete.`)],
          resolution: { reason: "done", type: "end_turn" },
        };
      }),
    ]),
  });
  const orchestration = createOrchestrationRuntime({
    agents: {
      primary: { name: "primary" },
      worker: { name: "worker" },
      "worker-2": { name: "worker-2" },
    },
    framework,
  });
  const thread = await framework.createThread({});
  const root = orchestration.executeTurn({
    agent: "primary",
    branchId: thread.branchId,
    signal: textSignal("root"),
    threadId: thread.threadId,
  });
  const rootSelf = collectEvents(root.events());
  const child = root.spawn({ agent: "worker", signal: textSignal("child") });
  const childSelf = collectEvents(child.events());
  const grandchild = child.spawn({
    agent: "worker-2",
    signal: textSignal("grandchild"),
  });
  return {
    child,
    childSelf,
    grandchild,
    releaseChild() {
      middle.resolve(null);
    },
    releaseGrandchild() {
      leaf.resolve(null);
    },
    root,
    rootSelf,
    threadId: threadId.promise,
  };
};

export const observeSubtree = (events: AsyncIterable<TuvrenStreamEvent>) => {
  const iterator = events[Symbol.asyncIterator]();
  const received: TuvrenStreamEvent[] = [];
  let closed = false;
  const done = (async () => {
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) {
      received.push(event);
    }
    closed = true;
  })();
  return {
    get closed() {
      return closed;
    },
    done,
    get workerIds() {
      return new Set(
        received
          .map((event) => event.source?.workerId)
          .filter((id) => id !== undefined)
      );
    },
    leave: async () => await iterator.return?.(),
    grandchildEvents: (threadId: string) =>
      received.filter(
        (event) =>
          (event.type === "text.done" && event.text === "worker-2 complete.") ||
          (event.type === "turn.end" && event.source?.threadId === threadId)
      ),
  };
};
