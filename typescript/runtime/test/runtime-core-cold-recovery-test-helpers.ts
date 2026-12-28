/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 */

import { assertKernelRecord, DEFAULT_SCOPE } from "@tuvren/core";
import type {
  AgentConfig,
  ContextEngineeringPlan,
} from "@tuvren/core/execution";
import { IDENTITY_PAYLOAD_CODEC } from "@tuvren/core/lifecycle";
import type { TuvrenMessage } from "@tuvren/core/messages";
import { encodeDeterministicKernelRecord } from "@tuvren/kernel-protocol";
import type {
  RuntimeKernel,
  RuntimeKernelRunLiveness,
} from "@tuvren/kernel-protocol";

import { DEFAULT_AGENT_SCHEMA } from "../src/index.ts";
import { encryptMessageRecord } from "../src/lib/payload-codec-seam.ts";
import { createFakeKernelHarness } from "./fake-kernel.ts";
import { createFakeRunLivenessKernelHarness } from "./fake-run-liveness-kernel.ts";
import { assistantText } from "./runtime-core-test-helpers.ts";

export const interruptAfter = (
  {
    kernel,
    interrupt,
  }: {
    kernel: RuntimeKernel & RuntimeKernelRunLiveness;
    interrupt: () => Promise<never>;
  },
  point: string
) => {
  const { createLeasedRun } = kernel.runLiveness;
  const { beginStep, completeStep } = kernel.run;
  const { stage } = kernel.staging;
  kernel.runLiveness.createLeasedRun = async (input) => {
    const run = await createLeasedRun(input);
    if (point !== `create:${input.steps[0]?.id}`) {
      return run;
    }
    kernel.runLiveness.createLeasedRun = createLeasedRun;
    return await interrupt();
  };
  kernel.run.beginStep = async (...args) => {
    const step = await beginStep(...args);
    if (point !== `begin:${args[1]}`) {
      return step;
    }
    kernel.run.beginStep = beginStep;
    return await interrupt();
  };
  kernel.staging.stage = async (...args) => {
    const result = await stage(...args);
    if (point !== args[2]) {
      return result;
    }
    kernel.staging.stage = stage;
    return await interrupt();
  };
  kernel.run.completeStep = async (...args) => {
    const step = await completeStep(...args);
    if (point !== `checkpoint:${args[1]}`) {
      return step;
    }
    kernel.run.completeStep = completeStep;
    return await interrupt();
  };
};

export const lookupResult = (
  callId: string,
  output: unknown
): TuvrenMessage => ({
  role: "tool",
  parts: [{ type: "tool_result", name: "lookup", callId, output }],
});

export const installBatchRewrite = (
  config: AgentConfig,
  action: string,
  partial: number
) => {
  const hook = [
    "append",
    "hook marker",
    "drop result",
    "compact then summary",
  ].includes(action);
  const marker = assistantText(action);
  const compact = lookupResult("a", "");
  const plans: number[] = [];
  const hooks: number[] = [];
  const evaluations: number[][] = [];
  const plan: ContextEngineeringPlan = {
    action,
    execute({ messageHashes, helpers, manifest }) {
      plans.push(manifest.toolResults.total);
      switch (action) {
        case "keep": {
          return messageHashes;
        }
        case "compact":
        case "compact then summary": {
          return [...messageHashes.slice(0, -1), helpers.storeMessage(compact)];
        }
        case "identical": {
          return messageHashes.slice(0, -1);
        }
        case "duplicate": {
          return [...messageHashes, messageHashes[2]];
        }
        case "summary": {
          return [helpers.storeMessage(marker)];
        }
        case "drop result":
        case "drop assistant": {
          return [
            helpers.storeMessage(marker),
            messageHashes[action === "drop result" ? 1 : 2],
          ];
        }
        default: {
          return [...messageHashes, helpers.storeMessage(marker)];
        }
      }
    },
  };
  config.extensions = [
    {
      name: "rewrite",
      beforeIteration({ manifest }) {
        hooks.push(manifest.toolResults.total);
        return hook && manifest.toolResults.total === partial
          ? { cePlan: plan, state: { applied: true } }
          : undefined;
      },
    },
  ];
  config.contextPolicy = {
    evaluate(manifest) {
      evaluations.push([manifest.messageCount, manifest.toolResults.total]);
      if (manifest.toolResults.total !== partial) {
        return { action: "none" };
      }
      if (action === "compact then summary") {
        return {
          action: "summary",
          execute: ({ helpers }) => [helpers.storeMessage(marker)],
        };
      }
      return hook ? { action: "none" } : plan;
    },
  };
  return { compact, hook, hooks, marker, plans, evaluations };
};

const stageTestMessage = async (
  kernel: RuntimeKernel,
  runId: string,
  taskId: string,
  message: TuvrenMessage
): Promise<void> => {
  const record: unknown = message;
  assertKernelRecord(record, `cold recovery message for task "${taskId}"`);
  await kernel.staging.stage(
    runId,
    await encryptMessageRecord(
      { codec: IDENTITY_PAYLOAD_CODEC, scope: DEFAULT_SCOPE },
      encodeDeterministicKernelRecord(record)
    ),
    taskId,
    "message",
    "completed"
  );
};

const stageInterruptedMessages = async (
  kernel: RuntimeKernel,
  runId: string,
  messages: readonly TuvrenMessage[],
  index = 0
): Promise<void> => {
  const message = messages[index];

  if (message === undefined) {
    return;
  }

  await stageTestMessage(
    kernel,
    runId,
    `interrupted_message_${index.toString()}`,
    message
  );
  await stageInterruptedMessages(kernel, runId, messages, index + 1);
};

export const prepareExpiredToolBatch = async (
  suffix: string,
  signalText: string,
  interruptedMessages: TuvrenMessage[],
  toolExecutionMode?: "sequential" | "parallel"
) => {
  const harness = createFakeKernelHarness();
  const livenessHarness = createFakeRunLivenessKernelHarness(harness);
  const thread = await livenessHarness.kernel.thread.create(
    `thread_${suffix}`,
    DEFAULT_AGENT_SCHEMA.schemaId,
    `branch_${suffix}`
  );
  const staleTurn = await livenessHarness.kernel.turn.create(
    `turn_${suffix}`,
    thread.threadId,
    thread.branchId,
    null,
    thread.rootTurnNodeHash
  );
  const inputRunId = `run_${suffix}_input`;
  await livenessHarness.kernel.run.create(
    inputRunId,
    staleTurn.turnId,
    thread.branchId,
    DEFAULT_AGENT_SCHEMA.schemaId,
    thread.rootTurnNodeHash,
    [{ deterministic: false, id: "incorporate_input", sideEffects: true }]
  );
  await livenessHarness.kernel.run.beginStep(inputRunId, "incorporate_input");
  await stageTestMessage(livenessHarness.kernel, inputRunId, "durable_user", {
    parts: [{ text: signalText, type: "text" }],
    role: "user",
  });
  const inputCheckpoint = await livenessHarness.kernel.run.completeStep(
    inputRunId,
    "incorporate_input"
  );
  await livenessHarness.kernel.run.complete(inputRunId, "completed");
  if (inputCheckpoint.turnNodeHash === undefined) {
    throw new Error("expected durable input checkpoint");
  }

  await livenessHarness.kernel.turn.updateHead(
    staleTurn.turnId,
    inputCheckpoint.turnNodeHash
  );
  const staleRunId = `run_${suffix}_stale`;
  await livenessHarness.kernel.runLiveness.createLeasedRun({
    branchId: thread.branchId,
    executionOwnerId: "worker-that-crashed",
    leaseExpiresAtMs: 20,
    runId: staleRunId,
    schemaId: DEFAULT_AGENT_SCHEMA.schemaId,
    startTurnNodeHash: inputCheckpoint.turnNodeHash,
    steps: [{ deterministic: false, id: "iterate", sideEffects: true }],
    turnId: staleTurn.turnId,
  });
  await livenessHarness.kernel.run.beginStep(staleRunId, "iterate");

  if (toolExecutionMode !== undefined) {
    await livenessHarness.kernel.staging.stage(
      staleRunId,
      encodeDeterministicKernelRecord({
        activeTurnId: staleTurn.turnId,
        interruptedToolBatch: { executable: true, toolExecutionMode },
      }),
      "interrupted_tool_batch_eligibility",
      "turn_lineage",
      "completed"
    );
  }
  await stageInterruptedMessages(
    livenessHarness.kernel,
    staleRunId,
    interruptedMessages
  );

  return {
    harness,
    kernel: livenessHarness.kernel,
    staleTurn,
    thread,
  };
};
