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

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { InputSignal } from "@tuvren/core/execution";
import type {
  TuvrenModelResponse,
  TuvrenProvider,
} from "@tuvren/core/provider";

import { createMemoryBackend } from "../../kernel/backends/memory/src/index.ts";
import type { PostgresBackendOptions } from "../../kernel/backends/postgres/src/index.ts";
import {
  createPostgresBackend,
  destroyPostgresBackend,
} from "../../kernel/backends/postgres/src/index.ts";
import { createSqliteBackend } from "../../kernel/backends/sqlite/src/index.ts";
import type { RuntimeBackend } from "../../kernel/protocol/src/index.ts";
import { createReActRunner } from "../../runners/react/src/index.ts";
// ADR-0057: createTuvren is now the @tuvren/sdk composition entrypoint, and it
// accepts constructed instances only. The adapter — not createTuvren — owns the
// plan's string backend selector → instance mapping.
import { createTuvren } from "../../sdk/src/index.ts";

interface AdapterProjection {
  events?: readonly unknown[];
  evidence?: Record<string, unknown>;
  result?: unknown;
  state?: Record<string, unknown>;
}

const BATTERIES_INCLUDED_MOCK_RESPONSE = {
  finishReason: "stop",
  parts: [{ text: "batteries-included-ok", type: "text" }],
  usage: { inputTokens: 5, outputTokens: 3 },
} satisfies TuvrenModelResponse;

const fromSynchronous = <Argument, Value>(
  operation: (argument: Argument) => Value
): ((argument: Argument) => Promise<Value>) =>
  Promise.try.bind<
    typeof Promise,
    [(argument: Argument) => Value],
    [Argument],
    Promise<Value>
  >(Promise, operation);

const createScenarioProvider = (
  responses: readonly TuvrenModelResponse[]
): TuvrenProvider => {
  let responseIndex = 0;

  return {
    generate: fromSynchronous((_prompt: unknown): TuvrenModelResponse => {
      const response = responses[responseIndex] ?? responses.at(-1);

      if (response === undefined) {
        throw new Error("runner scenario must provide at least one response");
      }

      responseIndex += 1;
      return structuredClone(response);
    }),
    id: "provider",
    async *stream() {
      yield* [];
    },
  };
};

const textSignal = (text: string): InputSignal => ({
  parts: [{ text, type: "text" }],
});

const collectValues = async <T>(values: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];

  for await (const value of values) {
    collected.push(value);
  }

  return collected;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readBackendKind = (input: unknown): string => {
  if (!isRecord(input)) {
    return "memory";
  }
  const { checkInput } = input;
  if (!isRecord(checkInput)) {
    return "memory";
  }
  const { backend } = checkInput;
  return typeof backend === "string" ? backend : "memory";
};

const buildBackendSpec = (
  kind: string
): {
  backendSpec: RuntimeBackend;
  cleanupPath: string | undefined;
  cleanupBackend: (() => Promise<void>) | undefined;
} => {
  switch (kind) {
    case "memory": {
      return {
        backendSpec: createMemoryBackend({
          asyncContext: new AsyncLocalStorage(),
        }),
        cleanupBackend: undefined,
        cleanupPath: undefined,
      };
    }
    case "sqlite": {
      const dir = path.join(tmpdir(), `tuvren-bi-${randomUUID()}`);
      const databasePath = path.join(dir, "kernel.sqlite");
      return {
        backendSpec: createSqliteBackend({ databasePath }),
        cleanupBackend: undefined,
        cleanupPath: dir,
      };
    }
    case "postgres": {
      if (process.env.PGHOST === undefined) {
        throw new Error(
          "batteries-included.lifecycle postgres: PGHOST is not set. " +
            "Start the devenv postgres service before running this conformance lane."
        );
      }
      const schemaName = `bi_${randomUUID().replaceAll("-", "_")}`;
      const pgOptions: PostgresBackendOptions = {
        database: process.env.PGDATABASE ?? "tuvren_runtime",
        host: process.env.PGHOST,
        password: process.env.PGPASSWORD,
        port:
          process.env.PGPORT === undefined
            ? undefined
            : Number(process.env.PGPORT),
        schemaName,
        username: process.env.PGUSER,
      };
      return {
        backendSpec: createPostgresBackend(pgOptions),
        cleanupBackend: destroyPostgresBackend.bind(undefined, pgOptions),
        cleanupPath: undefined,
      };
    }
    default: {
      throw new Error(
        `batteries-included.lifecycle: unknown backend kind "${kind}"`
      );
    }
  }
};

const runBatteriesIncludedLifecycle = async (
  input: unknown
): Promise<AdapterProjection> => {
  const backendKind = readBackendKind(input);
  const { backendSpec, cleanupPath, cleanupBackend } =
    buildBackendSpec(backendKind);
  const provider = createScenarioProvider([BATTERIES_INCLUDED_MOCK_RESPONSE]);

  const instance = await createTuvren({
    backend: backendSpec,
    provider,
    runner: createReActRunner({ providerCallMode: "generate" }),
  });

  let turnCompleted = false;
  let messagesRead = false;
  let messageCount = 0;

  try {
    const { threadId, branchId } = await instance.runtime.createThread({});

    const handle = instance.orchestration.executeTurn({
      agent: "agent",
      branchId,
      signal: textSignal("run"),
      threadId,
    });

    const eventsPromise = collectValues(handle.allEvents());
    const result = await handle.awaitResult();
    await eventsPromise;
    turnCompleted = result.status === "completed";

    const read = await instance.runtime.readBranchMessages({ branchId });
    messagesRead = true;
    messageCount = read.messages.length;
  } finally {
    await instance[Symbol.asyncDispose]();
    if (cleanupPath !== undefined) {
      await rm(cleanupPath, { force: true, recursive: true });
    }
    if (cleanupBackend !== undefined) {
      await cleanupBackend();
    }
  }

  return {
    result: {
      batteriesIncluded: {
        lifecycle: {
          backend: backendKind,
          constructed: true,
          disposed: true,
          messageCount,
          messagesRead,
          turnCompleted,
        },
      },
    },
  };
};

export const createFrameworkAdapterBatteriesIncluded = (): {
  runBatteriesIncludedLifecycle: (input: unknown) => Promise<AdapterProjection>;
} => ({ runBatteriesIncludedLifecycle });
