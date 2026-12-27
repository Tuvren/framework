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

import { expect, test } from "bun:test";

import { createMemoryBackend } from "@tuvren/backend-memory";
import type { AgentConfig, ContextManifest } from "@tuvren/core/execution";
import type { TuvrenMessage } from "@tuvren/core/messages";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import {
  createContextManifest,
  createRunnerRegistry,
  createTuvrenRuntime,
} from "../src/index.ts";
import { interruptInputTakeover } from "./runtime-core-recovery-test-helpers.ts";
import {
  assistantText,
  collectEvents,
  extractTurnId,
  fromSynchronousVariadicAwaited,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

const runInput = async (
  nonempty: boolean,
  terminal: boolean,
  stageAt?: string
) => {
  let time = 1;
  const now = () => time;
  const kernel = createRuntimeKernel({ backend: createMemoryBackend({ now }) });
  const trace: {
    phase: string;
    manifest: ContextManifest;
    messages?: readonly TuvrenMessage[];
  }[] = [];
  const makeRuntime = (executionOwnerId: string) =>
    createTuvrenRuntime({
      defaultRunnerId: "fake",
      kernel,
      now,
      runLiveness: { executionOwnerId, leaseDurationMs: 50_000 },
      runnerRegistry: createRunnerRegistry([
        {
          id: "fake",
          execute: fromSynchronousVariadicAwaited(({ manifest, messages }) => {
            trace.push({ phase: "runner", manifest, messages });
            return {
              messages: [assistantText("answer")],
              resolution: { type: "end_turn", reason: "done" },
            };
          }),
        },
      ]),
    });
  const runtime = makeRuntime("original");
  const { branchId, threadId } = await runtime.createThread({});
  const branch = { branchId, threadId };
  const readMessages = async () => {
    const { messages } = await runtime.readBranchMessages({ branchId });
    return toKrakenMessages(messages);
  };
  if (nonempty) {
    const first = runtime.executeTurn({
      ...branch,
      config: { name: "primary" },
      signal: textSignal("first"),
    });
    expect(await first.awaitResult()).toMatchObject({ status: "completed" });
    trace.length = 0;
  }
  const signal = { ...textSignal("next"), admissionKey: "retry" };
  const config: AgentConfig = {
    name: "primary",
    extensions: [
      {
        name: "audit",
        state: { seeded: true },
        beforeTurn({ manifest, messages }) {
          trace.push({ phase: "beforeTurn", manifest, messages });
          return terminal ? { verdict: "endTurn", reason: "done" } : undefined;
        },
        afterTurn({ manifest, messages }) {
          trace.push({ phase: "afterTurn", manifest, messages });
        },
      },
    ],
    contextPolicy: {
      evaluate(manifest) {
        trace.push({ phase: "policy", manifest });
        return { action: "none" };
      },
    },
  };
  const staged = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  let interrupted: Promise<string> | undefined;
  if (stageAt !== undefined) {
    const { stage } = kernel.staging;
    kernel.staging.stage = async (...args) => {
      const result = await stage(...args);
      const stageName = args[3] === "message" ? args[2] : args[3];
      if (
        stageName === (stageAt === "repeated" ? "context_manifest" : stageAt)
      ) {
        kernel.staging.stage = stage;
        staged.resolve(null);
        await release.promise;
      }
      return result;
    };
    interrupted = collectEvents(
      runtime.executeTurn({ ...branch, config, signal }).events()
    ).then(extractTurnId);
    await staged.promise;
    time += 50_001;
    if (stageAt === "repeated") {
      await interruptInputTakeover(kernel, time);
      time += 2;
    }
  }
  const owner = makeRuntime("replacement");
  const handle = owner.executeTurn({
    ...branch,
    config,
    signal:
      interrupted === undefined
        ? signal
        : {
            ...textSignal("different retry text"),
            admissionKey: signal.admissionKey,
          },
  });
  const events = await collectEvents(handle.events());
  release.resolve(null);
  if (interrupted !== undefined) {
    expect(extractTurnId(events)).toBe(await interrupted);
  }
  expect(await handle.awaitResult()).toMatchObject({ status: "completed" });
  const durable = await readMessages();
  const stored = await owner.getTurnState(branch);
  const status = handle.status();
  const inputTrace = [...trace];
  if (terminal) {
    const following = owner.executeTurn({
      ...branch,
      config: { name: "primary" },
      signal: textSignal("following"),
    });
    expect(await following.awaitResult()).toMatchObject({
      status: "completed",
    });
    expect(await readMessages()).toEqual([
      ...durable,
      { ...textSignal("following"), role: "user" },
      assistantText("answer"),
    ]);
  }
  return {
    durable,
    trace: inputTrace,
    manifest: stored.manifest,
    phase: status.phase,
    handleManifest: status.manifest,
  };
};

for (const nonempty of [false, true]) {
  for (const terminal of [false, true]) {
    test.each([
      "input_message",
      "context_manifest",
      "turn_lineage",
      "repeated",
    ])(
      `takes over a keyed input after %s (nonempty=${nonempty}, terminal beforeTurn=${terminal})`,
      async (stageAt) => {
        const control = await runInput(nonempty, terminal);
        expect(control.trace.map(({ phase }) => phase)).toEqual(
          terminal
            ? ["beforeTurn"]
            : ["beforeTurn", "policy", "runner", "afterTurn"]
        );
        expect(control.durable).toHaveLength(
          (nonempty ? 2 : 0) + (terminal ? 1 : 2)
        );
        const expected = createContextManifest(control.durable, {
          audit: { seeded: true },
        });
        expect(control.manifest).toEqual(expected);
        expect(control.handleManifest).toEqual(expected);
        expect(await runInput(nonempty, terminal, stageAt)).toEqual(control);
      }
    );
  }
}
