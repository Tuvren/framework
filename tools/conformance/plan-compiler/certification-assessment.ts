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

import { readdir } from "node:fs/promises";
import nodePath from "node:path";

import { repositoryCertificationSchemaValidation } from "../certification/repository-schema-validation.js";
import type { CertificationSchemaValidation } from "../certification/schema-validation.js";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.js";
import type {
  CertificationAuthority,
  PlanCertificationAssessment,
} from "../harness/core/certification-assessment.js";
import {
  assessConformancePlan as assessConformancePlanCore,
  assessConformancePlans as assessConformancePlansCore,
  loadCertificationAuthority as loadCertificationAuthorityCore,
} from "../harness/core/certification-assessment.js";
import type { CertificationAuthorityInput } from "../harness/core/certification-schemas.js";
import type { ConformancePlan } from "../harness/core/plan.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { createControlInputValidation } from "./control-input.js";
import { conformancePlanValidatorForAuthority } from "./index.js";

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const SPEC_ROOT = nodePath.resolve(REPO_ROOT, "spec");
const PACKET_FILE_NAME = "authority-packet.json";

const repositoryAuthoritySource = createRepositoryAuthoritySource();

const certificationInput = async (
  input?: CertificationAuthorityInput
): Promise<CertificationAuthorityInput> =>
  input ?? (await loadCertificationAuthorityInput(repositoryAuthoritySource));

export const findAuthorityPackets = async (): Promise<string[]> => {
  const entries = await readdir(SPEC_ROOT, { recursive: true });

  return entries
    .filter((entry) => nodePath.basename(entry) === PACKET_FILE_NAME)
    .map((entry) =>
      nodePath.relative(REPO_ROOT, nodePath.resolve(SPEC_ROOT, entry))
    )
    .toSorted();
};

/** Reads catalogs and profiles through each packet's references; defaults to every packet under spec/. */
export const loadCertificationAuthority = async (
  packetPaths?: readonly string[],
  authority?: CertificationAuthorityInput
): Promise<CertificationAuthority> =>
  loadCertificationAuthorityCore(
    packetPaths ?? (await findAuthorityPackets()),
    await certificationInput(authority)
  );

export const assessConformancePlan = (
  plan: ConformancePlan,
  planPath: string,
  authority: CertificationAuthority,
  fixtures?: ReadonlyMap<string, unknown>,
  schemas: CertificationSchemaValidation = repositoryCertificationSchemaValidation()
): PlanCertificationAssessment =>
  assessConformancePlanCore(
    plan,
    planPath,
    authority,
    fixtures,
    schemas,
    createControlInputValidation
  );

export const assessConformancePlans = async (
  planPaths: readonly string[],
  authority: CertificationAuthority,
  input?: CertificationAuthorityInput
): Promise<PlanCertificationAssessment[]> =>
  assessConformancePlansCore(
    planPaths,
    authority,
    await certificationInput(input),
    conformancePlanValidatorForAuthority,
    createControlInputValidation
  );

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  assertCertificationEnforcement,
  collectEnforcedViolations,
  formatCertificationInventory,
} from "../harness/core/certification-assessment.js";
export type {
  CertificationAuthority,
  CertificationInventoryOptions,
  CertificationMode,
  EnforcedViolation,
  PacketCertificationAuthority,
  PlanCertificationAssessment,
} from "../harness/core/certification-assessment.js";
