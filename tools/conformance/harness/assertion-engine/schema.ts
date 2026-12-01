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

/** Node driver composition: schemaValid memoization semantics live in the portable core; runtime Ajv compilation is the driver edge injected into them. */

import type { AnySchema, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type {
  SchemaValidatingFunction,
  SchemaValidatorCompiler,
} from "../core/assertion-schema.js";
import { createSchemaValidatorCompiler } from "../core/assertion-schema.js";

// Runtime Ajv compilation is the driver-only edge: the portable core owns the
// content-keyed memoization and asynchronous-schema rejection, while this
// compile closure is the single runtime code-generation site the driver
// injects (KRT-DK003 replaces it with precompiled validators wholesale).
const compileSchemaValidator = (
  schema: boolean | Record<string, unknown>
): SchemaValidatingFunction => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  return ajv.compile(schema as AnySchema) as ValidateFunction;
};

/**
 * Compatibility entry point with the process-wide memoized compiler. The
 * portable form is {@link createSchemaValidatorCompiler}; this composition
 * preserves the established driver behavior exactly, including validator
 * identity across structurally identical schemas.
 */
export const getCompiledSchemaValidator: SchemaValidatorCompiler =
  createSchemaValidatorCompiler(compileSchemaValidator);

// biome-ignore lint/performance/noBarrelFile: compatibility facade at the stable assertion schema import path
export { assertSchemaValid } from "../core/assertion-schema.js";
export type { SchemaValidatorCompiler } from "../core/assertion-schema.js";
