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

/** Node driver facade: certification rule semantics live in the portable core; schema validation defaults are repository-bound here. */

import { repositoryCertificationSchemaValidation } from "../certification/repository-schema-validation.js";
import {
  certificationRuleDependencies as certificationRuleDependenciesCore,
  evaluateCertificationRules as evaluateCertificationRulesCore,
  parseOperationCatalog as parseOperationCatalogCore,
} from "../harness/core/certification-rules.js";
import type {
  CertificationRuleDependencies,
  CertificationViolation,
  OperationCatalog,
} from "../harness/core/certification-rules.js";
import type { CertificationSchemaValidation } from "../harness/core/certification-schemas.js";
import type { ConformancePlan } from "../harness/core/plan.js";
import { createControlInputValidation } from "./control-input.js";

/** Derive control-input and schema-registry dependencies from explicit schema authority. */
export const certificationRuleDependencies = (
  schemas: CertificationSchemaValidation
): CertificationRuleDependencies =>
  certificationRuleDependenciesCore(schemas, createControlInputValidation);

/** Validates against the pinned catalog schema before reading anything. */
export const parseOperationCatalog = (
  value: unknown,
  label: string,
  schemas: CertificationSchemaValidation = repositoryCertificationSchemaValidation()
): OperationCatalog => parseOperationCatalogCore(value, label, schemas);

/**
 * Evaluates every certification rule against one schema-valid plan. Without a
 * catalog the catalog-membership and observation-path rules cannot run, and
 * every literal boolean comparison counts because nothing declares it native.
 */
export const evaluateCertificationRules = (
  plan: ConformancePlan,
  catalog: OperationCatalog | undefined,
  fixtures?: ReadonlyMap<string, unknown>,
  schemas: CertificationSchemaValidation = repositoryCertificationSchemaValidation()
): CertificationViolation[] =>
  evaluateCertificationRulesCore(
    plan,
    catalog,
    fixtures,
    schemas,
    createControlInputValidation
  );

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  CERTIFICATION_RULE_IDS,
  nativeErrorAsserted,
} from "../harness/core/certification-rules.js";
export type {
  CatalogOperation,
  CertificationRuleDependencies,
  CertificationRuleId,
  CertificationViolation,
  OperationCatalog,
} from "../harness/core/certification-rules.js";
