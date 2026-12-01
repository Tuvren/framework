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

/** Portable control-input validation semantics: schema projection and literal unwrapping. */

import type { CatalogOperation } from "./certification-rules.js";

type JsonSchema = boolean | Record<string, unknown>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const CONTROL_INPUT_ENCODING_SCHEMA_PATH =
  "tools/schemas/conformance-observation-encoding.schema.json";

/** Synchronous control-input validation compiled from explicitly supplied encoding schema authority. */
export interface ControlInputValidation {
  controlInputProblem(
    operation: CatalogOperation | undefined,
    input: unknown,
    projected?: boolean
  ): string | undefined;
  operationInputProblem(
    operation: CatalogOperation | undefined,
    input: unknown,
    projected?: boolean
  ): string | undefined;
}

/** Control-input validation factory shape injected into certification rule wiring. */
export type ControlInputValidationFactory = (
  encoding: unknown
) => ControlInputValidation;

/** Compiled schema validator shape required by control-input validation. */
export interface ControlInputSchemaValidator {
  (value: unknown): boolean;
  errors?: readonly unknown[] | null;
}

/** Schema compiler injected by the host driver; the portable core never compiles schemas itself. */
export interface ControlInputSchemaCompiler {
  compile(schema: unknown): ControlInputSchemaValidator;
  errorsText(errors: readonly unknown[] | null | undefined): string;
}

/** Create control-input validation from explicit schema input and an injected compiler. */
export const createControlInputValidationWithCompiler = (
  encoding: unknown,
  compiler: ControlInputSchemaCompiler
): ControlInputValidation => {
  if (!isRecord(encoding)) {
    throw new Error("invalid observation encoding schema");
  }

  const validators = new Map<string, ControlInputSchemaValidator>();

  const operationInputProblem = (
    operation: CatalogOperation | undefined,
    input: unknown,
    projected = false
  ): string | undefined => {
    if (operation?.input === undefined) {
      return undefined;
    }
    const value = projected ? unwrapLiterals(input) : input;
    const schema = projected
      ? projectedSchema(operation.input, input)
      : operation.input;
    const key = JSON.stringify(schema);
    let validate = validators.get(key);
    if (validate === undefined) {
      validate = compiler.compile(schema);
      validators.set(key, validate);
    }
    return validate(value)
      ? undefined
      : `${operation.operationId} arguments: ${compiler.errorsText(validate.errors)}`;
  };

  return {
    controlInputProblem: (operation, input, projected = false) =>
      operation?.kind === "control"
        ? operationInputProblem(operation, input, projected)
        : undefined,
    operationInputProblem,
  };
};

export const controlConsumesInstance = (
  operation: CatalogOperation | undefined
): boolean =>
  operation?.kind === "control" &&
  operation.handles?.consumes?.includes("instance") === true &&
  isRecord(operation.input) &&
  Array.isArray(operation.input.required) &&
  operation.input.required.includes("instance");

const projectedSchema = (schema: JsonSchema, value: unknown): JsonSchema => {
  if (isRecord(value) && typeof value.$ref === "string") {
    return true;
  }
  if (!(isRecord(schema) && isRecord(value) && isRecord(schema.properties))) {
    return schema;
  }
  const properties = { ...schema.properties };
  for (const [key, child] of Object.entries(value)) {
    const field = properties[key];
    if (typeof field === "boolean" || isRecord(field)) {
      properties[key] = projectedSchema(field, child);
    }
  }
  return { ...schema, properties };
};

const unwrapLiterals = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(unwrapLiterals);
  }
  if (!isRecord(value)) {
    return value;
  }
  if (Object.hasOwn(value, "$literal")) {
    return value.$literal;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, unwrapLiterals(child)])
  );
};
