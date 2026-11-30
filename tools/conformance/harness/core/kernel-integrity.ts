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

import { compareBytes, concatBytes, hexToBytes } from "./bytes.js";
import type { Sha256HexDigest } from "./digest.js";
import { sha256HexDigest } from "./digest.js";
import { utf8Encode } from "./text.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const object = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error("expected identity recipe object");
  }
  return value;
};
const strings = (value: unknown): string[] => {
  if (
    !(
      Array.isArray(value) &&
      value.every((entry: unknown) => typeof entry === "string")
    )
  ) {
    throw new Error("expected identity projection fields");
  }
  return value;
};

const CBOR_PROFILE = {
  argumentEncoding:
    "0..23-inline; 24..255-uint8; 256..65535-uint16; 65536..4294967295-uint32; larger-uint64; big-endian",
  arrayOrder: "preserve",
  bytesEncoding: "untagged-major-type-2",
  encoding: "deterministic-cbor",
  integerDomain: [-9_007_199_254_740_991, 9_007_199_254_740_991],
  integerEncoding:
    "major-type-0-for-n>=0; major-type-1-with-argument=-1-n-for-n<0; shortest-argument-width; no-floats",
  lengthEncoding:
    "shortest-definite-length; text-length-is-utf8-byte-count; map-length-is-entry-count",
  mapKeyOrder:
    "unsigned-bytewise-lexicographic-deterministic-cbor-encoded-text-keys",
  negativeZero: false,
  tags: false,
  textEncoding: "utf-8-without-normalization",
};

const HEX_BYTES = /^(?:[\da-f]{2})*$/u;

/** Decode one lossless `$bytes` observation wrapper. */
export const observationBytes = (value: unknown): Uint8Array => {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    typeof value.$bytes !== "string" ||
    !HEX_BYTES.test(value.$bytes)
  ) {
    throw new Error("expected lossless $bytes");
  }
  return hexToBytes(value.$bytes);
};

const head = (major: number, value: number): Uint8Array => {
  const n = BigInt(value);
  if (n < 24n) {
    return Uint8Array.of(major * 32 + value);
  }
  const widths = [1, 2, 4, 8];
  const width = widths.find((size) => n < 256n ** BigInt(size)) ?? 8;
  const bytes = new Uint8Array(width + 1);
  bytes[0] = major * 32 + 24 + widths.indexOf(width);
  let rest = n;
  for (let index = width; index > 0; index -= 1) {
    bytes[index] = Number(rest % 256n);
    rest /= 256n;
  }
  return bytes;
};

const encodeMap = (
  entries: readonly (readonly [string, unknown])[],
  encode: (value: unknown) => Uint8Array
): Uint8Array => {
  const keys = new Set<string>();
  const encoded = entries
    .map(([key, value]) => {
      if (keys.has(key)) {
        throw new Error(`duplicate kernel map key ${key}`);
      }
      keys.add(key);
      return { key: encode(key), value: encode(value) };
    })
    .toSorted((left, right) => compareBytes(left.key, right.key));
  return concatBytes([
    head(5, encoded.length),
    ...encoded.flatMap((entry) => [entry.key, entry.value]),
  ]);
};

const encodeKernelValue = (value: unknown): Uint8Array => {
  if (value === null) {
    return Uint8Array.of(246);
  }
  if (typeof value === "boolean") {
    return Uint8Array.of(value ? 245 : 244);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      throw new Error(
        "kernel identity requires safe integers without negative zero"
      );
    }
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === "string") {
    const text = utf8Encode(value);
    return concatBytes([head(3, text.length), text]);
  }
  if (Array.isArray(value)) {
    return concatBytes([
      head(4, value.length),
      ...value.map(encodeKernelValue),
    ]);
  }
  if (!isRecord(value)) {
    throw new Error("unsupported kernel identity value");
  }
  if (Object.hasOwn(value, "$bytes")) {
    const bytes = observationBytes(value);
    return concatBytes([head(2, bytes.length), bytes]);
  }
  if (Object.hasOwn(value, "$map")) {
    if (Object.keys(value).length !== 1 || !Array.isArray(value.$map)) {
      throw new Error("invalid $map");
    }
    const entries: [string, unknown][] = value.$map.map((entry: unknown) => {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string"
      ) {
        throw new Error("kernel maps require text keys");
      }
      return [entry[0], entry[1]];
    });
    return encodeMap(entries, encodeKernelValue);
  }
  return encodeMap(Object.entries(value), encodeKernelValue);
};

const project = (
  value: unknown,
  projection: Record<string, unknown>
): Record<string, unknown> => {
  const source = object(value);
  const optional = strings(projection.optionalFields ?? []);
  return Object.fromEntries(
    strings(projection.fields).flatMap((field) => {
      if (!Object.hasOwn(source, field)) {
        if (!optional.includes(field)) {
          throw new Error(`missing identity field ${field}`);
        }
        return [];
      }
      let entry = source[field];
      if (
        field === "consumedStagedResults" &&
        projection.stagedResultProjection !== undefined
      ) {
        if (!Array.isArray(entry)) {
          throw new TypeError("expected consumed staged results");
        }
        entry = entry.map((item: unknown) =>
          project(item, object(projection.stagedResultProjection))
        );
      }
      return [[field, entry]];
    })
  );
};

/** Portable kernel identity operations bound to explicit recipe authority. */
export interface KernelIdentity {
  computeIdentity(recordType: string, value: unknown): Promise<string>;
  digestBytes(value: unknown): Promise<string>;
  encodeIdentity(recordType: string, value: unknown): Uint8Array;
  observationBytes(value: unknown): Uint8Array;
}

/**
 * Bind deterministic kernel identity semantics to recipe data supplied by the
 * composition layer. This module never reads the recipe document itself: the
 * bytes and the digest implementation are explicit inputs so the same core can
 * run in a filesystemless isolate.
 */
export const createKernelIdentity = (
  authority: unknown,
  digestHex: Sha256HexDigest = sha256HexDigest
): KernelIdentity => {
  const authorityRecord = object(authority);
  if (!Array.isArray(authorityRecord.recipes)) {
    throw new TypeError("missing identity recipes");
  }
  const recipes = authorityRecord.recipes.map(object);

  const recipeFor = (recordType: string): Record<string, unknown> => {
    const recipe = recipes.find((entry) => entry.recordType === recordType);
    if (recipe === undefined || recipe.hash !== "sha256") {
      throw new Error(`unsupported identity recipe ${recordType}`);
    }
    const profile = object(recipe.cborProfile);
    const expected =
      recordType === "opaque-object" ? { encoding: "raw-bytes" } : CBOR_PROFILE;
    if (
      Object.keys(profile).length !== Object.keys(expected).length ||
      Object.entries(expected).some(
        ([key, value]) => JSON.stringify(profile[key]) !== JSON.stringify(value)
      )
    ) {
      throw new Error(`unsupported CBOR profile for ${recordType}`);
    }
    return recipe;
  };

  const encodeIdentity = (recordType: string, value: unknown): Uint8Array => {
    const recipe = recipeFor(recordType);
    const projection = object(recipe.projection);
    if (recordType === "opaque-object") {
      if (projection.source !== "bytes") {
        throw new Error("unsupported opaque projection");
      }
      return observationBytes(value);
    }
    return encodeKernelValue(project(value, projection));
  };

  return {
    computeIdentity: async (recordType, value) =>
      await digestHex(encodeIdentity(recordType, value)),
    digestBytes: async (value) => await digestHex(observationBytes(value)),
    encodeIdentity,
    observationBytes,
  };
};
