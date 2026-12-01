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

import type { AuthorityTextDocument } from "./core/authority-source.js";
import type {
  ConformancePlan,
  ConformancePlanSchemaValidator,
} from "./core/plan.js";
import { PLAN_SCHEMA_AUTHORITY_ID } from "./core/plan.js";
import {
  conformancePlanValidator as precompiledConformancePlanValidator,
  precompiledSchemaKeys,
} from "./generated/validators/index.js";
import {
  assertPrecompiledAuthoritySchema,
  precompiledTypeValidator,
} from "./precompiled-validators.js";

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

// Validators are keyed by exact canonical schema text. Authority bytes remain
// available on the input document for later digest equality, while parsed JSON
// is used only for validation semantics.
const planValidators = new Map<string, ConformancePlanSchemaValidator>();

/** Compile a plan validator from explicitly supplied schema data. */
export const createConformancePlanValidator = (
  schemaValue: unknown,
  label = PLAN_SCHEMA_AUTHORITY_ID
): ConformancePlanSchemaValidator => {
  const schema = readJsonSchema(schemaValue, label);
  assertPrecompiledAuthoritySchema(
    schema,
    precompiledSchemaKeys.conformancePlan,
    label
  );
  return precompiledTypeValidator<ConformancePlan>(
    precompiledConformancePlanValidator
  );
};

export const conformancePlanValidatorForAuthority = (
  schemaDocument: AuthorityTextDocument
): ConformancePlanSchemaValidator => {
  const cached = planValidators.get(schemaDocument.text);
  if (cached !== undefined) {
    return cached;
  }
  const created = createConformancePlanValidator(
    schemaDocument.parseJson(),
    schemaDocument.id
  );
  planValidators.set(schemaDocument.text, created);
  return created;
};
