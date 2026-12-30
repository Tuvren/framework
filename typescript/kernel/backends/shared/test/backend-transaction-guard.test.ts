import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { createBackendTransactionGuard } from "../src/index.ts";

test("guard depth covers exactly the synchronous prefix of work", async () => {
  const guard = createBackendTransactionGuard("limited");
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
  const context = new AsyncLocalStorage();
  const guard = createBackendTransactionGuard(context);
  const seen: boolean[] = [];
  await guard.runWork(async () => {
    seen.push(guard.isReentrant(), guard.isWithinTransactionContext());
    await Promise.resolve();
    seen.push(guard.isReentrant(), guard.isWithinTransactionContext());
  });
  expect(seen).toEqual([true, true, true, true]);
});

test("guard rejects missing, inert and leaking contexts at construction", () => {
  const inert = {
    getStore: () => null,
    run: <R>(_store: object, work: () => R) => work(),
  };
  let current: object | undefined;
  const leaking = {
    getStore: () => current,
    run: <R>(store: object, work: () => R) => {
      current = store;
      return work();
    },
  };
  // @ts-expect-error JavaScript callers must also choose a guard.
  expect(() => createBackendTransactionGuard()).toThrow(TypeError);
  expect(() => createBackendTransactionGuard(inert)).toThrow(TypeError);
  expect(() => createBackendTransactionGuard(leaking)).toThrow(TypeError);
});

test("guards sharing one async context keep independent markers", async () => {
  const context = new AsyncLocalStorage();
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

test("descendants inherit only live ancestors across loaded guard copies", async () => {
  const context = new AsyncLocalStorage<object>();
  const outer = createBackendTransactionGuard(context);
  const modulePath = "../src/lib/backend-transaction-guard.ts?second";
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- A module query forces a distinct Bun instance of this exact source file.
  const second: typeof import("../src/lib/backend-transaction-guard.ts") =
    await import(modulePath);
  expect(second.createBackendTransactionGuard).not.toBe(
    createBackendTransactionGuard
  );
  const first = createBackendTransactionGuard(context);
  const other = second.createBackendTransactionGuard(context);
  const sizes: number[] = [];
  await outer.runWork(async () => {
    let retained = context.getStore();
    for (let step = 0; step < 6; step += 1) {
      const inner = step % 2 === 0 ? first : other;
      if (retained === undefined) {
        throw new Error("missing transaction store");
      }
      // oxlint-disable-next-line no-await-in-loop -- Each descendant resumes with its predecessor’s retained store after settlement.
      retained = await context.run(retained, async () => {
        expect(inner.isReentrant()).toBe(false);
        return await inner.runWork(async () => {
          await Promise.resolve();
          expect(outer.isReentrant()).toBe(true);
          expect(inner.isWithinTransactionContext()).toBe(true);
          sizes.push(readMarkers(context.getStore())?.size ?? 0);
          return context.getStore();
        });
      });
    }
  });
  expect(sizes).toEqual([2, 2, 2, 2, 2, 2]);
});
