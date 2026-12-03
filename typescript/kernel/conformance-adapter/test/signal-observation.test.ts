import { expect, test } from "bun:test";

import { createSyscallBindings } from "../src/host-syscalls.ts";

const SIGNAL = { $map: [["type", "persisted"]] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const resultOf = (outcome: unknown): Record<string, unknown> => {
  const value = isRecord(outcome) ? outcome.value : undefined;
  const result = isRecord(value) ? value.result : undefined;
  if (!isRecord(result)) {
    throw new TypeError("syscall outcome has no result");
  }
  return result;
};

test("a record-valued pending signal is observed in the catalogued record encoding", async () => {
  const bridge = createSyscallBindings({
    adapterId: "signal-observation",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const instance = await bridge.createInstance();
  const call = async (operation: string, input: unknown) => {
    const outcome = await bridge.dispatch(operation, input, instance);
    expect(outcome, operation).toMatchObject({ kind: "result" });
    return outcome;
  };
  try {
    await call("kernel.clock.set", { domain: "backend", nowMs: 500 });
    await call("kernel.clock.set", { domain: "worker", nowMs: 500 });
    await call("kernel.schema.register", {
      schema: {
        schemaId: "signal_schema",
        paths: [{ path: "messages", collection: "ordered" }],
        incorporationRules: [],
      },
    });
    const thread = await call("kernel.thread.create", {
      threadId: "signal_thread",
      schemaId: "signal_schema",
      initialBranchId: "signal_branch",
    });
    const startTurnNodeHash = resultOf(thread).rootTurnNodeHash;
    await call("kernel.turn.create", {
      turnId: "signal_turn",
      threadId: "signal_thread",
      branchId: "signal_branch",
      startTurnNodeHash,
    });
    await call("kernel.run.create", {
      runId: "signal_run",
      turnId: "signal_turn",
      branchId: "signal_branch",
      schemaId: "signal_schema",
      startTurnNodeHash,
      steps: [
        { id: "first", deterministic: false, sideEffects: true },
        { id: "second", deterministic: false, sideEffects: false },
      ],
    });
    await call("kernel.run.beginStep", {
      runId: "signal_run",
      stepId: "first",
    });
    await call("kernel.run.completeStep", {
      runId: "signal_run",
      stepId: "first",
      observeResults: [{ annotations: [], signals: [SIGNAL] }],
    });
    const second = await call("kernel.run.beginStep", {
      runId: "signal_run",
      stepId: "second",
    });
    expect(resultOf(second)).toMatchObject({
      signals: [SIGNAL],
    });
  } finally {
    await bridge.destroyInstance(instance);
  }
});
