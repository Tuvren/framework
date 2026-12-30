import { createMemoryBackend } from "@tuvren/backend-memory";

import { certifyMemory } from "../../certification/memory.ts";
import { assertCertified } from "../../certification/runner.ts";

const verifyPortableGuards = async () => {
  try {
    // @ts-expect-error Check JavaScript construction through the built entry.
    createMemoryBackend();
    throw new Error("memory construction silently accepted missing tracking");
  } catch (error: unknown) {
    if (
      !(error instanceof TypeError) ||
      !error.message.includes("asyncContext")
    ) {
      throw error;
    }
  }
  const backend = createMemoryBackend({ asyncContext: "limited" });
  const { handle, immediate, queued } = await backend.transact(async (tx) => {
    const nested = backend
      .transact(async () => await Promise.resolve("unexpected"))
      .catch((error: unknown): unknown =>
        error instanceof Error ? Reflect.get(error, "code") : null
      );
    await Promise.resolve();
    // Limited mode queues this call. Await it only after the owner settles.
    return {
      handle: tx,
      immediate: nested,
      queued: backend.transact(async () => await Promise.resolve("queued")),
    };
  });
  const [nestedCode, result] = await Promise.all([immediate, queued]);
  if (nestedCode !== "memory_backend_nested_transaction") {
    throw new Error("portable memory accepted synchronous nesting");
  }
  if (result !== "queued") {
    throw new Error("portable memory did not complete queued work");
  }
  try {
    await handle.threads.get("missing");
    throw new Error("portable memory accepted a settled handle");
  } catch (error: unknown) {
    if (
      !(error instanceof Error) ||
      Reflect.get(error, "code") !==
        "memory_backend_inactive_transaction_handle"
    ) {
      throw error;
    }
  }
};

export const memory = {
  async test() {
    if (
      Reflect.has(globalThis, "process") ||
      Reflect.has(globalThis, "Buffer")
    ) {
      throw new Error(
        "workerd unexpectedly exposes Node compatibility globals"
      );
    }
    await verifyPortableGuards();
    const evidence = await certifyMemory("workerd", "limited");
    assertCertified(evidence);
    console.info(
      JSON.stringify({
        profile: evidence.certificate?.profile,
        checks: evidence.summary.passedChecks,
        controls: evidence.inventory.controls?.run?.totals.killed,
        negativeControlRunId: evidence.negativeControlRunId,
      })
    );
  },
};
