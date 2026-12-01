/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";

import type { KernelAdapterConfig } from "../../../../typescript/kernel/conformance-adapter/src/host-scenario-support.ts";
import { createSyscallBindings } from "../../../../typescript/kernel/conformance-adapter/src/host-syscalls.ts";
import type {
  AdapterCapabilities,
  AdapterControls,
  OperationOutcome,
} from "../../adapter-protocol/index.ts";
import { validateAdapterDefinition } from "../../adapter-protocol/protocol-contract.ts";
import { handleStdioAdapterLine } from "../../adapter-protocol/stdio-host.ts";
import type { StdioConformanceAdapter } from "../../adapter-protocol/stdio-host.ts";
import type { ConformancePlan } from "../../plan-compiler/index.ts";
import { JsonRpcAdapterClient, previewFrames } from "../adapter-client.ts";
import type { AdapterFrame } from "../adapter-client.ts";
import { JsonRpcAdapterError } from "../adapter-error.ts";
import { bytesEqual } from "../core/bytes.ts";
import { createSerializedInProcessAdapterSession } from "../core/in-process-adapter-transport.ts";
import {
  createCaptureStore,
  recordStepCaptures,
  resolveStepArguments,
} from "../step-arguments.ts";

const clients: JsonRpcAdapterClient[] = [];

afterEach(async () => {
  const openClients = clients.splice(0);

  const close = async (index: number): Promise<void> => {
    const client = openClients[index];
    if (client === undefined) {
      return;
    }
    try {
      await client.shutdown();
    } catch {
      // Best-effort test cleanup.
    }
    await close(index + 1);
  };
  await close(0);
});

const frame = (method: string, params: unknown) =>
  JSON.stringify({ id: 7, jsonrpc: "2.0", method, params });

const createClient = (script: string): JsonRpcAdapterClient => {
  const client = new JsonRpcAdapterClient({
    command: ["bun", "--eval", script],
    cwd: process.cwd(),
    timeoutMs: 1000,
  });
  clients.push(client);
  return client;
};

describe("JsonRpcAdapterClient response correlation", () => {
  test("preserves the protocol profile and storage handshake", async () => {
    const client = createClient(`
      for await (const line of console) {
        const request = JSON.parse(line);
        const result = request.method === "initialize" ? {
          adapterId: "test-adapter", capabilities: [],
          packetId: request.params.packetId, planVersion: request.params.planVersion,
          protocolVersion: "0.2.0", profiles: ["kernel.memory"], storageKinds: ["none"]
        } : null;
        process.stdout.write(JSON.stringify({ id: request.id, jsonrpc: "2.0", result }) + "\\n");
      }
    `);
    expect(await client.initialize("packet", "0.1.0")).toMatchObject({
      protocolVersion: "0.2.0",
      profiles: ["kernel.memory"],
      storageKinds: ["none"],
    });
  });

  test("ignores non-numeric success responses as uncorrelatable noise", async () => {
    const client = createClient(`
      for await (const line of console) {
        const request = JSON.parse(line);
        if (request.method === "initialize") {
          process.stdout.write(JSON.stringify({
            id: "noise",
            jsonrpc: "2.0",
            result: { ignored: true }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            id: request.id,
            jsonrpc: "2.0",
            result: {
              adapterId: "test-adapter",
              capabilities: [],
              packetId: request.params.packetId,
              planVersion: request.params.planVersion
            }
          }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({
            id: request.id,
            jsonrpc: "2.0",
            result: null
          }) + "\\n");
        }
      }
    `);

    expect(await client.initialize("packet", "0.1.0")).toMatchObject({
      adapterId: "test-adapter",
    });
  });

  test("rejects pending requests on null-id JSON-RPC errors", async () => {
    const client = createClient(`
      for await (const _line of console) {
        process.stdout.write(JSON.stringify({
          error: { code: "invalid_json_rpc_request", message: "bad frame" },
          id: null,
          jsonrpc: "2.0"
        }) + "\\n");
      }
    `);

    const request = client.initialize("packet", "0.1.0");
    expect(request).rejects.toThrow("invalid_json_rpc_request: bad frame");
    await Promise.allSettled([request]);
  });

  test("rejects pending requests on string-id JSON-RPC errors", async () => {
    const client = createClient(`
      for await (const _line of console) {
        process.stdout.write(JSON.stringify({
          error: { code: "adapter_protocol_error", message: "wrong id" },
          id: "wrong",
          jsonrpc: "2.0"
        }) + "\\n");
      }
    `);

    const request = client.initialize("packet", "0.1.0");
    expect(request).rejects.toThrow("adapter_protocol_error: wrong id");
    await Promise.allSettled([request]);
  });

  test("rejects malformed JSON-RPC ids instead of timing out", async () => {
    const client = createClient(`
      for await (const _line of console) {
        process.stdout.write(JSON.stringify({
          id: { nested: 1 },
          jsonrpc: "2.0",
          result: null
        }) + "\\n");
      }
    `);

    const request = client.initialize("packet", "0.1.0");
    expect(request).rejects.toThrow(
      "adapter stdout contained malformed JSON-RPC"
    );
    await Promise.allSettled([request]);
  });
});

describe("JsonRpcAdapterClient request lifecycle", () => {
  test("correlates reversed responses and ignores unsolicited numeric IDs", async () => {
    const client = createClient(`
      let first;
      for await (const line of console) {
        const request = JSON.parse(line);
        if (request.method === "inspectState") {
          if (!first) { first = request; continue; }
          for (const entry of [{ id: 99999, params: { query: "noise" } }, request, first]) {
            process.stdout.write(JSON.stringify({ id: entry.id, jsonrpc: "2.0", result: entry.params.query }) + "\\n");
          }
        } else {
          process.stdout.write(JSON.stringify({ id: request.id, jsonrpc: "2.0", result: null }) + "\\n");
        }
      }
    `);

    expect(
      await Promise.all([
        client.inspectState("first"),
        client.inspectState("second"),
      ])
    ).toEqual(["first", "second"]);
  });

  test("retains nested adapter errors and handles later requests", async () => {
    const client = createClient(`
      for await (const line of console) {
        const request = JSON.parse(line);
        const response = request.params.query === "error"
          ? { error: { code: "outer", message: "first", cause: { code: "inner", message: "second" } } }
          : { result: request.params.query ?? null };
        process.stdout.write(JSON.stringify({ id: request.id, jsonrpc: "2.0", ...response }) + "\\n");
      }
    `);

    const [outcome] = await Promise.allSettled([client.inspectState("error")]);
    if (outcome?.status !== "rejected") {
      throw new Error("expected the request to reject");
    }
    const error: unknown = outcome.reason;
    expect(error).toBeInstanceOf(JsonRpcAdapterError);
    if (!(error instanceof JsonRpcAdapterError)) {
      throw new Error("expected an adapter error");
    }
    expect(error.message).toBe("outer: first");
    expect(error.envelope.cause).toEqual({ code: "inner", message: "second" });
    expect(await client.inspectState("next")).toBe("next");
  });

  test("removes timed-out requests and permits later requests and shutdown", async () => {
    const client = createClient(`
      for await (const line of console) {
        const request = JSON.parse(line);
        if (request.params.query === "timeout") { continue; }
        process.stdout.write(JSON.stringify({ id: request.id, jsonrpc: "2.0", result: request.params.query ?? null }) + "\\n");
      }
    `);

    const [outcome] = await Promise.allSettled([
      client.inspectState("timeout", undefined, 25),
    ]);
    if (outcome?.status !== "rejected") {
      throw new Error("expected the request to time out");
    }
    const error: unknown = outcome.reason;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) {
      throw new Error("expected a timeout error");
    }
    expect(error.message).toBe("adapter request timed out: inspectState");
    expect(await client.inspectState("next")).toBe("next");
    await client.shutdown();
  });

  test("rejects all pending requests in insertion order when the process exits", async () => {
    const client = createClient(`
      let requests = 0;
      for await (const _line of console) {
        requests += 1;
        if (requests === 2) { process.exit(7); }
      }
    `);
    const order: string[] = [];
    const capture = async (label: string): Promise<unknown> => {
      try {
        return await client.inspectState(label);
      } catch (error: unknown) {
        order.push(label);
        return error;
      }
    };
    const errors = await Promise.all([capture("first"), capture("second")]);

    expect(order).toEqual(["first", "second"]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) {
        throw new Error("expected a process exit error");
      }
      expect(error.message).toBe(
        "adapter process exited before completing all requests: code=7 signal=null"
      );
    }
    await client.shutdown();
  });
});

describe("stdio host callback parity", () => {
  test("passes storage and scope through create and open requests", async () => {
    const calls: unknown[] = [];
    const adapter: StdioConformanceAdapter = {
      dispatch: () => ({ kind: "result", value: null }),
      initialize: (packetId, planVersion) => ({
        adapterId: "storage-test",
        capabilities: [],
        packetId,
        planVersion,
      }),
      createInstance: async (input, options) => {
        calls.push({ input, options });
        return await Promise.resolve("created");
      },
      openInstance: async (options) => {
        calls.push(options);
        return await Promise.resolve("opened");
      },
    };
    expect(
      await handleStdioAdapterLine(
        adapter,
        frame("createInstance", {
          input: { seed: 1 },
          storageRef: "resource",
          scope: "tenant",
          clock: { nowMs: 10 },
        })
      )
    ).toMatchObject({ result: "created" });
    expect(
      await handleStdioAdapterLine(
        adapter,
        frame("openInstance", {
          storageRef: "resource",
          scope: "tenant",
        })
      )
    ).toMatchObject({ result: "opened" });
    expect(calls).toEqual([
      {
        input: { seed: 1 },
        options: {
          storageRef: "resource",
          scope: "tenant",
          clock: { nowMs: 10 },
        },
      },
      { storageRef: "resource", scope: "tenant" },
    ]);
    expect(
      await handleStdioAdapterLine(
        adapter,
        frame("createInstance", { input: {}, clock: [] })
      )
    ).toMatchObject({ error: { message: "clock must be an object" } });
  });
  test.each([false, true])(
    "preserves responses and controls with async=%s",
    async (asynchronous) => {
      const controls = {
        cancel: { reason: "stop" },
        cancelAfterEvent: "turn.end",
        deadlineMs: 25,
      };
      const observed: unknown[] = [];
      const synchronousAdapter = {
        dispatch(
          operation: string,
          input: unknown,
          receivedControls: AdapterControls,
          instance?: unknown
        ): OperationOutcome {
          observed.push({ input, instance, operation, receivedControls });
          if (operation === "throw") {
            throw new Error("native failure");
          }
          return operation === "error"
            ? {
                error: {
                  cause: { code: "inner", message: "cause" },
                  code: "native",
                  message: "failure",
                },
                kind: "error" as const,
              }
            : {
                kind: "result" as const,
                value: { controls: receivedControls, input, instance },
              };
        },
        initialize(packetId: string, planVersion: string): AdapterCapabilities {
          return {
            adapterId: "parity",
            capabilities: ["parity"],
            packetId,
            planVersion,
          };
        },
      };
      const adapter: StdioConformanceAdapter = asynchronous
        ? {
            async dispatch(operation, input, receivedControls, instance) {
              await setImmediate();
              return synchronousAdapter.dispatch(
                operation,
                input,
                receivedControls,
                instance
              );
            },
            async initialize(packetId, planVersion) {
              await setImmediate();
              return synchronousAdapter.initialize(packetId, planVersion);
            },
          }
        : synchronousAdapter;
      expect(
        JSON.stringify(
          await handleStdioAdapterLine(
            adapter,
            frame("initialize", { packetId: "packet", planVersion: "0.1.0" })
          )
        )
      ).toBe(
        JSON.stringify({
          id: 7,
          jsonrpc: "2.0",
          result: {
            adapterId: "parity",
            capabilities: ["parity"],
            packetId: "packet",
            planVersion: "0.1.0",
          },
        })
      );
      const params = {
        controls,
        input: { text: "héllo" },
        instance: "instance",
        operation: "result",
      };
      expect(
        await handleStdioAdapterLine(adapter, frame("dispatch", params))
      ).toEqual({
        id: 7,
        jsonrpc: "2.0",
        result: {
          kind: "result",
          value: { controls, input: params.input, instance: "instance" },
        },
      });
      expect(observed).toEqual([
        {
          input: params.input,
          instance: "instance",
          operation: "result",
          receivedControls: controls,
        },
      ]);
      expect(
        await handleStdioAdapterLine(
          adapter,
          frame("dispatch", { ...params, operation: "error" })
        )
      ).toEqual({
        id: 7,
        jsonrpc: "2.0",
        result: {
          error: {
            cause: { code: "inner", message: "cause" },
            code: "native",
            message: "failure",
          },
          kind: "error",
        },
      });
      expect(
        JSON.stringify(
          await handleStdioAdapterLine(
            adapter,
            frame("dispatch", { ...params, operation: "throw" })
          )
        )
      ).toBe(
        JSON.stringify({
          error: { code: "adapter_host_error", message: "native failure" },
          id: 7,
          jsonrpc: "2.0",
        })
      );
      const initializeFailure: StdioConformanceAdapter = {
        ...adapter,
        initialize() {
          throw new Error("initialize failure");
        },
      };
      expect(
        await handleStdioAdapterLine(
          initializeFailure,
          frame("initialize", { packetId: "packet", planVersion: "0.1.0" })
        )
      ).toEqual({
        error: { code: "adapter_host_error", message: "initialize failure" },
        id: 7,
        jsonrpc: "2.0",
      });
      const rejectedAdapter: StdioConformanceAdapter = {
        ...adapter,
        async dispatch() {
          await setImmediate();
          throw new Error("native failure");
        },
        async initialize() {
          await setImmediate();
          throw new Error("initialize failure");
        },
      };
      expect(
        await handleStdioAdapterLine(rejectedAdapter, frame("dispatch", params))
      ).toEqual({
        error: { code: "adapter_host_error", message: "native failure" },
        id: 7,
        jsonrpc: "2.0",
      });
      expect(
        await handleStdioAdapterLine(
          rejectedAdapter,
          frame("initialize", { packetId: "packet", planVersion: "0.1.0" })
        )
      ).toEqual({
        error: { code: "adapter_host_error", message: "initialize failure" },
        id: 7,
        jsonrpc: "2.0",
      });
    }
  );

  test("serializes async host dispatches and preserves cancellation/deadline controls", async () => {
    const host = new URL(
      "../../adapter-protocol/stdio-host.ts",
      import.meta.url
    ).href;
    const client = createClient(`
      import { serveStdioAdapter } from ${JSON.stringify(host)};
      import { setImmediate } from "node:timers/promises";
      const order = [];
      await serveStdioAdapter({
        initialize: (packetId, planVersion) => ({ adapterId: "parity", capabilities: [], packetId, planVersion }),
        async dispatch(operation, input, controls) {
          order.push(operation + ".start");
          await setImmediate();
          order.push(operation + ".end");
          return { kind: "result", value: { controls, input, order: [...order] } };
        }
      });
    `);
    const controls = {
      cancel: { reason: "stop" },
      cancelAfterEvent: "turn.end",
      deadlineMs: 50,
    };
    const results = await Promise.all([
      client.dispatch("first", "héllo", controls),
      client.dispatch("second", "world", {}),
    ]);
    expect(results).toEqual([
      {
        kind: "result",
        value: {
          controls,
          input: "héllo",
          order: ["first.start", "first.end"],
        },
      },
      {
        kind: "result",
        value: {
          controls: {},
          input: "world",
          order: ["first.start", "first.end", "second.start", "second.end"],
        },
      },
    ]);
  });

  test("times out a large request to a non-reading adapter and shuts down", async () => {
    const client = createClient("setInterval(() => {}, 1000)");
    const [outcome] = await Promise.allSettled([
      client.inspectState("x".repeat(8 * 1024 * 1024), undefined, 25),
    ]);
    expect(outcome?.status).toBe("rejected");
    if (outcome?.status !== "rejected") {
      throw new Error("expected a timeout");
    }
    const error: unknown = outcome.reason;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) {
      throw new Error("expected a timeout Error");
    }
    expect(error.message).toBe("adapter request timed out: inspectState");
    await client.shutdown();
  });
});

describe("JsonRpcAdapterClient transcript", () => {
  const NOISE_FRAMES = 300;
  const NOISE_CHARS = 5000;

  test("keeps every frame of a check untruncated", async () => {
    const client = createClient(`
      for await (const line of console) {
        const request = JSON.parse(line);
        for (let index = 0; index < ${NOISE_FRAMES}; index += 1) {
          process.stdout.write(JSON.stringify({
            id: 900000 + index,
            jsonrpc: "2.0",
            result: "n".repeat(${NOISE_CHARS})
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({ id: request.id, jsonrpc: "2.0", result: null }) + "\\n");
      }
    `);
    const mark = client.markTranscript();
    await client.inspectState("query");

    const frames = client.framesSince(mark);
    expect(frames).toHaveLength(NOISE_FRAMES + 2);
    expect(frames[0]?.direction).toBe("send");
    const noise = frames.slice(1, -1);
    const texts = noise.map((entry) => entry.frame);
    expect(texts.every((text) => !text.includes("more chars]"))).toBe(true);
    expect(texts.every((text) => text.includes("n".repeat(NOISE_CHARS)))).toBe(
      true
    );
  });

  test("bounds only the preview of a transcript", () => {
    const frames = Array.from({ length: NOISE_FRAMES }, (_entry, index) => ({
      atMs: index,
      direction: "receive" as const,
      frame: "n".repeat(NOISE_CHARS),
    }));
    const preview = previewFrames(frames);

    expect(preview.length).toBeLessThan(frames.length);
    expect(preview[0]).toEqual({ omittedFrames: NOISE_FRAMES - 256 });
    expect(preview.at(-1)).toMatchObject({ atMs: NOISE_FRAMES - 1 });
    expect(JSON.stringify(preview)).not.toContain("n".repeat(NOISE_CHARS));
    expect(frames[0]?.frame).toHaveLength(NOISE_CHARS);
  });
});

test.each(["rpc", "encoding"])(
  "malformed %s response rejects only its correlated request",
  async (kind) => {
    const client = createClient(`
    let first;
    for await (const line of console) {
      const request = JSON.parse(line);
      if (request.method !== "inspectState") { process.stdout.write(JSON.stringify({id:request.id,jsonrpc:"2.0",result:null})+"\\n"); continue; }
      if (!first) { first = request; continue; }
      process.stdout.write(${JSON.stringify(kind)} === "rpc"
        ? JSON.stringify({ id: first.id, jsonrpc: "wrong", result: null }) + "\\n"
        : '{"id":' + first.id + ',"jsonrpc":"2.0","result":-0}\\n');
      process.stdout.write(JSON.stringify({ id:request.id,jsonrpc:"2.0",result:"second" })+"\\n");
    }
  `);
    client.setLosslessObservations(kind === "encoding");
    const outcomes = await Promise.allSettled([
      client.inspectState("first"),
      client.inspectState("second"),
    ]);
    expect(outcomes[0]?.status).toBe("rejected");
    expect(outcomes[1]).toEqual({ status: "fulfilled", value: "second" });
  }
);

test("uncorrelatable malformed frames fail the session and future requests explicitly", async () => {
  const client = createClient(
    'for await (const _line of console) { process.stdout.write("bad frame\\n"); }'
  );
  await expect(client.inspectState("first")).rejects.toThrow("malformed JSON");
  await expect(client.inspectState("next")).rejects.toThrow("malformed JSON");
});

test("lossless validation uses the correlated request's mode", async () => {
  const client = createClient(`
    let first;
    for await (const line of console) {
      const request=JSON.parse(line);
      if (request.method !== "inspectState") { process.stdout.write(JSON.stringify({id:request.id,jsonrpc:"2.0",result:null})+"\\n");continue; }
      if (!first) {first=request;continue;}
      process.stdout.write('{"id":'+first.id+',"jsonrpc":"2.0","result":-0}\\n');
      process.stdout.write(JSON.stringify({id:request.id,jsonrpc:"2.0",result:1})+"\\n");
    }
  `);
  const legacy = client.inspectState("legacy");
  client.setLosslessObservations(true);
  const catalogued = client.inspectState("catalogued");
  expect(await Promise.all([legacy, catalogued])).toEqual([-0, 1]);
});

test.each([
  { operationHandle: "" },
  { operationHandle: "h", result: true },
  "h",
])("start receipts must match StartOperationResult: %p", async (receipt) => {
  const client = createClient(
    `for await (const line of console) {const request=JSON.parse(line); process.stdout.write(JSON.stringify({id:request.id,jsonrpc:"2.0",result:request.method==="startOperation"?${JSON.stringify(receipt)}:null})+"\\n");}`
  );
  await expect(client.startOperation("probe", {}, "instance")).rejects.toThrow(
    "invalid operation handle"
  );
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type FaultNotificationSink = (
  method: "faultReached",
  params: { token: string; processEpoch: number; phase: string }
) => Promise<void>;

const KERNEL_MEMORY_CAPABILITIES = [
  "kernel.fault-injection",
  "kernel.syscall",
  "kernel.codec",
  "kernel.protocol",
  "kernel.edge-validation",
  "kernel.logical",
  "kernel.run-liveness",
  "kernel.restart-recovery",
  "kernel.scope-isolation",
  "kernel.reclamation",
  "kernel-protocol.thread.enumeration",
] as const;

/**
 * Compose the real TypeScript kernel syscall bindings behind the serialized
 * host surface. `host.ts` intentionally does not export its adapter object —
 * it is a stdio executable — so this test-only composition repeats the small
 * binding wiring while all method invocation still goes through parsed frame
 * text in the in-process transport.
 */
const createSerializedKernelMemoryAdapter = (): StdioConformanceAdapter => {
  const config: KernelAdapterConfig = {
    adapterId: "typescript-kernel-memory",
    backend: "memory",
    capabilities: KERNEL_MEMORY_CAPABILITIES,
  };
  let notificationSink: FaultNotificationSink | undefined;
  const bindings = createSyscallBindings(config, async (receipt) => {
    if (notificationSink === undefined) {
      throw new Error("fault notification transport is unavailable");
    }
    await notificationSink("faultReached", { ...receipt, processEpoch: 1 });
  });

  return {
    armFault: async (params) =>
      await bindings.protocolControl("armFault", params),
    awaitOperation: bindings.awaitOperation,
    cancelOperation: bindings.cancelOperation,
    createInstance: bindings.createInstance,
    destroyInstance: bindings.destroyInstance,
    dispatch: async (operation, input, _controls, instance) => {
      if (bindings.has(operation)) {
        return await bindings.dispatch(operation, input, instance);
      }
      return {
        error: {
          code: "adapter_operation_not_implemented",
          message: `${config.adapterId} does not implement ${operation}`,
        },
        kind: "error",
      };
    },
    initialize: (packetId, planVersion) => ({
      adapterId: config.adapterId,
      capabilities: config.capabilities,
      packetId,
      planVersion,
      profiles: ["kernel.memory"],
      protocolVersion: "0.2.0",
      storageKinds: ["none"],
    }),
    isLosslessRequest: (method, params) =>
      method === "awaitOperation" ||
      (isRecord(params) &&
        typeof params.operation === "string" &&
        bindings.has(params.operation)),
    openInstance: bindings.openInstance,
    setClock: async (params) =>
      await bindings.protocolControl("setClock", params),
    setNotificationSink: (sink) => {
      notificationSink = sink;
    },
    shutdown: bindings.shutdown,
    startOperation: bindings.startOperation,
  };
};

interface CodecFrameComparison {
  checkId: string;
  operation: string;
  requestFrame: string;
  responseFrame: string;
  stepId: string;
}

interface CodecCorpusRun {
  frames: CodecFrameComparison[];
  instance: string;
  outcomeKinds: Record<string, number>;
}

interface CorpusClient {
  createInstance(input: unknown): Promise<unknown>;
  destroyInstance(instance: unknown): Promise<void>;
  dispatch(
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<OperationOutcome>;
  framesSince(mark: {
    frameSequence: number;
    startedAt: number;
  }): AdapterFrame[];
  initialize(packetId: string, planVersion: string): Promise<unknown>;
  markTranscript(): { frameSequence: number; startedAt: number };
  setLosslessObservations(enabled: boolean): void;
}

const kernelPlanBase = new URL(
  "../../../../spec/conformance/kernel/plans/",
  import.meta.url
);
const readJson = (url: URL): unknown =>
  JSON.parse(readFileSync(url, "utf-8")) as unknown;
const codecPlan = readJson(
  new URL("kernel-codec.json", kernelPlanBase)
) as ConformancePlan;
const codecFixtures = new Map<string, unknown>();
const codecFixture = (name: string): unknown => {
  const cached = codecFixtures.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const relative = codecPlan.fixtures?.[name];
  if (relative === undefined) {
    throw new Error(`kernel-codec fixture ${name} is not declared`);
  }
  const fixture = readJson(new URL(relative, kernelPlanBase));
  codecFixtures.set(name, fixture);
  return fixture;
};

const operationResultSurface = (outcome: OperationOutcome): unknown =>
  outcome.kind === "result" && isRecord(outcome.value)
    ? outcome.value.result
    : undefined;

const runCodecCorpus = async (
  client: CorpusClient
): Promise<CodecCorpusRun> => {
  await client.initialize(codecPlan.packetId, codecPlan.planVersion);
  const instance = await client.createInstance(undefined);
  if (typeof instance !== "string" || instance.length === 0) {
    throw new Error("kernel memory adapter did not return an instance handle");
  }
  const frames: CodecFrameComparison[] = [];
  const outcomeKinds: Record<string, number> = {};

  for (const check of codecPlan.checks) {
    if (check.steps === undefined) {
      throw new Error(`kernel-codec check ${check.checkId} has no steps`);
    }
    const captureStore = createCaptureStore();
    const fixture =
      check.fixture === undefined ? undefined : codecFixture(check.fixture);
    for (const step of check.steps) {
      if (step.arguments === undefined || step.action !== undefined) {
        throw new Error(
          `kernel-codec step ${check.checkId}/${step.stepId} is not a direct dispatch`
        );
      }
      const input = resolveStepArguments(step.arguments, {
        capture: captureStore.values,
        fixture,
        input: check.input,
      });
      client.setLosslessObservations(true);
      const mark = client.markTranscript();
      const outcome = await client.dispatch(
        step.operation,
        input,
        {},
        instance,
        5000
      );
      const transcript = client.framesSince(mark);
      const sent = transcript.filter((frame) => frame.direction === "send");
      const received = transcript.filter(
        (frame) => frame.direction === "receive"
      );
      if (
        transcript.length !== 2 ||
        sent.length !== 1 ||
        received.length !== 1 ||
        sent[0] === undefined ||
        received[0] === undefined
      ) {
        throw new Error(
          `kernel-codec step ${check.checkId}/${step.stepId} did not produce exactly one request and one response frame`
        );
      }
      frames.push({
        checkId: check.checkId,
        operation: step.operation,
        requestFrame: sent[0].frame,
        responseFrame: received[0].frame,
        stepId: step.stepId,
      });
      outcomeKinds[outcome.kind] = (outcomeKinds[outcome.kind] ?? 0) + 1;
      recordStepCaptures(
        step.capture,
        { result: operationResultSurface(outcome) },
        captureStore
      );
    }
  }

  await client.destroyInstance(instance);
  return { frames, instance, outcomeKinds };
};

const runStdioCodecCorpus = async (): Promise<CodecCorpusRun> => {
  const client = new JsonRpcAdapterClient({
    command: ["bun", "typescript/kernel/conformance-adapter/src/host.ts"],
    cwd: process.cwd(),
    timeoutMs: 5000,
  });
  clients.push(client);
  try {
    return await runCodecCorpus(client);
  } finally {
    await client.shutdown();
  }
};

const runInProcessCodecCorpus = async (): Promise<CodecCorpusRun> => {
  const composed = createSerializedInProcessAdapterSession({
    adapter: createSerializedKernelMemoryAdapter(),
    timeoutMs: 5000,
    validateDefinition: validateAdapterDefinition,
  });
  try {
    return await runCodecCorpus(composed.session);
  } finally {
    await composed.session.request("shutdown", {}, 5000).catch(() => undefined);
    await composed.transport.close();
  }
};

// This is deliberately the spike's narrow deterministic kernel-codec corpus:
// 69 checks and 195 mostly stateless dispatch operations. It proves exact
// serialized request/response UTF-8 byte equality for that corpus only. It does not
// prove concurrency, subscriptions, notifications, barriers, crashes, durable
// storage, cancellation, or operation-handle interleaving parity.
test("serialized in-process transport byte-matches stdio for deterministic kernel-codec operation frames only", async () => {
  const stdio = await runStdioCodecCorpus();
  const inProcess = await runInProcessCodecCorpus();

  expect(codecPlan.checks).toHaveLength(69);
  expect(stdio.frames).toHaveLength(195);
  expect(inProcess.frames).toHaveLength(195);
  expect(stdio.outcomeKinds).toEqual({ error: 13, result: 182 });
  expect(inProcess.outcomeKinds).toEqual({ error: 13, result: 182 });
  expect(
    inProcess.frames.map(({ checkId, operation, stepId }) => ({
      checkId,
      operation,
      stepId,
    }))
  ).toEqual(
    stdio.frames.map(({ checkId, operation, stepId }) => ({
      checkId,
      operation,
      stepId,
    }))
  );

  const utf8 = new TextEncoder();
  const frameBytes = (frame: string): Uint8Array => utf8.encode(frame);
  const responseMismatches = stdio.frames.flatMap((frame, index) => {
    const other = inProcess.frames[index];
    return other !== undefined &&
      bytesEqual(
        frameBytes(frame.responseFrame),
        frameBytes(other.responseFrame)
      )
      ? []
      : [{ checkId: frame.checkId, index, stepId: frame.stepId }];
  });
  expect(responseMismatches).toEqual([]);

  const mask = (frame: string, instance: string): string =>
    frame.replaceAll(instance, "<instance>");
  const requestMismatches = stdio.frames.flatMap((frame, index) => {
    const other = inProcess.frames[index];
    return other !== undefined &&
      bytesEqual(
        frameBytes(mask(frame.requestFrame, stdio.instance)),
        frameBytes(mask(other.requestFrame, inProcess.instance))
      )
      ? []
      : [{ checkId: frame.checkId, index, stepId: frame.stepId }];
  });
  expect(requestMismatches).toEqual([]);
}, 60_000);
