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

import nodePath from "node:path";

import type { AuthoritySource } from "../harness/core/authority-source.js";
import { parseCertificationManifest } from "../harness/core/certification-manifest.js";
import type {
  CertifiedEntry,
  CertificationManifest,
} from "../harness/core/certification-manifest.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";

const repositoryAuthoritySource = createRepositoryAuthoritySource();

export const readCertificationManifest = async (
  path: string,
  source: AuthoritySource = repositoryAuthoritySource
): Promise<CertificationManifest> =>
  parseCertificationManifest((await source.readText(path)).parseJson());

export const findCertifiedEntriesForAdapter = (
  manifest: CertificationManifest,
  adapterPath: string,
  root: string
): CertifiedEntry[] => {
  const resolvedAdapter = nodePath.resolve(root, adapterPath);
  const projects = new Set(
    manifest.inventory
      .filter(
        (entry) => nodePath.resolve(root, entry.adapter) === resolvedAdapter
      )
      .map((entry) => entry.project)
  );

  return manifest.certified.filter((entry) => projects.has(entry.project));
};

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  CERTIFICATION_MANIFEST_PATH,
  isMutantAdapterCommand,
  parseCertificationManifest,
} from "../harness/core/certification-manifest.js";
export type {
  CertificationInventoryEntry,
  CertificationManifest,
  CertifiedEntry,
} from "../harness/core/certification-manifest.js";
