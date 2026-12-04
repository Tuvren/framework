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

import type { GeneratedValidator } from "./generated/validators/index.js";
import {
  adapterManifestValidator,
  adapterProtocolDefinitionValidators,
} from "./generated/validators/index.js";

const run = (validate: GeneratedValidator, value: unknown): readonly string[] =>
  validate(value)
    ? []
    : (validate.errors ?? []).map(
        (error) =>
          `${error.instancePath || "/"} ${error.message ?? "is invalid"}`
      );

const definition = (name: string): GeneratedValidator => {
  const validate = Object.hasOwn(adapterProtocolDefinitionValidators, name)
    ? adapterProtocolDefinitionValidators[name]
    : undefined;

  if (validate === undefined) {
    throw new Error(`adapter protocol schema has no definition ${name}`);
  }

  return validate;
};

export const validatePrecompiledAdapterDefinition = (
  name: string,
  value: unknown
): readonly string[] => run(definition(name), value);

export const validatePrecompiledAdapterManifest = (
  value: unknown
): readonly string[] => run(adapterManifestValidator, value);
