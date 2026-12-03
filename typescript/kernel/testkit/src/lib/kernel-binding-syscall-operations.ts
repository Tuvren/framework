import { backendSpiBindings } from "./kernel-binding-backend-operations.js";

export interface SyscallBinding {
  arguments: readonly unknown[];
  checkpoint?: boolean;
  method?: string;
  protocolMethod?: string;
  recordResult?: boolean;
  protocolErrors?: boolean;
  optional?: boolean;
  repository?: string;
  repositoryWrite?: boolean;
  target?: string;
}

export const syscallBindings = {
  ...backendSpiBindings,
  "kernel.backend.capabilities": {
    arguments: [],
    method: "capabilities",
    target: "backend",
  },
  "kernel.barrier.arm": {
    arguments: ["barrierId", "seam", "participants"],
    method: "arm",
    protocolErrors: true,
    target: "barrier",
  },
  "kernel.barrier.release": {
    arguments: ["barrierId", "operationHandles"],
    method: "release",
    protocolErrors: true,
    target: "barrier",
  },
  "kernel.barrier.wait": {
    arguments: ["barrierId", "operationHandle", "timeoutMs"],
    method: "wait",
    protocolErrors: true,
    target: "barrier",
  },
  "kernel.branch.create": {
    arguments: ["branchId", "threadId", "fromTurnNodeHash"],
  },
  "kernel.branch.get": { arguments: ["branchId"] },
  "kernel.branch.list": { arguments: ["threadId"] },
  "kernel.branch.setHead": {
    arguments: ["branchId", "turnNodeHash"],
  },
  "kernel.clock.set": {
    arguments: ["domain", "nowMs", "source"],
    method: "set",
    protocolMethod: "setClock",
    target: "clock",
  },
  "kernel.codec.decode": {
    arguments: ["bytes"],
    method: "decodeDeterministicKernelRecord",
    recordResult: true,
    target: "codec",
  },
  "kernel.codec.encode": {
    arguments: ["record"],
    method: "encodeDeterministicKernelRecord",
    target: "codec",
  },
  "kernel.codec.hashOpaque": {
    arguments: ["bytes"],
    method: "hashOpaqueObjectBytes",
    target: "codec",
  },
  "kernel.codec.hashRecord": {
    arguments: ["record"],
    method: "hashKernelRecord",
    target: "codec",
  },
  "kernel.codec.hashTurnNode": {
    arguments: ["node"],
    method: "hashTurnNodeIdentity",
    target: "codec",
  },
  "kernel.codec.hashTurnTree": {
    arguments: ["schemaId", "manifest", "schema"],
    method: "hashTurnTreeIdentity",
    target: "codec",
  },
  "kernel.fault.arm": {
    arguments: ["point", "selector", "occurrence", "mode"],
    method: "arm",
    protocolMethod: "armFault",
    target: "fault",
  },
  "kernel.maintenance.reclaim": { arguments: ["options"] },
  "kernel.node.get": { arguments: ["hash"] },
  "kernel.node.walkBack": { arguments: [{ name: "fromHash", type: "string" }] },
  "kernel.run.beginStep": { arguments: ["runId", "stepId"] },
  "kernel.run.complete": {
    arguments: ["runId", "status", "eventHash"],
    checkpoint: true,
  },
  "kernel.run.completeStep": {
    arguments: ["runId", "stepId", "eventHash", "observeResults", "treeHash"],
    checkpoint: true,
  },
  "kernel.run.create": {
    arguments: [
      "runId",
      "turnId",
      "branchId",
      "schemaId",
      "startTurnNodeHash",
      "steps",
    ],
  },
  "kernel.run.recover": { arguments: ["runId"] },
  "kernel.runLiveness.createLeasedRun": { arguments: ["input"] },
  "kernel.runLiveness.listExpired": { arguments: ["nowMs"] },
  "kernel.runLiveness.preemptExpired": {
    arguments: ["runId", "preemptingOwnerId", "nowMs", "reason"],
    checkpoint: true,
  },
  "kernel.runLiveness.renewLease": {
    arguments: [
      "runId",
      "executionOwnerId",
      "fencingToken",
      "nextLeaseExpiresAtMs",
    ],
  },
  "kernel.schema.get": { arguments: ["schemaId"] },
  "kernel.schema.register": { arguments: ["schema"] },
  "kernel.staging.current": { arguments: ["runId"] },
  "kernel.staging.stage": {
    arguments: [
      "runId",
      "blob",
      "taskId",
      "objectType",
      "status",
      "interruptPayload",
    ],
  },
  "kernel.store.get": { arguments: ["hash"] },
  "kernel.store.has": { arguments: ["hash"] },
  "kernel.store.put": { arguments: ["blob", "mediaType"] },
  "kernel.thread.create": {
    arguments: ["threadId", "schemaId", "initialBranchId"],
  },
  "kernel.thread.get": { arguments: ["threadId"] },
  "kernel.thread.list": { arguments: ["options"] },
  "kernel.tree.create": {
    arguments: ["schemaId", "changes", "baseTurnTreeHash"],
  },
  "kernel.tree.diff": { arguments: ["treeHashA", "treeHashB"] },
  "kernel.tree.incorporate": {
    arguments: ["baseTurnTreeHash", "stagedResults"],
  },
  "kernel.tree.manifest": { arguments: ["treeHash"], recordResult: true },
  "kernel.tree.resolve": { arguments: ["treeHash", "path"] },
  "kernel.turn.create": {
    arguments: [
      "turnId",
      "threadId",
      "branchId",
      "parentTurnId",
      "startTurnNodeHash",
    ],
  },
  "kernel.turn.get": { arguments: ["turnId"] },
  "kernel.turn.updateHead": { arguments: ["turnId", "headTurnNodeHash"] },
  "kernel.verdicts.compose": { arguments: ["verdicts"] },
} as const satisfies Readonly<Record<string, SyscallBinding>>;
