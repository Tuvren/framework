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
} from "../harness/core/authority-source.js";
import {
  CONTROL_INPUT_ENCODING_SCHEMA_PATH,
  createControlInputValidationWithCompiler,
} from "../harness/core/control-input.js";
import type {
  ControlInputSchemaCompiler,
  ControlInputValidation,
} from "../harness/core/control-input.js";
import { precompiledSchemaKeys } from "../harness/generated/validators/index.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import {
  assertPrecompiledAuthoritySchema,
  precompiledControlInputValidator,
  precompiledErrorsText,
} from "../harness/precompiled-validators.js";
import type { CatalogOperation } from "./certification-rules.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Create control-input validation without touching the filesystem. */
export const createControlInputValidation = (
  encoding: unknown
): ControlInputValidation => {
  if (!isRecord(encoding)) {
    throw new Error("invalid observation encoding schema");
  }
  assertPrecompiledAuthoritySchema(
    encoding,
    precompiledSchemaKeys.encodingSchema,
    "tools/schemas/conformance-observation-encoding.schema.json"
  );

  const compiler: ControlInputSchemaCompiler = {
    compile: (schema) => precompiledControlInputValidator(schema),
    errorsText: (errors) =>
      precompiledErrorsText(
        errors as readonly { instancePath?: string; message?: string }[] | null
      ),
  };
  return createControlInputValidationWithCompiler(encoding, compiler);
};

/** Load control-input validation through an authority port. */
export const readControlInputValidation = async (
  source: AuthoritySource
): Promise<ControlInputValidation> =>
  createControlInputValidation(
    (await source.readText(CONTROL_INPUT_ENCODING_SCHEMA_PATH)).parseJson()
  );

/** Synchronous authority read for compatibility driver composition. */
export const readControlInputValidationSync = (
  source: SyncAuthoritySource
): ControlInputValidation =>
  createControlInputValidation(
    source.readTextSync(CONTROL_INPUT_ENCODING_SCHEMA_PATH).parseJson()
  );

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryValidation: ControlInputValidation | undefined;
const repositoryControlInputValidation = (): ControlInputValidation => {
  repositoryValidation ??= readControlInputValidationSync(
    repositoryAuthoritySource
  );
  return repositoryValidation;
};

/** Compatibility synchronous entry point; the pure injected form is {@link createControlInputValidation}. */
export const operationInputProblem = (
  operation: CatalogOperation | undefined,
  input: unknown,
  projected = false
): string | undefined =>
  repositoryControlInputValidation().operationInputProblem(
    operation,
    input,
    projected
  );

/** Compatibility synchronous entry point; the pure injected form is {@link createControlInputValidation}. */
export const controlInputProblem = (
  operation: CatalogOperation | undefined,
  input: unknown,
  projected = false
): string | undefined =>
  repositoryControlInputValidation().controlInputProblem(
    operation,
    input,
    projected
  );

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  CONTROL_INPUT_ENCODING_SCHEMA_PATH,
  controlConsumesInstance,
} from "../harness/core/control-input.js";
export type { ControlInputValidation } from "../harness/core/control-input.js";
