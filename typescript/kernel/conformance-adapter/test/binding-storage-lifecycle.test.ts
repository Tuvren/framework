import { expect, test } from "bun:test";

import {
  createKernelSyscallBindings,
  selectKernelMutant,
} from "@tuvren/backend-testkit";
import type { KernelBackendSubstrate } from "@tuvren/backend-testkit";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createMemoryKernelSubstrate } from "../src/host-substrates.ts";

const schema = { incorporationRules: [], paths: [], schemaId: "first" };

const rejection = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending;
    return "";
  } catch (error: unknown) {
    return error instanceof Error ? error.message : "";
  }
};

const observed = () => {
  const inner = createMemoryKernelSubstrate();
  const calls = {
    close: 0,
    provisioned: [] as string[],
    release: [] as string[],
  };
  const gate = {
    failNext: false,
    hold: undefined as Promise<undefined> | undefined,
  };
  const substrate: KernelBackendSubstrate = {
    ...inner,
    close: async (instance) => {
      calls.close += 1;
      await inner.close(instance);
    },
    provision: async () => {
      const storage = await inner.provision();
      calls.provisioned.push(storage.storageRef);
      return storage;
    },
    release: async (storage) => {
      calls.release.push(storage.storageRef);
      await gate.hold;
      if (gate.failNext) {
        gate.failNext = false;
        throw new Error("release failed");
      }
      await inner.release(storage);
    },
  };
  const bindings = createKernelSyscallBindings({
    createKernel: createRuntimeKernel,
    substrate,
  });
  return { bindings, calls, gate };
};

test("simultaneous first opens of one memory storage reference share one store", async () => {
  const { bindings } = observed();
  const first = await bindings.createInstance(undefined, {
    storageRef: "memory-shared",
  });
  const second = await bindings.createInstance(undefined, {
    storageRef: "memory-shared",
  });
  try {
    await Promise.all(
      [first, second].map(
        async (handle) =>
          await bindings.dispatch(
            "kernel.clock.set",
            { domain: "worker", nowMs: 1 },
            handle
          )
      )
    );
    const [registered] = await Promise.all([
      bindings.dispatch("kernel.schema.register", { schema }, first),
      bindings.dispatch("kernel.schema.get", { schemaId: "other" }, second),
    ]);
    expect(registered.kind).toBe("result");
    const read = await bindings.dispatch(
      "kernel.schema.get",
      { schemaId: "first" },
      second
    );
    expect(JSON.stringify(read)).toContain('"schemaId":"first"');
  } finally {
    await bindings.destroyInstance(first);
    await bindings.destroyInstance(second);
  }
});

test("destroying the last instance does not release a harness-supplied reference", async () => {
  const { bindings, calls } = observed();
  const handle = await bindings.createInstance(undefined, {
    storageRef: "memory-borrowed",
  });
  await bindings.dispatch("kernel.schema.get", { schemaId: "x" }, handle);
  await bindings.destroyInstance(handle);
  expect(calls.release).toEqual([]);
  expect(calls.close).toBe(1);
  expect(
    await rejection(
      bindings.createInstance(undefined, { storageRef: "memory-borrowed" })
    )
  ).toContain("cannot reuse a released substrate");
});

test("destroying the last instance releases binding-provisioned storage once", async () => {
  const { bindings, calls } = observed();
  const handle = await bindings.createInstance();
  await bindings.destroyInstance(handle);
  expect(calls.release).toHaveLength(1);
});

test("a reference stays reserved while its release is in flight", async () => {
  const { bindings, calls, gate } = observed();
  const handle = await bindings.createInstance();
  const release = Promise.withResolvers<undefined>();
  gate.hold = release.promise;
  const destroying = bindings.destroyInstance(handle);
  await Bun.sleep(20);
  const [storageRef] = calls.release;
  expect(storageRef).toBeDefined();
  expect(
    await rejection(bindings.createInstance(undefined, { storageRef }))
  ).toContain("being released");
  release.resolve(undefined);
  await destroying;
});

test("a failed release is retried by destroyInstance without closing or detaching twice", async () => {
  const { bindings, calls, gate } = observed();
  const owner = await bindings.createInstance();
  const [storageRef] = calls.provisioned;
  const guest = await bindings.createInstance(undefined, { storageRef });
  await bindings.dispatch("kernel.schema.get", { schemaId: "x" }, owner);
  await bindings.destroyInstance(guest);
  expect(calls.release).toEqual([]);
  gate.failNext = true;
  expect(await rejection(bindings.destroyInstance(owner))).toContain(
    "release failed"
  );
  expect(calls.close).toBe(1);
  await bindings.destroyInstance(owner);
  expect(calls.release).toHaveLength(2);
  expect(calls.close).toBe(1);
  expect(
    await rejection(
      bindings.dispatch("kernel.schema.get", { schemaId: "x" }, owner)
    )
  ).toContain("live adapter instance");
});

test("concurrent creations on one reference admit exactly one user without concurrent attachment", async () => {
  const bindings = createKernelSyscallBindings({
    createKernel: createRuntimeKernel,
    substrate: {
      ...createMemoryKernelSubstrate(),
      concurrentAttachment: false,
    },
  });
  const settled = await Promise.allSettled([
    bindings.createInstance(undefined, { storageRef: "memory-exclusive" }),
    bindings.createInstance(undefined, { storageRef: "memory-exclusive" }),
  ]);
  const admitted: string[] = [];
  const failures: unknown[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") {
      admitted.push(result.value);
    } else {
      failures.push(result.reason);
    }
  }
  expect(admitted).toHaveLength(1);
  expect(failures.map(String).join(" ")).toContain("concurrent attachment");
  await bindings.destroyInstance(admitted[0]);
});

test("a failed construction releases its reservation on the storage reference", async () => {
  const failing = createKernelSyscallBindings({
    createKernel: createRuntimeKernel,
    mutant: {
      ...selectKernelMutant("kernel.worker-clock-expiry"),
      wrapCodec: () => {
        throw new Error("codec wrapping failed");
      },
    },
    substrate: {
      ...createMemoryKernelSubstrate(),
      concurrentAttachment: false,
    },
  });
  const attempt = async () =>
    await rejection(
      failing.createInstance(undefined, { storageRef: "memory-retry" })
    );
  expect(await attempt()).toContain("codec wrapping failed");
  expect(await attempt()).toContain("codec wrapping failed");
});
