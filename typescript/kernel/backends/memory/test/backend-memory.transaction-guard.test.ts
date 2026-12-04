import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";

import {
  createFaultInjectingBackend,
  createStoredObjectRecord,
  createKernelBarrierControl,
  selectKernelMutant,
} from "@tuvren/backend-testkit";
import type { RuntimeBackend, RuntimeBackendTx } from "@tuvren/kernel-protocol";

import { createMemoryBackend } from "../src/index.ts";

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null
    ? Reflect.get(error, "code")
    : null;

const captureErrorCode = async (
  operation: () => Promise<unknown>
): Promise<unknown> => {
  try {
    await operation();
    return null;
  } catch (error: unknown) {
    return errorCode(error);
  }
};

const expectSynchronousNestedTransactRejected = async (
  backend: RuntimeBackend
): Promise<void> => {
  let nestedCode: unknown;
  const result = await backend.transact(async () => {
    nestedCode = await captureErrorCode(async () => {
      await backend.transact(async () => {
        await Promise.resolve();
      });
    });
    return await Promise.resolve("outer-committed");
  });
  expect(nestedCode).toBe("memory_backend_nested_transaction");
  expect(result).toBe("outer-committed");
};

test("default memory backend rejects nested transact in the synchronous prefix and the outer transaction can continue", async () => {
  await expectSynchronousNestedTransactRejected(createMemoryBackend());
});

test("default memory backend pins the post-await portable floor: nested work is accepted", async () => {
  const backend = createMemoryBackend();
  let nested: Promise<string> | undefined;
  const outer = await backend.transact(async () => {
    await Promise.resolve();
    nested = backend.transact(async () => await Promise.resolve("nested"));
    return await Promise.resolve("outer");
  });
  expect(outer).toBe("outer");
  if (nested === undefined) {
    throw new Error("expected post-await nested transaction promise");
  }
  expect(await nested).toBe("nested");
});

test("memory backend rejects nested maintenance in the synchronous prefix", async () => {
  const backend = createMemoryBackend();
  const codes = await backend.transact(async () => {
    const reclaim = captureErrorCode(async () => await backend.reclaim?.());
    const purge = captureErrorCode(async () => await backend.purgeScope?.());
    return await Promise.all([reclaim, purge]);
  });
  expect(codes).toEqual([
    "memory_backend_nested_transaction",
    "memory_backend_nested_transaction",
  ]);
});

test("injected async context rejects post-await nesting and unrelated active-handle use", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
  const nestedCode = await backend.transact(async () => {
    await Promise.resolve();
    return await captureErrorCode(async () => {
      await backend.transact(async () => {
        await Promise.resolve();
      });
    });
  });
  expect(nestedCode).toBe("memory_backend_nested_transaction");

  const gate = Promise.withResolvers<null>();
  const started = Promise.withResolvers<null>();
  let captured: RuntimeBackendTx | undefined;
  const outer = backend.transact(async (tx) => {
    captured = tx;
    started.resolve(null);
    await gate.promise;
    return "outer";
  });
  await started.promise;
  if (captured === undefined) {
    throw new Error("expected an active transaction handle");
  }
  const activeTransaction = captured;
  const handleCode = await captureErrorCode(
    async () => await activeTransaction.threads.get("missing")
  );
  expect(handleCode).toBe("memory_backend_inactive_transaction_handle");
  gate.resolve(null);
  expect(await outer).toBe("outer");
});

test("synchronous-prefix nested rejection surfaces through the fault-injecting backend", async () => {
  const backend = createFaultInjectingBackend(createMemoryBackend(), {
    match: { branchId: "branch-never-touched" },
    point: "before-commit",
    policy: "always",
  });
  await expectSynchronousNestedTransactRejected(backend);
});

test("synchronous-prefix nested rejection surfaces through a barrier operation view", async () => {
  const control = createKernelBarrierControl(createMemoryBackend());
  control.arm("barrier", "kernel.persistence.before-transact", ["operation"]);
  const view = control.backendForOperation("operation", undefined);
  let nestedCode: unknown;
  const outer = view.backend.transact(async () => {
    nestedCode = await captureErrorCode(async () => {
      await view.backend.transact(async () => {
        await Promise.resolve();
      });
    });
    return await Promise.resolve("outer-committed");
  });
  await control.wait("barrier", "operation", 1000);
  control.release("barrier", ["operation"]);
  expect(await outer).toBe("outer-committed");
  expect(nestedCode).toBe("memory_backend_nested_transaction");
  control.close();
});

test("synchronous-prefix nested rejection surfaces through a mutant operation view", async () => {
  const mutant = selectKernelMutant("kernel.worker-clock-expiry");
  const backend = mutant.wrapOperationBackend(createMemoryBackend(), {
    input: { nowMs: 1 },
    operation: "kernel.runLiveness.preemptExpired",
  });
  await expectSynchronousNestedTransactRejected(backend);
});

test("a released barrier participant still rejects synchronous-prefix nesting while another participant is gated, and the outer transaction commits", async () => {
  const backend = createMemoryBackend();
  const control = createKernelBarrierControl(backend);
  control.arm("barrier", "kernel.persistence.before-transact", ["a", "b"]);
  const view = control.backendForOperation("a", undefined);
  const record = await createStoredObjectRecord(new Uint8Array([7, 7]), 1);
  let nestedCode: unknown;
  const outer = view.backend.transact(async (tx) => {
    nestedCode = await captureErrorCode(async () => {
      await view.backend.transact(async () => {
        await Promise.resolve();
      });
    });
    await tx.objects.put(record);
    return "outer-committed";
  });
  await control.wait("barrier", "a", 1000);
  control.release("barrier", ["a"]);
  expect(await outer).toBe("outer-committed");
  expect(nestedCode).toBe("memory_backend_nested_transaction");
  const persisted = await backend.transact(
    async (tx) => await tx.objects.get(record.hash)
  );
  expect(persisted?.hash).toBe(record.hash);
  control.close();
});

const expire = async (deadlineMs: number): Promise<"timed out"> => {
  await delay(deadlineMs);
  return "timed out";
};

const withinDeadline = async <T>(
  pending: Promise<T>,
  deadlineMs = 500
): Promise<T | "timed out"> =>
  await Promise.race([pending, expire(deadlineMs)]);

test("two backends sharing one async context each reject nesting after the other's transaction", async () => {
  const asyncContext = new AsyncLocalStorage();
  const first = createMemoryBackend({ asyncContext });
  const second = createMemoryBackend({ asyncContext });
  const observed = await withinDeadline(
    first.transact(async () => {
      await Promise.resolve();
      return await second.transact(async () => {
        await Promise.resolve();
        return await captureErrorCode(async () => {
          await first.transact(async () => {
            await Promise.resolve();
          });
        });
      });
    })
  );
  expect(observed).toBe("memory_backend_nested_transaction");
});

const runIndependent = async (backend: RuntimeBackend, value: string) =>
  await backend.transact(async () => {
    await Promise.resolve();
    return value;
  });

test("independent transactions on backends sharing one async context still complete", async () => {
  const asyncContext = new AsyncLocalStorage();
  const first = createMemoryBackend({ asyncContext });
  const second = createMemoryBackend({ asyncContext });
  expect(
    await withinDeadline(
      Promise.all([
        runIndependent(first, "first"),
        runIndependent(second, "second"),
        runIndependent(first, "again"),
      ])
    )
  ).toEqual(["first", "second", "again"]);
});

class PrototypeThreads {
  readonly #inner: RuntimeBackendTx["threads"];

  constructor(inner: RuntimeBackendTx["threads"]) {
    this.#inner = inner;
  }

  async put(record: Parameters<RuntimeBackendTx["threads"]["put"]>[0]) {
    await this.#inner.put(record);
  }

  async get(threadId: string) {
    return await this.#inner.get(threadId);
  }

  async list(
    options?: Parameters<NonNullable<RuntimeBackendTx["threads"]["list"]>>[0]
  ) {
    const { list } = this.#inner;
    if (list === undefined) {
      throw new Error("expected thread enumeration");
    }
    return await list.call(this.#inner, options);
  }
}

test("mutant wrappers keep prototype-defined repository members usable", async () => {
  const base = createMemoryBackend();
  const classBased: RuntimeBackend = {
    capabilities: () => base.capabilities(),
    health: async () => await base.health(),
    transact: async (work) =>
      await base.transact(
        async (tx) =>
          await work({ ...tx, threads: new PrototypeThreads(tx.threads) })
      ),
  };
  const mutant = selectKernelMutant(
    "kernel.round-trip.reopen.shift-thread-schema"
  );
  const wrapped = mutant.wrapBackend(classBased, {});
  const listed = await wrapped.transact(
    async (tx) => await tx.threads.list?.()
  );
  expect(listed?.threads).toEqual([]);
});
