import type { ConformanceEvidence } from "../../scripts/lib/conformance-contract.js";
import type { AdapterManifest } from "../harness/adapter-client.js";
import type { CompiledConformancePlan } from "../plan-compiler/index.js";
import { finishCertificate } from "./bundle.js";
import { readProfileUndetectedClaims } from "./profile.js";
import type { CertificationProfile } from "./profile.js";
import { computeCertificateDigests } from "./provenance.js";
import type { CertificateDigests } from "./provenance.js";
import type { CertificationAuthorityInput } from "./schema-validation.js";

interface RunOptions {
  adapter: string;
  controlReport?: string;
  capabilities: readonly string[];
  checks: readonly string[];
  packets: readonly string[];
  plans: readonly string[];
  shard?: unknown;
  publishedTestkit?: boolean;
}

import { scopedEvidence } from "../harness/core/profile-bundles.js";
import type { ProfileBundle } from "../harness/core/profile-bundles.js";

export type { ProfileBundle } from "../harness/core/profile-bundles.js";

export const finalizeProfileBundles = async (
  options: RunOptions,
  manifest: AdapterManifest,
  profiles: readonly CertificationProfile[],
  plans: readonly CompiledConformancePlan[],
  evidence: ConformanceEvidence,
  before: CertificateDigests | undefined,
  authority?: CertificationAuthorityInput
): Promise<ProfileBundle[]> => {
  const packetPaths =
    options.packets.length > 0 ? options.packets : manifest.authorityPackets;
  const claimsByProfile = await Promise.all(
    profiles.map((profile) =>
      readProfileUndetectedClaims(packetPaths, profile, authority)
    )
  );
  // All registers are read before the shared final provenance snapshot.
  const after =
    before === undefined
      ? undefined
      : await computeCertificateDigests(manifest, options.adapter);
  const bundles: ProfileBundle[] = [];
  for (const [index, profile] of profiles.entries()) {
    const undetectedClaims = claimsByProfile[index];
    if (undetectedClaims === undefined) {
      throw new Error(`missing register for ${profile.profileId}`);
    }
    const scoped = scopedEvidence(profile, plans, evidence);
    const fields = await finishCertificate(
      options,
      manifest,
      profile,
      plans,
      scoped.checkResults,
      scoped.status,
      before,
      { digests: after, undetectedClaims },
      authority
    );
    bundles.push({ fields, evidence: scoped, profileId: profile.profileId });
  }
  return bundles;
};
