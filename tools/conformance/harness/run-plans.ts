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

import nodePath from "node:path";

import type { CertificationAuthorityInput } from "../certification/schema-validation.js";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.js";
import { findAuthorityPackets } from "../plan-compiler/certification-assessment.js";
import type { AdapterManifest } from "./adapter-client.js";
import type { AuthoritySource } from "./core/authority-source.js";
import type { CompiledConformancePlan } from "./core/plan.js";
import { readPlansFromAuthority } from "./core/run-plans.js";
import type { RunPlanSelection } from "./core/run-plans.js";
import {
  adapterManifestValidator as precompiledAdapterManifestValidator,
  precompiledSchemaKeys,
} from "./generated/validators/index.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";
import { createControlInputValidation } from "./precompiled-control-input.js";
import { conformancePlanValidatorForAuthority } from "./precompiled-plan.js";
import {
  assertPrecompiledAuthoritySchema,
  precompiledTypeValidator,
} from "./precompiled-validators.js";
import type { TypePredicatePrecompiledValidator } from "./precompiled-validators.js";

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const ADAPTER_MANIFEST_SCHEMA_AUTHORITY_ID =
  "tools/conformance/adapter-protocol/adapter-manifest.schema.json";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJsonSchema = (
  value: unknown,
  label: string
): boolean | Record<string, unknown> => {
  if (typeof value === "boolean" || isRecord(value)) {
    return value;
  }

  throw new Error(`${label} must contain a JSON Schema object or boolean`);
};

const adapterManifestValidators = new Map<
  string,
  TypePredicatePrecompiledValidator<AdapterManifest>
>();

const createAdapterManifestValidator = (
  schemaValue: unknown,
  label: string
): TypePredicatePrecompiledValidator<AdapterManifest> => {
  const schema = readJsonSchema(schemaValue, label);
  assertPrecompiledAuthoritySchema(
    schema,
    precompiledSchemaKeys.adapterManifest,
    label
  );
  return precompiledTypeValidator<AdapterManifest>(
    precompiledAdapterManifestValidator
  );
};

const adapterManifestValidator = async (
  source: AuthoritySource
): Promise<TypePredicatePrecompiledValidator<AdapterManifest>> => {
  const document = await source.readText(ADAPTER_MANIFEST_SCHEMA_AUTHORITY_ID);
  const cached = adapterManifestValidators.get(document.text);
  if (cached !== undefined) {
    return cached;
  }
  const created = createAdapterManifestValidator(
    document.parseJson(),
    document.id
  );
  adapterManifestValidators.set(document.text, created);
  return created;
};

const repositoryAuthoritySource = createRepositoryAuthoritySource();

export const readAdapterManifest = async (
  path: string,
  source: AuthoritySource = repositoryAuthoritySource
): Promise<AdapterManifest> => {
  const value = (await source.readText(path)).parseJson();
  const validate = await adapterManifestValidator(source);

  if (!validate(value)) {
    throw new Error(
      `${path} failed adapter manifest validation: ${validate.errors
        ?.map((error) => `${error.instancePath || "/"} ${error.message ?? ""}`)
        .join("; ")}`
    );
  }

  return value;
};

export const readPlans = async (
  adapterManifest: AdapterManifest,
  options: RunPlanSelection,
  authorityInput?: CertificationAuthorityInput
): Promise<CompiledConformancePlan[]> =>
  readPlansFromAuthority(
    adapterManifest,
    options,
    authorityInput ??
      (await loadCertificationAuthorityInput(repositoryAuthoritySource)),
    {
      compileValidator: conformancePlanValidatorForAuthority,
      createControlInputValidation,
      findAuthorityPackets,
      outputPath: (planPath) => nodePath.resolve(REPO_ROOT, planPath),
    }
  );
