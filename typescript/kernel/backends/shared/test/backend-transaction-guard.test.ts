import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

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

const MARKERS_KEY = Symbol.for("tuvren.backend-transaction-guard.markers");

const createSharedContext = () => {
  const storage = new AsyncLocalStorage<object>();
  return {
    current: (): unknown => storage.getStore(),
    getStore: (): unknown => storage.getStore(),
    run: <R>(next: object, work: () => R): R => storage.run(next, work),
  };
};

const readMarkers = (store: unknown): Set<object> | undefined => {
  const markers: unknown =
    typeof store === "object" && store !== null
      ? Reflect.get(store, MARKERS_KEY)
      : undefined;
  return markers instanceof Set ? markers : undefined;
};

test("guard markers live on the store under a shared symbol key", async () => {
  const context = createSharedContext();
  const guard = createBackendTransactionGuard(context);
  await guard.runWork(async () => {
    await Promise.resolve();
    const store = context.current();
    expect(readMarkers(store)?.size).toBe(1);
    expect(
      typeof store === "object" && store !== null
        ? Object.keys(store)
        : undefined
    ).toEqual([]);
  });
});

test("a second loaded copy sharing the async context sees and extends the markers", async () => {
  const context = createSharedContext();
  const guard = createBackendTransactionGuard(context);
  const seen: boolean[] = [];
  await guard.runWork(async () => {
    await Promise.resolve();
    const foreignMarker = {};
    const foreignStore = {};
    Object.defineProperty(foreignStore, MARKERS_KEY, {
      value: new Set([
        ...(readMarkers(context.current()) ?? []),
        foreignMarker,
      ]),
    });
    await context.run(foreignStore, async () => {
      await Promise.resolve();
      seen.push(guard.isReentrant(), guard.isWithinTransactionContext());
    });
  });
  expect(seen).toEqual([true, true]);
});

test("a foreign store without the marker key counts as no marker", async () => {
  const context = createSharedContext();
  const guard = createBackendTransactionGuard(context);
  await context.run({}, async () => {
    await Promise.resolve();
    expect(guard.isReentrant()).toBe(false);
    expect(guard.isWithinTransactionContext()).toBe(false);
    await guard.runWork(async () => {
      await Promise.resolve();
      expect(guard.isReentrant()).toBe(true);
    });
  });
});
