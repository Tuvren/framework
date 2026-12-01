import type { ConformanceEvidence } from "../../scripts/lib/conformance-contract.js";
import type { AdapterManifest } from "../harness/adapter-client.js";
import { assembleProfileBundles } from "../harness/core/profile-bundles.js";
import type { ProfileBundle } from "../harness/core/profile-bundles.js";
import type { CompiledConformancePlan } from "../plan-compiler/index.js";
import { repositoryCertificateObservations } from "./bundle.js";
import type { CertificateRunOptions } from "./bundle.js";
import type { CertificationProfile } from "./profile.js";
import type { CertificateDigests } from "./provenance.js";
import type { CertificationAuthorityInput } from "./schema-validation.js";

export type { ProfileBundle } from "../harness/core/profile-bundles.js";

export const finalizeProfileBundles = async (
  options: CertificateRunOptions,
  manifest: AdapterManifest,
  profiles: readonly CertificationProfile[],
  plans: readonly CompiledConformancePlan[],
  evidence: ConformanceEvidence,
  before: CertificateDigests | undefined,
  authority?: CertificationAuthorityInput
): Promise<ProfileBundle[]> =>
  assembleProfileBundles(
    repositoryCertificateObservations(options, manifest, authority),
    profiles,
    plans,
    evidence,
    before
  );
