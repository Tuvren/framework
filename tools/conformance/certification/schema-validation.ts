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
import type {
  CertificationAuthorityInput,
  CertificationSchemaCompiler,
  CertificationSchemaDocuments,
  CertificationSchemaName,
  CertificationSchemaValidation,
  CertificationSchemaValidator,
} from "../harness/core/certification-schemas.js";
import {
  CERTIFICATION_SCHEMA_PATHS,
  createCertificationSchemaValidationWithCompiler,
} from "../harness/core/certification-schemas.js";
import {
  certificationRegistryValidators,
  precompiledSchemaKeys,
} from "../harness/generated/validators/index.js";
import { assertPrecompiledAuthoritySchema } from "../harness/precompiled-validators.js";

const compileCertificationSchemas: CertificationSchemaCompiler = (
  documents,
  schemaIds
) => {
  const compiled = new Map<
    CertificationSchemaName,
    CertificationSchemaValidator
  >();
  for (const [name] of schemaIds) {
    assertPrecompiledAuthoritySchema(
      documents[name],
      precompiledCertificationSchemaKeys[name],
      `certification schema ${name}`
    );
    compiled.set(name, certificationRegistryValidators[name]);
  }
  return compiled;
};

const precompiledCertificationSchemaKeys =
  precompiledSchemaKeys.certificationRegistry as Record<
    CertificationSchemaName,
    string
  >;

/** Compile explicit certification schema documents with the schema family's exact compile-site options. */
export const createCertificationSchemaValidation = (
  documents: CertificationSchemaDocuments
): CertificationSchemaValidation =>
  createCertificationSchemaValidationWithCompiler(
    documents,
    compileCertificationSchemas
  );

/** Read the complete certification schema family through an authority input port. */
export const readCertificationSchemaDocuments = async (
  source: AuthoritySource
): Promise<CertificationSchemaDocuments> => ({
  authorityPacket: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.authorityPacket)
  ).parseJson(),
  certificationEvidence: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.certificationEvidence)
  ).parseJson(),
  certificationProfile: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.certificationProfile)
  ).parseJson(),
  conformancePlan: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.conformancePlan)
  ).parseJson(),
  negativeControlManifest: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.negativeControlManifest)
  ).parseJson(),
  observationEncoding: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.observationEncoding)
  ).parseJson(),
  operationCatalog: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.operationCatalog)
  ).parseJson(),
  undetectedRegister: (
    await source.readText(CERTIFICATION_SCHEMA_PATHS.undetectedRegister)
  ).parseJson(),
});

/** Synchronous schema-family read for compatibility driver edges. */
export const readCertificationSchemaDocumentsSync = (
  source: SyncAuthoritySource
): CertificationSchemaDocuments => ({
  authorityPacket: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.authorityPacket)
    .parseJson(),
  certificationEvidence: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.certificationEvidence)
    .parseJson(),
  certificationProfile: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.certificationProfile)
    .parseJson(),
  conformancePlan: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.conformancePlan)
    .parseJson(),
  negativeControlManifest: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.negativeControlManifest)
    .parseJson(),
  observationEncoding: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.observationEncoding)
    .parseJson(),
  operationCatalog: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.operationCatalog)
    .parseJson(),
  undetectedRegister: source
    .readTextSync(CERTIFICATION_SCHEMA_PATHS.undetectedRegister)
    .parseJson(),
});

const authorityInputCache = new WeakMap<
  AuthoritySource,
  Promise<CertificationAuthorityInput>
>();
const syncAuthorityInputCache = new WeakMap<
  SyncAuthoritySource,
  CertificationAuthorityInput
>();

/** Load certification schemas once per authority source and compose the semantic input. */
export const loadCertificationAuthorityInput = (
  source: AuthoritySource
): Promise<CertificationAuthorityInput> => {
  const cached = authorityInputCache.get(source);
  if (cached !== undefined) {
    return cached;
  }
  const created = readCertificationSchemaDocuments(source).then(
    (documents) => ({
      schemas: createCertificationSchemaValidation(documents),
      source,
    })
  );
  authorityInputCache.set(source, created);
  return created;
};

/** Synchronous certification input composition for compatibility driver edges. */
export const loadCertificationAuthorityInputSync = (
  source: SyncAuthoritySource
): CertificationAuthorityInput => {
  const cached = syncAuthorityInputCache.get(source);
  if (cached !== undefined) {
    return cached;
  }
  const created: CertificationAuthorityInput = {
    schemas: createCertificationSchemaValidation(
      readCertificationSchemaDocumentsSync(source)
    ),
    source,
  };
  syncAuthorityInputCache.set(source, created);
  return created;
};

// biome-ignore lint/performance/noBarrelFile: compatibility re-export of portable schema-path constants at the stable validation path
export { CERTIFICATION_SCHEMA_PATHS } from "../harness/core/certification-schemas.js";
export type {
  CertificationAuthorityInput,
  CertificationSchemaDocuments,
  CertificationSchemaName,
  CertificationSchemaValidation,
  CertificationSchemaValidator,
} from "../harness/core/certification-schemas.js";
