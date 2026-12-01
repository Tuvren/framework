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

import { createControlInputValidationWithCompiler } from "./core/control-input.js";
import type {
  ControlInputSchemaCompiler,
  ControlInputValidation,
} from "./core/control-input.js";
import { precompiledSchemaKeys } from "./generated/validators/index.js";
import {
  assertPrecompiledAuthoritySchema,
  precompiledControlInputValidator,
  precompiledErrorsText,
} from "./precompiled-validators.js";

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
