import { expect, test } from "bun:test";

import { createBackendTransactionGuard } from "../src/index.ts";

test("guard depth covers exactly the synchronous prefix of work", async () => {
  const guard = createBackendTransactionGuard();
  const seen: boolean[] = [];
  const work = guard.runWork(async () => {
    seen.push(guard.isReentrant());
    await Promise.resolve();
    seen.push(guard.isReentrant());
    return "done";
  });
  expect(await work).toBe("done");
  expect(seen).toEqual([true, false]);
  expect(guard.isReentrant()).toBe(false);
  expect(guard.isWithinTransactionContext()).toBe(true);
});

test("guard async context carries the marker across asynchronous continuations", async () => {
  const store: { current: unknown } = { current: null };
  const context = {
    getStore: () => store.current,
    run<R>(marker: object, work: () => R): R {
      const previous = store.current;
      store.current = marker;
      try {
        return work();
      } finally {
        queueMicrotask(() => {
          store.current = previous;
        });
      }
    },
  };
  const guard = createBackendTransactionGuard(context);
  const seen: boolean[] = [];
  await guard.runWork(async () => {
    seen.push(guard.isReentrant(), guard.isWithinTransactionContext());
    await Promise.resolve();
    seen.push(guard.isReentrant(), guard.isWithinTransactionContext());
  });
  expect(seen).toEqual([true, true, true, true]);
});

test("guard invokes work inside the supplied async context", async () => {
  const entered: unknown[] = [];
  const context = {
    getStore: () => null,
    run<R>(store: object, work: () => R): R {
      entered.push(store);
      return work();
    },
  };
  expect(
    await createBackendTransactionGuard(context).runWork(
      async () => await Promise.resolve(7)
    )
  ).toBe(7);
  expect(entered).toHaveLength(1);
  expect(typeof entered[0]).toBe("object");
});

test("guards sharing one async context keep independent markers", async () => {
  const store: { current: unknown } = { current: undefined };
  const context = {
    getStore: () => store.current,
    run<R>(next: object, work: () => R): R {
      const previous = store.current;
      store.current = next;
      try {
        return work();
      } finally {
        queueMicrotask(() => {
          store.current = previous;
        });
      }
    },
  };
  const outer = createBackendTransactionGuard(context);
  const inner = createBackendTransactionGuard(context);
  const seen: boolean[] = [];
  await outer.runWork(async () => {
    await inner.runWork(async () => {
      await Promise.resolve();
      seen.push(outer.isReentrant(), inner.isReentrant());
    });
  });
  expect(seen).toEqual([true, true]);
  store.current = {};
  expect(outer.isReentrant()).toBe(false);
  expect(outer.isWithinTransactionContext()).toBe(false);
});
