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

import type { SyncAuthoritySource } from "./core/authority-source.js";
import type { CatalogOperation } from "./core/certification-rules.js";
import type { ObservationEncodingValidation } from "./core/observation-encoding.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";
import {
  createObservationEncodingValidation,
  OBSERVATION_ENCODING_SCHEMA_PATH,
} from "./precompiled-observation.js";

// biome-ignore lint/performance/noBarrelFile: preserve the compatibility entry point for existing callers.
export {
  ObservationEncodingError,
  assertLosslessFrame,
} from "./core/lossless-frame.js";
export {
  createObservationEncodingValidation,
  OBSERVATION_ENCODING_SCHEMA_PATH,
  readObservationEncodingValidation,
} from "./precompiled-observation.js";
export type { ObservationEncodingValidation } from "./core/observation-encoding.js";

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
