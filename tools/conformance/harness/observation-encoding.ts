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

/**
 * Node driver composition: observation validation semantics live in the
 * portable core behind an injected compiler seam; the driver wired here
 * resolves that seam through checked-in precompiled validators.
 */

import type { CatalogOperation } from "../plan-compiler/certification-rules.js";
import type {
  AuthoritySource,
  SyncAuthoritySource,
} from "./core/authority-source.js";
import type {
  ObservationEncodingValidation,
  ObservationSchemaCompiler,
} from "./core/observation-encoding.js";
import { createObservationEncodingValidationWithCompiler } from "./core/observation-encoding.js";
import { precompiledSchemaKeys } from "./generated/validators/index.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";
import {
  assertPrecompiledAuthoritySchema,
  precompiledErrorsText,
  precompiledObservationValidator,
} from "./precompiled-validators.js";

// biome-ignore lint/performance/noBarrelFile: stable observation compatibility exports while the lossless codec lives in the portable core
export {
  ObservationEncodingError,
  assertLosslessFrame,
} from "./core/lossless-frame.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const OBSERVATION_ENCODING_SCHEMA_PATH =
  "tools/schemas/conformance-observation-encoding.schema.json";

export type { ObservationEncodingValidation } from "./core/observation-encoding.js";

/** Create observation validation without host I/O; precompiled validator lookup stays driver-side behind the injected compiler seam. */
export const createObservationEncodingValidation = (
  encoding: unknown
): ObservationEncodingValidation => {
  if (!isRecord(encoding)) {
    throw new Error("invalid observation encoding schema");
  }
  assertPrecompiledAuthoritySchema(
    encoding,
    precompiledSchemaKeys.encodingSchema,
    "tools/schemas/conformance-observation-encoding.schema.json"
  );
  const compiler: ObservationSchemaCompiler = {
    compile: (schema) => precompiledObservationValidator(schema),
    errorsText: (errors) =>
      precompiledErrorsText(
        errors as readonly { instancePath?: string; message?: string }[] | null
      ),
  };
  return createObservationEncodingValidationWithCompiler(encoding, compiler);
};

/** Load observation validation through an authority input port. */
export const readObservationEncodingValidation = async (
  source: AuthoritySource
): Promise<ObservationEncodingValidation> =>
  createObservationEncodingValidation(
    (await source.readText(OBSERVATION_ENCODING_SCHEMA_PATH)).parseJson()
  );

/** Synchronous authority read for compatibility driver composition. */
export const readObservationEncodingValidationSync = (
  source: SyncAuthoritySource
): ObservationEncodingValidation =>
  createObservationEncodingValidation(
    source.readTextSync(OBSERVATION_ENCODING_SCHEMA_PATH).parseJson()
  );

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryValidation: ObservationEncodingValidation | undefined;
const repositoryObservationValidation = (): ObservationEncodingValidation => {
  repositoryValidation ??= readObservationEncodingValidationSync(
    repositoryAuthoritySource
  );
  return repositoryValidation;
};

/** Compatibility entry point; the explicit form is {@link createObservationEncodingValidation}. */
export const validateObservation = (
  operation: CatalogOperation | undefined,
  observation: {
    events?: readonly unknown[];
    result?: unknown;
    state?: unknown;
  },
  requireResult = false,
  validation: ObservationEncodingValidation = repositoryObservationValidation()
): void =>
  validation.validateObservation(operation, observation, requireResult);
