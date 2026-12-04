import { expect, test } from "bun:test";

import {
  createKernelConformanceBinding,
  KernelBindingProtocolError,
} from "@tuvren/backend-testkit";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createMemoryKernelSubstrate } from "../../../../typescript/kernel/conformance-adapter/src/host-substrates.ts";
import { validateAdapterDefinition } from "../../adapter-protocol/protocol-contract.ts";
import { handleAdapterHostFrameLine } from "../core/adapter-host-frame.ts";
import type { StdioConformanceAdapter } from "../core/adapter-host-frame.ts";
import { selectChecks } from "../core/check-selection.ts";
import type { ScheduledCheck } from "../core/check-selection.ts";
import {
  createSerializedInProcessAdapterSession,
  SerializedInProcessAdapterTransport,
} from "../core/in-process-adapter-transport.ts";
import { readAdapterManifest, readPlans } from "../run-plans.ts";
import { runScheduledChecks } from "../run.ts";

const SENTINELS = [
  "SENTINEL_CHECK_INPUT",
  "SENTINEL_FIXTURE_DATA",
  "SENTINEL_SCENARIO_DATA",
  "SENTINEL_EXPECTED_VALUE",
];

const withSentinels = (scheduled: ScheduledCheck): ScheduledCheck => {
  const { check } = scheduled.compiledCheck;
  const fixtures = new Map(scheduled.plan.fixtures);
  fixtures.set("sentinel-fixture", { marker: SENTINELS[1] });
  const scenarios = new Map(scheduled.plan.scenarios);
  scenarios.set("sentinel-scenario", { marker: SENTINELS[2] });
  return {
    ...scheduled,
    compiledCheck: {
      ...scheduled.compiledCheck,
      check: {
        ...check,
        assertions: check.assertions.map((assertion) => ({
          ...assertion,
          equals: SENTINELS[3],
        })),
        fixture: "sentinel-fixture",
        input: { marker: SENTINELS[0] },
        scenario: "sentinel-scenario",
      },
    },
    plan: { ...scheduled.plan, fixtures, scenarios },
  };
};

const isProjected = (scheduled: ScheduledCheck): boolean =>
  scheduled.compiledCheck.check.steps?.some(
    (step) => step.arguments !== undefined
  ) === true;

const isNamedInstanceTrace = (scheduled: ScheduledCheck): boolean =>
  scheduled.compiledCheck.check.steps?.some(
    (step) => step.instance !== undefined
  ) === true;

test("catalogued kernel checks hand the binding only SPI-level creation input", async () => {
  const manifest = await readAdapterManifest(
    "typescript/kernel/conformance-adapter/adapter.json"
  );
  const plans = await readPlans(manifest, { packets: [], plans: [] });
  const { applicable } = selectChecks(plans, manifest, {
    capabilities: [],
    checks: [],
  });
  const projected = applicable.find(
    (scheduled) =>
      isProjected(scheduled) &&
      !isNamedInstanceTrace(scheduled) &&
      scheduled.compiledCheck.check.steps?.every(
        (step) => step.action !== "spawn"
      ) === true
  );
  const named = applicable.find(
    (scheduled) =>
      isNamedInstanceTrace(scheduled) &&
      scheduled.compiledCheck.check.steps?.every(
        (step) => step.action !== "spawn"
      ) === true
  );
  if (projected === undefined || named === undefined) {
    throw new Error("expected projected and named-instance kernel checks");
  }
  const binding = createKernelConformanceBinding({
    adapterId: manifest.adapterId,
    createKernel: createRuntimeKernel,
    processEpoch: () => 1,
    substrate: createMemoryKernelSubstrate(),
  });
  const creations: unknown[] = [];
  const seen: string[] = [];
  const adapter: StdioConformanceAdapter = {
    ...binding,
    createInstance: async (input, options) => {
      creations.push(input);
      seen.push(JSON.stringify([input, options]));
      return await binding.createInstance(input, options);
    },
    dispatch: async (operation, input, controls, instance) => {
      seen.push(JSON.stringify([operation, input]));
      return await binding.dispatch(operation, input, controls, instance);
    },
    startOperation: async (operation, input, instance) => {
      seen.push(JSON.stringify([operation, input]));
      return await binding.startOperation(operation, input, instance);
    },
  };
  await runScheduledChecks(
    manifest,
    [withSentinels(projected), withSentinels(named)],
    1,
    (checkId) => `frame-boundary:${checkId}`,
    false,
    undefined,
    () =>
      createSerializedInProcessAdapterSession({
        adapter,
        timeoutMs: 30_000,
        validateDefinition: validateAdapterDefinition,
      }).session
  );

  expect(creations.length).toBeGreaterThan(0);
  expect(
    creations.every((input) => Object.keys(input ?? {}).length === 0)
  ).toBe(true);
  const crossed = seen.join("\n");
  for (const sentinel of SENTINELS) {
    expect(crossed).not.toContain(sentinel);
  }
}, 60_000);

const createFailingAdapter = (error: unknown): StdioConformanceAdapter => ({
  createInstance: async () => {
    await Promise.resolve();
    throw error;
  },
  dispatch: async () => await Promise.resolve({ kind: "result", value: null }),
  initialize: (packetId, planVersion) => ({
    adapterId: "failing-adapter",
    capabilities: [],
    packetId,
    planVersion,
  }),
});

const createInstanceFrame = JSON.stringify({
  id: 7,
  jsonrpc: "2.0",
  method: "createInstance",
  params: { input: {} },
});

const errorCodeOf = async (error: unknown): Promise<unknown> => {
  const response = await handleAdapterHostFrameLine(
    createFailingAdapter(error),
    createInstanceFrame
  );
  expect(response).toMatchObject({ id: 7, jsonrpc: "2.0" });
  return (response as { error: { code: string } }).error.code;
};

test("host frames translate only branded binding protocol errors", async () => {
  expect(
    await errorCodeOf(
      new KernelBindingProtocolError("adapter_instance_busy", "busy")
    )
  ).toBe("adapter_instance_busy");

  const plain = Object.assign(new Error("plain"), {
    code: "adapter_instance_busy",
  });
  expect(await errorCodeOf(plain)).toBe("adapter_host_error");
});

test("a throwing error getter still yields a correlated adapter_host_error frame", async () => {
  const hostile = new Error("hostile");
  Object.defineProperty(hostile, "code", {
    get: () => {
      throw new Error("getter must not run");
    },
  });
  expect(await errorCodeOf(hostile)).toBe("adapter_host_error");

  const silent = new Error("silent");
  Object.defineProperty(silent, "message", {
    get: () => {
      throw new Error("message getter must not run");
    },
  });
  expect(await errorCodeOf(silent)).toBe("adapter_host_error");
});

test("the branded transaction-state code survives both serialized host paths", async () => {
  const stale = new KernelBindingProtocolError(
    "backend_transaction_state",
    "unknown backend transaction handle for this instance"
  );
  expect(await errorCodeOf(stale)).toBe("backend_transaction_state");

  const frames: string[] = [];
  const transport = new SerializedInProcessAdapterTransport(
    createFailingAdapter(stale),
    (frame) => {
      frames.push(frame);
    }
  );
  await transport.writeFrame(`${createInstanceFrame}\n`);
  await transport.close();
  expect(frames).toHaveLength(1);
  expect(JSON.parse(frames[0] ?? "null")).toMatchObject({
    error: { code: "backend_transaction_state" },
    id: 7,
  });
});
