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

/** Portable profile bundle semantics: per-profile evidence scoping decisions. */

import type { BundleFields, CertificateObservations } from "./certificate.js";
import { assembleCertificate } from "./certificate.js";
import type { CertificateDigests } from "./certification-digests.js";
import {
  createConformanceEvidenceSummary,
  deriveConformanceRunStatus,
} from "./evidence.js";
import type { ConformanceEvidence } from "./evidence.js";
import type { CompiledConformancePlan } from "./plan.js";
import type { CertificationProfile } from "./profile.js";

export interface ProfileBundle {
  fields: BundleFields;
  evidence: ConformanceEvidence;
  profileId: string;
}

export const scopedEvidence = (
  profile: CertificationProfile,
  plans: readonly CompiledConformancePlan[],
  evidence: ConformanceEvidence
): ConformanceEvidence => {
  const claims = new Set(profile.claimIds);
  const checks = new Set(
    plans.flatMap(({ checks }) =>
      checks.flatMap(({ check }) =>
        [
          ...(check.claimIds ?? []),
          ...(check.steps ?? []).flatMap((step) => step.claimIds ?? []),
        ].some((claim) => claims.has(claim))
          ? [check.checkId]
          : []
      )
    )
  );
  const belongs = (id: string): boolean =>
    checks.has(id) || id.startsWith(`profile.${profile.profileId}.`);
  const selection = (evidence.selection ?? []).map((entry) =>
    belongs(entry.checkId)
      ? entry
      : { checkId: entry.checkId, selected: false, reason: "outside-profile" }
  );
  const checkResults = evidence.checkResults.filter(({ checkId }) =>
    belongs(checkId)
  );
  const nonApplicableCheckIds = selection
    .filter(
      (entry) =>
        !(
          entry.selected ||
          entry.reason === "outside-profile" ||
          entry.reason?.startsWith("not run:")
        )
    )
    .map((entry) => entry.checkId);
  const outsideProfileChecks = selection.filter(
    (entry) => entry.reason === "outside-profile"
  ).length;
  const summary = {
    ...createConformanceEvidenceSummary(checkResults),
    applicableChecks: checkResults.length,
    nonApplicableChecks: nonApplicableCheckIds.length,
    outsideProfileChecks,
    totalChecks:
      checkResults.length + nonApplicableCheckIds.length + outsideProfileChecks,
  };
  return {
    ...evidence,
    checkResults,
    nonApplicableCheckIds,
    selection,
    status: deriveConformanceRunStatus(summary),
    summary,
  };
};

export const assembleProfileBundles = async (
  observations: CertificateObservations,
  profiles: readonly CertificationProfile[],
  plans: readonly CompiledConformancePlan[],
  evidence: ConformanceEvidence,
  before: CertificateDigests | undefined
): Promise<ProfileBundle[]> => {
  const claimsByProfile = await Promise.all(
    profiles.map((profile) => observations.readUndetectedClaims(profile))
  );
  // All registers are read before the shared final provenance snapshot.
  const after =
    before === undefined ? undefined : await observations.captureDigests();
  const bundles: ProfileBundle[] = [];
  for (const [index, profile] of profiles.entries()) {
    const undetectedClaims = claimsByProfile[index];
    if (undetectedClaims === undefined) {
      throw new Error(`missing register for ${profile.profileId}`);
    }
    const scoped = scopedEvidence(profile, plans, evidence);
    const fields = await assembleCertificate(
      observations,
      profile,
      plans,
      scoped.checkResults,
      scoped.status,
      before,
      { digests: after, undetectedClaims }
    );
    bundles.push({ fields, evidence: scoped, profileId: profile.profileId });
  }
  return bundles;
};
