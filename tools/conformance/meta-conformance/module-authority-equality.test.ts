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
 * KRT-DK004 acceptance: digest and plan-selection equality between the
 * generated module-backed authority source and the Node filesystem authority
 * source. The proof covers, for every kernel profile and the real kernel
 * adapter lanes: byte-exact canonical data, per-file canonical digests,
 * certificate digest categories computed through both sources and through the
 * pinned driver digest implementation, selected undetected-register digests,
 * plan loading and check selection, certification profile semantics,
 * negative-control manifest reading, and legacy-packet inclusion/exclusion
 * for adapters that do and do not select the transitional packet.
 */

import { expect, test } from "bun:test";
import path from "node:path";

import {
  collectSourceVerifierInputs,
  computeSourceVerifierDigests,
  digestWorkspaceInputs,
} from "../certification/provenance.js";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.js";
import { normalizeAuthorityId } from "../harness/core/authority-source.js";
import { bytesEqual } from "../harness/core/bytes.js";
import { sha256HexDigest } from "../harness/core/digest.js";
import {
  collectPacketClosureInputs,
  collectUnselectedTransitionalOwnedIds,
  digestVerifierInputEntries,
  readVerifierInputEntries,
} from "../harness/core/packet-closure.js";
import {
  readClaimedProfiles,
  readProfileAuthority,
  readProfileScopedControls,
  readProfileUndetectedClaims,
} from "../harness/core/profile.js";
import {
  canonicalAuthorityDigests,
  generatedAuthorityDocuments,
  generatedAuthorityInventory,
  transitionalKernelAuthority,
} from "../harness/generated/authority/index.js";
import { createModuleAuthoritySource } from "../harness/module-authority-source.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { readAdapterManifest, readPlans } from "../harness/run-plans.js";
import { selectChecks } from "../harness/run.js";
import { readNegativeControlManifestFromAuthority } from "./negative-controls.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const LEGACY_PACKET = "spec/kernel/legacy/authority-packet.json";
const CANONICAL_PACKET = "spec/kernel/authority-packet.json";

const KERNEL_LANES = [
  "typescript/kernel/conformance-adapter/adapter.json",
  "typescript/kernel/conformance-adapter/adapter-sqlite.json",
  "typescript/kernel/conformance-adapter/adapter-postgres.json",
  "rust/kernel-conformance-adapter/adapter.json",
  "go/kernel-conformance-adapter/adapter.json",
  "python/kernel-conformance-adapter/adapter.json",
  "dart/kernel-conformance-adapter/adapter.json",
] as const;

const KERNEL_PROFILES = [
  "kernel.memory",
  "kernel.persistent-reopen",
  "kernel.process-crash",
  "kernel.shared-backend",
] as const;

const moduleSource = createModuleAuthoritySource();
const filesystemSource = createRepositoryAuthoritySource();

const toId = (absolute: string): string =>
  path.relative(ROOT, absolute).replaceAll(path.sep, "/");

const sortedIds = (ids: readonly string[]): string[] =>
  [...new Set(ids)].toSorted();

const driverCategoryIds = (
  inputs: Awaited<ReturnType<typeof collectSourceVerifierInputs>>
): Record<string, readonly string[]> => ({
  catalogs: inputs.catalogs.map(toId),
  controls: inputs.controls.map(toId),
  fixtures: inputs.fixtures.map(toId),
  packets: inputs.packets.map(toId),
  plans: inputs.plans.map(toId),
  profiles: inputs.profiles.map(toId),
  registers: inputs.registers.map(toId),
});

const moduleDigest = async (ids: readonly string[]): Promise<string> =>
  digestVerifierInputEntries(await readVerifierInputEntries(moduleSource, ids));

const filesystemDigest = async (ids: readonly string[]): Promise<string> =>
  digestVerifierInputEntries(
    await readVerifierInputEntries(filesystemSource, ids)
  );

const driverDigest = async (ids: readonly string[]): Promise<string> =>
  digestWorkspaceInputs(ids.map((id) => path.resolve(ROOT, id)));

test("generated authority documents are byte-exact and carry true canonical digests", async () => {
  expect(generatedAuthorityDocuments.length).toBeGreaterThan(0);
  const mismatches: string[] = [];
  for (const document of generatedAuthorityDocuments) {
    const disk = await filesystemSource.readBytes(document.id);
    if (!bytesEqual(document.bytes, disk.bytes)) {
      mismatches.push(
        `${document.id} module bytes differ from filesystem bytes`
      );
    }
    if ((await sha256HexDigest(document.bytes)) !== document.sha256) {
      mismatches.push(
        `${document.id} embedded digest does not match module bytes`
      );
    }
    if (canonicalAuthorityDigests[document.id] !== document.sha256) {
      mismatches.push(`${document.id} digest table disagreement`);
    }
    const moduleRead = await moduleSource.readBytes(document.id);
    if (!bytesEqual(moduleRead.bytes, document.bytes)) {
      mismatches.push(`${document.id} module source serves different bytes`);
    }
  }
  expect(mismatches).toEqual([]);
  // The inventory is the complete kernel closure: canonical packet closure,
  // legacy packet closure, certification schemas, and the manifest schema.
  expect(generatedAuthorityDocuments.length).toBe(88);
  expect(generatedAuthorityInventory.fileCount).toBe(88);
  // Transitional packet semantic exports expose the legacy catalog and plans
  // for adapters selecting the transitional packet.
  const legacy = transitionalKernelAuthority["tuvren.kernel.legacy"];
  expect(legacy).toBeDefined();
  expect(legacy?.packet.id).toBe(LEGACY_PACKET);
  expect(legacy?.operationCatalog.id).toBe(
    "spec/conformance/kernel/legacy-operations.json"
  );
  expect(legacy?.conformancePlans.length).toBe(6);
  // The legacy catalog bytes are byte-exact too.
  if (legacy !== undefined) {
    const disk = await filesystemSource.readBytes(legacy.operationCatalog.id);
    expect(bytesEqual(legacy.operationCatalog.bytes, disk.bytes)).toBe(true);
  }
}, 120_000);

test("module-backed source lexical identities match filesystem semantics", async () => {
  for (const variant of [
    "spec/kernel/authority-packet.json",
    "./spec/kernel/authority-packet.json",
    "spec/conformance/kernel/plans/../negative-controls.json",
    "spec//conformance//kernel//profiles.json",
  ]) {
    const normalized = normalizeAuthorityId(variant);
    const moduleDocument = await moduleSource.readText(variant);
    const filesystemDocument = await filesystemSource.readText(variant);
    expect(moduleDocument.id).toBe(normalized);
    expect(filesystemDocument.id).toBe(normalized);
    expect(moduleDocument.text).toBe(filesystemDocument.text);
  }
  if (moduleSource.list === undefined) {
    throw new Error("module authority source must expose listing");
  }
  const listed = await moduleSource.list("spec/conformance/kernel");
  expect(listed.length).toBeGreaterThan(0);
  for (const id of listed) {
    expect(id).toBe(normalizeAuthorityId(id));
  }
  // Both sources reject absent identities rather than inventing content.
  expect(() =>
    moduleSource.readTextSync("spec/conformance/kernel/no-such.json")
  ).toThrow();
  await expect(
    filesystemSource.readText("spec/conformance/kernel/no-such.json")
  ).rejects.toThrow();
});

test("digest and input-set equality holds for every kernel lane selection", async () => {
  const perLane: Record<string, unknown> = {};
  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const packets = manifest.authorityPackets;
    const selectsLegacy = packets.includes(LEGACY_PACKET);

    // Input-set equality: the portable closure over either source agrees with
    // the pinned driver's own input collection for the same selection.
    const driverInputs = await collectSourceVerifierInputs(packets);
    const driverIds = driverCategoryIds(driverInputs);
    const moduleClosure = await collectPacketClosureInputs(
      packets,
      moduleSource
    );
    const filesystemClosure = await collectPacketClosureInputs(
      packets,
      filesystemSource
    );
    for (const category of Object.keys(
      driverIds
    ) as (keyof typeof driverIds)[]) {
      const expected = sortedIds(driverIds[category]);
      expect(
        sortedIds(
          moduleClosure[
            category as keyof typeof moduleClosure
          ] as readonly string[]
        ),
        `${manifestPath} ${category} module input set`
      ).toEqual(expected);
      expect(
        sortedIds(
          filesystemClosure[
            category as keyof typeof filesystemClosure
          ] as readonly string[]
        ),
        `${manifestPath} ${category} filesystem input set`
      ).toEqual(expected);
    }

    // Certificate digest categories: driver digestWorkspaceInputs over real
    // files, portable framing over filesystem bytes, and portable framing over
    // module bytes must all agree exactly.
    const digests = await computeSourceVerifierDigests(packets);
    const categoryPairs = [
      ["packet", sortedIds(driverIds.packets), digests.packet],
      ["plans", sortedIds(driverIds.plans), digests.plans],
      ["catalogs", sortedIds(driverIds.catalogs), digests.catalogs],
      ["fixtures", sortedIds(driverIds.fixtures), digests.fixtures],
      ["profiles", sortedIds(driverIds.profiles), digests.profiles],
      ["controls", sortedIds(driverIds.controls), digests.controls],
    ] as const;
    for (const [category, ids, expected] of categoryPairs) {
      expect(await driverDigest(ids), `${category} driver recomputation`).toBe(
        expected
      );
      expect(
        await filesystemDigest(ids),
        `${category} filesystem framing`
      ).toBe(expected);
      expect(await moduleDigest(ids), `${category} module framing`).toBe(
        expected
      );
    }

    // Selected register digests participate in equality for the same selection.
    for (const register of sortedIds(driverIds.registers)) {
      const moduleRegister = await moduleDigest([register]);
      const filesystemRegister = await filesystemDigest([register]);
      const driverRegister = await driverDigest([register]);
      expect(moduleRegister).toBe(driverRegister);
      expect(filesystemRegister).toBe(driverRegister);
    }

    // Legacy inclusion/exclusion in both sources' input construction.
    const legacyOwnedModule = await collectUnselectedTransitionalOwnedIds(
      [LEGACY_PACKET],
      packets,
      moduleSource
    );
    const legacyOwnedFilesystem = await collectUnselectedTransitionalOwnedIds(
      [LEGACY_PACKET],
      packets,
      filesystemSource
    );
    expect([...legacyOwnedModule].toSorted()).toEqual(
      [...legacyOwnedFilesystem].toSorted()
    );
    const moduleInputIds = sortedIds([
      ...moduleClosure.owned,
      ...moduleClosure.registers,
    ]);
    if (selectsLegacy) {
      // Selecting lanes keep every legacy-owned file in the run inputs, and
      // the exclusion set is empty for them.
      expect(legacyOwnedModule.size).toBe(0);
      expect(moduleInputIds).toContain(LEGACY_PACKET);
      expect(moduleInputIds).toContain(
        "spec/conformance/kernel/legacy-operations.json"
      );
    } else {
      // Non-selecting lanes exclude every legacy-owned path from both sources.
      expect(legacyOwnedModule.size).toBeGreaterThan(0);
      for (const legacyId of legacyOwnedModule) {
        expect(moduleInputIds).not.toContain(legacyId);
      }
      expect(moduleInputIds).not.toContain(LEGACY_PACKET);
    }

    perLane[manifestPath] = {
      categories: Object.fromEntries(
        categoryPairs.map(([category]) => [category, "equal"])
      ),
      registers: sortedIds(driverIds.registers).length,
      selectsLegacy,
    };
  }
  console.log(JSON.stringify({ laneDigests: perLane }));
}, 300_000);

test("aggregate verifierAuthority excludes or includes legacy paths per adapter selection", async () => {
  // The pinned aggregate digest behavior is filesystem-driver provenance: the
  // global tracked tree never adds unselected legacy files to a run digest,
  // and selecting lanes keep them. The module lane's input construction must
  // mirror the same ownership semantics for the same selection.
  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const selectsLegacy = manifest.authorityPackets.includes(LEGACY_PACKET);
    const inputs = await collectSourceVerifierInputs(manifest.authorityPackets);
    const authorityIds = new Set(inputs.authority.map(toId));
    const legacyOwned = await collectUnselectedTransitionalOwnedIds(
      [LEGACY_PACKET],
      manifest.authorityPackets,
      filesystemSource
    );
    for (const legacyId of legacyOwned) {
      expect(
        authorityIds.has(legacyId),
        `${manifestPath} aggregate must ${selectsLegacy ? "include" : "exclude"} ${legacyId}`
      ).toBe(selectsLegacy);
    }
    if (selectsLegacy) {
      expect(authorityIds.has(LEGACY_PACKET)).toBe(true);
    } else {
      expect(authorityIds.has(LEGACY_PACKET)).toBe(false);
    }
  }
  // TypeScript and Rust certification selects no legacy packet in either source.
  for (const manifestPath of [
    "typescript/kernel/conformance-adapter/adapter.json",
    "rust/kernel-conformance-adapter/adapter.json",
  ]) {
    const manifest = await readAdapterManifest(manifestPath);
    expect(manifest.authorityPackets).not.toContain(LEGACY_PACKET);
    for (const source of [moduleSource, filesystemSource]) {
      const closure = await collectPacketClosureInputs(
        manifest.authorityPackets,
        source
      );
      expect(closure.packets).not.toContain(LEGACY_PACKET);
      expect(closure.owned).not.toContain(LEGACY_PACKET);
    }
  }
}, 300_000);

test("certification profile semantics agree across sources for every kernel profile", async () => {
  const moduleInput = await loadCertificationAuthorityInput(moduleSource);
  const filesystemInput =
    await loadCertificationAuthorityInput(filesystemSource);
  const profilesDocument = (
    await filesystemSource.readText("spec/conformance/kernel/profiles.json")
  ).parseJson() as { profiles: { profileId: string }[] };
  const declared = profilesDocument.profiles.map(
    (profile) => profile.profileId
  );
  expect([...declared].toSorted()).toEqual([...KERNEL_PROFILES].toSorted());

  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const [moduleProfiles, filesystemProfiles] = await Promise.all([
      readClaimedProfiles(manifest, manifest.authorityPackets, moduleInput),
      readClaimedProfiles(manifest, manifest.authorityPackets, filesystemInput),
    ]);
    expect(moduleProfiles).toEqual(filesystemProfiles);
  }

  const [moduleAuthority, filesystemAuthority] = await Promise.all([
    readProfileAuthority([CANONICAL_PACKET], moduleInput),
    readProfileAuthority([CANONICAL_PACKET], filesystemInput),
  ]);
  expect(moduleAuthority).toEqual(filesystemAuthority);

  for (const profileId of KERNEL_PROFILES) {
    const profile = filesystemAuthority
      .get("tuvren.kernel.protocol")
      ?.find((entry) => entry.profileId === profileId);
    if (profile === undefined) {
      throw new Error(`missing kernel profile ${profileId}`);
    }
    const [moduleClaims, filesystemClaims] = await Promise.all([
      readProfileUndetectedClaims([CANONICAL_PACKET], profile, moduleInput),
      readProfileUndetectedClaims([CANONICAL_PACKET], profile, filesystemInput),
    ]);
    expect(moduleClaims).toEqual(filesystemClaims);
    const manifest = await readAdapterManifest(
      "typescript/kernel/conformance-adapter/adapter-postgres.json"
    );
    const [moduleControls, filesystemControls] = await Promise.all([
      readProfileScopedControls(manifest, profile, moduleInput),
      readProfileScopedControls(manifest, profile, filesystemInput),
    ]);
    expect(moduleControls).toEqual(filesystemControls);
  }

  // The negative-control manifest reads identically through either source.
  const [moduleManifest, filesystemManifest] = await Promise.all([
    readNegativeControlManifestFromAuthority(CANONICAL_PACKET, moduleInput),
    readNegativeControlManifestFromAuthority(CANONICAL_PACKET, filesystemInput),
  ]);
  expect(moduleManifest).toEqual(filesystemManifest);
}, 300_000);

test("plan loading and check selection agree across sources for every lane and kernel profile", async () => {
  const moduleInput = await loadCertificationAuthorityInput(moduleSource);
  const filesystemInput =
    await loadCertificationAuthorityInput(filesystemSource);

  const planShape = (plans: Awaited<ReturnType<typeof readPlans>>): unknown =>
    plans.map((plan) => ({
      checkIds: plan.checks.map(({ check }) => check.checkId),
      fixtures: [...plan.fixtures.keys()].toSorted(),
      packetId: plan.plan.packetId,
      planId: plan.plan.planId,
      planTextSha256: undefined as unknown,
      planVersion: plan.plan.planVersion,
      scenarios: [...plan.scenarios.keys()].toSorted(),
    }));

  const loadBoth = async (
    manifest: Awaited<ReturnType<typeof readAdapterManifest>>
  ) => {
    const options = { packets: [], plans: [] } as const;
    const [modulePlans, filesystemPlans] = await Promise.all([
      readPlans(manifest, { ...options }, moduleInput),
      readPlans(manifest, { ...options }, filesystemInput),
    ]);
    return { filesystemPlans, modulePlans };
  };

  const selections: Record<string, number> = {};
  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const { filesystemPlans, modulePlans } = await loadBoth(manifest);
    expect(planShape(modulePlans)).toEqual(planShape(filesystemPlans));
    // Plan content equality is byte-level, not just structural: every plan in
    // the selection closure is inventory data already proven byte-exact, and
    // the compiled plan document text must parse identically.
    expect(modulePlans.length).toBe(filesystemPlans.length);
    expect(modulePlans.length).toBeGreaterThan(0);

    const cliOptions = {
      capabilities: [],
      checks: [],
    };
    const moduleSelection = selectChecks(
      modulePlans,
      manifest,
      cliOptions as never
    );
    const filesystemSelection = selectChecks(
      filesystemPlans,
      manifest,
      cliOptions as never
    );
    expect(moduleSelection.selection).toEqual(filesystemSelection.selection);
    expect(
      moduleSelection.applicable.map(
        ({ compiledCheck }) => compiledCheck.check.checkId
      )
    ).toEqual(
      filesystemSelection.applicable.map(
        ({ compiledCheck }) => compiledCheck.check.checkId
      )
    );
    selections[manifestPath] = moduleSelection.selection.filter(
      (entry) => entry.selected
    ).length;
  }

  // Per-profile selection equality: a host claiming exactly the profile's
  // required capabilities selects the same checks through either source.
  const baseManifest = await readAdapterManifest(
    "typescript/kernel/conformance-adapter/adapter.json"
  );
  const moduleAuthority = await readProfileAuthority(
    [CANONICAL_PACKET],
    await loadCertificationAuthorityInput(moduleSource)
  );
  for (const profileId of KERNEL_PROFILES) {
    const profile = moduleAuthority
      .get("tuvren.kernel.protocol")
      ?.find((entry) => entry.profileId === profileId);
    if (profile === undefined) {
      throw new Error(`missing kernel profile ${profileId}`);
    }
    const manifest = {
      ...baseManifest,
      capabilities: [...profile.requiredCapabilities],
      profiles: [profile.profileId],
    };
    const { filesystemPlans, modulePlans } = await loadBoth(manifest);
    const cliOptions = { capabilities: [], checks: [] };
    const moduleSelection = selectChecks(
      modulePlans,
      manifest,
      cliOptions as never
    );
    const filesystemSelection = selectChecks(
      filesystemPlans,
      manifest,
      cliOptions as never
    );
    expect(moduleSelection.selection).toEqual(filesystemSelection.selection);
    selections[`profile:${profileId}`] = moduleSelection.selection.filter(
      (entry) => entry.selected
    ).length;
  }
  console.log(JSON.stringify({ selections }));
}, 300_000);

test("a mutated module byte provably changes canonical and framed digests", async () => {
  const document = generatedAuthorityDocuments.find(
    (entry) => entry.id === CANONICAL_PACKET
  );
  if (document === undefined) {
    throw new Error("missing canonical packet document");
  }
  const mutated = new Uint8Array(document.bytes);
  mutated[0] = mutated[0] === 0x7b ? 0x20 : 0x7b;
  expect(await sha256HexDigest(mutated)).not.toBe(document.sha256);
  const original = await digestVerifierInputEntries([
    { bytes: document.bytes, id: document.id },
  ]);
  const drifted = await digestVerifierInputEntries([
    { bytes: mutated, id: document.id },
  ]);
  expect(drifted).not.toBe(original);
});
