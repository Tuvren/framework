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

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import {
  parseReplTranscriptRecord,
  serializeReplTranscriptRecord,
} from "../src/lib/repl-transcript.js";
import type { ReplTranscriptRecord } from "../src/lib/repl-transcript.js";
import { runCliProcess } from "./repl-cli-process.js";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const recording = (
  stdin: string | ((directory: string) => string),
  provider = "fixture",
  options: { argv?: string[]; pgDatabase?: string } = {}
) => {
  let directory: string;
  let records: ReplTranscriptRecord[];

  beforeAll(async () => {
    directory = await mkdtemp(nodePath.join(tmpdir(), "tuvren-replay-"));
    const path = nodePath.join(directory, "session.jsonl");
    const result = await runCliProcess({
      argv: [
        "--headless",
        "--backend",
        "memory",
        "--provider",
        provider,
        ...(options.argv ?? []),
        "--record",
        path,
      ],
      envOverrides: {
        HOME: nodePath.join(directory, "record-home"),
        NODE_OPTIONS: undefined,
        PGDATABASE: options.pgDatabase,
        TMPDIR: directory,
      },
      stdin: typeof stdin === "string" ? stdin : stdin(directory),
    });
    if (result.exitCode !== 0 || result.stderr !== "") {
      throw new Error(`recording failed: ${result.stderr} ${result.stdout}`);
    }
    const contents = await readFile(path, "utf-8");
    records = contents.trimEnd().split("\n").map(parseReplTranscriptRecord);
  });

  afterAll(async () => {
    await rm(directory, { force: true, recursive: true });
  });

  const output = (ordinal: number): Record<string, unknown> => {
    const entry = records.find(
      (record) => record.recordKind === "output" && record.ordinal === ordinal
    );
    const value: unknown =
      entry?.recordKind === "output" && entry.output !== null
        ? JSON.parse(entry.output)
        : undefined;
    if (!isObject(value)) {
      throw new Error(`expected JSON object at ordinal ${ordinal}`);
    }
    return value;
  };

  const replay = async (
    edit?: (
      record: ReplTranscriptRecord
    ) => ReplTranscriptRecord | ReplTranscriptRecord[]
  ) => {
    const path = nodePath.join(
      directory,
      edit ? "edited.jsonl" : "session.jsonl"
    );
    if (edit) {
      await writeFile(
        path,
        `${records.flatMap(edit).map(serializeReplTranscriptRecord).join("\n")}\n`
      );
    }
    return await runCliProcess({
      argv: ["--replay", path],
      envOverrides: {
        HOME: nodePath.join(directory, "replay-home"),
        NODE_OPTIONS: undefined,
        TMPDIR: directory,
      },
    });
  };

  return { header: () => records[0], output, replay };
};

const runtimeVersion = async (): Promise<string> => {
  const manifest: unknown = JSON.parse(
    await readFile(
      new URL("../../../runtime/package.json", import.meta.url),
      "utf-8"
    )
  );
  if (!isObject(manifest) || typeof manifest.version !== "string") {
    throw new Error("missing runtime version");
  }
  return `@tuvren/runtime@${manifest.version}`;
};

const expectMismatch = (
  result: Awaited<ReturnType<typeof runCliProcess>>,
  ordinal: number
): void => {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    deterministicAsserted: true,
    mismatches: [{ ordinal, recordKind: "output" }],
    status: "failed",
  });
};

describe("CLI transcript replay across active identities", () => {
  const session = recording(
    ".thread new\n.status\n.thread new\n.status\n.branch fork\n.status\n",
    "fixture",
    { argv: ["--postgres-database", "otherdb"] }
  );

  test("matches both threads and changes only the active branch on fork", async () => {
    const first = session.output(0);
    const second = session.output(2);
    const fork = session.output(4);
    for (const thread of [first, second, fork]) {
      expect(thread.threadId).toBeString();
      expect(thread.branchId).toBeString();
    }
    expect(second.threadId).not.toBe(first.threadId);
    expect(fork.threadId).toBe(second.threadId);
    expect(new Set([first.branchId, second.branchId, fork.branchId]).size).toBe(
      3
    );
    expect(session.output(1)).toMatchObject({
      activeThreadId: first.threadId,
      activeBranchId: first.branchId,
      postgresDatabase: "otherdb",
    });
    expect(session.output(3)).toMatchObject({
      activeThreadId: second.threadId,
      activeBranchId: second.branchId,
    });
    expect(session.output(5)).toEqual({
      ...session.output(3),
      activeBranchId: fork.branchId,
    });

    const result = await session.replay();
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      backend: { kind: "memory" },
      deterministicAsserted: true,
      inputCount: 6,
      mismatches: [],
      nonDeterministicRecorded: false,
      providerMode: "fixture",
      status: "passed",
      warnings: [],
    });
    expect(result.exitCode).toBe(0);
  });

  test.each([
    { field: "activeThreadId", from: 1, ordinal: 3 },
    { field: "activeBranchId", from: 3, ordinal: 5 },
    { field: "threadId", from: 0, ordinal: 2 },
    { field: "branchId", from: 2, ordinal: 4 },
  ])(
    "rejects a reused $field at ordinal $ordinal",
    async ({ field, from, ordinal }) => {
      const output = JSON.stringify({
        ...session.output(ordinal),
        [field]: session.output(from)[field],
      });
      const result = await session.replay((record) =>
        record.recordKind === "output" && record.ordinal === ordinal
          ? { ...record, output }
          : record
      );
      expectMismatch(result, ordinal);
    }
  );

  test("rejects a previously absent inactive setting on a later status", async () => {
    const output = JSON.stringify({
      ...session.output(3),
      sqlitePath: "added.sqlite",
    });
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 3
        ? { ...record, output }
        : record
    );
    expectMismatch(result, 3);
  });

  test("rejects a second name for the same live thread only at its substitution", async () => {
    const output = JSON.stringify({
      ...session.output(1),
      activeThreadId: "unseen",
    });
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 1
        ? { ...record, output }
        : record
    );
    expectMismatch(result, 1);
  });

  test("records the runtime build identity", async () => {
    expect(session.header()).toMatchObject({
      runtimeVersion: await runtimeVersion(),
      v: 1,
    });
  });

  test("warns with both versions but passes a historical header", async () => {
    const historical = "@tuvren/runtime@0.0.0";
    const result = await session.replay((record) =>
      record.recordKind === "header"
        ? { ...record, runtimeVersion: historical }
        : record
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mismatches: [],
      status: "passed",
      warnings: [
        `transcript runtimeVersion ${historical} differs from ${await runtimeVersion()}`,
      ],
    });
  });
});

describe("CLI inactive backend replay", () => {
  const session = recording(
    ".thread new\n.status my-project\n.status\n.backend sqlite\n.status\n.backend memory\n.status\n",
    "ai-sdk-mock",
    {
      pgDatabase: "otherdb",
    }
  );

  test.each([
    { field: "postgresDatabase", ordinal: 2 },
    { field: "postgresDatabase", ordinal: 4 },
    { field: "postgresDatabase", ordinal: 6 },
    { field: "postgresSchemaName", ordinal: 6 },
    { field: "sqlitePath", ordinal: 6 },
  ])(
    "rejects changed inactive $field at ordinal $ordinal",
    async ({ field, ordinal }) => {
      const output = JSON.stringify({
        ...session.output(ordinal),
        [field]: "changed",
      });
      const result = await session.replay((record) =>
        record.recordKind === "output" && record.ordinal === ordinal
          ? { ...record, output }
          : record
      );
      expectMismatch(result, ordinal);
    }
  );

  test("replays historical status without the recording's PGDATABASE", async () => {
    expect(session.output(1).postgresDatabase).toBe("otherdb");
    expect(session.output(4).postgresDatabase).toBe("otherdb");
    expect(session.output(6)).not.toHaveProperty("postgresDatabase");
    const result = await session.replay();
    expect(JSON.parse(result.stdout)).toMatchObject({
      backend: { kind: "memory" },
      deterministicAsserted: true,
      mismatches: [],
      providerMode: "ai-sdk-mock",
      status: "passed",
    });
    expect(result.exitCode).toBe(0);
  });
});

describe("CLI historical command dispatch", () => {
  const session = recording(
    ".thread new my-project\n.thread show my-project\n.branch fork my-project\n.status my-project\n",
    "fixture",
    { argv: ["--postgres-schema", "auto", "--sqlite-path", "auto"] }
  );

  test("replays commands with trailing words ignored by the shell", async () => {
    expect(session.output(3).postgresSchemaName).toBeString();
    expect(session.output(3).sqlitePath).toBeString();
    const result = await session.replay((record) =>
      record.recordKind === "header"
        ? { ...record, runtimeVersion: "@tuvren/runtime@0.0.0" }
        : record
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      inputCount: 4,
      mismatches: [],
      status: "passed",
    });
  });
});

describe("CLI SQLite path replay", () => {
  const session = recording(
    (directory) =>
      `.backend sqlite auto\n.thread new\n.status my-project\n.backend sqlite "${nodePath.join(directory, "chosen path.sqlite")}"\n.status\n`,
    "ai-sdk-mock"
  );

  test("matches a regenerated SQLite path in historical status", async () => {
    expect(session.output(0).sqlitePath).toBeString();
    expect(session.output(2).sqlitePath).toBe(session.output(0).sqlitePath);
    const result = await session.replay((record) =>
      record.recordKind === "header"
        ? { ...record, runtimeVersion: "@tuvren/runtime@0.0.0" }
        : record
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mismatches: [],
      status: "passed",
    });
  });

  test("rejects a changed user-selected SQLite path after automatic selection", async () => {
    expect(session.output(4).sqlitePath).toBe(session.output(3).sqlitePath);
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 4
        ? {
            ...record,
            output: JSON.stringify({
              ...session.output(4),
              sqlitePath: session.output(0).sqlitePath,
            }),
          }
        : record
    );
    expectMismatch(result, 4);
  });
});

describe("CLI historical PostgreSQL schema replay", () => {
  const session = recording(
    ".backend postgres tuvren_runtime auto\n.status my-project\n",
    "ai-sdk-mock"
  );

  test.each(["postgresDatabase", "postgresSchemaName"])(
    "control: rejects changed active %s after switching from memory",
    async (field) => {
      const output = JSON.stringify({
        ...session.output(1),
        [field]: "changed",
      });
      const result = await session.replay((record) =>
        record.recordKind === "output" && record.ordinal === 1
          ? { ...record, output }
          : record
      );
      expectMismatch(result, 1);
    }
  );

  test("matches a regenerated PostgreSQL schema in historical status", async () => {
    expect(session.output(0).postgresSchemaName).toBeString();
    expect(session.output(1).postgresSchemaName).toBe(
      session.output(0).postgresSchemaName
    );
    const result = await session.replay((record) =>
      record.recordKind === "header"
        ? { ...record, runtimeVersion: "@tuvren/runtime@0.0.0" }
        : record
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      deterministicAsserted: true,
      inputCount: 2,
      mismatches: [],
      providerMode: "ai-sdk-mock",
      status: "passed",
    });
    expect(result.exitCode).toBe(0);
  });
});

describe("CLI PostgreSQL schema replay", () => {
  const session = recording(
    '.backend postgres tuvren_runtime "auto"\n.status\n.status my-project\n.backend postgres tuvren_runtime chosen_schema\n.status\n'
  );

  test.each([3, 4])(
    "rejects a changed user-selected PostgreSQL schema only at ordinal %i",
    async (ordinal) => {
      expect(session.output(ordinal).postgresSchemaName).toBe("chosen_schema");
      const result = await session.replay((record) =>
        record.recordKind === "output" && record.ordinal === ordinal
          ? {
              ...record,
              output: JSON.stringify({
                ...session.output(ordinal),
                postgresSchemaName: session.output(0).postgresSchemaName,
              }),
            }
          : record
      );
      expectMismatch(result, ordinal);
    }
  );
});

describe("CLI deterministic payload replay", () => {
  const session = recording(
    "User text\n.messages show\n.events show\n.thread new\n"
  );

  test("control: replays the original message output", async () => {
    const result = await session.replay();
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      inputCount: 4,
      mismatches: [],
      status: "passed",
    });
  });

  test("rejects a changed root tree hash on first observation", async () => {
    const thread = session.output(3);
    const rootTurnTreeHash = "a".repeat(64);
    expect(thread.rootTurnTreeHash).not.toBe(rootTurnTreeHash);
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 3
        ? { ...record, output: JSON.stringify({ ...thread, rootTurnTreeHash }) }
        : record
    );
    expectMismatch(result, 3);
  });

  test("rejects uppercase checkpoint and short root node hashes", async () => {
    const result = await session.replay((record) => {
      if (
        record.recordKind === "stream-event" &&
        record.event.type === "state.checkpoint" &&
        record.event.iterationCount === 0
      ) {
        return parseReplTranscriptRecord(
          JSON.stringify({
            ...record,
            event: { ...record.event, turnNodeHash: "A".repeat(64) },
          })
        );
      }
      if (record.recordKind === "output" && record.ordinal === 3) {
        return {
          ...record,
          output: JSON.stringify({
            ...session.output(3),
            rootTurnNodeHash: "a".repeat(63),
          }),
        };
      }
      return record;
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mismatches: [
        { ordinal: 0, recordKind: "stream-event" },
        { ordinal: 3, recordKind: "output" },
      ],
      status: "failed",
    });
  });

  test("rejects a missing stream timestamp and an invalid .events show timestamp", async () => {
    const result = await session.replay((record) => {
      if (
        record.recordKind === "stream-event" &&
        record.event.type === "turn.start"
      ) {
        return parseReplTranscriptRecord(
          JSON.stringify({
            ...record,
            event: { ...record.event, timestamp: undefined },
          })
        );
      }
      if (
        record.recordKind !== "output" ||
        record.ordinal !== 2 ||
        record.output === null
      ) {
        return record;
      }
      const events: unknown = JSON.parse(record.output);
      if (!Array.isArray(events) || !isObject(events[0])) {
        throw new Error("expected a captured event");
      }
      events[0].timestamp = "not-an-epoch";
      return { ...record, output: JSON.stringify(events) };
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mismatches: [
        { ordinal: 0, recordKind: "stream-event" },
        { ordinal: 2, recordKind: "output" },
      ],
      status: "failed",
    });
  });

  test("rejects a nested user threadId without changing durable-read evidence", async () => {
    const result = await session.replay((record) => {
      if (
        record.recordKind !== "output" ||
        record.ordinal !== 1 ||
        record.output === null
      ) {
        return record;
      }
      const messages: unknown = JSON.parse(record.output);
      if (
        !Array.isArray(messages) ||
        !isObject(messages[0]) ||
        messages[0].role !== "user"
      ) {
        throw new Error("expected a user message");
      }
      messages[0].threadId = "substituted-user-data";
      return { ...record, output: JSON.stringify(messages) };
    });
    expectMismatch(result, 1);
  });
});

describe("CLI non-deterministic replay", () => {
  const session = recording(
    ".turn start streaming\n.turn await\n.backend memory\n.turn start streaming\n.turn await\n.status\n" +
      ".backend memory\n.turn start streaming\n.turn await\n.branch fork\n.status\n" +
      ".backend memory\nUser text\n.status\n.thread show\n.branch fork\n",
    "ai-sdk-mock"
  );

  test.each([
    { active: "activeThreadId", id: "threadId" },
    { active: "activeBranchId", id: "branchId" },
  ])(
    "rejects an earlier $active after a provider turn",
    async ({ active, id }) => {
      const earlier = session.output(0)[id];
      expect(earlier).toBeString();
      expect(session.output(3)[id]).not.toBe(earlier);
      expect(session.output(5)[active]).toBe(session.output(3)[id]);
      const output = JSON.stringify({
        ...session.output(5),
        [active]: earlier,
      });
      const result = await session.replay((record) =>
        record.recordKind === "output" && record.ordinal === 5
          ? { ...record, output }
          : record
      );
      expectMismatch(result, 5);
    }
  );

  test("rejects reusing the provider turn branch in both fork and status", async () => {
    const { branchId } = session.output(7);
    expect(branchId).toBeString();
    expect(session.output(9).branchId).not.toBe(branchId);
    const result = await session.replay((record) => {
      if (record.recordKind !== "output") {
        return record;
      }
      if (record.ordinal === 9) {
        return {
          ...record,
          output: JSON.stringify({ ...session.output(9), branchId }),
        };
      }
      if (record.ordinal === 10) {
        return {
          ...record,
          output: JSON.stringify({
            ...session.output(10),
            activeBranchId: branchId,
          }),
        };
      }
      return record;
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      deterministicAsserted: true,
      mismatches: [
        { ordinal: 9, recordKind: "output" },
        { ordinal: 10, recordKind: "output" },
      ],
      nonDeterministicRecorded: true,
      status: "failed",
    });
  });

  test("checks status against the thread from a freeform provider event", async () => {
    const output = JSON.stringify({
      ...session.output(13),
      activeThreadId: "unseen",
    });
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 13
        ? { ...record, output }
        : record
    );
    expectMismatch(result, 13);
  });

  const replayExtraIteration = async (stale: boolean) => {
    let penultimate: string | undefined;
    const head = session.output(14).headTurnNodeHash;
    return await session.replay((record) => {
      if (record.recordKind === "stream-event" && record.ordinal === 12) {
        const { event } = record;
        if (event.type === "iteration.start") {
          const { source, timestamp } = event;
          const tool = {
            callId: "search-docs",
            name: "search",
            input: { query: "docs" },
          };
          return [
            event,
            { type: "tool.start", ...tool },
            {
              type: "tool.result",
              callId: tool.callId,
              name: tool.name,
              output: { hits: [] },
            },
            {
              type: "state.checkpoint",
              iterationCount: 1,
              turnNodeHash: "a".repeat(64),
            },
            { type: "iteration.end", iterationCount: 1 },
            { ...event, iterationCount: 2 },
          ].map((entry) =>
            parseReplTranscriptRecord(
              JSON.stringify({
                ...record,
                event: { source, timestamp, ...entry },
              })
            )
          );
        }
        if (
          event.type === "state.checkpoint" &&
          event.iterationCount === 1 &&
          event.turnNodeHash !== head
        ) {
          penultimate = event.turnNodeHash;
        }
        if (
          event.type === "iteration.end" ||
          (event.type === "state.checkpoint" && event.iterationCount === 1)
        ) {
          return { ...record, event: { ...event, iterationCount: 2 } };
        }
      }
      if (
        stale &&
        record.recordKind === "output" &&
        (record.ordinal === 14 || record.ordinal === 15)
      ) {
        if (penultimate === undefined) {
          throw new Error("missing intermediate checkpoint");
        }
        return {
          ...record,
          output: JSON.stringify({
            ...session.output(record.ordinal),
            headTurnNodeHash: penultimate,
          }),
        };
      }
      return record;
    });
  };

  test("matches the final head despite an extra recorded tool iteration", async () => {
    const result = await replayExtraIteration(false);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      deterministicAsserted: true,
      mismatches: [],
      nonDeterministicRecorded: true,
      status: "passed",
    });
  });

  test("rejects the penultimate checkpoint in thread show and fork after an extra iteration", async () => {
    const result = await replayExtraIteration(true);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mismatches: [
        { ordinal: 14, recordKind: "output" },
        { ordinal: 15, recordKind: "output" },
      ],
      status: "failed",
    });
  });

  test("records a changed provider response but still asserts status", async () => {
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 12
        ? { ...record, output: "different provider response" }
        : record
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      deterministicAsserted: true,
      inputCount: 16,
      mismatches: [],
      nonDeterministicRecorded: true,
      providerMode: "ai-sdk-mock",
      status: "passed",
    });
  });
});
