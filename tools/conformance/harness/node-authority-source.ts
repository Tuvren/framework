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

import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import nodePath from "node:path";

import type {
  AuthorityBytesDocument,
  AuthorityId,
  AuthorityTextDocument,
  SyncAuthoritySource,
} from "./core/authority-source.js";
import {
  createAuthorityTextDocument,
  normalizeAuthorityId,
} from "./core/authority-source.js";

const REPOSITORY_ROOT = nodePath.resolve(import.meta.dirname, "../../..");

/** Node filesystem implementation of the authority data port. */
export const createNodeFileSystemAuthoritySource = (
  root = REPOSITORY_ROOT
): SyncAuthoritySource => {
  const resolvePath = (id: AuthorityId): string =>
    nodePath.isAbsolute(id) ? id : nodePath.resolve(root, id);

  const bytesSync = (id: AuthorityId): AuthorityBytesDocument => ({
    bytes: new Uint8Array(readFileSync(resolvePath(id))),
    id: normalizeAuthorityId(id),
  });
  const textSync = (id: AuthorityId): AuthorityTextDocument => {
    const document = bytesSync(id);
    return createAuthorityTextDocument(document.id, document.bytes);
  };
  const listSync = (prefix?: AuthorityId): readonly AuthorityId[] => {
    const start = prefix ?? ".";
    const startPath = resolvePath(start);
    const identities: string[] = [];
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const entryPath = nodePath.resolve(directory, entry.name);
        if (entry.isDirectory()) {
          visit(entryPath);
        } else if (entry.isFile()) {
          const relative = nodePath.relative(root, entryPath);
          identities.push(
            nodePath.isAbsolute(start) && start !== "."
              ? normalizeAuthorityId(entryPath)
              : normalizeAuthorityId(relative)
          );
        }
      }
    };
    visit(startPath);
    return identities.toSorted();
  };
  const listAsync = async (
    prefix?: AuthorityId
  ): Promise<readonly AuthorityId[]> => {
    const start = prefix ?? ".";
    const startPath = resolvePath(start);
    const identities: string[] = [];
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const entryPath = nodePath.resolve(directory, entry.name);
        if (entry.isDirectory()) {
          await visit(entryPath);
        } else if (entry.isFile()) {
          const relative = nodePath.relative(root, entryPath);
          identities.push(
            nodePath.isAbsolute(start) && start !== "."
              ? normalizeAuthorityId(entryPath)
              : normalizeAuthorityId(relative)
          );
        }
      }
    };
    await visit(startPath);
    return identities.toSorted();
  };

  return {
    list: listAsync,
    listSync,
    readBytes: async (id) => ({
      bytes: new Uint8Array(await readFile(resolvePath(id))),
      id: normalizeAuthorityId(id),
    }),
    readBytesSync: bytesSync,
    readText: async (id) => {
      const bytes = new Uint8Array(await readFile(resolvePath(id)));
      return createAuthorityTextDocument(normalizeAuthorityId(id), bytes);
    },
    readTextSync: textSync,
  };
};

/** The repository-rooted filesystem source used by Node driver composition. */
export const createRepositoryAuthoritySource = (): SyncAuthoritySource =>
  createNodeFileSystemAuthoritySource(REPOSITORY_ROOT);
