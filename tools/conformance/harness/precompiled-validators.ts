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

/** Runtime lookup over checked-in precompiled validators. There is intentionally no runtime-compile fallback. */

import { canonicalSchemaKey } from "./core/schema-key.js";
import type {
  GeneratedValidationError,
  GeneratedValidator,
  GeneratedValidatorEntry,
} from "./generated/validators/index.js";
import {
  controlInputValidatorEntries,
  observationValidatorEntries,
  schemaValidValidatorEntries,
} from "./generated/validators/index.js";

/** Runtime validator surface honestly exposed by Ajv standalone output. */
export type PrecompiledValidator = GeneratedValidator;
export type PrecompiledValidationError = GeneratedValidationError;

/** Type-predicate view of a validator whose schema is known at the driver composition site. */
export interface TypePredicatePrecompiledValidator<T> {
  (value: unknown): value is T;
  readonly errors?: readonly GeneratedValidationError[] | null;
  readonly evaluated?: unknown;
}

/**
 * Adapt a schema-specific precompiled validator to a type predicate without
 * copying or freezing its mutable error state. The caller supplies the type
 * only for validators whose schema is already pinned by precompiledSchemaKeys;
 * validation itself remains entirely in the generated function.
 */
export const precompiledTypeValidator = <T>(
  validate: PrecompiledValidator
): TypePredicatePrecompiledValidator<T> => {
  const typed = (value: unknown): value is T => validate(value);
  Object.defineProperties(typed, {
    errors: {
      configurable: true,
      get: () => validate.errors,
    },
    evaluated: {
      configurable: true,
      get: () => validate.evaluated,
    },
  });
  return typed;
};

type Entry = GeneratedValidatorEntry;

const mapFrom = (
  entries: readonly Entry[]
): ReadonlyMap<string, PrecompiledValidator> => new Map(entries);

const observationValidators = mapFrom(observationValidatorEntries);
const controlInputValidators = mapFrom(controlInputValidatorEntries);
const schemaValidValidators = mapFrom(schemaValidValidatorEntries);

export class MissingPrecompiledValidatorError extends Error {
  constructor(family: string, key: string) {
    super(
      `no precompiled ${family} validator for schema ${key.slice(0, 160)}; regenerate ${"tools/conformance/harness/generated/validators"} after intentional authority drift`
    );
    this.name = "MissingPrecompiledValidatorError";
  }
}

const lookup = (
  registry: ReadonlyMap<string, PrecompiledValidator>,
  schema: unknown,
  family: string
): PrecompiledValidator => {
  const key = canonicalSchemaKey(schema);
  const validate = registry.get(key);
  if (validate === undefined) {
    throw new MissingPrecompiledValidatorError(family, key);
  }
  return validate;
};

export const precompiledObservationValidator = (
  schema: unknown
): PrecompiledValidator => lookup(observationValidators, schema, "observation");

export const precompiledControlInputValidator = (
  schema: unknown
): PrecompiledValidator =>
  lookup(controlInputValidators, schema, "control-input");

export const precompiledSchemaValidValidator = (
  schema: unknown
): PrecompiledValidator => lookup(schemaValidValidators, schema, "schemaValid");

/** Exact default Ajv errorsText rendering used by the former runtime compile sites. */
export const precompiledErrorsText = (
  errors:
    | readonly { instancePath?: string; message?: string }[]
    | null
    | undefined
): string => {
  if (!errors || errors.length === 0) {
    return "No errors";
  }
  return errors
    .map(
      (error) =>
        `data${error.instancePath ?? ""} ${error.message ?? "is invalid"}`
    )
    .reduce((text, message) => `${text}, ${message}`);
};

export const assertPrecompiledAuthoritySchema = (
  schema: unknown,
  expectedKey: string,
  label: string
): void => {
  const actualKey = canonicalSchemaKey(schema);
  if (actualKey !== expectedKey) {
    throw new Error(
      `${label} does not match the checked-in precompiled validator authority; regenerate tools/conformance/harness/generated/validators after intentional schema drift`
    );
  }
};
