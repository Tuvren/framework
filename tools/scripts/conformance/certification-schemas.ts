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

import { repositoryCertificationSchemaValidation } from "../../conformance/certification/repository-schema-validation.js";
import { CERTIFICATION_SCHEMA_PATHS as certificationSchemaPaths } from "../../conformance/certification/schema-validation.js";
import type {
  CertificationSchemaName as CertificationSchemaNameValue,
  CertificationSchemaValidation,
} from "../../conformance/certification/schema-validation.js";

/** Certification schema authority ids exported by the legacy validation module. */
export const CERTIFICATION_SCHEMA_PATHS = certificationSchemaPaths;

/** Schema names accepted by the compatibility validation entry points. */
export type CertificationSchemaName = CertificationSchemaNameValue;

const repositorySchemas = repositoryCertificationSchemaValidation;

/** Returns schema violations as `<instancePath> <message>` strings. */
export const validateCertificationDocument = (
  name: CertificationSchemaName,
  value: unknown
): readonly string[] => repositorySchemas().validateDocument(name, value);

/**
 * Cross-item rules JSON Schema cannot express: unique ids within one
 * catalog, profile file, or control manifest, catalog seams that name
 * catalogued operations, and the certification observation dialect for
 * every observation schema.
 */
export const collectCertificationIntegrityFailures = (
  name: Parameters<
    CertificationSchemaValidation["collectIntegrityFailures"]
  >[0],
  value: unknown
): readonly string[] =>
  repositorySchemas().collectIntegrityFailures(name, value);
