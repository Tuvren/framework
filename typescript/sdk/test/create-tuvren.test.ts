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

import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { TuvrenValidationError } from "@tuvren/core";
import type { RuntimeRunnerFactory } from "@tuvren/core/runner";
import type { TuvrenToolDefinition } from "@tuvren/core/tools";
import type { RuntimeBackend } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createTuvren } from "../src/index.js";
import type {
  CreateTuvrenOptions,
  McpToolSource,
  TuvrenInstance,
} from "../src/index.js";

// ADR-0057: `createTuvren` accepts constructed instances only — no string-kind
// backend/runner shorthands and no implicit default runner. These tests exercise
// that instances-only contract on the @tuvren/sdk composition surface.

// ── Test doubles ─────────────────────────────────────────────────────────────

const ignoreTelemetry = () => {
  // Only construction is under test.
};

const makeMockBackend = (): {
  backend: RuntimeBackend & { close: () => Promise<void> };
  closed: { count: number };
} => {
  const inner = createMemoryBackend({ asyncContext: new AsyncLocalStorage() });
  const closed = { count: 0 };
  /* oxlint-disable typescript/promise-function-async -- Test doubles return exact Promise instances so disposal identity and rejection timing stay observable. */
  const backend = Object.assign(inner, {
    close() {
      closed.count += 1;
      return Promise.resolve();
    },
  });
  return { backend, closed };
};

const makeThrowingBackend = (): RuntimeBackend & {
  close: () => Promise<void>;
} => {
  const inner = createMemoryBackend({ asyncContext: new AsyncLocalStorage() });
  return Object.assign(inner, {
    close(): Promise<void> {
      return Promise.reject(new Error("backend close error"));
    },
  });
};

const makeMockMcpSource = (
  name = "test-server"
): McpToolSource & {
  closed: { count: number };
} => {
  const closed = { count: 0 };
  return {
    close() {
      closed.count += 1;
      return Promise.resolve();
    },
    closed,
    refresh() {
      return Promise.resolve({ tools: [] });
    },
    serverName: name,
    tools: [],
  };
};

const makeMinimalRunnerFactory = (
  id = "test-runner"
): RuntimeRunnerFactory => ({
  create() {
    return {
      execute() {
        return Promise.resolve({
          messages: [],
          resolution: { reason: "done", type: "end_turn" },
        });
      },
      id,
      resume() {
        return Promise.reject(new Error("resume not expected"));
      },
    };
  },
  id,
});
/* oxlint-enable typescript/promise-function-async */

const makeMinimalTool = (name = "test-tool"): TuvrenToolDefinition => ({
  description: "A test tool",
  execute(_input: unknown) {
    return { ok: true };
  },
  inputSchema: { properties: {}, type: "object" },
  name,
});

/**
 * The instances-only base options: a fresh memory backend and a minimal runner
 * factory. Spread overrides on top for the field under test.
 */
const baseOptions = (
  overrides?: Partial<CreateTuvrenOptions>
): CreateTuvrenOptions => ({
  backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
  runner: makeMinimalRunnerFactory(),
  ...overrides,
});

// ── Shared helper ─────────────────────────────────────────────────────────────

const createThreadAndVerify = async (
  instance: TuvrenInstance
): Promise<void> => {
  const { threadId } = await instance.runtime.createThread({});
  expect(typeof threadId).toBe("string");
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("createTuvren", () => {
  // ── backend option (instances only) ─────────────────────────────────────────

  describe("backend option", () => {
    test("a constructed backend instance constructs a working runtime", async () => {
      const instance = await createTuvren(baseOptions());
      await createThreadAndVerify(instance);
      await instance[Symbol.asyncDispose]();
    });

    test("createTuvren takes ownership: the backend is closed on dispose", async () => {
      const { backend, closed } = makeMockBackend();
      const instance = await createTuvren(baseOptions({ backend }));
      await createThreadAndVerify(instance);
      await instance[Symbol.asyncDispose]();
      expect(closed.count).toBe(1);
    });
  });

  // ── kernel option ──────────────────────────────────────────────────────────

  describe("kernel option", () => {
    test("rejects duplicate top-level and runtimeOptions telemetry sinks", () => {
      const telemetry = { event: ignoreTelemetry, span: ignoreTelemetry };

      expect(() => {
        const _unexpected = createTuvren(
          baseOptions({ runtimeOptions: { telemetry }, telemetry })
        );
      }).toThrow(TuvrenValidationError);
    });

    test("rejects supplying both top-level and runtimeOptions bounds (KRT-BD006)", () => {
      expect(() => {
        const _unexpected = createTuvren(
          baseOptions({
            bounds: { maxIterations: 8 },
            runtimeOptions: { bounds: { maxIterations: 16 } },
          })
        );
      }).toThrow(TuvrenValidationError);
    });

    test("pre-built kernel is used — threads created via the runtime appear in the kernel", async () => {
      const backend = createMemoryBackend({
        asyncContext: new AsyncLocalStorage(),
      });
      const kernel = createRuntimeKernel({ backend });

      const instance = await createTuvren(
        // The backend field is still required by the type; it is ignored when a
        // kernel is supplied (the kernel already owns its substrate).
        baseOptions({ kernel })
      );

      const { threadId } = await instance.runtime.createThread({});
      const { threads } = await kernel.thread.list({});
      expect(threads.some((t) => t.threadId === threadId)).toBe(true);

      await instance[Symbol.asyncDispose]();
    });

    test("provided kernel is exposed on the TuvrenInstance", async () => {
      const kernel = createRuntimeKernel({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
      });
      const instance = await createTuvren(baseOptions({ kernel }));
      expect(instance.kernel).toBe(kernel);
      await instance[Symbol.asyncDispose]();
    });

    test("backend close() is not called when kernel is provided", async () => {
      const { backend, closed } = makeMockBackend();
      const kernel = createRuntimeKernel({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
      });

      // Pass the mock as the backend AND separately provide a kernel. The factory
      // skips backend construction/ownership → close() is never called.
      const instance = await createTuvren(baseOptions({ backend, kernel }));
      await instance[Symbol.asyncDispose]();
      expect(closed.count).toBe(0);
    });
  });

  test.each([
    "approval",
    "approval middleware",
    "terminal hook",
    "approval status fault",
    "terminal hook status fault",
    "resumed cancellation with endTurn",
    "fresh cancellation then expiry with close fault",
    "resumed cancellation then expiry with close fault",
  ])(
    "reports turn expiry or cancellation and allows same-branch reuse after %s",
    async (scenario) => {
      let clock = 0;
      let runnerCalls = 0;
      let toolCalls = 0;
      let cleanups = 0;
      const terminalHook = scenario.startsWith("terminal hook");
      const statusFault = scenario.endsWith("status fault");
      const cancelled = scenario === "resumed cancellation with endTurn";
      const combined = scenario.endsWith("close fault");
      const fresh = scenario.startsWith("fresh");
      const runner = makeMinimalRunnerFactory();
      await using instance = await createTuvren(
        baseOptions({
          bounds: { maxWallClockMs: 1000 },
          runner: {
            id: runner.id,
            create() {
              const base = runner.create();
              return {
                ...base,
                async execute(context) {
                  runnerCalls += 1;
                  if (terminalHook || runnerCalls > 1) {
                    return await base.execute(context);
                  }
                  return {
                    messages: [
                      {
                        parts: [
                          {
                            callId: "call",
                            input: {},
                            name: "send",
                            type: "tool_call",
                          },
                        ],
                        role: "assistant",
                      },
                    ],
                    resolution: { type: "continue_iteration" },
                    toolExecutionMode: "sequential",
                  };
                },
              };
            },
          },
          runtimeOptions: { now: () => clock },
        })
      );
      const { kernel, runtime } = instance;
      const { beginStep, complete } = kernel.run;
      let statusRun: string | undefined;
      let injected = false;
      const closes: string[] = [];
      kernel.run.beginStep = async (...args) => {
        if (args[1] === "finalize_turn_status") {
          [statusRun] = args;
        }
        return await beginStep(...args);
      };
      kernel.run.complete = async (...args) => {
        if (combined && clock > 1000 && args[1] === "failed") {
          closes.push(args[0]);
          if (closes.length === 1) {
            throw new Error("failed close rejected once");
          }
        }
        if (
          statusFault &&
          !injected &&
          args[0] === statusRun &&
          args[1] === "completed"
        ) {
          injected = true;
          throw new Error("status close failed once");
        }
        return await complete(...args);
      };
      const { branchId, threadId } = await runtime.createThread({});
      const handle = runtime.executeTurn({
        branchId,
        config: {
          extensions: [
            {
              async aroundTool(_context, next) {
                if (combined) {
                  active.cancel();
                }
                if (combined || scenario === "approval middleware") {
                  clock = 1001;
                }
                return await next();
              },
              afterIteration({ resolution }) {
                return cancelled && resolution.type !== "pause"
                  ? { reason: "done", verdict: "endTurn" }
                  : undefined;
              },
              afterTurn() {
                cleanups += 1;
              },
              beforeTurn() {
                clock = terminalHook ? 1001 : 0;
                return terminalHook
                  ? { reason: "done", verdict: "endTurn" }
                  : undefined;
              },
              name: "startup",
            },
          ],
          name: "agent",
          tools: [
            {
              ...makeMinimalTool("send"),
              approval: !fresh,
              execute() {
                toolCalls += 1;
                if (cancelled) {
                  active.cancel();
                }
                return { sent: true };
              },
            },
          ],
        },
        signal: { parts: [{ text: "start", type: "text" }] },
        threadId,
      });
      let active = handle;
      if (!(terminalHook || fresh)) {
        await Array.fromAsync(handle.events());
        expect(handle.status().phase).toBe("paused");
        clock =
          cancelled || combined || scenario === "approval middleware"
            ? 999
            : 1001;
        active = handle.resolveApproval({
          decisions: [{ callId: "call", type: "approve" }],
        });
      }
      const events = await Array.fromAsync(active.events());
      const { messages } = await runtime.readBranchMessages({ branchId });
      const results = messages.filter(
        (message) => "role" in message && message.role === "tool"
      );
      if (cancelled || combined) {
        await expect(active.awaitResult()).rejects.toMatchObject({
          code: "execution_cancelled",
        });
        await Promise.resolve();
        expect(events.at(-1)).toMatchObject({
          status: "failed",
          type: "turn.end",
        });
        if (combined) {
          expect(closes).toHaveLength(2);
          expect(closes[1]).toBe(closes[0]);
          expect(cleanups).toBe(1);
          expect(toolCalls).toBe(0);
          expect(results).toEqual([]);
          expect(
            events.filter((event) => event.type === "error")
          ).toMatchObject([
            { fatal: true, error: { code: "runtime_execution_cancelled" } },
          ]);
        } else {
          expect(toolCalls).toBe(1);
          expect(results).toMatchObject([
            { parts: [{ callId: "call", output: { sent: true } }] },
          ]);
        }
      } else {
        const error = {
          code: "execution_bound_exceeded",
          details: { bound: "maxWallClockMs", limit: 1000, observed: 1000 },
        };
        expect(await active.awaitResult()).toMatchObject({
          error,
          status: "failed",
        });
        expect(injected).toBe(statusFault);
        expect(events.slice(-2)).toMatchObject([
          { error, fatal: true, type: "error" },
          statusFault
            ? {
                error: { message: "status close failed once" },
                fatal: false,
                type: "error",
              }
            : { status: "failed", type: "turn.end" },
        ]);
        expect(events.some((event) => event.type === "turn.end")).toBe(
          !statusFault
        );
        expect(toolCalls).toBe(0);
        expect(runnerCalls).toBe(terminalHook ? 0 : 1);
        expect(results).toEqual([]);
        expect(cleanups).toBe(terminalHook ? 0 : 1);
      }
      const next = runtime.executeTurn({
        branchId,
        config: { name: "agent" },
        signal: { parts: [{ text: "again", type: "text" }] },
        threadId,
      });
      expect(await next.awaitResult()).toMatchObject({ status: "completed" });
    }
  );

  // ── runner option (instances only) ───────────────────────────────────────────

  describe("runner option", () => {
    test("an explicit RuntimeRunnerFactory is accepted and drives the default agent", async () => {
      const factory = makeMinimalRunnerFactory("custom");
      const instance = await createTuvren(baseOptions({ runner: factory }));
      await createThreadAndVerify(instance);
      expect(instance.runtime).toBeDefined();
      expect(instance.orchestration).toBeDefined();
      await instance[Symbol.asyncDispose]();
    });
  });

  // ── tools option ──────────────────────────────────────────────────────────

  describe("tools option", () => {
    test("McpToolSource.close() is called on disposal", async () => {
      const source = makeMockMcpSource("my-server");
      const instance = await createTuvren(baseOptions({ tools: [source] }));

      expect(source.closed.count).toBe(0);
      await instance[Symbol.asyncDispose]();
      expect(source.closed.count).toBe(1);
    });

    test("multiple McpToolSources all have close() called on disposal", async () => {
      const sources = [makeMockMcpSource("s1"), makeMockMcpSource("s2")];
      const instance = await createTuvren(baseOptions({ tools: sources }));

      await instance[Symbol.asyncDispose]();
      for (const s of sources) {
        expect(s.closed.count).toBe(1);
      }
    });

    test("mixed McpToolSources and TuvrenToolDefinitions are accepted", async () => {
      const source = makeMockMcpSource();
      const tool = makeMinimalTool("echo");
      const instance = await createTuvren(
        baseOptions({ tools: [source, tool] })
      );

      await instance[Symbol.asyncDispose]();
      expect(source.closed.count).toBe(1);
    });

    test("empty tools array is accepted", async () => {
      const instance = await createTuvren(baseOptions({ tools: [] }));
      await createThreadAndVerify(instance);
      await instance[Symbol.asyncDispose]();
    });
  });

  // ── [Symbol.asyncDispose] ─────────────────────────────────────────────────

  describe("[Symbol.asyncDispose]", () => {
    test("backend close() is called once on dispose when a closeable backend is passed", async () => {
      const { backend, closed } = makeMockBackend();
      const instance = await createTuvren(baseOptions({ backend }));
      expect(closed.count).toBe(0);
      await instance[Symbol.asyncDispose]();
      expect(closed.count).toBe(1);
    });

    test("dispose resolves cleanly with a plain memory backend", async () => {
      const instance = await createTuvren(baseOptions());
      await instance[Symbol.asyncDispose]();
    });

    test("disposal error aggregation: errors from MCP source and backend are joined into one Error", async () => {
      const throwingSource: McpToolSource = {
        // oxlint-disable-next-line typescript/promise-function-async -- Preserve the explicit rejected Promise fixture used to test disposal aggregation timing.
        close() {
          return Promise.reject(new Error("mcp close error"));
        },
        // oxlint-disable-next-line typescript/promise-function-async -- Preserve the exact resolved Promise required by the MCP source contract fixture.
        refresh() {
          return Promise.resolve({ tools: [] });
        },
        serverName: "throwing-server",
        tools: [],
      };

      const instance = await createTuvren(
        baseOptions({ backend: makeThrowingBackend(), tools: [throwingSource] })
      );

      let caught: unknown;
      try {
        await instance[Symbol.asyncDispose]();
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      if (!(caught instanceof Error)) {
        throw new TypeError("expected disposal to reject with Error");
      }
      expect(caught.message).toContain("mcp close error");
      expect(caught.message).toContain("backend close error");
    });

    test("await using disposes the instance when the scope exits", async () => {
      const { backend, closed } = makeMockBackend();
      {
        await using _tuvren = await createTuvren(baseOptions({ backend }));
        expect(closed.count).toBe(0);
      }
      expect(closed.count).toBe(1);
    });
  });

  // ── TuvrenInstance shape ──────────────────────────────────────────────────

  describe("TuvrenInstance shape", () => {
    test("exposes runtime, orchestration, kernel, and asyncDispose", async () => {
      const instance = await createTuvren(baseOptions());
      expect(instance.runtime).toBeDefined();
      expect(instance.orchestration).toBeDefined();
      expect(instance.kernel).toBeDefined();
      expect(typeof instance[Symbol.asyncDispose]).toBe("function");
      await instance[Symbol.asyncDispose]();
    });

    test("provider is absent when not supplied", async () => {
      const instance = await createTuvren(baseOptions());
      expect(instance.provider).toBeUndefined();
      await instance[Symbol.asyncDispose]();
    });

    test("provider field is present when supplied", async () => {
      // A minimal stub — createTuvren only stores it in the instance and the
      // default AgentConfig; no actual calls are made here.
      const fakeProvider: NonNullable<CreateTuvrenOptions["provider"]> = {
        generate: () => {
          throw new Error("not called in this test");
        },
        id: "fake-provider",
        stream: () => {
          throw new Error("not called in this test");
        },
      };

      const instance = await createTuvren(
        baseOptions({ provider: fakeProvider })
      );

      expect(instance.provider).toBe(fakeProvider);
      await instance[Symbol.asyncDispose]();
    });
  });
});
