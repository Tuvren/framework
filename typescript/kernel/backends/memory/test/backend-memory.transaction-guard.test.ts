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

import { checkClockHandle } from "../../shared/test/sql-transaction-guard.js";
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

test("memory construction requires a usable async context or explicit limited mode", () => {
  // @ts-expect-error JavaScript callers can omit the options entirely.
  expect(() => createMemoryBackend()).toThrow(/asyncContext/u);
  // @ts-expect-error Providing a clock alone must not weaken transaction guards.
  expect(() => createMemoryBackend({ now: Date.now })).toThrow(/asyncContext/u);
  // @ts-expect-error Unrecognized modes must not fall back to limited protection.
  expect(() => createMemoryBackend({ asyncContext: "auto" })).toThrow(
    /asyncContext/u
  );
  expect(() =>
    createMemoryBackend({
      asyncContext: {
        getStore: () => null,
        run: (_store, work) => work(),
      },
    })
  ).toThrow(/asyncContext/u);
});

test("default memory backend rejects nested transact in the synchronous prefix and the outer transaction can continue", async () => {
  await expectSynchronousNestedTransactRejected(
    createMemoryBackend({ asyncContext: new AsyncLocalStorage() })
  );
});

test("limited mode rejects synchronous nesting but queues post-await work until settlement", async () => {
  const backend = createMemoryBackend({ asyncContext: "limited" });
  const { immediate, queued } = await backend.transact(async () => {
    const nested = captureErrorCode(
      async () =>
        await backend.transact(async () => await Promise.resolve("unexpected"))
    );
    await Promise.resolve();
    // Observe both calls outside the lock, even if synchronous rejection regresses.
    return {
      immediate: nested,
      queued: backend.transact(async () => await Promise.resolve("queued")),
    };
  });
  expect(await immediate).toBe("memory_backend_nested_transaction");
  expect(await queued).toBe("queued");
});

test.each(["limited", new AsyncLocalStorage()] as const)(
  "memory enforces the selected live handle policy and expires settled handles (%s)",
  async (asyncContext) => {
    const backend = createMemoryBackend({ asyncContext });
    await checkClockHandle(backend, "memory", asyncContext === "limited");
    const ready = Promise.withResolvers<RuntimeBackendTx>();
    const release = Promise.withResolvers<null>();
    const owner = backend.transact(async (tx) => {
      await Promise.resolve();
      ready.resolve(tx);
      await release.promise;
      await tx.threads.get("missing");
    });
    const handle = await ready.promise;
    const read = async () => await handle.threads.get("missing");
    const live = await captureErrorCode(read);
    release.resolve(null);
    await owner;
    expect(live).toBe(
      asyncContext === "limited"
        ? null
        : "memory_backend_inactive_transaction_handle"
    );
    expect(await captureErrorCode(read)).toBe(
      "memory_backend_inactive_transaction_handle"
    );
  }
);

test("a detached descendant cannot use a later transaction's handle but can queue new work", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
  const ready = Promise.withResolvers<RuntimeBackendTx>();
  const release = Promise.withResolvers<null>();
  const order: string[] = [];
  const descendant = async () => {
    const handle = await ready.promise;
    const code = await captureErrorCode(
      async () => await handle.threads.get("missing")
    );
    const queued = backend.transact(async () => {
      await Promise.resolve();
      order.push("queued");
    });
    release.resolve(null);
    await queued;
    return code;
  };
  const { pending } = await backend.transact(async () => {
    await Promise.resolve();
    return { pending: descendant() };
  });
  await backend.transact(async (tx) => {
    ready.resolve(tx);
    await release.promise;
    order.push("owner");
  });
  expect(await pending).toBe("memory_backend_inactive_transaction_handle");
  expect(order).toEqual(["owner", "queued"]);
});

test("memory backend rejects nested maintenance in the synchronous prefix", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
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

test("full tracking rejects post-await entry and expires the handle on rollback", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
  const ready = Promise.withResolvers<RuntimeBackendTx>();
  const aborted = backend.transact(async (tx) => {
    await Promise.resolve();
    ready.resolve(tx);
    throw new Error("rollback");
  });
  const handle = await ready.promise;
  await expect(aborted).rejects.toThrow("rollback");
  expect(
    await captureErrorCode(async () => await handle.threads.get("missing"))
  ).toBe("memory_backend_inactive_transaction_handle");
  const { operations } = await backend.transact(async () => {
    await Promise.resolve();
    return {
      operations: Promise.all([
        captureErrorCode(
          async () =>
            await backend.transact(
              async () => await Promise.resolve("unexpected")
            )
        ),
        captureErrorCode(async () => await backend.reclaim?.()),
        captureErrorCode(async () => await backend.purgeScope?.()),
      ]),
    };
  });
  expect(await operations).toEqual([
    "memory_backend_nested_transaction",
    "memory_backend_nested_transaction",
    "memory_backend_nested_transaction",
  ]);
});

test("synchronous-prefix nested rejection surfaces through the fault-injecting backend", async () => {
  const backend = createFaultInjectingBackend(
    createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
    {
      match: { branchId: "branch-never-touched" },
      point: "before-commit",
      policy: "always",
    }
  );
  await expectSynchronousNestedTransactRejected(backend);
});

test("synchronous-prefix nested rejection surfaces through a barrier operation view", async () => {
  const control = createKernelBarrierControl(
    createMemoryBackend({ asyncContext: new AsyncLocalStorage() })
  );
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
  const backend = mutant.wrapOperationBackend(
    createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
    {
      input: { nowMs: 1 },
      operation: "kernel.runLiveness.preemptExpired",
    }
  );
  await expectSynchronousNestedTransactRejected(backend);
});

test("a released barrier participant still rejects synchronous-prefix nesting while another participant is gated, and the outer transaction commits", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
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
  const base = createMemoryBackend({ asyncContext: new AsyncLocalStorage() });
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

test("fault and barrier wrappers preserve the bound Scope lifecycle", async () => {
  const backend = createMemoryBackend({
    asyncContext: new AsyncLocalStorage(),
  });
  const record = await createStoredObjectRecord(Uint8Array.of(1, 2, 3), 1);
  await backend.transact(async (tx) => {
    await tx.objects.put(record);
  });
  const wrapped = createFaultInjectingBackend(backend, {
    point: "before-commit",
    policy: "once",
  });
  const barrier = createKernelBarrierControl(wrapped);
  const view = barrier.backendForOperation("maintenance", undefined).backend;
  try {
    expect(await view.getScopeState?.()).toBe("open");
    expect(await view.beginScopeClosure?.()).toBe("closing");
    await expect(
      backend.transact(async (tx) => {
        await tx.objects.put(record);
      })
    ).rejects.toMatchObject({ code: "scope_write_closed" });
    expect(await view.retireScope?.()).toBe("retired");
    await view.purgeScope?.();
    expect(await backend.getScopeState?.()).toBe("retired");
    expect(
      await backend.transact(async (tx) => await tx.objects.get(record.hash))
    ).toBeNull();
  } finally {
    barrier.close();
  }
});
