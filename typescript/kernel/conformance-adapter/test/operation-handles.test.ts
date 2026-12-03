import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { handleStdioAdapterLine } from "../../../../tools/conformance/adapter-protocol/stdio-host.ts";
import type { StdioConformanceAdapter } from "../../../../tools/conformance/adapter-protocol/stdio-host.ts";
import * as hostSupport from "../src/host-support.ts";
import { createSyscallBindings } from "../src/host-syscalls.ts";

test("setClock protocol forwards source and preserves unsupported errors", async () => {
  const bridge = createSyscallBindings({
    adapterId: "clock-protocol",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const instance = await bridge.createInstance();
  const adapter = {
    ...bridge,
    dispatch: async (
      operation: string,
      input: unknown,
      _controls: unknown,
      handle: unknown
    ) => await bridge.dispatch(operation, input, handle),
    initialize: (packetId: string, planVersion: string) => ({
      adapterId: "clock-protocol",
      capabilities: [],
      packetId,
      planVersion,
    }),
    setClock: async (params: Record<string, unknown>) =>
      await bridge.dispatch("kernel.clock.set", params, params.instance),
  };
  try {
    expect(
      await handleStdioAdapterLine(
        adapter,
        JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "setClock",
          params: { domain: "worker", instance, nowMs: 123 },
        })
      )
    ).toMatchObject({ id: 1, result: {} });
    expect(
      await handleStdioAdapterLine(
        adapter,
        JSON.stringify({
          id: 2,
          jsonrpc: "2.0",
          method: "setClock",
          params: { domain: "backend", instance, source: "server" },
        })
      )
    ).toMatchObject({ error: { code: "clock_source_unsupported" }, id: 2 });
  } finally {
    await bridge.destroyInstance(instance);
  }
});

test("unsupported 0.2 method families return typed protocol errors", async () => {
  const bridge = createSyscallBindings({
    adapterId: "unsupported-methods",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const adapter: StdioConformanceAdapter = {
    ...bridge,
    dispatch: async (operation, input, _controls, instance) =>
      await bridge.dispatch(operation, input, instance),
    initialize: (packetId, planVersion) => ({
      adapterId: "unsupported-methods",
      capabilities: [],
      packetId,
      planVersion,
    }),
  };
  const requests = [
    {
      method: "subscribe",
      params: { channel: "events", instance: "instance" },
    },
    { method: "pull", params: { credit: 1, subscription: "subscription" } },
    { method: "openInstance", params: { storageRef: "storage" } },
  ];
  const responses = await Promise.all(
    requests.map(
      async (request) =>
        await handleStdioAdapterLine(
          adapter,
          JSON.stringify({ id: 1, jsonrpc: "2.0", ...request })
        )
    )
  );
  expect(responses).toHaveLength(requests.length);
  for (const response of responses) {
    expect(response).toMatchObject({
      error: { code: "adapter_method_not_implemented" },
      id: 1,
    });
  }
});

test("started operations use distinct kernel instances on one shared backend", async () => {
  const factory = spyOn(hostSupport, "createConformanceRuntimeKernel");
  const bridge = createSyscallBindings({
    adapterId: "per-operation",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const instance = await bridge.createInstance();
  try {
    await bridge.dispatch(
      "kernel.clock.set",
      { domain: "backend", nowMs: 0 },
      instance
    );
    await bridge.dispatch(
      "kernel.clock.set",
      { domain: "worker", nowMs: 0 },
      instance
    );
    const first = await bridge.startOperation(
      "kernel.store.put",
      { blob: { $bytes: "01" } },
      instance
    );
    const second = await bridge.startOperation(
      "kernel.store.put",
      { blob: { $bytes: "02" } },
      instance
    );
    expect(await bridge.awaitOperation(first.operationHandle)).toMatchObject({
      kind: "result",
    });
    expect(await bridge.awaitOperation(second.operationHandle)).toMatchObject({
      kind: "result",
    });
    expect(factory.mock.results.length).toBeGreaterThanOrEqual(3);
    const kernels = factory.mock.results.map((result) => result.value);
    expect(new Set(kernels).size).toBe(kernels.length);
    const hash = createHash("sha256").update(Uint8Array.of(1)).digest("hex");
    expect(
      await bridge.dispatch("kernel.store.has", { hash }, instance)
    ).toEqual({ kind: "result", value: { result: true } });
  } finally {
    await bridge.destroyInstance(instance);
    factory.mockRestore();
  }
});

test("two started native syscalls progress independently while one dependency is held", async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const original = hostSupport.createConfiguredBackend;
  let held = false;
  const factory = spyOn(
    hostSupport,
    "createConfiguredBackend"
  ).mockImplementation(async (config, options) => {
    const opened = await original(config, options);
    const transact = opened.backend.transact.bind(opened.backend);
    spyOn(opened.backend, "transact").mockImplementation(async (body) => {
      if (!held) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return await transact(body);
    });
    return opened;
  });
  const bridge = createSyscallBindings({
    adapterId: "handles-test",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const instance = await bridge.createInstance();
  const adapter = {
    ...bridge,
    dispatch: async (operation, input, _controls, handle) =>
      await bridge.dispatch(operation, input, handle),
    initialize: (packetId, planVersion) => ({
      adapterId: "handles-test",
      capabilities: [],
      packetId,
      planVersion,
    }),
  } satisfies StdioConformanceAdapter;
  let id = 0;
  const request = async (method: string, params: unknown): Promise<unknown> => {
    id += 1;
    const response = await handleStdioAdapterLine(
      adapter,
      JSON.stringify({ id, jsonrpc: "2.0", method, params })
    );
    if (
      typeof response !== "object" ||
      response === null ||
      !("result" in response)
    ) {
      throw new Error(JSON.stringify(response));
    }
    return response.result;
  };
  const start = async (hex: string): Promise<string> => {
    const value = await request("startOperation", {
      arguments: { blob: { $bytes: hex } },
      instance,
      operation: "kernel.store.put",
    });
    if (
      typeof value !== "object" ||
      value === null ||
      !("operationHandle" in value) ||
      typeof value.operationHandle !== "string"
    ) {
      throw new Error("missing handle");
    }
    return value.operationHandle;
  };
  try {
    await bridge.dispatch(
      "kernel.clock.set",
      { domain: "backend", nowMs: 100 },
      instance
    );
    await bridge.dispatch(
      "kernel.clock.set",
      { domain: "worker", nowMs: 100 },
      instance
    );
    const first = await start("01");
    await entered.promise;
    const second = await start("02");
    const secondOutcome = await request("awaitOperation", {
      operationHandle: second,
    });
    expect(secondOutcome).toMatchObject({ kind: "result" });
    release.resolve();
    const firstOutcome = await request("awaitOperation", {
      operationHandle: first,
    });
    expect(firstOutcome).toMatchObject({ kind: "result" });
    expect(firstOutcome).not.toEqual(secondOutcome);
  } finally {
    release.resolve();
    await bridge.destroyInstance(instance);
    factory.mockRestore();
  }
}, 3000);

test("cancelling a handle before native entry prevents writes and retains the reason", async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const original = hostSupport.createConfiguredBackend;
  const factory = spyOn(
    hostSupport,
    "createConfiguredBackend"
  ).mockImplementation(async (config, options) => {
    entered.resolve();
    await release.promise;
    return await original(config, options);
  });
  const bridge = createSyscallBindings({
    adapterId: "cancel-test",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const instance = await bridge.createInstance();
  try {
    await bridge.dispatch(
      "kernel.clock.set",
      { domain: "backend", nowMs: 100 },
      instance
    );
    await bridge.dispatch(
      "kernel.clock.set",
      { domain: "worker", nowMs: 100 },
      instance
    );
    const { operationHandle } = await bridge.startOperation(
      "kernel.store.put",
      { blob: { $bytes: "03" } },
      instance
    );
    await entered.promise;
    await bridge.cancelOperation(operationHandle, "cancel before native entry");
    release.resolve();
    const [cancelled] = await Promise.allSettled([
      bridge.awaitOperation(operationHandle),
    ]);
    expect(cancelled?.status).toBe("rejected");
    if (cancelled?.status !== "rejected") {
      throw new Error("expected cancellation");
    }
    const cancellation: unknown = cancelled.reason;
    expect(cancellation).toMatchObject({
      code: "operation_cancelled_before_entry",
      message: "cancel before native entry",
    });
    const hash = createHash("sha256").update(Uint8Array.of(3)).digest("hex");
    expect(
      await bridge.dispatch("kernel.store.has", { hash }, instance)
    ).toEqual({ kind: "result", value: { result: false } });
    await bridge.destroyInstance(instance);
    const [expired] = await Promise.allSettled([
      bridge.awaitOperation(operationHandle),
    ]);
    expect(expired).toMatchObject({
      reason: new Error("unknown operation handle"),
      status: "rejected",
    });
  } finally {
    release.resolve();
    await bridge.destroyInstance(instance);
    factory.mockRestore();
  }
}, 3000);

test("real host frames classify pre-entry cancellation separately and prevent writes", async () => {
  const bridge = createSyscallBindings({
    adapterId: "real-cancel",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const adapter: StdioConformanceAdapter = {
    ...bridge,
    dispatch: async (operation, input, _controls, instance) =>
      await bridge.dispatch(operation, input, instance),
    initialize: (packetId, planVersion) => ({
      adapterId: "real-cancel",
      capabilities: [],
      packetId,
      planVersion,
    }),
  };
  const instance = await bridge.createInstance();
  const started = await bridge.startOperation(
    "kernel.store.put",
    { blob: { $bytes: "04" } },
    instance
  );
  await bridge.cancelOperation(started.operationHandle, "before entry");
  try {
    const frame = JSON.stringify({
      id: 7,
      jsonrpc: "2.0",
      method: "awaitOperation",
      params: started,
    });
    expect(await handleStdioAdapterLine(adapter, frame)).toEqual({
      error: {
        code: "operation_cancelled_before_entry",
        message: "before entry",
      },
      id: 7,
      jsonrpc: "2.0",
    });
    expect(await handleStdioAdapterLine(adapter, frame)).toEqual({
      error: {
        code: "operation_cancelled_before_entry",
        message: "before entry",
      },
      id: 7,
      jsonrpc: "2.0",
    });
    const hash = createHash("sha256").update(Uint8Array.of(4)).digest("hex");
    expect(
      await bridge.dispatch("kernel.store.has", { hash }, instance)
    ).toEqual({ kind: "result", value: { result: false } });
  } finally {
    await bridge.destroyInstance(instance);
  }
});

test.each(["cancel", "destroy"] as const)(
  "%s of held work produces a protocol error",
  async (action) => {
    const bridge = createSyscallBindings({
      adapterId: "held-cancel",
      backend: "memory",
      capabilities: ["kernel.syscall", "kernel.barrier"],
    });
    const adapter: StdioConformanceAdapter = {
      ...bridge,
      dispatch: async (operation, input, _controls, instance) =>
        await bridge.dispatch(operation, input, instance),
      initialize: (packetId, planVersion) => ({
        adapterId: "held-cancel",
        capabilities: [],
        packetId,
        planVersion,
      }),
    };
    const instance = await bridge.createInstance();
    try {
      await bridge.dispatch(
        "kernel.clock.set",
        { domain: "backend", nowMs: 0 },
        instance
      );
      await bridge.dispatch(
        "kernel.clock.set",
        { domain: "worker", nowMs: 0 },
        instance
      );
      await bridge.dispatch(
        "kernel.barrier.arm",
        {
          barrierId: "writers",
          participants: ["a", "b"],
          seam: "kernel.persistence.before-transact",
        },
        instance
      );
      const { operationHandle } = await bridge.startOperation(
        "kernel.store.put",
        { blob: { $bytes: "06" } },
        instance
      );
      await bridge.dispatch(
        "kernel.barrier.wait",
        {
          barrierId: "writers",
          operationHandle,
          timeoutMs: 1000,
        },
        instance
      );
      const frame = JSON.stringify({
        id: 7,
        jsonrpc: "2.0",
        method: "awaitOperation",
        params: { operationHandle },
      });
      const pending = handleStdioAdapterLine(adapter, frame);
      await (action === "cancel"
        ? bridge.cancelOperation(operationHandle, "cancel at gate")
        : bridge.destroyInstance(instance));
      expect(await pending).toEqual({
        error: {
          code: "adapter_host_error",
          message:
            action === "cancel"
              ? "cancel at gate"
              : "adapter instance destroyed",
        },
        id: 7,
        jsonrpc: "2.0",
      });
    } finally {
      await bridge.destroyInstance(instance);
    }
  }
);

test("destroy waits for a legacy dispatch before backend cleanup", async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const original = hostSupport.createConfiguredBackend;
  let cleaned = false;
  const factory = spyOn(
    hostSupport,
    "createConfiguredBackend"
  ).mockImplementation(async (config, options) => {
    const opened = await original(config, options);
    const transact = opened.backend.transact.bind(opened.backend);
    spyOn(opened.backend, "transact").mockImplementation(async (body) => {
      entered.resolve();
      await release.promise;
      expect(cleaned).toBe(false);
      return await transact(body);
    });
    return {
      ...opened,
      cleanup: async () => {
        cleaned = true;
        await opened.cleanup();
      },
    };
  });
  const bridge = createSyscallBindings({
    adapterId: "legacy-destroy",
    backend: "memory",
    capabilities: ["kernel.syscall"],
  });
  const instance = await bridge.createInstance();
  await bridge.dispatch(
    "kernel.clock.set",
    { domain: "worker", nowMs: 100 },
    instance
  );
  const pending = bridge.dispatch(
    "kernel.store.put",
    { blob: { $bytes: "05" } },
    instance
  );
  try {
    await entered.promise;
    let destroyed = false;
    const destroy = (async () => {
      await bridge.destroyInstance(instance);
      destroyed = true;
    })();
    await delay(10);
    expect(destroyed).toBe(false);
    expect(cleaned).toBe(false);
    release.resolve();
    expect(await pending).toMatchObject({ kind: "result" });
    await destroy;
    expect(cleaned).toBe(true);
  } finally {
    release.resolve();
    await Promise.allSettled([pending]);
    await bridge.destroyInstance(instance);
    factory.mockRestore();
  }
});
