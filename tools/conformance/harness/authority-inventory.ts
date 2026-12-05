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

/**
 * Driver-side inventory of the complete kernel authority closure for the one
 * generator. The inventory includes:
 *
 * - every authority packet discovered under `spec/kernel/` — today the
 *   canonical kernel packet and the transitional legacy packet, whose closure
 *   transitional Go/Python/Dart lanes still select — with the full lexical
 *   closure of each: packet manifest, conformance plans, plan fixtures and
 *   scenarios, operation catalog, certification profiles, negative-control
 *   manifest, identity recipes, authoritative sources, and every
 *   packet-referenced undetected register;
 * - the eight certification registry schemas under `tools/schemas/` (the
 *   observation-encoding schema among them), because certification input
 *   composition reads them through the same authority port;
 * - the adapter-manifest schema and the adapter protocol schema, because
 *   reading adapter protocol schema documents or an adapter manifest through
 *   an authority source validates against them;
 * - the remaining repository authority inputs already used by the certificate
 *   digest, with identities from the same inventory as the filesystem driver.
 *
 * The identity-recipes path is never hardcoded here: it is resolved from the
 * packet's own `identityRecipes` reference like every other packet-owned file.
 */

import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import nodePath from "node:path";

import { JSONC } from "bun";

import { listRepositoryVerifierAuthorityIds } from "../certification/repository-authority-files.js";
import {
  normalizeAuthorityId,
  resolveAuthorityReference,
} from "./core/authority-source.js";
import { CERTIFICATION_SCHEMA_PATHS } from "./core/certification-schemas.js";
import { collectPacketOwnedIds } from "./core/packet-closure.js";
import { createNodeFileSystemAuthoritySource } from "./node-authority-source.js";

export const KERNEL_PACKET_ROOT = "spec/kernel";
export const KERNEL_CANONICAL_PACKET_ID = "spec/kernel/authority-packet.json";
export const ADAPTER_MANIFEST_SCHEMA_ID =
  "tools/conformance/adapter-protocol/adapter-manifest.schema.json";
export const ADAPTER_PROTOCOL_SCHEMA_ID =
  "tools/conformance/adapter-protocol/protocol.schema.json";

export type AuthorityInventoryKind =
  | "authoritative-source"
  | "catalog"
  | "controls"
  | "fixture"
  | "identity-recipes"
  | "packet"
  | "plan"
  | "profiles"
  | "register"
  | "schema"
  | "verifier-authority";

export interface AuthorityInventoryEntry {
  readonly byteLength: number;
  readonly bytes: Uint8Array;
  readonly id: string;
  readonly kind: AuthorityInventoryKind;
  readonly owner: string;
  readonly sha256: string;
}

export interface AuthorityInventory {
  readonly entries: readonly AuthorityInventoryEntry[];
  readonly packetClosures: Readonly<Record<string, readonly string[]>>;
  readonly packetIds: Readonly<Record<string, string>>;
  readonly packets: readonly string[];
  readonly verifierAuthorityIds: readonly string[];
  readonly portableHarnessInputs: readonly string[];
  readonly portableHarnessDigest: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Discover every authority packet directly under the kernel packet root, sorted canonically. */
export const findKernelPacketIds = async (root: string): Promise<string[]> => {
  const ids: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    const entries = await readdir(nodePath.join(root, relative), {
      withFileTypes: true,
    });
    for (const entry of entries.toSorted((left, right) =>
      left.name.localeCompare(right.name)
    )) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(child);
      } else if (entry.isFile() && entry.name === "authority-packet.json") {
        ids.push(normalizeAuthorityId(child));
      }
    }
  };
  await visit(KERNEL_PACKET_ROOT);
  return ids.toSorted();
};

const kindFor = (
  packet: Record<string, unknown>,
  id: string,
  packetId: string,
  planIds: ReadonlySet<string>,
  fixtureIds: ReadonlySet<string>
): AuthorityInventoryKind => {
  if (id === packetId) {
    return "packet";
  }
  if (planIds.has(id)) {
    return "plan";
  }
  if (fixtureIds.has(id)) {
    return "fixture";
  }
  if (id === packet.operationCatalog) {
    return "catalog";
  }
  if (id === packet.certificationProfiles) {
    return "profiles";
  }
  if (id === packet.negativeControlManifest) {
    return "controls";
  }
  if (id === packet.identityRecipes) {
    return "identity-recipes";
  }
  const registers = packet.undetectedRegisters;
  if (isRecord(registers) && Object.values(registers).includes(id)) {
    return "register";
  }
  const sources = Array.isArray(packet.authoritativeSources)
    ? packet.authoritativeSources
    : [];
  if (
    sources.some((entry) => isRecord(entry) && entry.path === id) &&
    !planIds.has(id)
  ) {
    return "authoritative-source";
  }
  // Authoritative sources that are also plans keep their plan kind; anything
  // else packet-referenced is still evidence-carrying authority data.
  return "authoritative-source";
};

const listPortableHarnessInputs = async (root: string): Promise<string[]> => {
  const roots = [
    "tools/conformance/harness/core",
    "tools/conformance/harness/assertion-engine",
    "typescript/kernel/testkit/src",
  ];
  const paths = [
    "bun.lock",
    "tools/conformance/adapter-protocol/stdio-host.ts",
    "tools/conformance/certification/schema-validation.ts",
    "tools/conformance/harness/adapter-client.ts",
    "tools/conformance/harness/generate-validators.ts",
    "tools/conformance/harness/module-authority-source.ts",
    "tools/conformance/harness/precompiled-adapter-protocol.ts",
    "tools/conformance/harness/precompiled-control-input.ts",
    "tools/conformance/harness/precompiled-observation.ts",
    "tools/conformance/harness/precompiled-plan.ts",
    "tools/conformance/harness/precompiled-validators.ts",
    "tools/conformance/harness/process-supervisor.ts",
    "tools/conformance/harness/stdio-transport.ts",
  ];
  for (const directory of roots) {
    const files = await readdir(nodePath.join(root, directory), {
      recursive: true,
    });
    paths.push(
      ...files
        .filter(
          (file) => file.endsWith(".ts") && !file.startsWith("generated/")
        )
        .map((file) => `${directory}/${file}`)
    );
  }
  return paths.toSorted();
};

/**
 * Collect the complete kernel authority inventory with exact bytes and
 * canonical per-file SHA-256 digests. The closure walk reads every packet
 * through the filesystem authority source with the same lexical resolution
 * the runner uses, so the inventory can never diverge from runtime reference
 * semantics.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: inventory collection is a linear authority-corpus assembly whose branches are independent packet-kind classification cases; keeping the enumeration in one pass makes closure provenance auditable.
export async function collectAuthorityInventory(
  root = process.cwd()
): Promise<AuthorityInventory> {
  const source = createNodeFileSystemAuthoritySource(root);
  const packetIds = await findKernelPacketIds(root);
  if (packetIds.length === 0) {
    throw new Error(
      `authority inventory found zero packets under ${KERNEL_PACKET_ROOT} — refusing an empty inventory`
    );
  }

  const entries = new Map<string, AuthorityInventoryEntry>();
  const packetClosures: Record<string, readonly string[]> = {};
  const packetIdsByPath: Record<string, string> = {};

  const add = async (
    id: string,
    kind: AuthorityInventoryKind,
    owner: string
  ): Promise<void> => {
    const normalized = normalizeAuthorityId(id);
    if (entries.has(normalized)) {
      return;
    }
    if (!(await lstat(nodePath.resolve(root, normalized))).isFile()) {
      throw new Error(
        `generated authority requires a regular file: ${normalized}`
      );
    }
    const document = await source.readBytes(normalized);
    entries.set(normalized, {
      byteLength: document.bytes.length,
      bytes: document.bytes,
      id: normalized,
      kind,
      owner,
      sha256: sha256Hex(document.bytes),
    });
  };

  for (const packetId of packetIds) {
    const packet = (await source.readText(packetId)).parseJson();
    if (!isRecord(packet)) {
      throw new Error(`${packetId} must contain an authority packet object`);
    }
    if (typeof packet.packetId !== "string" || packet.packetId.length === 0) {
      throw new Error(`${packetId} has no packet id`);
    }
    packetIdsByPath[packetId] = packet.packetId;
    const owner = packetId === KERNEL_CANONICAL_PACKET_ID ? "kernel" : packetId;
    const owned = await collectPacketOwnedIds(packetId, source);
    const closure = [...owned].toSorted();
    packetClosures[packetId] = closure;

    const plans = Array.isArray(packet.conformancePlans)
      ? packet.conformancePlans
      : [];
    const planIds = new Set(
      plans
        .filter(isRecord)
        .map((entry) =>
          typeof entry.path === "string" ? normalizeAuthorityId(entry.path) : ""
        )
        .filter((id) => id.length > 0)
    );
    const fixtureIds = new Set<string>();
    for (const planId of planIds) {
      const plan = (await source.readText(planId)).parseJson();
      if (!isRecord(plan)) {
        continue;
      }
      for (const section of [plan.fixtures, plan.scenarios]) {
        if (!isRecord(section)) {
          continue;
        }
        // Fixture resolution here is classification-only; exact membership
        // already comes from collectPacketOwnedIds above.
        for (const reference of Object.values(section)) {
          if (typeof reference === "string") {
            fixtureIds.add(resolveAuthorityReference(planId, reference));
          }
        }
      }
    }

    for (const id of closure) {
      await add(id, kindFor(packet, id, packetId, planIds, fixtureIds), owner);
    }
  }

  for (const schemaPath of Object.values(CERTIFICATION_SCHEMA_PATHS)) {
    await add(schemaPath, "schema", "certification");
  }
  await add(ADAPTER_MANIFEST_SCHEMA_ID, "schema", "certification");
  await add(ADAPTER_PROTOCOL_SCHEMA_ID, "schema", "certification");

  const verifierAuthorityIds = [
    ...new Set(await listRepositoryVerifierAuthorityIds(root)),
  ].toSorted();
  for (const id of verifierAuthorityIds) {
    const group = id.split("/").slice(0, 2).join("/");
    await add(id, "verifier-authority", `verifier-${group}`);
  }

  const portableHarnessInputs = await listPortableHarnessInputs(root);
  const portableHarnessSources = await Promise.all(
    portableHarnessInputs.map(async (id) => {
      const bytes = await readFile(nodePath.join(root, id));
      if (id !== "bun.lock") {
        return [id, sha256Hex(bytes)];
      }
      return [
        id,
        sha256Hex(normalizePortableLockfile(bytes.toString("utf-8"))),
      ];
    })
  );
  return {
    entries: [...entries.values()].toSorted((left, right) =>
      left.id.localeCompare(right.id)
    ),
    packetClosures,
    packetIds: packetIdsByPath,
    packets: packetIds,
    verifierAuthorityIds,
    portableHarnessInputs,
    portableHarnessDigest: createHash("sha256")
      .update(JSON.stringify(portableHarnessSources))
      .digest("hex"),
  };
}

/** Exclude workspace package versions, retaining all dependency resolutions. */
export const normalizePortableLockfile = (text: string): Uint8Array => {
  const lock: unknown = JSONC.parse(text);
  if (!(isRecord(lock) && isRecord(lock.workspaces))) {
    throw new Error("bun.lock has no workspace inventory");
  }
  const workspaces = Object.fromEntries(
    Object.entries(lock.workspaces).map(([name, workspace]) => {
      if (!isRecord(workspace)) {
        throw new Error(`invalid bun.lock workspace: ${name}`);
      }
      if (
        typeof workspace.name !== "string" ||
        !workspace.name.startsWith("@tuvren/")
      ) {
        return [name, workspace];
      }
      const { version: _version, ...rest } = workspace;
      return [name, rest];
    })
  );
  return new TextEncoder().encode(JSON.stringify({ ...lock, workspaces }));
};
