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
 * the actual certificate verifierAuthority field, plan loading and check selection,
 * certification profile semantics, negative-control manifest reading,
 * packet-resolved assertion dependency identity, adapter protocol schema
 * reading, sync/async rejection parity, and legacy-packet
 * inclusion/exclusion for adapters that do and do not select the
 * transitional packet — including the invariance of non-selecting lanes to
 * corrupted unselected legacy authority.
 */

import { expect, test } from "bun:test";
import path from "node:path";

import compatibilityMatrix from "../../../reports/compatibility/compatibility-matrix.json";
import { readAdapterProtocolSchemaDocuments } from "../adapter-protocol/protocol-contract.js";
import {
  collectSourceVerifierInputs,
  computeSourceVerifierDigests,
  digestWorkspaceInputs,
} from "../certification/provenance.js";
import { listRepositoryVerifierAuthorityIds } from "../certification/repository-authority-files.js";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.js";
import { loadPacketAssertionDependencies } from "../harness/assertion-dependencies.js";
import {
  createMemoryAuthoritySource,
  normalizeAuthorityId,
} from "../harness/core/authority-source.js";
import type { AuthoritySource } from "../harness/core/authority-source.js";
import { bytesEqual } from "../harness/core/bytes.js";
import {
  assembleCertificate,
  captureCertificateBefore,
} from "../harness/core/certificate.js";
import { selectChecks as selectChecksCore } from "../harness/core/check-selection.js";
import { sha256HexDigest } from "../harness/core/digest.js";
import {
  collectPacketClosureInputs,
  collectUnselectedTransitionalOwnedIds,
  digestVerifierInputEntries,
  readVerifierInputEntries,
} from "../harness/core/packet-closure.js";
import {
  type CertificationProfile,
  readClaimedProfiles,
  readProfileAuthority,
  readProfileScopedControls,
  readProfileUndetectedClaims,
} from "../harness/core/profile.js";
import type { RunPlanSelection } from "../harness/core/run-plans.js";
import {
  listAuthorityPackets,
  readPlansFromAuthority,
} from "../harness/core/run-plans.js";
import { computeSourceVerifierDigestsFromAuthority } from "../harness/core/verifier-authority.js";
import {
  canonicalAuthorityDigests,
  generatedAuthorityDocuments,
  generatedAuthorityInventory,
  transitionalKernelAuthority,
} from "../harness/generated/authority/index.js";
import {
  createModuleAuthoritySource,
  createModuleVerifierAuthority,
} from "../harness/module-authority-source.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { createControlInputValidation } from "../harness/precompiled-control-input.js";
import { conformancePlanValidatorForAuthority } from "../harness/precompiled-plan.js";
import { readAdapterManifest, readPlans } from "../harness/run-plans.js";
import { selectChecks } from "../harness/run.js";
import { readNegativeControlManifestFromAuthority } from "./negative-controls.js";

const SHA_256 = /^[a-f0-9]{64}$/u;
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
  "kernel.backend-spi",
  "kernel.backend-spi.transaction-clock",
  "kernel.backend-spi.scope-removal",
  "kernel.backend-spi.reclamation",
  "kernel.backend-spi.thread-enumeration",
  "kernel.backend-spi.persistent-reopen",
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

const emptySelection = {
  capabilities: [],
  checks: [],
  packets: [],
  plans: [],
} as const;

const readModulePlans = async (
  manifest: Awaited<ReturnType<typeof readAdapterManifest>>,
  options: RunPlanSelection = emptySelection,
  source: AuthoritySource = moduleSource
) =>
  readPlansFromAuthority(
    manifest,
    options,
    await loadCertificationAuthorityInput(source),
    {
      compileValidator: conformancePlanValidatorForAuthority,
      createControlInputValidation,
      findAuthorityPackets: () => listAuthorityPackets(source),
    }
  );

const certificateVerifierAuthority = async (
  packets: readonly string[],
  profile: CertificationProfile,
  source: AuthoritySource,
  digests: () => ReturnType<typeof computeSourceVerifierDigests>
): Promise<string | undefined> => {
  const input = await loadCertificationAuthorityInput(source);
  const observations = {
    captureDigests: async () => ({
      harness: "test-harness",
      ...(await digests()),
      implementation: "test-implementation",
      adapterManifest: "test-manifest",
    }),
    readUndetectedClaims: (profile: CertificationProfile) =>
      readProfileUndetectedClaims(packets, profile, input),
    readEnvironment: async () => undefined,
    findControlRun: async () => undefined,
    publishedTestkit: false,
  };
  const before = await captureCertificateBefore(
    emptySelection,
    true,
    [profile],
    observations.captureDigests
  );
  const fields = await assembleCertificate(
    observations,
    profile,
    [],
    [],
    "pass",
    before
  );
  return fields.digests?.verifierAuthority;
};

const kernelProfiles = async (): Promise<readonly CertificationProfile[]> => {
  const authority = await readProfileAuthority(
    [CANONICAL_PACKET],
    await loadCertificationAuthorityInput(moduleSource)
  );
  const profiles = authority.get("tuvren.kernel.protocol");
  if (profiles === undefined) {
    throw new Error("missing canonical kernel profiles");
  }
  return profiles;
};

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
  const repositoryIds = sortedIds(
    await listRepositoryVerifierAuthorityIds(ROOT)
  );
  expect(generatedAuthorityInventory.verifierAuthorityIds).toEqual(
    repositoryIds
  );
  const expectedIds = sortedIds([
    ...repositoryIds,
    ...Object.values(generatedAuthorityInventory.packetClosures).flat(),
  ]);
  expect(
    sortedIds(generatedAuthorityDocuments.map((document) => document.id))
  ).toEqual(expectedIds);
  expect(generatedAuthorityInventory.fileCount).toBe(expectedIds.length);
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
  // Both sources reject absent identities rather than inventing content, and
  // the asynchronous port rejects through the returned promise rather than
  // throwing synchronously at the call site: capturing the promise itself
  // must not throw, or async consumers would observe sync/async parity drift
  // against the filesystem implementation. Rejection handlers attach in the
  // same synchronous evaluation as creation so no rejection floats
  // unhandled between statements.
  const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => {
        throw new Error("expected the read to reject for an absent identity");
      },
      (error: unknown) => error
    );
  const absent = "spec/conformance/kernel/no-such.json";
  const moduleTextRejection = moduleSource.readText(absent);
  const moduleBytesRejection = moduleSource.readBytes(absent);
  expect(moduleTextRejection).toBeInstanceOf(Promise);
  expect(moduleBytesRejection).toBeInstanceOf(Promise);
  const [moduleTextError, moduleBytesError] = await Promise.all([
    rejectionOf(moduleTextRejection),
    rejectionOf(moduleBytesRejection),
  ]);
  expect((moduleTextError as Error).message).toContain(absent);
  expect((moduleBytesError as Error).message).toContain(absent);
  const filesystemTextError = rejectionOf(filesystemSource.readText(absent));
  const filesystemBytesError = rejectionOf(filesystemSource.readBytes(absent));
  expect(((await filesystemTextError) as Error).message).toContain(absent);
  expect(((await filesystemBytesError) as Error).message).toContain(absent);
  expect(() => moduleSource.readTextSync(absent)).toThrow();
  expect(() => moduleSource.readBytesSync(absent)).toThrow();
  // Listing semantics intentionally differ for absence: the memory-backed
  // module source filters a flat key set, so a prefix nothing falls under
  // yields an empty list, while the filesystem source rejects a nonexistent
  // directory. No semantic consumer depends on listing failure behavior.
  if (filesystemSource.list === undefined) {
    throw new Error("filesystem authority source must expose listing");
  }
  await expect(
    moduleSource.list("spec/conformance/no-such-dir")
  ).resolves.toEqual([]);
  await expect(
    filesystemSource.list("spec/conformance/no-such-dir")
  ).rejects.toThrow();
});

test("digest and input-set equality holds for every kernel lane selection", async () => {
  // Legacy-only ownership is lane-independent when measured against the
  // canonical selection every kernel lane shares: the transitional packet
  // owns exactly 30 files no selected canonical file overlaps (22 fixtures,
  // 6 plans, the operation catalog, and the packet itself). Measuring the
  // unselected set against the lane's own selection would be vacuous for
  // selecting lanes, because the candidate packet is skipped whenever it is
  // selected; the canonical-selection measurement never is.
  const legacyOnlyModule = await collectUnselectedTransitionalOwnedIds(
    [LEGACY_PACKET],
    [CANONICAL_PACKET],
    moduleSource
  );
  const legacyOnlyFilesystem = await collectUnselectedTransitionalOwnedIds(
    [LEGACY_PACKET],
    [CANONICAL_PACKET],
    filesystemSource
  );
  expect(legacyOnlyModule.size).toBe(30);
  expect([...legacyOnlyModule].toSorted()).toEqual(
    [...legacyOnlyFilesystem].toSorted()
  );
  const legacyOnly = [...legacyOnlyModule].toSorted();
  expect(legacyOnly).toContain(LEGACY_PACKET);
  expect(legacyOnly).toContain(
    "spec/conformance/kernel/legacy-operations.json"
  );
  expect(legacyOnly).toContain(
    "spec/conformance/kernel/plans/kernel-protocol-core.json"
  );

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

    // Legacy inclusion/exclusion in both sources' input construction, measured
    // decisively: all 30 legacy-only files are present in the run inputs of
    // selecting lanes and absent from non-selecting lanes. The owned closure
    // itself agrees across sources for the same selection.
    expect(sortedIds(moduleClosure.owned)).toEqual(
      sortedIds(filesystemClosure.owned)
    );
    const moduleInputIds = sortedIds([
      ...moduleClosure.owned,
      ...moduleClosure.registers,
    ]);
    for (const legacyId of legacyOnly) {
      expect(
        moduleInputIds.includes(legacyId),
        `${manifestPath} inputs must ${selectsLegacy ? "include" : "exclude"} ${legacyId}`
      ).toBe(selectsLegacy);
    }

    const moduleDigests = await computeSourceVerifierDigestsFromAuthority(
      packets,
      createModuleVerifierAuthority(moduleSource)
    );
    expect(moduleDigests).toEqual(digests);
    const historical = compatibilityMatrix.certificates.find(
      (entry) => entry.implementationId === "typescript-kernel-memory"
    )?.digests.verifierAuthority;
    if (!selectsLegacy) {
      if (historical === undefined) {
        throw new Error(
          "compatibility ledger is missing kernel memory provenance"
        );
      }
      expect(historical).toMatch(SHA_256);
      expect(moduleDigests.verifierAuthority).toBe(historical);
    }
    for (const profile of await kernelProfiles()) {
      const [fromModule, fromFilesystem] = await Promise.all([
        certificateVerifierAuthority(
          packets,
          profile,
          moduleSource,
          async () => moduleDigests
        ),
        certificateVerifierAuthority(
          packets,
          profile,
          filesystemSource,
          async () => digests
        ),
      ]);
      expect(
        fromModule,
        `${manifestPath} ${profile.profileId} certificate`
      ).toBe(digests.verifierAuthority);
      expect(fromFilesystem).toBe(fromModule);
    }

    perLane[manifestPath] = {
      categories: Object.fromEntries(
        categoryPairs.map(([category]) => [category, "equal"])
      ),
      legacyOnlyFiles: selectsLegacy ? "all-30-present" : "all-30-absent",
      registers: sortedIds(driverIds.registers).length,
      verifierAuthority: moduleDigests.verifierAuthority,
      selectsLegacy,
    };
  }
  console.log(JSON.stringify({ laneDigests: perLane }));
}, 300_000);

test("aggregate verifierAuthority excludes or includes legacy paths per adapter selection", async () => {
  // The pinned aggregate digest behavior is filesystem-driver provenance: the
  // global tracked tree never adds unselected legacy files to a run digest,
  // and selecting lanes keep them. The module lane's input construction must
  // mirror the same ownership semantics for the same selection. The legacy-
  // only owned set is measured against the canonical selection so it is
  // non-vacuous for selecting lanes too.
  const legacyOnly = [
    ...(await collectUnselectedTransitionalOwnedIds(
      [LEGACY_PACKET],
      [CANONICAL_PACKET],
      filesystemSource
    )),
  ].toSorted();
  expect(legacyOnly.length).toBe(30);
  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const selectsLegacy = manifest.authorityPackets.includes(LEGACY_PACKET);
    const inputs = await collectSourceVerifierInputs(manifest.authorityPackets);
    const authorityIds = new Set(inputs.authority.map(toId));
    for (const legacyId of legacyOnly) {
      expect(
        authorityIds.has(legacyId),
        `${manifestPath} aggregate must ${selectsLegacy ? "include" : "exclude"} ${legacyId}`
      ).toBe(selectsLegacy);
    }
  }
  // TypeScript and Rust certification selects no legacy packet in either
  // source, and no legacy-owned file enters their closure — this covers the
  // memory, SQLite, and Postgres TypeScript lanes plus the Rust lane.
  for (const manifestPath of [
    "typescript/kernel/conformance-adapter/adapter.json",
    "typescript/kernel/conformance-adapter/adapter-sqlite.json",
    "typescript/kernel/conformance-adapter/adapter-postgres.json",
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
      for (const legacyId of legacyOnly) {
        expect(
          closure.owned.includes(legacyId),
          `${manifestPath} closure must exclude ${legacyId}`
        ).toBe(false);
      }
    }
  }
}, 300_000);

test("non-selecting lane digests are invariant to corrupted unselected legacy authority", async () => {
  // Corrupt every legacy-only byte stream in a mutated module source. The
  // mutation appends trailing whitespace so every document still parses as
  // the same JSON: input-set construction is unaffected by parse noise, so
  // any digest difference is attributable to exact bytes.
  const legacyOnly = new Set(
    await collectUnselectedTransitionalOwnedIds(
      [LEGACY_PACKET],
      [CANONICAL_PACKET],
      moduleSource
    )
  );
  expect(legacyOnly.size).toBe(30);
  const corruptedDocuments = generatedAuthorityDocuments.map((document) => {
    if (!legacyOnly.has(document.id)) {
      return document;
    }
    const bytes = new Uint8Array(document.bytes.length + 1);
    bytes.set(document.bytes);
    bytes[document.bytes.length] = 0x20;
    return { ...document, bytes };
  });
  const corruptedSource = createModuleAuthoritySource(corruptedDocuments);

  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const selectsLegacy = manifest.authorityPackets.includes(LEGACY_PACKET);

    const pristineClosure = await collectPacketClosureInputs(
      manifest.authorityPackets,
      moduleSource
    );
    const corruptedClosure = await collectPacketClosureInputs(
      manifest.authorityPackets,
      corruptedSource
    );
    expect(sortedIds(corruptedClosure.owned)).toEqual(
      sortedIds(pristineClosure.owned)
    );
    expect(sortedIds(corruptedClosure.registers)).toEqual(
      sortedIds(pristineClosure.registers)
    );

    const profile = (await kernelProfiles())[0];
    if (profile === undefined) {
      throw new Error("missing kernel profile");
    }
    const baseline = await computeSourceVerifierDigests(
      manifest.authorityPackets
    );
    const pristineDigest = await certificateVerifierAuthority(
      manifest.authorityPackets,
      profile,
      moduleSource,
      () =>
        computeSourceVerifierDigestsFromAuthority(
          manifest.authorityPackets,
          createModuleVerifierAuthority(moduleSource)
        )
    );
    const corruptedDigest = await certificateVerifierAuthority(
      manifest.authorityPackets,
      profile,
      corruptedSource,
      () =>
        computeSourceVerifierDigestsFromAuthority(
          manifest.authorityPackets,
          createModuleVerifierAuthority(corruptedSource)
        )
    );
    expect(pristineDigest).toBe(baseline.verifierAuthority);
    expect(corruptedDigest).toMatch(SHA_256);
    if (selectsLegacy) {
      expect(corruptedDigest).not.toBe(pristineDigest);
    } else {
      expect(corruptedDigest).toBe(pristineDigest);
    }
  }
}, 300_000);

test("adapter protocol schema documents read through the module source match the filesystem", async () => {
  // The generated inventory carries the adapter protocol schema beside the
  // manifest schema, so module-backed protocol composition resolves exactly
  // the documents the filesystem source serves.
  const [moduleDocuments, filesystemDocuments] = await Promise.all([
    readAdapterProtocolSchemaDocuments(moduleSource),
    readAdapterProtocolSchemaDocuments(filesystemSource),
  ]);
  expect(moduleDocuments).toEqual(filesystemDocuments);
  const protocolId = "tools/conformance/adapter-protocol/protocol.schema.json";
  const moduleProtocol = await moduleSource.readBytes(protocolId);
  const filesystemProtocol = await filesystemSource.readBytes(protocolId);
  expect(bytesEqual(moduleProtocol.bytes, filesystemProtocol.bytes)).toBe(true);
});

test("packet-resolved assertion dependencies agree across sources for every kernel lane", async () => {
  // Identity recipes resolve from the selected packets' own references
  // through either source: every kernel lane selects the canonical packet,
  // whose identityRecipes reference is the one recipes document in the
  // repository, so module and filesystem resolution compute the same
  // committed identity vector.
  const fixture = (
    await filesystemSource.readText(
      "spec/conformance/kernel/fixtures/process-crash/pending-turn-node.json"
    )
  ).parseJson() as {
    identity: unknown;
    input: { pendingTurnNodeHash: string };
  };
  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const [moduleDependencies, filesystemDependencies] = await Promise.all([
      loadPacketAssertionDependencies(manifest.authorityPackets, moduleSource),
      loadPacketAssertionDependencies(
        manifest.authorityPackets,
        filesystemSource
      ),
    ]);
    if (
      moduleDependencies.kernelIdentity === undefined ||
      filesystemDependencies.kernelIdentity === undefined
    ) {
      throw new Error(`kernel lane ${manifestPath} resolved no identity`);
    }
    const [moduleIdentity, filesystemIdentity] = await Promise.all([
      moduleDependencies.kernelIdentity.computeIdentity(
        "turn-node",
        fixture.identity
      ),
      filesystemDependencies.kernelIdentity.computeIdentity(
        "turn-node",
        fixture.identity
      ),
    ]);
    expect(moduleIdentity).toBe(fixture.input.pendingTurnNodeHash);
    expect(filesystemIdentity).toBe(fixture.input.pendingTurnNodeHash);
    expect(moduleDependencies.secretPatterns).toEqual(
      filesystemDependencies.secretPatterns
    );
  }

  // A selection whose packets declare no identity recipes — today every
  // non-kernel lane — resolves no kernel identity rather than silently
  // loading kernel recipes, so integrity assertions in such a selection
  // fail loudly at evaluation time.
  const coreDependencies = await loadPacketAssertionDependencies(
    ["spec/core/authority-packet.json"],
    filesystemSource
  );
  expect(coreDependencies.kernelIdentity).toBeUndefined();
  expect(coreDependencies.secretPatterns?.length).toBeGreaterThan(0);

  // Conflicting recipes across one selection are a configuration error, and
  // resolution rejects through the promise rather than throwing
  // synchronously.
  const syntheticPacket = (packetId: string, recipesPath: string): string =>
    JSON.stringify({
      conformancePlans: [],
      identityRecipes: recipesPath,
      operationCatalog: "catalog.json",
      packetId,
    });
  const conflictSource = createMemoryAuthoritySource({
    "catalog.json": "{}",
    "first-recipes.json": "{}",
    "packet-a.json": syntheticPacket("test.a", "first-recipes.json"),
    "packet-b.json": syntheticPacket("test.b", "second-recipes.json"),
    "second-recipes.json": "{}",
  });
  const conflict = loadPacketAssertionDependencies(
    ["packet-a.json", "packet-b.json"],
    conflictSource
  );
  expect(conflict).toBeInstanceOf(Promise);
  await expect(conflict).rejects.toThrow("conflicting identity recipes");
});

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
  const filesystemInput =
    await loadCertificationAuthorityInput(filesystemSource);

  const planShape = (plans: Awaited<ReturnType<typeof readPlans>>): unknown =>
    plans.map((plan) => ({
      checkIds: plan.checks.map(({ check }) => check.checkId),
      fixtures: [...plan.fixtures.keys()].toSorted(),
      packetId: plan.plan.packetId,
      planId: plan.plan.planId,
      planVersion: plan.plan.planVersion,
      scenarios: [...plan.scenarios.keys()].toSorted(),
    }));

  const loadBoth = async (
    manifest: Awaited<ReturnType<typeof readAdapterManifest>>
  ) => {
    const options = { packets: [], plans: [] } as const;
    const [modulePlans, filesystemPlans] = await Promise.all([
      readModulePlans(manifest),
      readPlans(manifest, { ...options }, filesystemInput),
    ]);
    return { filesystemPlans, modulePlans };
  };

  const selections: Record<string, number> = {};
  for (const manifestPath of KERNEL_LANES) {
    const manifest = await readAdapterManifest(manifestPath);
    const { filesystemPlans, modulePlans } = await loadBoth(manifest);
    expect(planShape(modulePlans)).toEqual(planShape(filesystemPlans));
    expect(modulePlans.length).toBe(filesystemPlans.length);
    expect(modulePlans.length).toBeGreaterThan(0);

    const moduleSelection = selectChecksCore(
      modulePlans,
      manifest,
      emptySelection
    );
    const filesystemSelection = selectChecks(
      filesystemPlans,
      manifest,
      emptySelection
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
    const moduleSelection = selectChecksCore(
      modulePlans,
      manifest,
      emptySelection
    );
    const filesystemSelection = selectChecks(
      filesystemPlans,
      manifest,
      emptySelection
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

test("portable plan admission diagnoses an enforcing syscall when its catalog was not selected", async () => {
  const planId = "missing-catalog";
  const packetId = "tuvren.kernel.protocol";
  const fixturePath = "missing-catalog.json";
  const plan = {
    planId,
    packetId,
    planVersion: "0.1.0",
    applicability: { capabilities: ["probe"] },
    checks: [
      {
        checkId: "missing.catalog",
        operation: "kernel.store.has",
        steps: [
          {
            stepId: "read",
            operation: "kernel.store.has",
            arguments: { hash: "0".repeat(64) },
          },
        ],
        assertions: [{ kind: "resultField", field: "$", equals: "ok" }],
      },
    ],
  };
  const source = createMemoryAuthoritySource({
    ...Object.fromEntries(
      generatedAuthorityDocuments.map((document) => [
        document.id,
        document.bytes,
      ])
    ),
    [fixturePath]: JSON.stringify(plan),
  });
  const manifest = await readAdapterManifest(KERNEL_LANES[0]);
  await expect(
    readModulePlans(
      { ...manifest, authorityPackets: [] },
      { ...emptySelection, plans: [fixturePath] },
      source
    )
  ).rejects.toThrow(
    `verification: enforcing plan ${planId} requires the operation catalog for packet ${packetId}; load its authority packet`
  );
});

test("a selected undetected-register byte changes the portable certificate verifierAuthority", async () => {
  const profile = (await kernelProfiles())[0];
  const register = generatedAuthorityInventory.kernelUndetectedRegisters.at(0);
  if (profile === undefined || register === undefined) {
    throw new Error("missing kernel profile or register");
  }
  const mutatedSource = createModuleAuthoritySource(
    generatedAuthorityDocuments.map((document) => {
      if (document.id !== register) {
        return document;
      }
      const bytes = new Uint8Array(document.bytes.length + 1);
      bytes.set(document.bytes);
      bytes[document.bytes.length] = 0x20;
      return { ...document, bytes };
    })
  );
  const packets = [CANONICAL_PACKET];
  const fields = await certificateVerifierAuthority(
    packets,
    profile,
    mutatedSource,
    () =>
      computeSourceVerifierDigestsFromAuthority(
        packets,
        createModuleVerifierAuthority(mutatedSource)
      )
  );
  expect(fields).toMatch(SHA_256);
  expect(fields).not.toBe(
    (await computeSourceVerifierDigests(packets)).verifierAuthority
  );
});
