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

import process from "node:process";

import { assertHashString } from "@tuvren/sdk";
import type { TuvrenStreamEvent } from "@tuvren/sdk";

import { readReplEnv } from "./repl-config.js";
import { createReplHostUsingCreateTuvren } from "./repl-host.js";
import { REPL_RUNTIME_VERSION } from "./repl-runtime-version.js";
import {
  createReplShellFromHost,
  readShellTextArgument,
  runReplInput,
  splitReplCommand,
} from "./repl-shell.js";
import type { ReplShell } from "./repl-shell.js";
import { serializeReplTranscriptRecord } from "./repl-transcript.js";
import type {
  ReplTranscriptDurableReadRecord,
  ReplTranscriptEntry,
  ReplTranscriptHeader,
  ReplTranscriptInputRecord,
  ReplTranscriptOutputRecord,
  ReplTranscriptReadable,
  ReplTranscriptStreamEventRecord,
} from "./repl-transcript.js";
import type {
  ReplConfig,
  ReplProviderMode,
  ReplScenarioName,
} from "./repl-types.js";

export interface ReplReplayMismatch {
  actual: string;
  expected: string;
  ordinal: number;
  recordKind: "durable-read" | "output" | "stream-event";
}

export interface ReplReplayReport {
  backend: ReplTranscriptHeader["config"]["backend"];
  deterministicAsserted: boolean;
  inputCount: number;
  mismatches: ReplReplayMismatch[];
  nonDeterministicRecorded: boolean;
  providerMode: string;
  status: "failed" | "passed";
  warnings: string[];
}

interface ReplayGroup {
  durableReads: ReplTranscriptDurableReadRecord[];
  input: ReplTranscriptInputRecord;
  output?: ReplTranscriptOutputRecord;
  streamEvents: ReplTranscriptStreamEventRecord[];
}

const isDeterministicProviderMode = (value: string): boolean =>
  value === "fixture" || value.startsWith("aimock-");

const appendReplayInputGroup = (
  groups: Map<number, ReplayGroup>,
  entry: ReplTranscriptInputRecord,
  expectedOrdinal: number
): void => {
  if (groups.has(entry.ordinal)) {
    throw new Error(`duplicate transcript input ordinal ${entry.ordinal}`);
  }

  if (entry.ordinal !== expectedOrdinal) {
    throw new Error(
      `transcript input ordinal ${entry.ordinal} must be ${expectedOrdinal}`
    );
  }

  groups.set(entry.ordinal, {
    durableReads: [],
    input: entry,
    streamEvents: [],
  });
};

const appendReplayDurableRead = (
  group: ReplayGroup,
  entry: ReplTranscriptDurableReadRecord
): void => {
  if (group.output === undefined) {
    throw new Error(
      `transcript durable-read ordinal ${entry.ordinal} must follow output`
    );
  }

  group.durableReads.push(entry);
};

const appendReplayOutput = (
  group: ReplayGroup,
  entry: ReplTranscriptOutputRecord
): void => {
  if (group.output !== undefined) {
    throw new Error(`duplicate transcript output ordinal ${entry.ordinal}`);
  }

  group.output = entry;
};

const appendReplayStreamEvent = (
  group: ReplayGroup,
  entry: ReplTranscriptStreamEventRecord
): void => {
  if (group.output !== undefined) {
    throw new Error(
      `transcript stream-event ordinal ${entry.ordinal} must precede output`
    );
  }

  group.streamEvents.push(entry);
};

const appendReplayGroupEntry = (
  group: ReplayGroup,
  entry: Exclude<ReplTranscriptEntry, ReplTranscriptInputRecord>
): void => {
  switch (entry.recordKind) {
    case "durable-read": {
      appendReplayDurableRead(group, entry);
      return;
    }
    case "output": {
      appendReplayOutput(group, entry);
      return;
    }
    case "stream-event": {
      appendReplayStreamEvent(group, entry);
      return;
    }
    default: {
      throw new Error("unsupported transcript replay entry");
    }
  }
};

const readReplayGroup = (
  groups: Map<number, ReplayGroup>,
  entry: Exclude<ReplTranscriptEntry, ReplTranscriptInputRecord>
): ReplayGroup => {
  const group = groups.get(entry.ordinal);

  if (group === undefined) {
    throw new Error(
      `transcript entry ordinal ${entry.ordinal} has no preceding input`
    );
  }

  return group;
};

const collectReplayGroups = async (
  entries: AsyncIterable<ReplTranscriptEntry>
): Promise<ReplayGroup[]> => {
  const groups = new Map<number, ReplayGroup>();
  let expectedInputOrdinal = 0;

  for await (const entry of entries) {
    if (entry.recordKind === "input") {
      appendReplayInputGroup(groups, entry, expectedInputOrdinal);
      expectedInputOrdinal += 1;
      continue;
    }

    appendReplayGroupEntry(readReplayGroup(groups, entry), entry);
  }

  return [...groups.values()];
};

const readProviderMode = (value: string): ReplProviderMode => {
  switch (value) {
    case "aimock-anthropic":
    case "aimock-google":
    case "aimock-openai":
    case "ai-sdk-google":
    case "ai-sdk-mock":
    case "fixture": {
      return value;
    }
    default: {
      throw new Error(`unsupported transcript provider mode "${value}"`);
    }
  }
};

const readScenarioName = (value: string | undefined): ReplScenarioName => {
  const scenario = value ?? "streaming";

  switch (scenario) {
    case "approval":
    case "branching":
    case "cancel":
    case "extension":
    case "metadata":
    case "orchestration":
    case "reload":
    case "steering":
    case "streaming":
    case "structured":
    case "tools": {
      return scenario;
    }
    default: {
      throw new Error(`unsupported transcript scenario "${value}"`);
    }
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readSqlitePath = (options: unknown): string | undefined => {
  if (!isRecord(options)) {
    return undefined;
  }

  if (typeof options.databasePath === "string") {
    return options.databasePath;
  }

  return typeof options.path === "string" ? options.path : undefined;
};

const readPostgresOptions = (
  options: unknown
): {
  postgresDatabase?: string;
  postgresSchemaName?: string;
} => {
  if (!isRecord(options)) {
    return {};
  }

  return {
    postgresDatabase:
      typeof options.database === "string" ? options.database : undefined,
    postgresSchemaName:
      typeof options.schemaName === "string" ? options.schemaName : undefined,
  };
};

const createReplayConfig = (header: ReplTranscriptHeader): ReplConfig => {
  const { backend } = header.config;

  return {
    aimockBaseUrl: header.config.providerMode.startsWith("aimock-")
      ? readReplEnv(process.env, "AIMOCK_BASE_URL")
      : undefined,
    backend: backend.kind,
    modelId: header.config.modelId,
    providerMode: readProviderMode(header.config.providerMode),
    scenario: readScenarioName(header.config.scenario),
    // Re-bind the recorded Scope so replay reconstructs the same scope-bound
    // backend and telemetry correlation the original session used (KRT-BE008).
    scope: header.config.scope,
    sqlitePath: readSqlitePath(backend.options),
    systemPrompt: header.config.systemPrompt,
    ...readPostgresOptions(backend.options),
  };
};

const readReplayOperation = (input: string): string => {
  const [command = "", subcommand, ...args] = splitReplCommand(input);
  if (
    command === ".backend" &&
    (subcommand === "sqlite" || subcommand === "postgres") &&
    readShellTextArgument(subcommand === "postgres" ? args.slice(1) : args) ===
      "auto"
  ) {
    return `.backend ${subcommand} auto`;
  }
  if (
    command === ".status" ||
    command === ".help" ||
    command === ".exit" ||
    subcommand === undefined
  ) {
    return command;
  }
  return `${command} ${subcommand}`;
};

const DETERMINISTIC_OPERATIONS = new Set([
  ".branch fork",
  ".events show",
  ".help",
  ".messages show",
  ".status",
  ".thread new",
  ".thread show",
  ".exit",
]);

const runReplayInput = async (
  shell: ReplShell,
  input: string,
  liveEvents: TuvrenStreamEvent[]
) =>
  await runReplInput(shell, input, {
    onCanonicalEvent(event) {
      liveEvents.push(event);
    },
  });

const readReplayStreamText = (
  events: readonly TuvrenStreamEvent[]
): string | undefined => {
  const structuredDone = events
    .toReversed()
    .find(
      (
        event
      ): event is Extract<TuvrenStreamEvent, { type: "structured.done" }> =>
        event.type === "structured.done"
    );

  if (structuredDone !== undefined) {
    return JSON.stringify(structuredDone.data);
  }

  const textDone = events
    .toReversed()
    .find(
      (event): event is Extract<TuvrenStreamEvent, { type: "text.done" }> =>
        event.type === "text.done"
    );

  if (typeof textDone?.text === "string") {
    return textDone.text;
  }

  const text = events
    .filter(
      (event): event is Extract<TuvrenStreamEvent, { type: "text.delta" }> =>
        event.type === "text.delta"
    )
    .map((event) => event.delta)
    .join("");

  return text.length > 0 ? text : undefined;
};

const parseJsonOutput = (output: string): unknown => {
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
};

const stringifyReplayValue = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    isRecord(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .toSorted()
            .map((key) => [key, entry[key]])
        )
      : entry
  );

const createIdentityIndex = (liveToRecorded = new Map<string, string>()) => {
  const claimed = new Set<string>();
  return (live: unknown, recorded: unknown): unknown => {
    if (
      typeof live !== "string" ||
      !live ||
      typeof recorded !== "string" ||
      !recorded
    ) {
      return live;
    }
    const previous = liveToRecorded.get(live);
    if (previous !== undefined) {
      return previous;
    }
    if (claimed.has(recorded)) {
      return { conflictingLiveId: live };
    }
    liveToRecorded.set(live, recorded);
    claimed.add(recorded);
    return recorded;
  };
};

const STATUS_SETTING_BACKENDS = {
  postgresDatabase: "postgres",
  postgresSchemaName: "postgres",
  sqlitePath: "sqlite",
} as const;

const createBackendValueIndex = () => {
  const values = new Map<string, string>();
  return {
    select: createIdentityIndex(values),
    status: (live: unknown): unknown =>
      typeof live === "string" ? (values.get(live) ?? live) : live,
  };
};

const normalizeEventTimestamp = (live: unknown, recorded: unknown): unknown => {
  if (!Number.isSafeInteger(live)) {
    return { invalidLiveEpochMs: live, recorded };
  }
  return Number.isSafeInteger(recorded) ? recorded : live;
};

const providerHeads = (events: readonly TuvrenStreamEvent[]) => {
  const heads = new Map<string, string>();
  for (const event of events) {
    if (
      event.type === "state.checkpoint" &&
      event.source?.threadId !== undefined
    ) {
      heads.set(event.source.threadId, event.turnNodeHash);
    }
  }
  return heads;
};

const createReplayNormalizer = () => {
  const threads = new Map<string, string>();
  const thread = createIdentityIndex(threads);
  const branch = createIdentityIndex();
  const turn = createIdentityIndex();
  const message = createIdentityIndex();
  const nodes = createIdentityIndex();
  const postgresSchemaName = createBackendValueIndex();
  const sqlitePath = createBackendValueIndex();
  let startupStatus: Record<string, unknown> | undefined;

  const node = (live: unknown, recorded: unknown): unknown => {
    if (live === undefined && recorded === undefined) {
      return undefined;
    }
    try {
      assertHashString(live);
      assertHashString(recorded);
    } catch {
      return { invalidNodeHash: live, recorded };
    }
    return nodes(live, recorded);
  };

  const observeProviderEvents = (
    live: readonly TuvrenStreamEvent[],
    recorded: readonly TuvrenStreamEvent[]
  ): void => {
    thread(
      live.find((entry) => entry.type === "turn.start")?.threadId,
      recorded.find((entry) => entry.type === "turn.start")?.threadId
    );
    const recordedHeads = providerHeads(recorded);
    for (const [id, head] of providerHeads(live)) {
      const recordedId = threads.get(id);
      if (recordedId !== undefined) {
        node(head, recordedHeads.get(recordedId));
      }
    }
  };

  const event = (live: unknown, recorded: unknown): unknown => {
    if (!isRecord(live) || !isRecord(recorded)) {
      return live;
    }
    return {
      ...live,
      messageId: message(live.messageId, recorded.messageId),
      source:
        isRecord(live.source) && isRecord(recorded.source)
          ? {
              ...live.source,
              threadId: thread(live.source.threadId, recorded.source.threadId),
            }
          : live.source,
      threadId: thread(live.threadId, recorded.threadId),
      timestamp: normalizeEventTimestamp(live.timestamp, recorded.timestamp),
      turnId: turn(live.turnId, recorded.turnId),
      turnNodeHash: node(live.turnNodeHash, recorded.turnNodeHash),
    };
  };

  const output = (input: string, live: unknown, recorded: unknown): unknown => {
    if (
      input === ".events show" &&
      Array.isArray(live) &&
      Array.isArray(recorded)
    ) {
      return live.map((entry, index) => event(entry, recorded[index]));
    }
    if (!isRecord(live)) {
      return live;
    }
    if (input.startsWith(".backend ")) {
      startupStatus = {};
    }
    if (!isRecord(recorded)) {
      return live;
    }
    if (input === ".backend postgres auto") {
      return {
        ...live,
        postgresSchemaName: postgresSchemaName.select(
          live.postgresSchemaName,
          recorded.postgresSchemaName
        ),
      };
    }
    if (input === ".backend sqlite auto") {
      return {
        ...live,
        sqlitePath: sqlitePath.select(live.sqlitePath, recorded.sqlitePath),
      };
    }
    if (input === ".status") {
      const status: Record<string, unknown> = {
        ...live,
        activeBranchId: branch(live.activeBranchId, recorded.activeBranchId),
        activeThreadId: thread(live.activeThreadId, recorded.activeThreadId),
        postgresSchemaName: postgresSchemaName.status(live.postgresSchemaName),
        sqlitePath: sqlitePath.status(live.sqlitePath),
      };
      // The header omits startup settings for inactive backends.
      startupStatus ??= recorded;
      for (const [field, backend] of Object.entries(STATUS_SETTING_BACKENDS)) {
        if (
          live.backend !== backend &&
          live[field] === undefined &&
          typeof startupStatus[field] === "string"
        ) {
          status[field] = startupStatus[field];
        }
      }
      return status;
    }
    if (input === ".turn start" || input === ".orch start") {
      return {
        ...live,
        branchId: branch(live.branchId, recorded.branchId),
        threadId: thread(live.threadId, recorded.threadId),
      };
    }
    if (
      input === ".thread new" ||
      input === ".thread show" ||
      input === ".branch fork"
    ) {
      return {
        ...live,
        branchId: branch(live.branchId, recorded.branchId),
        headTurnNodeHash: node(
          live.headTurnNodeHash,
          recorded.headTurnNodeHash
        ),
        rootTurnNodeHash: node(
          live.rootTurnNodeHash,
          recorded.rootTurnNodeHash
        ),
        threadId: thread(live.threadId, recorded.threadId),
      };
    }
    return live;
  };

  return { event, observeProviderEvents, output };
};

const processReplayOutput = (
  group: ReplayGroup,
  liveOutput: ReplTranscriptOutputRecord,
  operation: string,
  assertDeterministic: boolean,
  normalize: ReturnType<typeof createReplayNormalizer>,
  mismatches: ReplReplayMismatch[]
): void => {
  const recorded = group.output;

  if (recorded === undefined) {
    mismatches.push({
      actual: serializeReplTranscriptRecord(liveOutput),
      expected: "<missing output record>",
      ordinal: group.input.ordinal,
      recordKind: "output",
    });
    return;
  }

  const recordedValue =
    recorded.output === null ? undefined : parseJsonOutput(recorded.output);
  const liveValue =
    liveOutput.output === null ? undefined : parseJsonOutput(liveOutput.output);
  const normalized = normalize.output(operation, liveValue, recordedValue);
  if (!assertDeterministic) {
    return;
  }
  const expected = serializeReplTranscriptRecord({
    ...recorded,
    recordedAtMs: liveOutput.recordedAtMs,
    output:
      recordedValue === undefined
        ? recorded.output
        : stringifyReplayValue(recordedValue),
  });
  const actual = serializeReplTranscriptRecord({
    ...liveOutput,
    output:
      liveValue === undefined
        ? liveOutput.output
        : stringifyReplayValue(normalized),
  });

  if (expected !== actual) {
    mismatches.push({
      actual,
      expected,
      ordinal: group.input.ordinal,
      recordKind: "output",
    });
  }
};

const compareRecordedStreamEvents = (
  group: ReplayGroup,
  liveEvents: readonly TuvrenStreamEvent[],
  normalize: ReturnType<typeof createReplayNormalizer>,
  mismatches: ReplReplayMismatch[]
): void => {
  const recordedEvents = group.streamEvents.map((record) =>
    stringifyReplayValue(record.event)
  );
  const actualEvents = liveEvents.map((event, index) =>
    stringifyReplayValue(
      normalize.event(event, group.streamEvents[index]?.event)
    )
  );
  const expected = JSON.stringify(recordedEvents);
  const actual = JSON.stringify(actualEvents);

  if (expected !== actual) {
    mismatches.push({
      actual,
      expected,
      ordinal: group.input.ordinal,
      recordKind: "stream-event",
    });
  }
};

// Both recorders emit durable reads only for the exact two-token command.
const isMessagesShowInput = (input: string): boolean =>
  splitReplCommand(input).join(" ") === ".messages show";

const parseReplayDurableReadOutput = (output: string): unknown => {
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
};

const readReplayDurableReads = (
  group: ReplayGroup,
  output: string | undefined
): ReplTranscriptDurableReadRecord[] => {
  if (!isMessagesShowInput(group.input.input) || output === undefined) {
    return [];
  }

  const result = parseReplayDurableReadOutput(output);

  return result === undefined
    ? []
    : [
        {
          operation: "readBranchMessages",
          ordinal: group.input.ordinal,
          recordKind: "durable-read",
          recordedAtMs: 0,
          result,
          v: 1,
        },
      ];
};

const compareRecordedDurableReads = (
  group: ReplayGroup,
  output: string | undefined,
  mismatches: ReplReplayMismatch[]
): void => {
  const recordedReads = group.durableReads.map((record) =>
    serializeReplTranscriptRecord({
      ...record,
      recordedAtMs: 0,
    })
  );
  const actualReads = readReplayDurableReads(group, output).map((record) =>
    serializeReplTranscriptRecord({
      ...record,
      recordedAtMs: 0,
    })
  );
  const expected = JSON.stringify(recordedReads);
  const actual = JSON.stringify(actualReads);

  if (expected !== actual) {
    mismatches.push({
      actual,
      expected,
      ordinal: group.input.ordinal,
      recordKind: "durable-read",
    });
  }
};

const readReplayWarnings = (header: ReplTranscriptHeader): string[] =>
  header.runtimeVersion === REPL_RUNTIME_VERSION
    ? []
    : [
        `transcript runtimeVersion ${header.runtimeVersion} differs from ${REPL_RUNTIME_VERSION}`,
      ];

export const replayReplTranscript = async (
  transcript: ReplTranscriptReadable
): Promise<ReplReplayReport> => {
  const deterministic = isDeterministicProviderMode(
    transcript.header.config.providerMode
  );
  const groups = await collectReplayGroups(transcript.entries());
  const replayConfig = createReplayConfig(transcript.header);
  const host = await createReplHostUsingCreateTuvren(replayConfig);
  const shell = createReplShellFromHost(replayConfig, host);
  const mismatches: ReplReplayMismatch[] = [];
  const normalize = createReplayNormalizer();
  let deterministicAsserted = false;
  let nonDeterministicRecorded = false;

  try {
    // Array.fromAsync awaits each callback before dispatching the next input.
    await Array.fromAsync(groups, async (group) => {
      const operation = readReplayOperation(group.input.input);
      const assertDeterministic =
        deterministic || DETERMINISTIC_OPERATIONS.has(operation);
      const liveEvents: TuvrenStreamEvent[] = [];
      const result = await runReplayInput(shell, group.input.input, liveEvents);
      const output = result.output ?? readReplayStreamText(liveEvents);
      const liveOutput = {
        ...(result.exit === true ? { exit: true } : {}),
        ordinal: group.input.ordinal,
        output: output ?? null,
        recordKind: "output",
        recordedAtMs: group.output?.recordedAtMs ?? group.input.recordedAtMs,
        v: 1,
      } satisfies ReplTranscriptOutputRecord;

      processReplayOutput(
        group,
        liveOutput,
        operation,
        assertDeterministic,
        normalize,
        mismatches
      );
      if (assertDeterministic) {
        deterministicAsserted = true;
        compareRecordedStreamEvents(group, liveEvents, normalize, mismatches);
        compareRecordedDurableReads(group, result.output, mismatches);
      } else {
        nonDeterministicRecorded = true;
        normalize.observeProviderEvents(
          liveEvents,
          group.streamEvents.map((entry) => entry.event)
        );
      }
    });
  } finally {
    await host.dispose?.();
  }

  return {
    backend: transcript.header.config.backend,
    deterministicAsserted,
    inputCount: groups.length,
    mismatches,
    nonDeterministicRecorded,
    providerMode: transcript.header.config.providerMode,
    status: mismatches.length === 0 ? "passed" : "failed",
    warnings: readReplayWarnings(transcript.header),
  };
};
