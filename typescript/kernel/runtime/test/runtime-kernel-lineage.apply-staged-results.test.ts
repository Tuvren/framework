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

import { describe, expect, test } from "bun:test";

import type {
  StagedResult,
  TurnTreeManifest,
  TurnTreeSchema,
} from "@tuvren/kernel-protocol";

import { applyStagedResultsToManifest } from "../src/lib/runtime-kernel-lineage.ts";

const SCHEMA: TurnTreeSchema = {
  incorporationRules: [
    { objectType: "message", targetPath: "messages" },
    { objectType: "summary", targetPath: "context.manifest" },
  ],
  paths: [
    { collection: "ordered", path: "messages" },
    { collection: "single", path: "context.manifest" },
  ],
  schemaId: "schema_apply_staged_results_test",
};

const stagedResult = (
  objectType: string,
  objectHash: string,
  timestamp: number
): StagedResult => ({
  objectHash,
  objectType,
  status: "completed",
  taskId: `task_${objectHash}`,
  timestamp,
});

const orderedMessages = (manifest: TurnTreeManifest): string[] => {
  const { messages } = manifest;
  if (!Array.isArray(messages)) {
    throw new TypeError("expected ordered messages");
  }
  return messages;
};

const countPrefixCopies = (prefix: string[]) => {
  let copies = 0;
  const track = (entries: string[]) =>
    new Proxy(entries, {
      get(target, key, receiver): unknown {
        if (typeof key === "string" && /^\d+$/u.test(key)) {
          copies += 1;
        }
        return Reflect.get(target, key, receiver);
      },
    });
  let messages = track(prefix);
  return {
    copies: () => copies,
    manifest: {
      "context.manifest": null,
      get messages() {
        return messages;
      },
      set messages(value: string[]) {
        messages = track(value);
      },
    },
  };
};

const HASH_A =
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HASH_B =
  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HASH_C = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

describe("applyStagedResultsToManifest", () => {
  test("appends ordered-path staged results without disturbing prior entries", () => {
    const original: string[] = [];
    const manifest: TurnTreeManifest = {
      "context.manifest": null,
      messages: original,
    };

    applyStagedResultsToManifest(SCHEMA, manifest, [
      stagedResult("message", HASH_A, 1),
    ]);
    const afterFirst = orderedMessages(manifest);
    expect(afterFirst).toEqual([HASH_A]);

    applyStagedResultsToManifest(SCHEMA, manifest, [
      stagedResult("message", HASH_B, 2),
    ]);
    const afterSecond = orderedMessages(manifest);
    expect(afterSecond).toEqual([HASH_A, HASH_B]);

    applyStagedResultsToManifest(SCHEMA, manifest, [
      stagedResult("message", HASH_C, 3),
    ]);
    const afterThird = orderedMessages(manifest);
    expect(afterThird).toEqual([HASH_A, HASH_B, HASH_C]);
    expect(original).toEqual([]);
    expect(afterFirst).toEqual([HASH_A]);
    expect(afterSecond).toEqual([HASH_A, HASH_B]);
  });

  for (const n of [32, 96]) {
    test.each([8, 16, 32, 64, 128])(
      `copies at most a linear number of entries for prefix ${n} and batch %i`,
      (m) => {
        const prefix = Array.from({ length: n }, () => HASH_A);
        const batch = Array.from({ length: m }, (_, index) =>
          stagedResult("message", HASH_B, index)
        );
        const control = countPrefixCopies(prefix);
        for (const result of batch) {
          control.manifest.messages = [
            ...control.manifest.messages,
            result.objectHash,
          ];
        }
        expect(control.copies()).toBe(m * n + (m * (m - 1)) / 2);
        expect(control.copies()).toBeGreaterThan(n + m);

        const measured = countPrefixCopies(prefix);
        applyStagedResultsToManifest(SCHEMA, measured.manifest, batch);
        expect(measured.copies()).toBeLessThanOrEqual(n + m);
        expect(measured.manifest.messages).toHaveLength(n + m);
      }
    );
  }

  test("preserves submission order and isolates paths sharing a caller's array", () => {
    const schema: TurnTreeSchema = {
      ...SCHEMA,
      incorporationRules: [
        ...SCHEMA.incorporationRules,
        { objectType: "reply", targetPath: "replies" },
      ],
      paths: [
        ...SCHEMA.paths,
        { collection: "ordered", path: "replies" },
        { collection: "ordered", path: "untouched" },
      ],
    };
    const prefix = [HASH_A];
    const manifest: TurnTreeManifest = {
      "context.manifest": null,
      messages: prefix,
      replies: prefix,
      untouched: prefix,
    };

    applyStagedResultsToManifest(schema, manifest, [
      stagedResult("message", HASH_B, 2),
      stagedResult("reply", HASH_A, 3),
      stagedResult("message", HASH_C, 4),
    ]);
    const { messages, replies } = manifest;
    applyStagedResultsToManifest(schema, manifest, [
      stagedResult("reply", HASH_B, 5),
      stagedResult("message", HASH_A, 6),
    ]);

    expect(manifest.messages).toEqual([HASH_A, HASH_B, HASH_C, HASH_A]);
    expect(manifest.replies).toEqual([HASH_A, HASH_A, HASH_B]);
    expect(manifest.untouched).toBe(prefix);
    expect(prefix).toEqual([HASH_A]);
    expect(messages).toEqual([HASH_A, HASH_B, HASH_C]);
    expect(replies).toEqual([HASH_A, HASH_A]);
  });

  test("never reorders or drops an existing ordered entry, regardless of staging batch size", () => {
    const manifest: TurnTreeManifest = {
      "context.manifest": null,
      messages: [],
    };
    const hashes = [HASH_A, HASH_B, HASH_C];
    let previous: string[] = [];

    for (const hash of hashes) {
      applyStagedResultsToManifest(SCHEMA, manifest, [
        stagedResult("message", hash, hashes.indexOf(hash)),
      ]);
      const current = orderedMessages(manifest);
      expect(current.length).toBe(previous.length + 1);
      expect(current.slice(0, previous.length)).toEqual(previous);
      previous = current;
    }
  });

  test("single-collection paths are replaced (last-write-wins), not appended", () => {
    const manifest: TurnTreeManifest = {
      "context.manifest": null,
      messages: [],
    };

    applyStagedResultsToManifest(SCHEMA, manifest, [
      stagedResult("summary", HASH_A, 1),
    ]);
    expect(manifest["context.manifest"]).toBe(HASH_A);

    applyStagedResultsToManifest(SCHEMA, manifest, [
      stagedResult("summary", HASH_B, 2),
    ]);
    expect(manifest["context.manifest"]).toBe(HASH_B);
  });

  test("rejects a staged result whose objectType has no incorporation rule", () => {
    const manifest: TurnTreeManifest = {
      "context.manifest": null,
      messages: [],
    };

    expect(() => {
      applyStagedResultsToManifest(SCHEMA, manifest, [
        stagedResult("unmapped-type", HASH_A, 1),
      ]);
    }).toThrow();
  });
});
