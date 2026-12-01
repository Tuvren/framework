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

/** Data-only pinned adapter-protocol frames and results shared by contract tests and validator inventory generation. */

export type AdapterFrameKind = "notification" | "request" | "response";

interface Frame {
  id?: number | string;
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

const request = (id: number, method: string, params: unknown): Frame => ({
  id,
  jsonrpc: "2.0",
  method,
  params,
});

const notification = (method: string, params: unknown): Frame => ({
  jsonrpc: "2.0",
  method,
  params,
});

// Shapes the 0.1.0 runner sends today (tools/conformance/harness/adapter-client.ts).
export const PINNED_0_1_0_REQUESTS: readonly Frame[] = [
  request(1, "initialize", {
    packetId: "tuvren.kernel.protocol",
    planVersion: "0.1.0",
  }),
  request(2, "createInstance", { input: { checkInput: {} } }),
  request(3, "dispatch", {
    controls: { deadlineMs: 1000 },
    input: { checkInput: {} },
    instance: { id: "instance-1" },
    operation: "kernel.store.put",
  }),
  request(4, "events", {
    controls: {},
    input: {},
    operation: "kernel.store.put",
  }),
  request(5, "inspectState", { instance: null, query: { kind: "head" } }),
  request(6, "destroyInstance", { instance: null }),
  request(7, "shutdown", {}),
];

export const PINNED_0_2_0_REQUESTS: readonly Frame[] = [
  request(10, "createInstance", {
    clock: { backend: 1000 },
    input: {},
    scope: "tenant-a",
    storageRef: "storage-1",
  }),
  request(11, "openInstance", { scope: "tenant-a", storageRef: "storage-1" }),
  request(12, "startOperation", {
    arguments: { branchId: "main" },
    instance: "instance-1",
    operation: "kernel.run.commit",
  }),
  request(13, "awaitOperation", { operationHandle: "op-1" }),
  request(14, "cancelOperation", {
    operationHandle: "op-1",
    reason: "deadline",
  }),
  request(15, "subscribe", {
    channel: "run",
    instance: "instance-1",
    operationHandle: "op-1",
  }),
  request(16, "pull", { credit: 4, subscription: "sub-1" }),
  request(17, "armFault", {
    instance: "instance-1",
    mode: "block",
    occurrence: 1,
    point: "after-head-before-staging",
    selector: { operation: "kernel.run.commit" },
  }),
  request(18, "setClock", {
    domain: "backend",
    instance: "instance-1",
    nowMs: 1_700_000_000_000,
  }),
];

export const PINNED_0_2_0_NOTIFICATIONS: readonly Frame[] = [
  notification("event", {
    event: { type: "turn.start" },
    sequence: 0,
    subscription: "sub-1",
  }),
  notification("eventsEnd", { subscription: "sub-1", terminal: true }),
  notification("faultReached", {
    phase: "after-head-before-staging",
    processEpoch: 2,
    token: "fault-1",
  }),
];

export const PINNED_0_2_0_RESULTS: readonly (readonly [string, unknown])[] = [
  [
    "AdapterCapabilities",
    {
      adapterId: "typescript-kernel",
      capabilities: ["kernel.store"],
      packetId: "tuvren.kernel.protocol",
      planVersion: "0.12.0",
      profiles: ["kernel.memory"],
      protocolVersion: "0.2.0",
      storageKinds: ["none", "sqlite-directory"],
    },
  ],
  ["StartOperationResult", { operationHandle: "op-1" }],
  ["SubscribeResult", { subscription: "sub-1" }],
  ["ArmFaultResult", { token: "fault-1" }],
  [
    "OperationOutcome",
    {
      error: {
        code: "kernel_fault_injected",
        details: { token: "fault-1" },
        message: "fault",
      },
      kind: "error",
    },
  ],
];

export const PINNED_0_2_0_MANIFEST = {
  adapterId: "typescript-kernel-memory",
  authorityPackets: ["spec/kernel/authority-packet.json"],
  boundary: "kernel",
  capabilities: ["kernel.store"],
  command: ["bun", "typescript/kernel/conformance-adapter/src/main.ts"],
  executable: "typescript/kernel/conformance-adapter/dist/adapter",
  implementationId: "typescript-kernel",
  language: "typescript",
  profiles: ["kernel.memory"],
  protocol: {
    name: "tuvren.conformance-adapter",
    transport: "json-rpc-2.0-stdio",
    version: "0.2.0",
  },
  storage: "none",
  suiteId: "tuvren.kernel.protocol",
  suiteVersion: "0.12.0",
} as const;

export const MISMATCHED_PARAMETER_FRAMES: readonly {
  frame: Frame;
  kind: AdapterFrameKind;
  label: string;
}[] = [
  {
    frame: request(20, "cancelOperation", { handle: "op-1", reason: "x" }),
    kind: "request",
    label: "cancelOperation with handle instead of operationHandle",
  },
  {
    frame: request(21, "cancelOperation", { operationHandle: "op-1" }),
    kind: "request",
    label: "cancelOperation without a reason",
  },
  {
    frame: request(22, "awaitOperation", { operation: "op-1" }),
    kind: "request",
    label: "awaitOperation with operation instead of operationHandle",
  },
  {
    frame: request(23, "startOperation", {
      input: {},
      instance: "instance-1",
      operation: "kernel.run.commit",
    }),
    kind: "request",
    label: "startOperation with input instead of arguments",
  },
  {
    frame: request(24, "subscribe", {
      channel: "run",
      instance: "instance-1",
      operation: "op-1",
    }),
    kind: "request",
    label: "subscribe with operation instead of operationHandle",
  },
  {
    frame: request(25, "pull", { count: 1, subscription: "sub-1" }),
    kind: "request",
    label: "pull with count instead of credit",
  },
  {
    frame: request(26, "pull", { credit: 1.5, subscription: "sub-1" }),
    kind: "request",
    label: "pull with a fractional credit",
  },
  {
    frame: request(27, "pull", { credit: 0, subscription: "sub-1" }),
    kind: "request",
    label: "pull with zero credit",
  },
  {
    frame: request(28, "armFault", {
      instance: "instance-1",
      mode: "exit",
      occurrence: 1,
      point: "before-checkpoint-write",
      selector: {},
    }),
    kind: "request",
    label: "armFault with an unknown mode",
  },
  {
    frame: request(29, "armFault", {
      instance: "instance-1",
      mode: "throw",
      point: "before-checkpoint-write",
      selector: {},
    }),
    kind: "request",
    label: "armFault without an occurrence",
  },
  {
    frame: request(30, "setClock", {
      domain: "wall",
      instance: "instance-1",
      nowMs: 1,
    }),
    kind: "request",
    label: "setClock with an unknown domain",
  },
  {
    frame: request(31, "setClock", {
      domain: "worker",
      instance: "instance-1",
      now: 1,
    }),
    kind: "request",
    label: "setClock with now instead of nowMs",
  },
  {
    frame: request(32, "openInstance", { storage: "storage-1" }),
    kind: "request",
    label: "openInstance with storage instead of storageRef",
  },
  {
    frame: request(33, "createInstance", { input: {}, storage: "storage-1" }),
    kind: "request",
    label: "createInstance with storage instead of storageRef",
  },
  {
    frame: request(34, "dispatch", {
      controls: {},
      input: {},
      operationId: "kernel.store.put",
    }),
    kind: "request",
    label: "dispatch with operationId instead of operation",
  },
  {
    frame: request(35, "inspectState", { instance: null, state: {} }),
    kind: "request",
    label: "inspectState with state instead of query",
  },
  {
    frame: request(36, "teleport", {}),
    kind: "request",
    label: "an unknown method",
  },
  {
    frame: notification("event", { event: {}, seq: 0, subscription: "sub-1" }),
    kind: "notification",
    label: "event notification with seq instead of sequence",
  },
  {
    frame: notification("eventsEnd", { subscription: "sub-1" }),
    kind: "notification",
    label: "eventsEnd without terminal",
  },
  {
    frame: notification("faultReached", { phase: "x", token: "fault-1" }),
    kind: "notification",
    label: "faultReached without processEpoch",
  },
  {
    frame: { ...notification("faultReached", {}), id: 1 },
    kind: "notification",
    label: "a notification carrying an id",
  },
];
