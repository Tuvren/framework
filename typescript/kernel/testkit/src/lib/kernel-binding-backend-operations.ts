import type { RuntimeBackendTx } from "@tuvren/kernel-protocol";

export interface BackendSpiBinding {
  readonly arguments: readonly string[];
  readonly method: string;
  readonly optional?: boolean;
  readonly repository?: keyof RuntimeBackendTx | "transaction";
  readonly repositoryWrite?: boolean;
  readonly target?: "backend" | "backendSpi";
}

export const backendSpiBindings = {
  "kernel.backend.branches.get": {
    arguments: ["branchId"],
    method: "get",
    repository: "branches",
  },
  "kernel.backend.branches.listByThread": {
    arguments: ["threadId"],
    method: "listByThread",
    repository: "branches",
  },
  "kernel.backend.branches.set": {
    arguments: ["record"],
    method: "set",
    repository: "branches",
    repositoryWrite: true,
  },
  "kernel.backend.health": {
    arguments: [],
    method: "health",
    target: "backendSpi",
  },
  "kernel.backend.objects.get": {
    arguments: ["hash"],
    method: "get",
    repository: "objects",
  },
  "kernel.backend.objects.has": {
    arguments: ["hash"],
    method: "has",
    repository: "objects",
  },
  "kernel.backend.objects.put": {
    arguments: ["record"],
    method: "put",
    repository: "objects",
    repositoryWrite: true,
  },
  "kernel.backend.observeAnnotations.listByRun": {
    arguments: ["runId"],
    method: "listByRun",
    repository: "observeAnnotations",
  },
  "kernel.backend.observeAnnotations.set": {
    arguments: ["record"],
    method: "set",
    repository: "observeAnnotations",
    repositoryWrite: true,
  },
  "kernel.backend.orderedPathChunks.get": {
    arguments: ["chunkHash"],
    method: "get",
    repository: "orderedPathChunks",
  },
  "kernel.backend.orderedPathChunks.put": {
    arguments: ["record"],
    method: "put",
    repository: "orderedPathChunks",
    repositoryWrite: true,
  },
  "kernel.backend.getScopeState": {
    arguments: [],
    method: "getScopeState",
    optional: true,
    target: "backend",
  },
  "kernel.backend.beginScopeClosure": {
    arguments: [],
    method: "beginScopeClosure",
    optional: true,
    target: "backend",
  },
  "kernel.backend.retireScope": {
    arguments: [],
    method: "retireScope",
    optional: true,
    target: "backend",
  },
  "kernel.backend.purgeScope": {
    arguments: [],
    method: "purgeScope",
    optional: true,
    target: "backendSpi",
  },
  "kernel.backend.reclaim": {
    arguments: ["options"],
    method: "reclaim",
    target: "backend",
    optional: true,
  },
  "kernel.backend.runs.get": {
    arguments: ["runId"],
    method: "get",
    repository: "runs",
  },
  "kernel.backend.runs.listByBranch": {
    arguments: ["branchId"],
    method: "listByBranch",
    repository: "runs",
  },
  "kernel.backend.runs.listExpired": {
    arguments: ["nowMs"],
    method: "listExpired",
    repository: "runs",
  },
  "kernel.backend.runs.set": {
    arguments: ["record"],
    method: "set",
    repository: "runs",
    repositoryWrite: true,
  },
  "kernel.backend.schemas.get": {
    arguments: ["schemaId"],
    method: "get",
    repository: "schemas",
  },
  "kernel.backend.schemas.put": {
    arguments: ["record"],
    method: "put",
    repository: "schemas",
    repositoryWrite: true,
  },
  "kernel.backend.stagedResults.clearRun": {
    arguments: ["runId"],
    method: "clearRun",
    repository: "stagedResults",
    repositoryWrite: true,
  },
  "kernel.backend.stagedResults.get": {
    arguments: ["runId", "taskId"],
    method: "get",
    repository: "stagedResults",
  },
  "kernel.backend.stagedResults.listByRun": {
    arguments: ["runId"],
    method: "listByRun",
    repository: "stagedResults",
  },
  "kernel.backend.stagedResults.set": {
    arguments: ["record"],
    method: "set",
    repository: "stagedResults",
    repositoryWrite: true,
  },
  "kernel.backend.threads.get": {
    arguments: ["threadId"],
    method: "get",
    repository: "threads",
  },
  "kernel.backend.threads.list": {
    arguments: ["options"],
    method: "list",
    repository: "threads",
    optional: true,
  },
  "kernel.backend.threads.put": {
    arguments: ["record"],
    method: "put",
    repository: "threads",
    repositoryWrite: true,
  },
  "kernel.backend.transaction.abort": {
    arguments: ["transactionHandle"],
    method: "abort",
    target: "backendSpi",
  },
  "kernel.backend.transaction.commit": {
    arguments: ["transactionHandle"],
    method: "commit",
    target: "backendSpi",
  },
  "kernel.backend.transaction.now": {
    arguments: [],
    method: "now",
    repository: "transaction",
    optional: true,
  },
  "kernel.backend.transaction.open": {
    arguments: [],
    method: "open",
    target: "backendSpi",
  },
  "kernel.backend.transaction.probeReentrancy": {
    arguments: ["action"],
    method: "probeReentrancy",
    target: "backendSpi",
  },
  "kernel.backend.turnNodes.get": {
    arguments: ["hash"],
    method: "get",
    repository: "turnNodes",
  },
  "kernel.backend.turnNodes.put": {
    arguments: ["record"],
    method: "put",
    repository: "turnNodes",
    repositoryWrite: true,
  },
  "kernel.backend.turns.get": {
    arguments: ["turnId"],
    method: "get",
    repository: "turns",
  },
  "kernel.backend.turns.listByThread": {
    arguments: ["threadId"],
    method: "listByThread",
    repository: "turns",
  },
  "kernel.backend.turns.set": {
    arguments: ["record"],
    method: "set",
    repository: "turns",
    repositoryWrite: true,
  },
  "kernel.backend.turnTreePaths.get": {
    arguments: ["turnTreeHash", "path"],
    method: "get",
    repository: "turnTreePaths",
  },
  "kernel.backend.turnTreePaths.listByTurnTree": {
    arguments: ["turnTreeHash"],
    method: "listByTurnTree",
    repository: "turnTreePaths",
  },
  "kernel.backend.turnTreePaths.putMany": {
    arguments: ["records"],
    method: "putMany",
    repository: "turnTreePaths",
    repositoryWrite: true,
  },
  "kernel.backend.turnTrees.get": {
    arguments: ["hash"],
    method: "get",
    repository: "turnTrees",
  },
  "kernel.backend.turnTrees.put": {
    arguments: ["record"],
    method: "put",
    repository: "turnTrees",
    repositoryWrite: true,
  },
} as const satisfies Readonly<Record<string, BackendSpiBinding>>;
