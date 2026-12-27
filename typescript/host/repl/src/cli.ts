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
import { createInterface } from "node:readline/promises";

import { DEFAULT_SCOPE } from "@tuvren/sdk";
import type { TuvrenStreamEvent } from "@tuvren/sdk";

import {
  createReplShell,
  haveAllChecksPassed,
  loadReplConfig,
  readReplEnv,
  runReplInput,
  runReplScenario,
} from "./index.js";
import { runReplHeadlessMode } from "./lib/repl-headless-mode.js";
import { createReplHost } from "./lib/repl-host.js";
import { createLiveTurnWriter } from "./lib/repl-live-output.js";
import { replayReplTranscript } from "./lib/repl-replay.js";
import { REPL_RUNTIME_VERSION } from "./lib/repl-runtime-version.js";
import { startReplWsServer } from "./lib/repl-serve-ws.js";
import {
  createReplTranscriptFileWriter,
  readReplTranscriptFile,
} from "./lib/repl-transcript.js";
import type {
  ReplTranscriptBackendConfig,
  ReplTranscriptDurableReadRecord,
  ReplTranscriptHeader,
  ReplTranscriptWriter,
} from "./lib/repl-transcript.js";
import type { ReplConfig } from "./lib/repl-types.js";

const SHELL_WHITESPACE_PATTERN = /\s+/u;
const DECIMAL_PORT_PREFIX_PATTERN = /^[+-]?\d+/u;

interface CliOptions {
  configArgv: string[];
  headless: boolean;
  recordPath?: string;
  replayPath?: string;
  serveWs: boolean;
  serveWsHostname?: string;
  serveWsPort?: number;
  streamJsonl: boolean;
}

const readRequiredCliValue = (
  argv: readonly string[],
  index: number,
  flag: string
): string => {
  const value = argv[index + 1];

  if (value === undefined || value.startsWith("--")) {
    throw new Error(`missing value for ${flag}`);
  }

  return value;
};

const parseCliOptions = (argv: readonly string[]): CliOptions => {
  const configArgv: string[] = [];
  let headless = false;
  let recordPath: string | undefined;
  let replayPath: string | undefined;
  let streamJsonl = false;
  let serveWs = false;
  let serveWsHostname: string | undefined;
  let serveWsPort: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--headless") {
      headless = true;
      continue;
    }

    if (arg === "--stream-jsonl") {
      streamJsonl = true;
      continue;
    }

    if (arg === "--no-stream-jsonl") {
      streamJsonl = false;
      continue;
    }

    if (arg === "--record") {
      recordPath = readRequiredCliValue(argv, index, "--record");
      index += 1;
      continue;
    }

    if (arg === "--replay") {
      replayPath = readRequiredCliValue(argv, index, "--replay");
      index += 1;
      continue;
    }

    if (arg === "--serve-ws") {
      serveWs = true;
      continue;
    }

    if (arg === "--serve-ws-port") {
      // Preserve the CLI's decimal-prefix parsing, including signed zero and suffixes.
      const value = readRequiredCliValue(argv, index, "--serve-ws-port");
      const prefix = DECIMAL_PORT_PREFIX_PATTERN.exec(value.trimStart())?.[0];
      serveWsPort = prefix === undefined ? Number.NaN : Number(prefix);
      index += 1;
      continue;
    }

    if (arg === "--serve-ws-hostname") {
      serveWsHostname = readRequiredCliValue(
        argv,
        index,
        "--serve-ws-hostname"
      );
      index += 1;
      continue;
    }

    configArgv.push(arg);
  }

  return {
    configArgv,
    headless,
    recordPath,
    replayPath,
    serveWs,
    serveWsHostname,
    serveWsPort,
    streamJsonl,
  };
};

/**
 * `--serve-ws`: starts the REPL host's `Bun.serve` WebSocket demo server
 * (M6, issue #102) over the same backend/kernel wiring `createReplHost` uses
 * for every other REPL mode, and keeps the process alive until `SIGINT` /
 * `SIGTERM` (or, for tests, until forcibly killed). On startup it prints a
 * single JSON line `{ "url": "ws://...", "port": <number> }` to stdout so a
 * harness spawning this as a subprocess can read back the bound port without
 * scraping human-readable log text.
 */
const runServeWsMode = async (options: CliOptions): Promise<void> => {
  const config = loadReplConfig(process.env, options.configArgv);
  const host = createReplHost(config);

  const server = startReplWsServer({
    hostname: options.serveWsHostname,
    onSessionCreated(info) {
      process.stdout.write(
        `${JSON.stringify({ kind: "session-created", ...info })}\n`
      );
    },
    port: options.serveWsPort,
    runtime: host.runtime,
    systemPrompt: config.systemPrompt,
  });

  process.stdout.write(
    `${JSON.stringify({ kind: "listening", port: server.port, url: server.url })}\n`
  );

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await server.stop();
    await host.dispose?.();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void (async () => {
      try {
        await shutdown();
      } catch {
        // Preserve the existing signal handler's ignored shutdown rejection.
      }
    })();
  });
  process.on("SIGTERM", () => {
    void (async () => {
      try {
        await shutdown();
      } catch {
        // Preserve the existing signal handler's ignored shutdown rejection.
      }
    })();
  });

  // Keep the event loop alive: --serve-ws is a long-running server process,
  // not a one-shot command. The websocket server's own listeners already do
  // this in practice, but an explicit never-settling promise makes that
  // intent legible rather than incidental.
  const { promise } = Promise.withResolvers<never>();
  await promise;
};

const writeTranscriptInput = async (
  input: string,
  ordinal: number,
  transcriptWriter: ReplTranscriptWriter | undefined
): Promise<void> => {
  if (input.length === 0) {
    return;
  }

  await transcriptWriter?.writeEntry({
    input,
    ordinal,
    recordKind: "input",
    recordedAtMs: Date.now(),
    v: 1,
  });
};

const createTranscriptEventRecorder = (
  input: string,
  ordinal: number,
  transcriptWriter: ReplTranscriptWriter | undefined
): {
  flush: () => Promise<void>;
  observe: (event: TuvrenStreamEvent) => void;
} => {
  const writes: Promise<void>[] = [];

  return {
    async flush(): Promise<void> {
      await Promise.all(writes);
    },
    observe(event): void {
      if (transcriptWriter === undefined || input.length === 0) {
        return;
      }

      writes.push(
        transcriptWriter.writeEntry({
          event,
          ordinal,
          recordKind: "stream-event",
          recordedAtMs: Date.now(),
          v: 1,
        })
      );
    },
  };
};

const parseDurableReadOutput = (output: string): unknown => {
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
};

const isMessagesShowInput = (input: string): boolean =>
  input.trim().split(SHELL_WHITESPACE_PATTERN).join(" ") === ".messages show";

const readTranscriptDurableReadRecord = (
  input: string,
  ordinal: number,
  output: string | undefined,
  recordedAtMs: number
): ReplTranscriptDurableReadRecord | undefined => {
  if (!isMessagesShowInput(input) || output === undefined) {
    return undefined;
  }

  const result = parseDurableReadOutput(output);

  if (result === undefined) {
    return undefined;
  }

  return {
    operation: "readBranchMessages",
    ordinal,
    recordKind: "durable-read",
    recordedAtMs,
    result,
    v: 1,
  };
};

const writeTranscriptOutput = async (
  input: string,
  ordinal: number,
  output: string | undefined,
  exit: boolean,
  transcriptWriter: ReplTranscriptWriter | undefined
): Promise<boolean> => {
  if (input.length === 0) {
    return false;
  }

  await transcriptWriter?.writeEntry({
    ...(exit ? { exit: true } : {}),
    ordinal,
    output: output ?? null,
    recordKind: "output",
    recordedAtMs: Date.now(),
    v: 1,
  });
  const durableRead = readTranscriptDurableReadRecord(
    input,
    ordinal,
    output,
    Date.now()
  );

  if (durableRead !== undefined) {
    await transcriptWriter?.writeEntry(durableRead);
  }

  return true;
};

const readStreamOutput = (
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

const writeTranscriptErrorOutput = async (
  input: string,
  ordinal: number,
  transcriptWriter: ReplTranscriptWriter | undefined
): Promise<boolean> => {
  if (input.length === 0) {
    return false;
  }

  await transcriptWriter?.writeEntry({
    ordinal,
    output: null,
    recordKind: "output",
    recordedAtMs: Date.now(),
    v: 1,
  });

  return true;
};

const renderError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const shouldUseAnsiColors = (
  stream: Pick<NodeJS.WriteStream, "isTTY">,
  env: Record<string, string | undefined>
): boolean => {
  if (env.NO_COLOR !== undefined) {
    return false;
  }

  const forceColor = env.FORCE_COLOR?.trim().toLowerCase();

  if (forceColor !== undefined) {
    return forceColor !== "0" && forceColor !== "false";
  }

  return stream.isTTY;
};

const runInteractiveShell = async (
  config: Parameters<typeof createReplShell>[0],
  transcriptWriter?: ReplTranscriptWriter
) => {
  const shell = createReplShell(config);
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  let interfaceClosed = false;

  rl.on("close", () => {
    interfaceClosed = true;
  });

  process.stdout.write(
    [
      "Tuvren REPL Host",
      `backend=${config.backend} provider=${config.providerMode}`,
      'Use ".help" to inspect the command tree.',
      "",
    ].join("\n")
  );

  rl.setPrompt("tuvren> ");
  rl.prompt();

  try {
    let ordinal = 0;

    for await (const line of rl) {
      const input = line.trim();
      let shouldPrompt = !process.stdin.readableEnded;
      const liveOutput = createLiveTurnWriter(
        (chunk) => {
          process.stdout.write(chunk);
        },
        {
          useAnsiColors: shouldUseAnsiColors(process.stdout, process.env),
        }
      );

      try {
        await writeTranscriptInput(input, ordinal, transcriptWriter);
        const transcriptEventRecorder = createTranscriptEventRecorder(
          input,
          ordinal,
          transcriptWriter
        );
        const canonicalEvents: TuvrenStreamEvent[] = [];
        const result = await runReplInput(shell, input, {
          onCanonicalEvent: (event) => {
            canonicalEvents.push(event);
            liveOutput.observe(event);
            transcriptEventRecorder.observe(event);
          },
        });
        await transcriptEventRecorder.flush();

        liveOutput.finish();

        const output = result.output ?? readStreamOutput(canonicalEvents);

        if (
          await writeTranscriptOutput(
            input,
            ordinal,
            output,
            result.exit === true,
            transcriptWriter
          )
        ) {
          ordinal += 1;
        }

        if (result.output !== undefined) {
          process.stdout.write(`${result.output}\n`);
        }

        if (result.exit === true) {
          shouldPrompt = false;
          break;
        }
      } catch (error: unknown) {
        liveOutput.finish();
        if (
          await writeTranscriptErrorOutput(input, ordinal, transcriptWriter)
        ) {
          ordinal += 1;
        }
        process.stderr.write(`${renderError(error)}\n`);
      }

      if (shouldPrompt && !interfaceClosed) {
        rl.prompt();
      }
    }
  } finally {
    rl.close();
  }
};

const createTranscriptBackendConfig = (
  config: ReplConfig
): ReplTranscriptBackendConfig => {
  switch (config.backend) {
    case "memory": {
      return { kind: "memory" };
    }
    case "postgres": {
      return {
        kind: "postgres",
        options: {
          database: config.postgresDatabase,
          schemaName: config.postgresSchemaName,
        },
      };
    }
    case "sqlite": {
      return {
        kind: "sqlite",
        options: {
          databasePath: config.sqlitePath,
        },
      };
    }
    default: {
      throw new Error(
        `unsupported transcript backend "${String(config.backend)}"`
      );
    }
  }
};

const createTranscriptHeader = (config: ReplConfig): ReplTranscriptHeader => ({
  config: {
    backend: createTranscriptBackendConfig(config),
    modelId: config.modelId,
    providerMode: config.providerMode,
    scenario: config.scenario,
    // Record the resolved Scope the runtime actually bound (ADR-0048,
    // KRT-BE008) so the transcript is honestly correlated even when the host
    // left the Scope unset and fell back to the single-scope default.
    scope: config.scope ?? DEFAULT_SCOPE,
    systemPrompt: config.systemPrompt,
  },
  recordKind: "header",
  recordedAtMs: Date.now(),
  runtimeVersion: REPL_RUNTIME_VERSION,
  v: 1,
});

const hasExplicitScenarioSelection = (
  env: Record<string, string | undefined>,
  argv: readonly string[]
): boolean => {
  if ((readReplEnv(env, "SCENARIO")?.trim().length ?? 0) > 0) {
    return true;
  }

  return argv.includes("--scenario");
};

const isHeadlessMode = (env: Record<string, string | undefined>): boolean =>
  env.TUVREN_REPL_MODE?.trim().toLowerCase() === "headless";

const isHeadlessFailureJsonl = (
  argv: readonly string[],
  env: Record<string, string | undefined>
): boolean =>
  argv.includes("--headless") ||
  argv.includes("--replay") ||
  isHeadlessMode(env);

const main = async (argv: readonly string[]): Promise<void> => {
  try {
    const options = parseCliOptions(argv);

    if (options.serveWs) {
      await runServeWsMode(options);
      return;
    }

    if (options.replayPath !== undefined) {
      const report = await replayReplTranscript(
        await readReplTranscriptFile(options.replayPath)
      );

      process.stdout.write(`${JSON.stringify(report)}\n`);

      if (report.status === "failed") {
        process.exitCode = 1;
      }

      return;
    }

    const config = loadReplConfig(process.env, options.configArgv);
    const headless = options.headless || isHeadlessMode(process.env);

    if (
      !headless &&
      hasExplicitScenarioSelection(process.env, options.configArgv)
    ) {
      const report = await runReplScenario(config);

      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

      if (!haveAllChecksPassed(report.checks)) {
        process.exitCode = 1;
      }

      return;
    }

    const transcriptWriter =
      options.recordPath === undefined
        ? undefined
        : await createReplTranscriptFileWriter({
            header: createTranscriptHeader(config),
            path: options.recordPath,
          });

    try {
      if (headless) {
        await runReplHeadlessMode({
          input: process.stdin,
          output: process.stdout,
          shell: createReplShell(config),
          streamEvents: options.streamJsonl,
          transcriptWriter,
        });
        return;
      }

      await runInteractiveShell(config, transcriptWriter);
    } finally {
      await transcriptWriter?.close();
    }
  } catch (error: unknown) {
    if (isHeadlessFailureJsonl(argv, process.env)) {
      process.stdout.write(
        `${JSON.stringify({
          error: {
            message: renderError(error),
          },
          ordinal: 0,
          output: null,
          recordKind: "output",
          recordedAtMs: Date.now(),
          v: 1,
        })}\n`
      );
    } else {
      process.stderr.write(`${renderError(error)}\n`);
    }

    process.exitCode = 1;
  }
};

await main(process.argv.slice(2));
