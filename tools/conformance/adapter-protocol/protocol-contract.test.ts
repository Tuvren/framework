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
import { readFile } from "node:fs/promises";

import { createMemoryAuthoritySource } from "../harness/core/authority-source.ts";
import type { SyncAuthoritySource } from "../harness/core/authority-source.ts";
import {
  MISMATCHED_PARAMETER_FRAMES,
  PINNED_0_1_0_REQUESTS,
  PINNED_0_2_0_MANIFEST,
  PINNED_0_2_0_NOTIFICATIONS,
  PINNED_0_2_0_REQUESTS,
  PINNED_0_2_0_RESULTS,
} from "./pinned-contracts.ts";
import {
  ADAPTER_PROTOCOL_SCHEMA_PATHS,
  assertAdapterProtocolContracts,
  findAdapterManifests,
  validateAdapterDefinition,
  validateAdapterFrame,
  validateAdapterManifest,
  createAdapterProtocolSchemaValidation,
  readAdapterProtocolSchemaDocuments,
  readAdapterProtocolSchemaDocumentsSync,
} from "./protocol-contract.ts";

const methodsOf = (frames: readonly { method: string }[]): string[] =>
  frames.map((frame) => frame.method).toSorted();

test("in-memory adapter protocol schemas match the Node driver validation", async () => {
  const memory = createMemoryAuthoritySource(
    Object.fromEntries(
      await Promise.all(
        Object.values(ADAPTER_PROTOCOL_SCHEMA_PATHS).map(async (path) => [
          path,
          await readFile(path, "utf-8"),
        ])
      )
    )
  );
  const validation = createAdapterProtocolSchemaValidation(
    await readAdapterProtocolSchemaDocuments(memory)
  );
  const frame = PINNED_0_2_0_REQUESTS[0];
  if (frame === undefined) {
    throw new Error("missing pinned protocol frame");
  }

  expect(validateAdapterFrame("request", frame, validation)).toEqual(
    validateAdapterFrame("request", frame)
  );
  expect(validateAdapterManifest(PINNED_0_2_0_MANIFEST, validation)).toEqual(
    validateAdapterManifest(PINNED_0_2_0_MANIFEST)
  );
  expect(() => assertAdapterProtocolContracts(validation)).not.toThrow();
});

test("protocol definitions reject inherited registry properties", () => {
  for (const name of [
    "constructor",
    "toString",
    "__proto__",
    "hasOwnProperty",
  ]) {
    expect(() => validateAdapterDefinition(name, {})).toThrow(
      `adapter protocol schema has no definition ${name}`
    );
  }
});

test("schema readers diagnose protocol authority before the adapter manifest", async () => {
  // The legacy composition shape-checked protocol.schema.json first, so
  // missing or malformed authority must keep naming the protocol schema ahead
  // of the manifest schema in both the asynchronous and synchronous readers.
  const missing = createMemoryAuthoritySource({});
  await expect(readAdapterProtocolSchemaDocuments(missing)).rejects.toThrow(
    ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol
  );
  expect(() => readAdapterProtocolSchemaDocumentsSync(missing)).toThrow(
    ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol
  );

  const corrupt = (id: string): never => {
    throw new Error(`corrupt authority read: ${id}`);
  };
  const corrupting: SyncAuthoritySource = {
    readBytes: (id) => corrupt(id),
    readBytesSync: (id) => corrupt(id),
    readText: (id) => corrupt(id),
    readTextSync: (id) => corrupt(id),
  };
  await expect(readAdapterProtocolSchemaDocuments(corrupting)).rejects.toThrow(
    `corrupt authority read: ${ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol}`
  );
  expect(() => readAdapterProtocolSchemaDocumentsSync(corrupting)).toThrow(
    `corrupt authority read: ${ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol}`
  );

  // A syntactically valid but shape-invalid protocol schema must still win
  // over a malformed manifest: both readers validate the protocol shape and
  // its $id before the manifest document is read or parsed. The malformed
  // manifest JSON below would throw a SyntaxError if it were reached first,
  // so these assertions are decisive about diagnostic precedence.
  const malformedManifest = "{";
  for (const [label, protocolText, message] of [
    [
      "a non-object protocol schema",
      "null",
      "protocol.schema.json must contain a JSON Schema object",
    ],
    [
      "a protocol schema object without an $id",
      "{}",
      "protocol.schema.json must declare an $id",
    ],
  ] as const) {
    const mixed = createMemoryAuthoritySource({
      [ADAPTER_PROTOCOL_SCHEMA_PATHS.protocol]: protocolText,
      [ADAPTER_PROTOCOL_SCHEMA_PATHS.adapterManifest]: malformedManifest,
    });
    await expect(
      readAdapterProtocolSchemaDocuments(mixed),
      `async reader with ${label}`
    ).rejects.toThrow(message);
    expect(
      () => readAdapterProtocolSchemaDocumentsSync(mixed),
      `sync reader with ${label}`
    ).toThrow(message);
  }
});

describe("adapter protocol 0.1.0 compatibility", () => {
  test("covers and accepts every 0.1.0 request", () => {
    expect(methodsOf(PINNED_0_1_0_REQUESTS)).toEqual(
      [
        "createInstance",
        "destroyInstance",
        "dispatch",
        "events",
        "initialize",
        "inspectState",
        "shutdown",
      ].toSorted()
    );

    for (const frame of PINNED_0_1_0_REQUESTS) {
      expect(validateAdapterFrame("request", frame)).toEqual([]);
    }
  });

  test("accepts every checked-in adapter manifest", async () => {
    const manifests = await findAdapterManifests();

    expect(manifests.length).toBeGreaterThan(0);
    await Promise.all(
      manifests.map(async (manifestPath) => {
        const manifest: unknown = JSON.parse(
          await readFile(manifestPath, "utf-8")
        );
        expect(validateAdapterManifest(manifest)).toEqual([]);
      })
    );
  });

  test("accepts 0.1.0 capabilities without the 0.2.0 fields", () => {
    expect(
      validateAdapterDefinition("AdapterCapabilities", {
        adapterId: "a",
        capabilities: [],
        packetId: "p",
        planVersion: "0.1.0",
      })
    ).toEqual([]);
  });
});

describe("adapter protocol 0.2.0", () => {
  test("clock source server is available only for backend without nowMs", () => {
    for (const params of [
      { instance: "i", domain: "backend", source: "server" },
      { instance: "i", domain: "backend", source: "injected", nowMs: 12 },
      { instance: "i", domain: "worker", nowMs: 12 },
    ]) {
      expect(validateAdapterDefinition("SetClockParams", params)).toEqual([]);
    }
    for (const params of [
      { instance: "i", domain: "worker", source: "server" },
      { instance: "i", domain: "backend", source: "server", nowMs: 12 },
      { instance: "i", domain: "backend", source: "injected" },
      { instance: "i", domain: "backend" },
    ]) {
      expect(validateAdapterDefinition("SetClockParams", params)).not.toEqual(
        []
      );
    }
  });
  test("covers and accepts every pinned request", () => {
    expect(methodsOf(PINNED_0_2_0_REQUESTS)).toEqual(
      [
        "armFault",
        "awaitOperation",
        "cancelOperation",
        "createInstance",
        "openInstance",
        "pull",
        "setClock",
        "startOperation",
        "subscribe",
      ].toSorted()
    );

    for (const frame of PINNED_0_2_0_REQUESTS) {
      expect(validateAdapterFrame("request", frame)).toEqual([]);
    }
  });

  test("covers and accepts every pinned notification", () => {
    expect(methodsOf(PINNED_0_2_0_NOTIFICATIONS)).toEqual(
      ["event", "eventsEnd", "faultReached"].toSorted()
    );

    for (const frame of PINNED_0_2_0_NOTIFICATIONS) {
      expect(validateAdapterFrame("notification", frame)).toEqual([]);
    }
  });

  test("accepts every pinned result shape", () => {
    for (const [definition, value] of PINNED_0_2_0_RESULTS) {
      expect(validateAdapterDefinition(definition, value)).toEqual([]);
    }
  });

  test.each(MISMATCHED_PARAMETER_FRAMES.map((entry) => [entry.label, entry]))(
    "rejects %s",
    (_label, entry) => {
      expect(
        validateAdapterFrame(entry.kind, entry.frame).length
      ).toBeGreaterThan(0);
    }
  );

  test("rejects result shapes with mismatched names", () => {
    expect(
      validateAdapterDefinition("StartOperationResult", { handle: "op-1" })
    ).not.toEqual([]);
    expect(
      validateAdapterDefinition("SubscribeResult", { subscriptionId: "s-1" })
    ).not.toEqual([]);
    expect(
      validateAdapterDefinition("ArmFaultResult", { id: "t-1" })
    ).not.toEqual([]);
    expect(
      validateAdapterDefinition("AdapterCapabilities", {
        adapterId: "a",
        capabilities: [],
        packetId: "p",
        planVersion: "0.1.0",
        storageKinds: ["s3-bucket"],
      })
    ).not.toEqual([]);
  });

  test("accepts a 0.2.0 manifest and rejects unknown storage, versions, and fields", () => {
    expect(validateAdapterManifest(PINNED_0_2_0_MANIFEST)).toEqual([]);

    for (const manifest of [
      { ...PINNED_0_2_0_MANIFEST, storage: "s3-bucket" },
      {
        ...PINNED_0_2_0_MANIFEST,
        protocol: { ...PINNED_0_2_0_MANIFEST.protocol, version: "0.3.0" },
      },
      {
        ...PINNED_0_2_0_MANIFEST,
        profiles: ["kernel.memory", "kernel.memory"],
      },
      { ...PINNED_0_2_0_MANIFEST, executable: "" },
      { ...PINNED_0_2_0_MANIFEST, mutant: "kernel.accept-stale-head" },
    ]) {
      expect(validateAdapterManifest(manifest)).not.toEqual([]);
    }
  });

  test("passes the validator's contract assertions", () => {
    expect(() => {
      assertAdapterProtocolContracts();
    }).not.toThrow();
  });
});
