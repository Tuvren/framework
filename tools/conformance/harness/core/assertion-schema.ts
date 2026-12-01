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

/** Portable schemaValid assertion semantics over an injected validator compiler seam. */

import type { AssertionContext } from "./assertion-evaluation.js";
import { readPath } from "./assertion-path.js";
import type { ConformancePlanAssertion } from "./plan.js";
import { canonicalSchemaKey } from "./schema-key.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Compiled schema validator shape required by schemaValid evaluation. */
export interface SchemaValidatingFunction {
  (value: unknown): boolean;
  errors?: readonly unknown[] | null;
}

/**
 * Schema-validator lookup injected by the host driver. Production composition
 * resolves checked-in precompiled validators through this seam, while the
 * portable core owns memoization, key canonicalization, and asynchronous-schema
 * rejection. Tests may inject a runtime Ajv oracle explicitly; the portable core
 * itself never compiles schemas.
 */
export type RawSchemaValidatorCompiler = (
  schema: boolean | Record<string, unknown>
) => SchemaValidatingFunction;

/** Memoized schema validator compiler surface injected into assertion evaluation. */
export type SchemaValidatorCompiler = (
  schema: boolean | Record<string, unknown>
) => SchemaValidatingFunction;

// Compile each distinct schema once per process instead of once per
// schemaValid assertion (KRT-BM004; audit finding [C-02]). Schemas arrive as
// fixture-embedded values without a reliable `$id`, and the same logical
// schema is re-read as a fresh object per plan/fixture load — so reference
// identity is NOT a safe cache key. Key by content (stable JSON) instead:
// two structurally identical schemas share a compiled validator, and two
// distinct schemas can never collide. Mirrors the memoization pattern in
// typescript/runtime/src/lib/tool-execution-helpers.ts.

// JSON.stringify is key-order sensitive, so serialize with sorted object
// keys: the same schema loaded from differently-ordered JSON still hits one
// cache entry, while any semantic difference changes the key. The rebuilt
// object uses own data properties so a literal "__proto__" property name lands as
// an own property instead of vanishing through the inherited setter — with
// a plain {} two schemas differing only in a "__proto__" member would
// serialize identically and collide.
// The canonical key implementation lives in schema-key.ts so schemaValid,
// catalog input/observation, and generated-validator registries can never drift
// onto different content identity semantics.
/**
 * Wrap a raw driver compiler with the portable memoization and
 * asynchronous-schema rejection semantics. The returned compiler shares one
 * content-keyed cache; distinct wrappers each carry their own cache, exactly
 * as one process-wide cache did before the seam was injected.
 */
export const createSchemaValidatorCompiler = (
  compile: RawSchemaValidatorCompiler
): SchemaValidatorCompiler => {
  const schemaValidatorCache = new Map<string, SchemaValidatingFunction>();
  return (schema) => {
    const key = canonicalSchemaKey(schema);
    const cached = schemaValidatorCache.get(key);

    if (cached !== undefined) {
      return cached;
    }

    const validate = compile(schema);
    // schemaValid is synchronous; reject Ajv's async validators before caching.
    if ("$async" in validate && validate.$async) {
      throw new Error(
        "schemaValid assertion does not support asynchronous schemas"
      );
    }

    schemaValidatorCache.set(key, validate);
    return validate;
  };
};

const readJsonSchema = (
  value: unknown,
  label: string
): boolean | Record<string, unknown> => {
  if (typeof value === "boolean" || isRecord(value)) {
    return value;
  }

  throw new Error(`${label} must contain a JSON Schema object or boolean`);
};

export const assertSchemaValid = (
  assertion: ConformancePlanAssertion,
  context: AssertionContext,
  compile: SchemaValidatorCompiler | undefined
): boolean => {
  if (assertion.schema === undefined) {
    throw new Error("schemaValid assertion requires schema");
  }
  if (compile === undefined) {
    throw new Error(
      "schemaValid assertion requires an injected schema validator compiler"
    );
  }

  const value = readPath(context, assertion.path ?? "$.result");
  const schema = readPath(context, assertion.schema);
  const validate = compile(readJsonSchema(schema, assertion.schema));
  return validate(value);
};
