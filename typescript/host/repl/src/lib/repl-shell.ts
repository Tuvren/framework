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

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { createMcpToolSource } from "@tuvren/mcp-client";
import type {
  ExecutionHandle,
  InputSignal,
  LoopPolicy,
  OrchestrationHandle,
  TuvrenStreamEvent,
} from "@tuvren/sdk";
import { createOrchestrationRuntime } from "@tuvren/sdk/advanced";

import { createProofExtension } from "./proof-extension.js";
import { createReplBuiltinTools, textSignal } from "./repl-builtin-tools.js";
import { assertValidReplConfig } from "./repl-config.js";
import { createReplHost } from "./repl-host.js";
import {
  createScenarioExecutionPlan,
  mergeProjections,
  projectContinuationCapture,
  readProjectionError,
  startProjectionCapture,
  withHead,
} from "./repl-scenarios-support.js";
import type {
  ReplConfig,
  ReplHost,
  ReplScenarioName,
  ReplStreamProjection,
  ReplThreadSummary,
} from "./repl-types.js";

const COMMAND_SPLIT_PATTERN = /\s+/u;
// Walk-up probe segments are repo-root-anchored to the provider testkit's
// 87-M4.2 home (typescript/providers/testkit) — the ancestor walk terminates
// at the repository root regardless of where this package lives, same
// pattern as the kernel/providers fixture walkers since M1.3/M4.1.
const MOCK_MCP_STDIO_SERVER_PATH_SEGMENTS = [
  "typescript",
  "providers",
  "testkit",
  "src",
  "bin",
  "mock-mcp-stdio.ts",
] as const;
const SCENARIO_NAMES = new Set<string>([
  "approval",
  "branching",
  "cancel",
  "extension",
  "metadata",
  "orchestration",
  "reload",
  "steering",
  "streaming",
  "structured",
  "tools",
] satisfies ReplScenarioName[]);
const TURN_SCENARIO_NAMES = new Set<string>([
  "approval",
  "cancel",
  "extension",
  "metadata",
  "steering",
  "streaming",
  "structured",
  "tools",
] satisfies ReplScenarioName[]);

const CONTINUE_ONCE_POLICY: LoopPolicy = {
  evaluate(_response, _manifest, iterationCount) {
    return {
      continue: iterationCount < 2,
      executeTools: true,
      reason: "repl_continue_once",
    };
  },
};

export const REPL_HELP_TEXT = [
  "CLI flags: --headless, --stream-jsonl, --record <path>, --replay <path>",
  "Env: TUVREN_REPL_MODE=headless runs stdin/stdout JSONL mode",
  ".help                         Show available commands",
  ".exit                         Exit the REPL host",
  ".status                       Show current shell state",
  "<text>                        Send a plain chat turn and stream the reply",
  "Freeform turns auto-await; use .turn start/.turn await for steer/cancel",
  "Unknown leading-dot input is treated as chat text; use .help to verify commands",
  "Paused approvals: 1 approve, 2 reject, 3 edit",
  "Built-in tools: calculator, weather (mock), search, email",
  ".backend <memory|sqlite|postgres> [path|database] [schema|auto]",
  ".thread new                   Create a new active thread",
  ".thread show                  Show the active thread",
  ".branch fork                  Fork the active branch from the current head",
  ".messages show                Show durable messages for the active branch",
  ".events show                  Show the last captured canonical events",
  ".mcp smoke                    Exercise the runtime MCP tool-source export",
  ".turn start <scenario|text>   Start a turn on the active branch",
  ".turn await                   Await the active turn and capture projections",
  ".turn approve [approve|edit|reject]",
  ".turn steer <text>            Inject steering into the active turn",
  ".turn cancel                  Cancel the active turn",
  ".orch start                   Start a root orchestration turn",
  ".orch spawn <agent> <text>    Spawn the tracked child orchestration handle",
  ".orch await                   Await the current orchestration root/child",
  ".orch cancel                  Cancel the active orchestration",
  ".orch events                  Show the last orchestration event types",
] as const;
const KNOWN_TOP_LEVEL_REPL_COMMANDS = new Set<string>([
  ".backend",
  ".branch",
  ".events",
  ".exit",
  ".help",
  ".messages",
  ".mcp",
  ".orch",
  ".status",
  ".thread",
  ".turn",
]);

interface ActiveTurnState {
  handle: ExecutionHandle;
  projectionPromise: Promise<ReplStreamProjection>;
  thread: ReplThreadSummary;
}

interface ActiveOrchestrationState {
  childHandle?: OrchestrationHandle;
  childResult?: unknown;
  eventsPromise: Promise<TuvrenStreamEvent[]>;
  handle: OrchestrationHandle;
  rootResult?: unknown;
  thread: ReplThreadSummary;
}

export interface ReplShell {
  activeOrchestration?: ActiveOrchestrationState;
  activeTurn?: ActiveTurnState;
  config: ReplConfig;
  host: ReplHost;
  lastCanonicalEvents?: TuvrenStreamEvent[];
  lastOrchestrationEvents?: TuvrenStreamEvent[];
  lastProjection?: ReplStreamProjection;
  thread?: ReplThreadSummary;
}

export interface ReplCommandResult {
  exit?: boolean;
  output?: string;
}

export interface ReplInputOptions {
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void;
}

interface ApproveTurnOptions {
  awaitCompletion?: boolean;
}

const isScenarioName = (value: string): boolean => SCENARIO_NAMES.has(value);

const isTurnScenarioName = (value: string): value is ReplScenarioName =>
  TURN_SCENARIO_NAMES.has(value);

const readUnsupportedTurnScenarioMessage = (
  value: string
): string | undefined => {
  if (!isScenarioName(value) || isTurnScenarioName(value)) {
    return undefined;
  }

  return value === "orchestration"
    ? 'Scenario "orchestration" is not supported through .turn start. Use .orch commands or the scripted scenario runner instead.'
    : `Scenario "${value}" is not supported through .turn start. Use the scripted scenario runner instead.`;
};

const readApprovalShortcutMode = (
  shell: ReplShell,
  input: string
): string | undefined => {
  if (shell.activeTurn?.handle.status().approval === undefined) {
    return undefined;
  }

  switch (input) {
    case "1": {
      return "approve";
    }
    case "2": {
      return "reject";
    }
    case "3": {
      return "edit";
    }
    default: {
      return undefined;
    }
  }
};

const normalizeApprovalMode = (mode: string): string => {
  switch (mode) {
    case "1": {
      return "approve";
    }
    case "2": {
      return "reject";
    }
    case "3": {
      return "edit";
    }
    default: {
      return mode;
    }
  }
};

export const readShellTextArgument = (
  args: readonly string[]
): string | undefined => {
  const value = args.join(" ").trim();

  if (value.length === 0) {
    return undefined;
  }

  // Rejoin split tokens so quoted SQLite paths survive the shell parser.
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
};

const formatJson = (value: unknown): string => JSON.stringify(value, null, 2);

const collect = async <T>(
  events: AsyncIterable<T>,
  onEvent?: (event: T) => void
): Promise<T[]> => {
  const output: T[] = [];

  for await (const event of events) {
    onEvent?.(event);
    output.push(event);
  }

  return output;
};

const findMockMcpStdioServerPath = (): string => {
  for (const start of [process.cwd(), import.meta.dirname]) {
    let current = start;

    while (true) {
      const candidate = path.join(
        current,
        ...MOCK_MCP_STDIO_SERVER_PATH_SEGMENTS
      );

      if (existsSync(candidate)) {
        return candidate;
      }

      const parent = path.dirname(current);

      if (parent === current) {
        break;
      }

      current = parent;
    }
  }

  throw new Error("unable to locate mock MCP stdio server");
};

const ensureThread = async (shell: ReplShell): Promise<ReplThreadSummary> => {
  shell.thread ??= await shell.host.createThread();
  return shell.thread;
};

const createTurnExecutionRequest = (
  config: ReplConfig,
  input: string
): {
  config?: Parameters<ReplHost["executeTurn"]>[0]["config"];
  signal: InputSignal;
} => {
  if (!isTurnScenarioName(input)) {
    return {
      signal: textSignal(input),
    };
  }

  const scenarioConfig = {
    ...config,
    scenario: input,
  } satisfies ReplConfig;
  const executionPlan = createScenarioExecutionPlan(scenarioConfig);

  return {
    config: {
      ...executionPlan.config,
      ...(input === "approval"
        ? {
            maxParallelToolCalls: 2,
          }
        : {}),
      ...(input === "cancel"
        ? {
            loopPolicy: CONTINUE_ONCE_POLICY,
          }
        : {}),
      ...(input === "extension"
        ? {
            extensions: [createProofExtension()],
          }
        : {}),
      model: executionPlan.model,
      name: "primary",
      responseFormat:
        input === "structured"
          ? {
              name: "repl_summary",
              schema: {
                properties: {
                  scenario: { type: "string" },
                  status: { type: "string" },
                },
                required: ["scenario", "status"],
                type: "object",
              },
            }
          : undefined,
      tools: executionPlan.tools,
    },
    signal: executionPlan.signal,
  };
};

const createApprovalResponse = (
  approval: NonNullable<ReturnType<ExecutionHandle["status"]>["approval"]>,
  mode: string
) => ({
  decisions: approval.toolCalls.map((toolCall) => {
    switch (mode) {
      case "edit": {
        return toolCall.name === "email"
          ? {
              callId: toolCall.callId,
              editedInput: {
                subject: "Edited status update",
                to: "ops@example.com",
              },
              message: "Edited through the REPL host.",
              type: "edit" as const,
            }
          : {
              callId: toolCall.callId,
              message: "Approved through the REPL host.",
              type: "approve" as const,
            };
      }
      case "reject": {
        return {
          callId: toolCall.callId,
          message: "Rejected through the REPL host.",
          type: "reject" as const,
        };
      }
      default: {
        return {
          callId: toolCall.callId,
          message: "Approved through the REPL host.",
          type: "approve" as const,
        };
      }
    }
  }),
});

const readShellStatus = (shell: ReplShell): Record<string, unknown> => ({
  activeBranchId: shell.thread?.branchId,
  activeOrchestrationPhase: shell.activeOrchestration?.handle.status().phase,
  activeThreadId: shell.thread?.threadId,
  activeTurnPhase: shell.activeTurn?.handle.status().phase,
  backend: shell.config.backend,
  kernelMode: shell.config.kernelMode ?? "typescript-local",
  postgresDatabase: shell.config.postgresDatabase,
  postgresSchemaName: shell.config.postgresSchemaName,
  providerMode: shell.config.providerMode,
  sqlitePath: shell.config.sqlitePath,
});

const handleMcpCommand = async (
  args: readonly string[]
): Promise<ReplCommandResult> => {
  if (args[0] !== "smoke") {
    return { output: 'Expected ".mcp smoke".' };
  }

  const source = await createMcpToolSource({
    args: [findMockMcpStdioServerPath()],
    command: "bun",
    name: "mcp",
    transport: "stdio",
  });

  try {
    const tool = source.tools.find((entry) => entry.name === "mcp.echo");

    if (tool === undefined) {
      return { output: 'MCP smoke failed: missing "mcp.echo" tool.' };
    }

    const output = await tool.execute(
      { message: "hello from repl" },
      {
        callId: "repl-mcp-smoke",
        name: tool.name,
      }
    );

    return {
      output: formatJson({
        echo: output,
        toolNames: source.tools.map((entry) => entry.name).toSorted(),
      }),
    };
  } finally {
    await source.close();
  }
};

const isTerminalPhase = (
  phase: ReturnType<ExecutionHandle["status"]>["phase"]
): boolean => phase === "completed" || phase === "failed";

const observeCancellation = async (
  promise: Promise<unknown>
): Promise<void> => {
  try {
    await promise;
  } catch {
    // Cancellation must not surface an abandoned work rejection.
  }
};

const cancelActiveShellWork = (shell: ReplShell): void => {
  if (
    shell.activeTurn !== undefined &&
    !isTerminalPhase(shell.activeTurn.handle.status().phase)
  ) {
    shell.host.cancel(shell.activeTurn.handle);
    void observeCancellation(shell.activeTurn.projectionPromise);
  }

  if (
    shell.activeOrchestration?.childHandle !== undefined &&
    !isTerminalPhase(shell.activeOrchestration.childHandle.status().phase)
  ) {
    shell.activeOrchestration.childHandle.cancel();
    void observeCancellation(
      shell.activeOrchestration.childHandle.awaitResult()
    );
  }

  if (
    shell.activeOrchestration !== undefined &&
    !isTerminalPhase(shell.activeOrchestration.handle.status().phase)
  ) {
    shell.activeOrchestration.handle.cancel();
    void observeCancellation(shell.activeOrchestration.handle.awaitResult());
    void observeCancellation(shell.activeOrchestration.eventsPromise);
  }
};

const hasActiveShellWork = (shell: ReplShell): boolean =>
  shell.activeTurn !== undefined || shell.activeOrchestration !== undefined;

const selectBackend = (
  shell: ReplShell,
  args: readonly string[]
): ReplCommandResult => {
  const [backend] = args;

  if (backend !== "memory" && backend !== "postgres" && backend !== "sqlite") {
    return {
      output:
        'Expected ".backend <memory|sqlite|postgres> [path|database] [schema|auto]".',
    };
  }

  let nextConfig: ReplConfig;

  if (backend === "memory") {
    nextConfig = {
      ...shell.config,
      backend,
      postgresDatabase: undefined,
      postgresSchemaName: undefined,
      sqlitePath: undefined,
    };
  } else if (backend === "postgres") {
    const [, database] = args;
    const rawSchema = readShellTextArgument(args.slice(2));

    if (database === undefined || database.length === 0) {
      return {
        output:
          'PostgreSQL mode requires a database name and optionally a schema or the literal value "auto".',
      };
    }

    nextConfig = {
      ...shell.config,
      backend,
      postgresDatabase: database,
      postgresSchemaName:
        rawSchema === "auto"
          ? `tuvren-repl-${randomUUID().replaceAll("-", "_")}`
          : rawSchema,
      sqlitePath: undefined,
    };
  } else {
    nextConfig = {
      ...shell.config,
      backend,
      postgresDatabase: undefined,
      postgresSchemaName: undefined,
      sqlitePath:
        readShellTextArgument(args.slice(1)) === "auto"
          ? path.join(tmpdir(), `tuvren-repl-${randomUUID()}.sqlite`)
          : readShellTextArgument(args.slice(1)),
    };
  }

  if (backend === "sqlite" && nextConfig.sqlitePath === undefined) {
    return {
      output: 'SQLite mode requires a path or the literal value "auto".',
    };
  }

  assertValidReplConfig(nextConfig);
  cancelActiveShellWork(shell);
  shell.config = nextConfig;
  shell.host = createReplHost(nextConfig);
  shell.activeOrchestration = undefined;
  shell.activeTurn = undefined;
  shell.lastCanonicalEvents = undefined;
  shell.lastOrchestrationEvents = undefined;
  shell.lastProjection = undefined;
  shell.thread = undefined;

  return {
    output: formatJson({
      backend: shell.config.backend,
      postgresDatabase: shell.config.postgresDatabase ?? null,
      postgresSchemaName: shell.config.postgresSchemaName ?? null,
      sqlitePath: shell.config.sqlitePath ?? null,
    }),
  };
};

const handleThreadCommand = async (
  shell: ReplShell,
  args: readonly string[]
): Promise<ReplCommandResult> => {
  const [subcommand] = args;

  switch (subcommand) {
    case "new": {
      cancelActiveShellWork(shell);
      shell.thread = await shell.host.createThread();
      shell.activeOrchestration = undefined;
      shell.activeTurn = undefined;
      shell.lastCanonicalEvents = undefined;
      shell.lastProjection = undefined;
      shell.lastOrchestrationEvents = undefined;
      return { output: formatJson(shell.thread) };
    }
    case "show": {
      return { output: formatJson(shell.thread ?? null) };
    }
    default: {
      return { output: 'Expected ".thread <new|show>".' };
    }
  }
};

const handleBranchCommand = async (
  shell: ReplShell,
  args: readonly string[]
): Promise<ReplCommandResult> => {
  if (args[0] !== "fork") {
    return { output: 'Expected ".branch fork".' };
  }

  if (hasActiveShellWork(shell)) {
    return {
      output:
        "Active work already exists on the current branch. Await or cancel it before forking a branch.",
    };
  }

  const thread = await ensureThread(shell);
  const turnNodeHash = thread.headTurnNodeHash ?? thread.rootTurnNodeHash;
  const branch = await shell.host.branchFromHead({
    threadId: thread.threadId,
    turnNodeHash,
  });

  shell.thread = {
    ...thread,
    branchId: branch.branchId,
    headTurnNodeHash: branch.headTurnNodeHash,
  };

  return { output: formatJson(shell.thread) };
};

const showMessages = async (
  shell: ReplShell,
  args: readonly string[]
): Promise<ReplCommandResult> => {
  if (args[0] !== "show") {
    return { output: 'Expected ".messages show".' };
  }

  const { thread } = shell;

  if (thread === undefined) {
    return { output: "No active thread exists." };
  }

  const messages = await shell.host.readBranchMessages(thread.branchId);
  return { output: formatJson(messages) };
};

const showEvents = (
  shell: ReplShell,
  args: readonly string[]
): ReplCommandResult => {
  if (args[0] !== "show") {
    return { output: 'Expected ".events show".' };
  }

  // Keep `.events show` aligned across turn and orchestration awaits.
  return { output: formatJson(shell.lastCanonicalEvents ?? []) };
};

export const createReplShellFromHost = (
  config: ReplConfig,
  host: ReplHost
): ReplShell => ({
  config,
  host,
});

export const createReplShell = (config: ReplConfig): ReplShell =>
  createReplShellFromHost(config, createReplHost(config));

const startTurn = async (
  shell: ReplShell,
  args: readonly string[]
): Promise<ReplCommandResult> => {
  const input = args.join(" ").trim();

  if (input.length === 0) {
    return {
      output:
        'Expected ".turn start <scenario|text>". Example: ".turn start approval".',
    };
  }

  const unsupportedScenarioMessage = readUnsupportedTurnScenarioMessage(input);

  if (unsupportedScenarioMessage !== undefined) {
    return {
      output: unsupportedScenarioMessage,
    };
  }

  if (hasActiveShellWork(shell)) {
    return {
      output:
        "Active work already exists on the current branch. Await, approve, steer, or cancel it before starting another turn.",
    };
  }

  const thread = await ensureThread(shell);
  const execution = createTurnExecutionRequest(shell.config, input);
  const handle = shell.host.executeTurn({
    branchId: thread.branchId,
    config: execution.config,
    signal: execution.signal,
    threadId: thread.threadId,
  });

  shell.activeTurn = {
    handle,
    projectionPromise: startProjectionCapture(handle),
    thread,
  };

  return {
    output: formatJson({
      branchId: thread.branchId,
      phase: handle.status().phase,
      threadId: thread.threadId,
    }),
  };
};

const finalizeTurnProjection = (
  shell: ReplShell,
  activeTurn: ActiveTurnState,
  projection: ReplStreamProjection
): ReturnType<ExecutionHandle["status"]>["phase"] => {
  const { phase } = activeTurn.handle.status();

  shell.lastProjection = projection;
  shell.lastCanonicalEvents = projection.canonical;
  shell.thread = withHead(activeTurn.thread, projection);

  if (isTerminalPhase(phase)) {
    shell.activeTurn = undefined;
  }

  return phase;
};

const readPausedTurnMessage = (): string =>
  'Turn paused for approval. Press 1 to approve, 2 to reject, 3 to edit, or use ".turn approve [approve|edit|reject]" to continue.';

const awaitTurn = async (
  shell: ReplShell,
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void
): Promise<ReplCommandResult> => {
  const { activeTurn } = shell;

  if (activeTurn === undefined) {
    return { output: "No active turn is currently running." };
  }

  const projection = await activeTurn.projectionPromise;

  if (onCanonicalEvent !== undefined) {
    for (const event of projection.canonical) {
      onCanonicalEvent(event);
    }
  }

  const phase = finalizeTurnProjection(shell, activeTurn, projection);

  if (onCanonicalEvent !== undefined) {
    const projectionError = readProjectionError(projection);

    if (phase === "paused") {
      return {
        output: readPausedTurnMessage(),
      };
    }

    if (projectionError !== undefined) {
      return { output: projectionError.message };
    }

    return {};
  }

  return {
    output: formatJson({
      checks: {
        error: readProjectionError(projection) ?? null,
        phase,
      },
      eventTypes: projection.canonical.map((event) => event.type),
      thread: shell.thread,
    }),
  };
};

const finalizeInteractiveTurn = (
  shell: ReplShell,
  activeTurn: ActiveTurnState,
  projection: ReplStreamProjection
): ReplCommandResult => {
  const phase = finalizeTurnProjection(shell, activeTurn, projection);
  const projectionError = readProjectionError(projection);

  if (phase === "paused") {
    return {
      output: readPausedTurnMessage(),
    };
  }

  if (projectionError !== undefined) {
    return { output: projectionError.message };
  }

  return {};
};

const approveTurn = async (
  shell: ReplShell,
  mode: string,
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void,
  options?: ApproveTurnOptions
): Promise<ReplCommandResult> => {
  const { activeTurn } = shell;

  if (activeTurn === undefined) {
    return { output: "No active turn is available for approval." };
  }

  const { approval } = activeTurn.handle.status();

  if (approval === undefined) {
    return { output: "The active turn is not paused for approval." };
  }

  const baseProjection = await activeTurn.projectionPromise;
  const response = createApprovalResponse(approval, mode);
  const resumedHandle = shell.host.approve(activeTurn.handle, response);
  const captureContinuation = async (): Promise<ReplStreamProjection> => {
    const continuation = await projectContinuationCapture(
      resumedHandle,
      onCanonicalEvent
    );
    return mergeProjections(baseProjection, continuation);
  };
  const resumedActiveTurn = {
    handle: resumedHandle,
    projectionPromise: captureContinuation(),
    thread: activeTurn.thread,
  } satisfies ActiveTurnState;

  shell.activeTurn = resumedActiveTurn;

  if (options?.awaitCompletion === true) {
    const projection = await resumedActiveTurn.projectionPromise;
    return finalizeInteractiveTurn(shell, resumedActiveTurn, projection);
  }

  return {
    output: formatJson({
      decisions: response.decisions.map((decision) => decision.type),
      phase: resumedHandle.status().phase,
    }),
  };
};

const steerTurn = (shell: ReplShell, text: string): ReplCommandResult => {
  if (text.trim().length === 0) {
    return { output: 'Expected ".turn steer <text>".' };
  }

  const { activeTurn } = shell;

  if (activeTurn === undefined) {
    return { output: "No active turn is currently running." };
  }

  shell.host.steer(activeTurn.handle, textSignal(text));
  return { output: "Injected steering into the active turn." };
};

const cancelTurn = (shell: ReplShell): ReplCommandResult => {
  const { activeTurn } = shell;

  if (activeTurn === undefined) {
    return { output: "No active turn is currently running." };
  }

  shell.host.cancel(activeTurn.handle);
  void observeCancellation(activeTurn.projectionPromise);
  shell.activeTurn = undefined;
  return { output: "Cancellation requested for the active turn." };
};

const handleTurnCommand = async (
  shell: ReplShell,
  args: readonly string[],
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void
): Promise<ReplCommandResult> => {
  const [subcommand] = args;

  switch (subcommand) {
    case "start": {
      return await startTurn(shell, args.slice(1));
    }
    case "await": {
      return await awaitTurn(shell, onCanonicalEvent);
    }
    case "approve": {
      return await approveTurn(
        shell,
        normalizeApprovalMode(args[1] ?? "approve"),
        onCanonicalEvent
      );
    }
    case "steer": {
      return steerTurn(shell, args.slice(1).join(" "));
    }
    case "cancel": {
      return cancelTurn(shell);
    }
    default: {
      return {
        output: 'Expected ".turn <start|await|approve|steer|cancel> ...".',
      };
    }
  }
};

const startOrchestration = async (
  shell: ReplShell,
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void
): Promise<ReplCommandResult> => {
  if (hasActiveShellWork(shell)) {
    return {
      output:
        "Active work already exists on the current branch. Await or cancel it before starting another root orchestration.",
    };
  }

  const thread = await ensureThread(shell);
  const orchestration = createOrchestrationRuntime({
    agents: {
      primary: {
        model: shell.host.provider,
        name: "primary",
        ...(shell.config.systemPrompt === undefined
          ? {}
          : {
              systemPrompt: shell.config.systemPrompt,
            }),
      },
      worker: {
        model: shell.host.provider,
        name: "worker",
        ...(shell.config.systemPrompt === undefined
          ? {}
          : {
              systemPrompt: shell.config.systemPrompt,
            }),
      },
    },
    framework: shell.host.runtime,
  });
  const handle = orchestration.executeTurn({
    agent: "primary",
    branchId: thread.branchId,
    signal: textSignal("Run orchestration root"),
    threadId: thread.threadId,
  });

  shell.activeOrchestration = {
    eventsPromise: collect(handle.allEvents(), onCanonicalEvent),
    handle,
    thread,
  };

  return {
    output: formatJson({
      branchId: thread.branchId,
      phase: handle.status().phase,
      threadId: thread.threadId,
    }),
  };
};

const spawnOrchestrationChild = (
  shell: ReplShell,
  args: readonly string[]
): ReplCommandResult => {
  const active = shell.activeOrchestration;

  if (active === undefined) {
    return { output: "No active orchestration root exists." };
  }

  const agent = args[0] ?? "worker";
  const signalText =
    args.slice(1).join(" ").trim() || "Run orchestration child";

  if (active.childHandle !== undefined) {
    return {
      output:
        "A child orchestration handle is already active. Await the current orchestration before spawning another child.",
    };
  }

  const childHandle = active.handle.spawn({
    agent,
    signal: textSignal(signalText),
  });

  active.childHandle = childHandle;

  return {
    output: formatJson({
      agent,
      phase: childHandle.status().phase,
    }),
  };
};

const cancelOrchestration = (shell: ReplShell): ReplCommandResult => {
  const active = shell.activeOrchestration;

  if (active === undefined) {
    return { output: "No active orchestration root exists." };
  }

  if (
    active.childHandle !== undefined &&
    !isTerminalPhase(active.childHandle.status().phase)
  ) {
    active.childHandle.cancel();
    void observeCancellation(active.childHandle.awaitResult());
  }

  if (!isTerminalPhase(active.handle.status().phase)) {
    active.handle.cancel();
    void observeCancellation(active.handle.awaitResult());
  }

  void observeCancellation(active.eventsPromise);
  shell.activeOrchestration = undefined;
  return { output: "Cancellation requested for the active orchestration." };
};

const awaitOrchestration = async (
  shell: ReplShell
): Promise<ReplCommandResult> => {
  const active = shell.activeOrchestration;

  if (active === undefined) {
    return { output: "No active orchestration root exists." };
  }

  try {
    if (active.childHandle !== undefined) {
      const childResult = await active.childHandle.awaitResult();

      if (childResult.status === "failed") {
        throw childResult.error;
      }

      active.childResult = childResult;
    }

    const rootResult = await active.handle.awaitResult();

    if (rootResult.status === "failed") {
      throw rootResult.error;
    }

    active.rootResult = rootResult;
    shell.lastOrchestrationEvents = await active.eventsPromise;
    shell.lastCanonicalEvents = shell.lastOrchestrationEvents;
    const projection = {
      agui: [],
      canonical: shell.lastCanonicalEvents,
      sse: [],
    } satisfies ReplStreamProjection;
    shell.thread = withHead(active.thread, projection);
    active.thread = shell.thread;
    if (isTerminalPhase(active.handle.status().phase)) {
      shell.activeOrchestration = undefined;
    }

    return {
      output: formatJson({
        childResult: active.childResult ?? null,
        eventTypes: shell.lastOrchestrationEvents.map((event) => event.type),
        rootResult: active.rootResult,
      }),
    };
  } catch (error: unknown) {
    cancelOrchestration(shell);
    throw error;
  }
};

const handleOrchestrationCommand = async (
  shell: ReplShell,
  args: readonly string[],
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void
): Promise<ReplCommandResult> => {
  const [subcommand] = args;

  switch (subcommand) {
    case "start": {
      return await startOrchestration(shell, onCanonicalEvent);
    }
    case "spawn": {
      return spawnOrchestrationChild(shell, args.slice(1));
    }
    case "await": {
      return await awaitOrchestration(shell);
    }
    case "cancel": {
      return cancelOrchestration(shell);
    }
    case "events": {
      return {
        output: formatJson(
          shell.lastOrchestrationEvents?.map((event) => event.type) ?? []
        ),
      };
    }
    default: {
      return {
        output: 'Expected ".orch <start|spawn|await|cancel|events>".',
      };
    }
  }
};

const runFreeformTurn = async (
  shell: ReplShell,
  input: string,
  onCanonicalEvent?: (event: TuvrenStreamEvent) => void
): Promise<ReplCommandResult> => {
  if (hasActiveShellWork(shell)) {
    return {
      output:
        "Active work already exists on the current branch. Await, approve, steer, or cancel it before starting another turn.",
    };
  }

  const thread = await ensureThread(shell);
  const handle = shell.host.executeTurn({
    branchId: thread.branchId,
    config: {
      name: "primary",
      tools: createReplBuiltinTools(),
    },
    signal: textSignal(input),
    threadId: thread.threadId,
  });
  const activeTurn = {
    handle,
    projectionPromise: startProjectionCapture(handle, onCanonicalEvent),
    thread,
  } satisfies ActiveTurnState;

  shell.activeTurn = activeTurn;

  // Keep plain-text turns synchronous so the live stream completes before the
  // next prompt is rendered. Operators can use .turn start/.turn await when
  // they need mid-turn controls like steer or cancel.
  const projection = await activeTurn.projectionPromise;
  const phase = finalizeTurnProjection(shell, activeTurn, projection);
  const projectionError = readProjectionError(projection);

  if (phase === "paused") {
    return {
      output: readPausedTurnMessage(),
    };
  }

  if (projectionError !== undefined) {
    return { output: projectionError.message };
  }

  return {};
};

export const splitReplCommand = (input: string): string[] =>
  input.trim().split(COMMAND_SPLIT_PATTERN);

export const runReplCommand = async (
  shell: ReplShell,
  input: string,
  options?: ReplInputOptions
): Promise<ReplCommandResult> => {
  const [command, ...args] = splitReplCommand(input);

  if (!command) {
    return {};
  }

  switch (command) {
    case ".help": {
      return { output: REPL_HELP_TEXT.join("\n") };
    }
    case ".exit": {
      cancelActiveShellWork(shell);
      return { exit: true };
    }
    case ".status": {
      return { output: formatJson(readShellStatus(shell)) };
    }
    case ".backend": {
      return selectBackend(shell, args);
    }
    case ".thread": {
      return await handleThreadCommand(shell, args);
    }
    case ".branch": {
      return await handleBranchCommand(shell, args);
    }
    case ".messages": {
      return await showMessages(shell, args);
    }
    case ".events": {
      return showEvents(shell, args);
    }
    case ".mcp": {
      return await handleMcpCommand(args);
    }
    case ".turn": {
      return await handleTurnCommand(shell, args, options?.onCanonicalEvent);
    }
    case ".orch": {
      return await handleOrchestrationCommand(
        shell,
        args,
        options?.onCanonicalEvent
      );
    }
    default: {
      return {
        output: `Unknown command "${command}". Use .help to inspect the command tree.`,
      };
    }
  }
};

export const runReplInput = async (
  shell: ReplShell,
  input: string,
  options?: ReplInputOptions
): Promise<ReplCommandResult> => {
  const trimmed = input.trim();

  if (trimmed.length === 0) {
    return {};
  }

  const [command] = splitReplCommand(trimmed);

  // Known dot-commands stay operator controls; any other leading-dot input is
  // treated as chat text so prompts like ".env file" remain expressible.
  if (command !== undefined && KNOWN_TOP_LEVEL_REPL_COMMANDS.has(command)) {
    return await runReplCommand(shell, trimmed, options);
  }

  const approvalShortcutMode = readApprovalShortcutMode(shell, trimmed);

  if (approvalShortcutMode !== undefined) {
    return await approveTurn(
      shell,
      approvalShortcutMode,
      options?.onCanonicalEvent,
      { awaitCompletion: true }
    );
  }

  return await runFreeformTurn(shell, trimmed, options?.onCanonicalEvent);
};
