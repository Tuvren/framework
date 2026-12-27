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

const recording = (stdin: string, provider = "fixture") => {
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
        "--record",
        path,
      ],
      envOverrides: {
        HOME: nodePath.join(directory, "record-home"),
        NODE_OPTIONS: undefined,
      },
      stdin,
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
    edit?: (record: ReplTranscriptRecord) => ReplTranscriptRecord
  ) => {
    const path = nodePath.join(
      directory,
      edit ? "edited.jsonl" : "session.jsonl"
    );
    if (edit) {
      await writeFile(
        path,
        `${records.map(edit).map(serializeReplTranscriptRecord).join("\n")}\n`
      );
    }
    return await runCliProcess({
      argv: ["--replay", path],
      envOverrides: {
        HOME: nodePath.join(directory, "replay-home"),
        NODE_OPTIONS: undefined,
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
    ".thread new\n.status\n.thread new\n.status\n.branch fork\n.status\n"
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
    expect(result.exitCode).toBe(0);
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

describe("CLI deterministic payload replay", () => {
  const session = recording("User text\n.messages show\n");

  test("control: replays the original message output", async () => {
    const result = await session.replay();
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      inputCount: 2,
      mismatches: [],
      status: "passed",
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
  const session = recording("User text\n.status\n", "ai-sdk-mock");

  test("records a changed provider response but still asserts status", async () => {
    const result = await session.replay((record) =>
      record.recordKind === "output" && record.ordinal === 0
        ? { ...record, output: "different provider response" }
        : record
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      deterministicAsserted: true,
      inputCount: 2,
      mismatches: [],
      nonDeterministicRecorded: true,
      providerMode: "ai-sdk-mock",
      status: "passed",
    });
  });
});
