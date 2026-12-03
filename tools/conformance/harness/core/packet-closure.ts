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
 * Portable authority-packet closure semantics: the exact file sets a packet
 * owns, the categorized verifier inputs certification digests cover, the
 * transitional (legacy) packet exclusion rule, and the canonical framed digest
 * stream shared by the Node driver and generated-module authority lanes.
 *
 * Everything in this module operates on lexical authority identities and
 * explicit authority-source data. No filesystem, git, or process behavior
 * enters here; the Node driver maps these identities to host paths at its own
 * boundary.
 */

import type { AuthorityId, AuthoritySource } from "./authority-source.js";
import {
  normalizeAuthorityId,
  resolveAuthorityReference,
} from "./authority-source.js";
import { concatBytes } from "./bytes.js";
import type { Sha256HexDigest } from "./digest.js";
import { sha256HexDigest } from "./digest.js";
import { utf8Encode } from "./text.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readPacketDocument = async (
  source: AuthoritySource,
  packetPath: string
): Promise<Record<string, unknown>> => {
  const value = (await source.readText(packetPath)).parseJson();
  if (!isRecord(value)) {
    throw new TypeError(
      `${packetPath} must contain an authority packet object`
    );
  }
  return value;
};

const referenceId = (value: unknown, label: string): AuthorityId => {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a file path`);
  }
  return normalizeAuthorityId(value);
};

/**
 * Resolve the fixture and scenario file references of one plan document,
 * mirroring the driver rule that every referenced entry is a string path
 * resolved against the plan file's own directory.
 */
export const collectPlanFixtureIds = async (
  source: AuthoritySource,
  planPath: string
): Promise<readonly AuthorityId[]> => {
  const planDocument = (await source.readText(planPath)).parseJson();
  if (!isRecord(planDocument)) {
    throw new TypeError(`${planPath} must contain a conformance plan object`);
  }
  const files: AuthorityId[] = [];

  for (const value of [planDocument.fixtures, planDocument.scenarios]) {
    if (value === undefined) {
      continue;
    }
    if (!isRecord(value)) {
      throw new TypeError(`${planPath} contains an invalid fixture section`);
    }
    for (const fixture of Object.values(value)) {
      if (typeof fixture !== "string") {
        throw new TypeError(`${planPath} contains an invalid fixture path`);
      }
      files.push(resolveAuthorityReference(planPath, fixture));
    }
  }

  return files;
};

/**
 * Every authority file one packet owns: the packet itself, its catalog,
 * profiles, negative-control manifest, identity recipes, undetected
 * registers, conformance plans with their fixtures and scenarios, and its
 * authoritative sources. Ownership is lexical packet closure, exactly the set
 * the driver historically derived with filesystem path resolution.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the closure walk is a linear authority-document assembly whose branches are independent packet fields; keeping the enumeration in one pass makes the ownership audit explicit.
export async function collectPacketOwnedIds(
  packetPath: string,
  source: AuthoritySource
): Promise<ReadonlySet<AuthorityId>> {
  const packet = await readPacketDocument(source, packetPath);
  const owned = new Set<AuthorityId>([normalizeAuthorityId(packetPath)]);

  for (const key of [
    "operationCatalog",
    "negativeControlManifest",
    "certificationProfiles",
    "identityRecipes",
  ] as const) {
    if (typeof packet[key] === "string") {
      owned.add(referenceId(packet[key], `${key} path`));
    }
  }

  for (const appendix of Array.isArray(packet.bindingAppendices)
    ? packet.bindingAppendices
    : []) {
    if (!isRecord(appendix)) {
      throw new TypeError(`${packetPath} contains an invalid binding appendix`);
    }
    owned.add(referenceId(appendix.path, "binding appendix path"));
  }

  const registers = packet.undetectedRegisters;
  if (isRecord(registers)) {
    for (const file of Object.values(registers)) {
      if (typeof file === "string") {
        owned.add(referenceId(file, "undetected register path"));
      }
    }
  }

  for (const item of Array.isArray(packet.conformancePlans)
    ? packet.conformancePlans
    : []) {
    if (!isRecord(item)) {
      throw new TypeError(
        `${packetPath} contains an invalid conformance plan entry`
      );
    }
    const planPath = referenceId(item.path, "plan path");
    owned.add(planPath);
    for (const fixture of await collectPlanFixtureIds(source, planPath)) {
      owned.add(fixture);
    }
  }

  for (const item of Array.isArray(packet.authoritativeSources)
    ? packet.authoritativeSources
    : []) {
    if (!isRecord(item)) {
      throw new TypeError(
        `${packetPath} contains an invalid authoritative source entry`
      );
    }
    owned.add(referenceId(item.path, "authoritative source path"));
  }

  return owned;
}

/** Categorized verifier inputs derived strictly from selected packets. */
export interface PacketClosureInputs {
  readonly authoritativeSources: readonly AuthorityId[];
  readonly catalogs: readonly AuthorityId[];
  readonly controls: readonly AuthorityId[];
  readonly fixtures: readonly AuthorityId[];
  readonly identityRecipes: readonly AuthorityId[];
  readonly owned: readonly AuthorityId[];
  readonly packets: readonly AuthorityId[];
  readonly plans: readonly AuthorityId[];
  readonly profiles: readonly AuthorityId[];
  readonly registers: readonly AuthorityId[];
}

/**
 * Categorized closure inputs for a selection of authority packets. This is
 * the source-independent form of the driver's packet-input collection: plans,
 * catalog, profiles, and controls are mandatory-or-conditional exactly as the
 * driver enforced (a packet must declare conformancePlans and an operation
 * catalog; profiles and negative controls are conditional), fixtures come
 * from the union of selected plan references, and registers come from each
 * packet's undetected-register table.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: categorized closure assembly mirrors the packet schema one field family at a time; the branches are independent categories rather than nested logic.
export async function collectPacketClosureInputs(
  packetPaths: readonly string[],
  source: AuthoritySource
): Promise<PacketClosureInputs> {
  const packets: AuthorityId[] = [];
  const plans: AuthorityId[] = [];
  const catalogs: AuthorityId[] = [];
  const profiles: AuthorityId[] = [];
  const controls: AuthorityId[] = [];
  const registers: AuthorityId[] = [];
  const identityRecipes: AuthorityId[] = [];
  const authoritativeSources: AuthorityId[] = [];
  const owned = new Set<AuthorityId>();

  for (const packetPath of packetPaths) {
    const packet = await readPacketDocument(source, packetPath);
    packets.push(normalizeAuthorityId(packetPath));

    if (!Array.isArray(packet.conformancePlans)) {
      throw new TypeError(`${packetPath} has no conformance plans`);
    }
    catalogs.push(referenceId(packet.operationCatalog, "operation catalog"));
    for (const item of packet.conformancePlans) {
      if (!isRecord(item)) {
        throw new TypeError(
          `${packetPath} contains an invalid conformance plan entry`
        );
      }
      plans.push(referenceId(item.path, "plan path"));
    }
    if (typeof packet.certificationProfiles === "string") {
      profiles.push(referenceId(packet.certificationProfiles, "profiles"));
    }
    if (typeof packet.negativeControlManifest === "string") {
      controls.push(
        referenceId(packet.negativeControlManifest, "negative controls")
      );
    }
    if (typeof packet.identityRecipes === "string") {
      identityRecipes.push(
        referenceId(packet.identityRecipes, "identity recipes")
      );
    }
    const registerReferences = packet.undetectedRegisters;
    if (isRecord(registerReferences)) {
      for (const file of Object.values(registerReferences)) {
        if (typeof file === "string") {
          registers.push(referenceId(file, "undetected register path"));
        }
      }
    }
    for (const item of Array.isArray(packet.authoritativeSources)
      ? packet.authoritativeSources
      : []) {
      if (!isRecord(item)) {
        throw new TypeError(
          `${packetPath} contains an invalid authoritative source entry`
        );
      }
      authoritativeSources.push(
        referenceId(item.path, "authoritative source path")
      );
    }
    for (const file of await collectPacketOwnedIds(packetPath, source)) {
      owned.add(file);
    }
  }

  const fixtures: AuthorityId[] = [];
  for (const planPath of new Set(plans)) {
    fixtures.push(...(await collectPlanFixtureIds(source, planPath)));
  }

  return {
    authoritativeSources,
    catalogs,
    controls,
    fixtures,
    identityRecipes,
    owned: [...owned].toSorted(),
    packets,
    plans,
    profiles,
    registers,
  };
}

/**
 * Identity-recipes references declared by a selection of packets: exactly
 * the closure semantics for the recipes field alone. Every packet may
 * declare at most one recipes document, the reference is a lexically
 * normalized authority identity, and duplicates across packets collapse.
 * Unlike the certification verifier-input closure this walk imposes no
 * operation-catalog or conformance-plan requirements, because identity
 * recipes are a packet-level concern independent of kernel certification
 * inputs — framework packets legitimately declare neither.
 */
export const collectPacketIdentityRecipes = async (
  packetPaths: readonly string[],
  source: AuthoritySource
): Promise<readonly AuthorityId[]> => {
  const recipes: AuthorityId[] = [];
  for (const packetPath of packetPaths) {
    const packet = await readPacketDocument(source, packetPath);
    if (typeof packet.identityRecipes === "string") {
      recipes.push(referenceId(packet.identityRecipes, "identity recipes"));
    }
  }
  return [...new Set(recipes)];
};

/**
 * Owned-file closure of transitional packets the adapter did not select,
 * minus every file a selected packet also owns. This is the portable form of
 * the legacy exclusion rule: legacy bytes participate in a run's authority
 * inputs only when the selecting adapter claims the transitional packet, and
 * files shared with a selected packet always stay in.
 */
export const collectUnselectedTransitionalOwnedIds = async (
  candidatePacketPaths: readonly string[],
  selectedPacketPaths: readonly string[],
  source: AuthoritySource
): Promise<ReadonlySet<AuthorityId>> => {
  const selected = new Set(
    selectedPacketPaths.map((packetPath) => normalizeAuthorityId(packetPath))
  );
  const selectedOwned = new Set<AuthorityId>();
  for (const packetPath of selected) {
    for (const file of await collectPacketOwnedIds(packetPath, source)) {
      selectedOwned.add(file);
    }
  }

  const excluded = new Set<AuthorityId>();
  for (const candidatePath of candidatePacketPaths) {
    const candidateId = normalizeAuthorityId(candidatePath);
    if (selected.has(candidateId)) {
      continue;
    }
    const packet = await readPacketDocument(source, candidateId);
    if (!Array.isArray(packet.transitionalAdapters)) {
      continue;
    }
    for (const owned of await collectPacketOwnedIds(candidateId, source)) {
      if (!selectedOwned.has(owned)) {
        excluded.add(owned);
      }
    }
  }
  return excluded;
};

/** One exact verifier input file: canonical authority identity plus exact bytes. */
export interface VerifierInputEntry {
  readonly bytes: Uint8Array;
  readonly id: AuthorityId;
}

/**
 * Concatenate verifier input entries into the canonical certificate digest
 * stream. Entries are deduplicated by identity and sorted lexically — for
 * repository-relative identities this matches the driver's sort over absolute
 * host paths, because every host path shares one constant root prefix. Each
 * frame is `${utf8ByteLength(label)}:${label}:${byteLength}:` in UTF-8
 * followed by the exact file bytes; hashing this stream with SHA-256 in one
 * shot is identical to the driver's incremental node:crypto updates because a
 * streamed hash is a pure function of concatenated input.
 */
export const frameVerifierEntryStream = (
  entries: readonly VerifierInputEntry[]
): Uint8Array => {
  const byId = new Map<AuthorityId, Uint8Array>();
  for (const entry of entries) {
    const id = normalizeAuthorityId(entry.id);
    if (!byId.has(id)) {
      byId.set(id, new Uint8Array(entry.bytes));
    }
  }
  const frames: Uint8Array[] = [];
  const compareIds = (
    [left]: [string, Uint8Array],
    [right]: [string, Uint8Array]
  ): number => {
    if (left < right) {
      return -1;
    }
    return left > right ? 1 : 0;
  };
  for (const [id, bytes] of [...byId.entries()].toSorted(compareIds)) {
    const labelBytes = utf8Encode(id);
    frames.push(
      utf8Encode(`${labelBytes.length}:${id}:${bytes.length}:`),
      bytes
    );
  }
  return concatBytes(frames);
};

/** Canonical SHA-256 hex digest over verifier input entries, exactly the driver framing. */
export const digestVerifierInputEntries = async (
  entries: readonly VerifierInputEntry[],
  digestHex: Sha256HexDigest = sha256HexDigest
): Promise<string> => digestHex(frameVerifierEntryStream(entries));

/** Read exact verifier input entries for authority identities through a source. */
export const readVerifierInputEntries = async (
  source: AuthoritySource,
  ids: readonly AuthorityId[]
): Promise<readonly VerifierInputEntry[]> => {
  const entries: VerifierInputEntry[] = [];
  for (const id of ids) {
    const document = await source.readBytes(id);
    entries.push({ bytes: document.bytes, id: document.id });
  }
  return entries;
};
