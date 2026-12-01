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

import { utf8DecodeLexical, utf8Encode } from "./text.js";

/**
 * Canonical authority identity. Repository authority uses forward-slash,
 * repository-relative lexical paths. Driver convenience paths outside the
 * repository may be absolute, but are still normalized lexically.
 */
export type AuthorityId = string;

/** Exact authority bytes plus their UTF-8 text and a fresh JSON projection. */
export interface AuthorityTextDocument {
  /** Exact source bytes. Digest evidence must use these bytes, not the JSON projection. */
  readonly bytes: Uint8Array;
  /** Normalized authority identity supplied by the composing driver. */
  readonly id: AuthorityId;
  /** Exact source text decoded from bytes. */
  readonly text: string;
  /** Parse a fresh JSON projection; lexical evidence remains available above. */
  parseJson(): unknown;
}

/** Exact binary authority bytes. */
export interface AuthorityBytesDocument {
  readonly bytes: Uint8Array;
  readonly id: AuthorityId;
}

/**
 * Asynchronous authority input port. Implementations may be backed by a Node
 * filesystem, generated modules, or test memory; semantic code depends only on
 * this data port and never on filesystem APIs.
 */
export interface AuthoritySource {
  list?(prefix?: AuthorityId): Promise<readonly AuthorityId[]>;
  readBytes(id: AuthorityId): Promise<AuthorityBytesDocument>;
  readText(id: AuthorityId): Promise<AuthorityTextDocument>;
}

/**
 * Synchronous authority input port for legacy synchronous validator surfaces.
 * This is not a hidden async boundary: implementations answer from memory or
 * use honestly synchronous host I/O at the driver composition edge.
 */
export interface SyncAuthoritySource extends AuthoritySource {
  listSync?(prefix?: AuthorityId): readonly AuthorityId[];
  readBytesSync(id: AuthorityId): AuthorityBytesDocument;
  readTextSync(id: AuthorityId): AuthorityTextDocument;
}

/** Lexically normalize a forward-slash authority identity without resolving it against a host root. */
export const normalizeAuthorityId = (id: AuthorityId): AuthorityId => {
  const absolute = id.startsWith("/");
  const segments: string[] = [];

  for (const segment of id.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      const last = segments.at(-1);
      if (last !== undefined && last !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }

  const joined = segments.join("/");
  if (absolute) {
    return joined.length === 0 ? "/" : `/${joined}`;
  }
  return joined.length === 0 ? "." : joined;
};

const authorityDirname = (id: AuthorityId): AuthorityId => {
  const normalized = normalizeAuthorityId(id);
  const index = normalized.lastIndexOf("/");
  if (index < 0) {
    return "";
  }
  if (index === 0) {
    return "/";
  }
  return normalized.slice(0, index);
};

/** Resolve a plan-relative reference lexically, preserving absolute references. */
export const resolveAuthorityReference = (
  baseId: AuthorityId,
  reference: string
): AuthorityId => {
  if (reference.startsWith("/")) {
    return normalizeAuthorityId(reference);
  }
  const directory = authorityDirname(baseId);
  return normalizeAuthorityId(
    directory.length === 0 ? reference : `${directory}/${reference}`
  );
};

/** Create an authority text document from exact bytes. */
export const createAuthorityTextDocument = (
  id: AuthorityId,
  bytes: Uint8Array
): AuthorityTextDocument => {
  const normalized = normalizeAuthorityId(id);
  const exactBytes = new Uint8Array(bytes);
  const text = utf8DecodeLexical(exactBytes);
  return {
    bytes: exactBytes,
    id: normalized,
    text,
    parseJson: () => JSON.parse(text) as unknown,
  };
};

/** Create an authority text document from exact text, deriving its canonical UTF-8 bytes. */
export const createAuthorityTextDocumentFromText = (
  id: AuthorityId,
  text: string
): AuthorityTextDocument => createAuthorityTextDocument(id, utf8Encode(text));

export type MemoryAuthorityEntry =
  | string
  | Uint8Array
  | { readonly bytes: Uint8Array }
  | { readonly text: string };

const memoryBytes = (entry: MemoryAuthorityEntry): Uint8Array => {
  if (typeof entry === "string") {
    return utf8Encode(entry);
  }
  if (entry instanceof Uint8Array) {
    return new Uint8Array(entry);
  }
  if ("bytes" in entry) {
    return new Uint8Array(entry.bytes);
  }
  return utf8Encode(entry.text);
};

/**
 * In-memory authority source used by portable tests and, later, generated
 * module-backed authority. It performs no host I/O and preserves exact bytes.
 *
 * The asynchronous port methods are honest async wrappers: a missing identity
 * rejects the returned promise instead of throwing synchronously at the call
 * site, so consumers of the async port never observe sync/async parity drift.
 *
 * Listing is a lexical filter over the flat key set, not directory traversal:
 * a prefix no document falls under yields an empty list rather than a
 * host-I/O-style failure, because the memory source has no directory
 * hierarchy that could be missing. This intentionally differs from the Node
 * filesystem source, whose `list` rejects for a nonexistent directory; no
 * semantic consumer depends on listing failure behavior.
 */
export const createMemoryAuthoritySource = (
  entries: Readonly<Record<string, MemoryAuthorityEntry>>
): SyncAuthoritySource => {
  const documents = new Map<AuthorityId, Uint8Array>();
  for (const [id, entry] of Object.entries(entries)) {
    documents.set(normalizeAuthorityId(id), memoryBytes(entry));
  }
  const ids = [...documents.keys()].toSorted();

  const bytesSync = (id: AuthorityId): AuthorityBytesDocument => {
    const normalized = normalizeAuthorityId(id);
    const bytes = documents.get(normalized);
    if (bytes === undefined) {
      throw new Error(`authority document not found: ${normalized}`);
    }
    return { bytes: new Uint8Array(bytes), id: normalized };
  };
  const textSync = (id: AuthorityId): AuthorityTextDocument => {
    const document = bytesSync(id);
    return createAuthorityTextDocument(document.id, document.bytes);
  };
  const listSync = (prefix?: AuthorityId): readonly AuthorityId[] => {
    if (prefix === undefined) {
      return ids;
    }
    const normalized = normalizeAuthorityId(prefix);
    if (normalized === ".") {
      return ids;
    }
    return ids.filter(
      (id) => id === normalized || id.startsWith(`${normalized}/`)
    );
  };

  return {
    list: async (prefix) => listSync(prefix),
    listSync,
    readBytes: async (id) => bytesSync(id),
    readBytesSync: bytesSync,
    readText: async (id) => textSync(id),
    readTextSync: textSync,
  };
};
