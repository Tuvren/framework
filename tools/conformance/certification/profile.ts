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

/** Node driver facade: certification profile semantics live in the portable core; repository authority fallback stays here. */

import type { AdapterManifest } from "../harness/core/adapter-manifest.js";
import type { CertificationAuthorityInput } from "../harness/core/certification-schemas.js";
import type { UndetectedClaim } from "../harness/core/evidence.js";
import {
  assertCertificateUndetectedClaims as assertCertificateUndetectedClaimsCore,
  readClaimedProfiles as readClaimedProfilesCore,
  readProfileAuthority as readProfileAuthorityCore,
  readProfileScopedControls as readProfileScopedControlsCore,
  readProfileUndetectedClaims as readProfileUndetectedClaimsCore,
  readUndetectedRegister as readUndetectedRegisterCore,
  readUndetectedRegisterReferences as readUndetectedRegisterReferencesCore,
} from "../harness/core/profile.js";
import type { CertificationProfile } from "../harness/core/profile.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { loadCertificationAuthorityInput } from "./schema-validation.js";

const repositoryAuthoritySource = createRepositoryAuthoritySource();

const certificationInput = async (
  input?: CertificationAuthorityInput
): Promise<CertificationAuthorityInput> =>
  input ?? (await loadCertificationAuthorityInput(repositoryAuthoritySource));

export const readClaimedProfiles = async (
  manifest: AdapterManifest,
  packetPaths: readonly string[],
  authority?: CertificationAuthorityInput
): Promise<CertificationProfile[]> =>
  readClaimedProfilesCore(
    manifest,
    packetPaths,
    await certificationInput(authority)
  );

export const readProfileAuthority = async (
  packetPaths: readonly string[],
  authority?: CertificationAuthorityInput
): Promise<ReadonlyMap<string, readonly CertificationProfile[]>> =>
  readProfileAuthorityCore(packetPaths, await certificationInput(authority));

export const readUndetectedRegisterReferences = async (
  packetPath: string,
  authority?: CertificationAuthorityInput
): Promise<ReadonlyMap<string, string>> =>
  readUndetectedRegisterReferencesCore(
    packetPath,
    await certificationInput(authority)
  );

export const readUndetectedRegister = async (
  packetPath: string,
  profileId: string,
  authority?: CertificationAuthorityInput
): Promise<Record<string, string>> =>
  readUndetectedRegisterCore(
    packetPath,
    profileId,
    await certificationInput(authority)
  );

export const readProfileUndetectedClaims = async (
  packetPaths: readonly string[],
  profile: Pick<CertificationProfile, "profileId" | "claimIds">,
  authority?: CertificationAuthorityInput
): Promise<UndetectedClaim[]> =>
  readProfileUndetectedClaimsCore(
    packetPaths,
    profile,
    await certificationInput(authority)
  );

/** Validate a certificate against the unique register selected by its packets. */
export const assertCertificateUndetectedClaims = async (
  value: unknown,
  packetPaths: readonly string[],
  profile: Pick<CertificationProfile, "profileId" | "claimIds">,
  authority?: CertificationAuthorityInput
): Promise<UndetectedClaim[]> =>
  assertCertificateUndetectedClaimsCore(
    value,
    packetPaths,
    profile,
    await certificationInput(authority)
  );

export const readProfileScopedControls = async (
  manifest: AdapterManifest,
  profile: Pick<CertificationProfile, "profileId" | "claimIds">,
  authority?: CertificationAuthorityInput
): Promise<string[]> =>
  readProfileScopedControlsCore(
    manifest,
    profile,
    await certificationInput(authority)
  );

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  assertProfileCapabilities,
  assertProfileClaimInventory,
  assertUndetectedClaimsMatch,
  findProfileSelectionFailures,
} from "../harness/core/profile.js";
export type {
  CertificationProfile,
  ProfileSelectionFailure,
} from "../harness/core/profile.js";
