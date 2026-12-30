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
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { assertKernelRecord } from "@tuvren/core";
import type { KernelRecord } from "@tuvren/core";
import type { AgentConfig, ContextManifest } from "@tuvren/core/execution";
import type { TuvrenMessage } from "@tuvren/core/messages";
import { encodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import type {
  RuntimeKernel,
  RuntimeKernelRunLiveness,
} from "@tuvren/kernel-protocol";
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
  readBranchCheckpointEventTypes,
  textSignal,
  toKrakenMessages,
} from "./runtime-core-test-helpers.ts";

const completeInputAfterPreemption = async (
  kernel: RuntimeKernel & RuntimeKernelRunLiveness,
  time: number,
  readMessages: () => Promise<TuvrenMessage[]>
) => {
  const [run] = await kernel.runLiveness.listExpired(time);
  if (run === undefined) {
    throw new Error("missing expired input run");
  }
  const { branchId, turnId, schemaId, stepSequence } = run;
  const { preemptExpired } = kernel.runLiveness;
  kernel.runLiveness.preemptExpired = async (...args) => {
    const takeover = await preemptExpired(...args);
    const manifest = createContextManifest(await readMessages(), {
      audit: { seeded: true },
    });
    assertKernelRecord(manifest, "completed input manifest");
    const runId = "complete_input";
    await kernel.run.create(
      runId,
      turnId,
      branchId,
      schemaId,
      takeover.lastTurnNodeHash,
      stepSequence
    );
    await kernel.run.beginStep(runId, "incorporate_input");
    const stage = async (type: string, record: KernelRecord) =>
      await kernel.staging.stage(
        runId,
        encodeDeterministicKernelRecord(record),
        type,
        type,
        "completed"
      );
    await stage("context_manifest", manifest);
    await stage("turn_lineage", { activeTurnId: turnId });
    await stage("runtime_status", { activeAgent: "primary", state: "running" });
    const { turnNodeHash } = await kernel.run.completeStep(
      runId,
      "incorporate_input",
      await kernel.store.put(
        encodeDeterministicKernelRecord({ turnId, type: "input_received" })
      )
    );
    await kernel.run.complete(runId, "completed");
    if (turnNodeHash === undefined) {
      throw new Error("missing completed input checkpoint");
    }
    await kernel.turn.updateHead(turnId, turnNodeHash);
    return takeover;
  };
};

const runInput = async (
  nonempty: boolean,
  terminal: boolean,
  stageAt?: string
) => {
  let time = 1;
  const now = () => time;
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
      now,
    }),
  });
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
    const boundary = stageAt === "repeated" ? "context_manifest" : stageAt;
    const { stage } = kernel.staging;
    kernel.staging.stage = async (...args) => {
      const result = await stage(...args);
      const stageName = args[3] === "message" ? args[2] : args[3];
      if (
        stageName === (boundary === "completed" ? "input_message" : boundary)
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
    } else if (stageAt === "completed") {
      await completeInputAfterPreemption(kernel, time, readMessages);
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
  if (stageAt === "completed") {
    const checkpoints = await readBranchCheckpointEventTypes(kernel, branchId);
    expect({
      inputs: checkpoints.filter((type) => type === "input_received").length,
      count: stored.manifest?.messageCount,
    }).toEqual({ inputs: nonempty ? 2 : 1, count: durable.length });
  }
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
  test(`skips input repair after a newer same-turn checkpoint completes it (nonempty=${nonempty})`, async () => {
    const control = await runInput(nonempty, false);
    expect(await runInput(nonempty, false, "completed")).toEqual(control);
  });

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
