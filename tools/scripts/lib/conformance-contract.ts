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

import type {
  AuthoritySource,
  SyncAuthoritySource,
} from "../../conformance/harness/core/authority-source.js";
import { assertConformanceEvidence as assertConformanceEvidenceCore } from "../../conformance/harness/core/evidence.js";
import type { ConformanceEvidenceValidation } from "../../conformance/harness/core/evidence.js";
import {
  certificationEvidenceContractValidator,
  precompiledSchemaKeys,
} from "../../conformance/harness/generated/validators/index.js";
import { createRepositoryAuthoritySource } from "../../conformance/harness/node-authority-source.js";
import { assertPrecompiledAuthoritySchema } from "../../conformance/harness/precompiled-validators.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const CERTIFICATION_EVIDENCE_SCHEMA =
  "tools/schemas/certification-evidence.schema.json";

/** Compile certification evidence validation without host I/O. */
export const createConformanceEvidenceValidation = (
  schema: unknown
): ConformanceEvidenceValidation => {
  if (!(typeof schema === "boolean" || isRecord(schema))) {
    throw new Error(
      "certification evidence schema must be an object or boolean"
    );
  }
  assertPrecompiledAuthoritySchema(
    schema,
    precompiledSchemaKeys.certificationEvidenceContract,
    CERTIFICATION_EVIDENCE_SCHEMA
  );
  const validate = certificationEvidenceContractValidator;

  return {
    assertSchema: (value, label) => {
      if (validate(JSON.parse(JSON.stringify(value)) as unknown)) {
        return;
      }

      const violations = (validate.errors ?? [])
        .map(
          (error) =>
            `${error.instancePath || "/"} ${error.message ?? "is invalid"}`
        )
        .join("; ");
      throw new Error(
        `${label} does not match ${CERTIFICATION_EVIDENCE_SCHEMA}: ${violations}`
      );
    },
    schema,
  };
};

/** Read evidence schema validation through an authority input port. */
export const readConformanceEvidenceValidation = async (
  source: AuthoritySource
): Promise<ConformanceEvidenceValidation> =>
  createConformanceEvidenceValidation(
    (await source.readText(CERTIFICATION_EVIDENCE_SCHEMA)).parseJson()
  );

/** Synchronous evidence schema read for compatibility driver composition. */
export const readConformanceEvidenceValidationSync = (
  source: SyncAuthoritySource
): ConformanceEvidenceValidation =>
  createConformanceEvidenceValidation(
    source.readTextSync(CERTIFICATION_EVIDENCE_SCHEMA).parseJson()
  );

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryEvidenceValidation: ConformanceEvidenceValidation | undefined;
const repositoryConformanceEvidenceValidation =
  (): ConformanceEvidenceValidation => {
    repositoryEvidenceValidation ??= readConformanceEvidenceValidationSync(
      repositoryAuthoritySource
    );
    return repositoryEvidenceValidation;
  };

/**
 * Certification evidence structural and schema validation with the repository
 * default schema validation injected. The portable implementation lives in
 * `tools/conformance/harness/core/evidence.ts`.
 */
export const assertConformanceEvidence: (
  value: unknown,
  label: string,
  validation?: ConformanceEvidenceValidation
) => asserts value is import("../../conformance/harness/core/evidence.js").ConformanceEvidence = (
  value: unknown,
  label: string,
  validation: ConformanceEvidenceValidation = repositoryConformanceEvidenceValidation()
): asserts value is import("../../conformance/harness/core/evidence.js").ConformanceEvidence => {
  assertConformanceEvidenceCore(value, label, validation);
};

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  assertConformanceSuiteManifest,
  createAssertionResult,
  createCheckResult,
  createConformanceEvidenceSummary,
  deriveConformanceRunStatus,
  findCheckedInFailureViolations,
  toCheckedInCheckResult,
} from "../../conformance/harness/core/evidence.js";
export type {
  ConformanceAssertionResult,
  ConformanceCheckResult,
  ConformanceEvidence,
  ConformanceEvidenceSummary,
  ConformanceEvidenceValidation,
  ConformanceFailure,
  ConformanceFailureClassification,
  ConformanceFailureOperand,
  ConformanceRunStatus,
  ConformanceStatus,
  ConformanceSuiteManifest,
  SuiteCheck,
  SuiteFixture,
  SuiteScenario,
  UndetectedClaim,
} from "../../conformance/harness/core/evidence.js";
