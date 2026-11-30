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

const HEX_DIGITS = "0123456789abcdef";
const HEX_BYTE = /^[\da-f]{2}$/u;
const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Concatenate byte arrays without depending on a platform buffer type. */
export const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;

  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }

  return output;
};

/** Unsigned bytewise lexicographic comparison, matching Buffer.compare ordering. */
export const compareBytes = (left: Uint8Array, right: Uint8Array): number => {
  const length = Math.min(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }

  return left.length - right.length;
};

export const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  compareBytes(left, right) === 0;

export const bytesToHex = (bytes: Uint8Array): string => {
  let output = "";

  for (const byte of bytes) {
    output +=
      HEX_DIGITS.charAt(Math.floor(byte / 16)) + HEX_DIGITS.charAt(byte % 16);
  }

  return output;
};

/** Decode lowercase, even-length hexadecimal text. */
export const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0) {
    throw new Error("expected even-length hexadecimal bytes");
  }

  const output = new Uint8Array(hex.length / 2);
  for (let index = 0; index < hex.length; index += 2) {
    const pair = hex.slice(index, index + 2);
    if (!HEX_BYTE.test(pair)) {
      throw new Error("expected lowercase hexadecimal bytes");
    }
    output[index / 2] = Number.parseInt(pair, 16);
  }

  return output;
};

const encodeBase64 = (
  bytes: Uint8Array,
  alphabet: string,
  includePadding: boolean
): string => {
  let output = "";

  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1];
    const third = bytes[index + 2];

    const chunk = first * 65_536 + (second ?? 0) * 256 + (third ?? 0);
    output += alphabet.charAt(Math.floor(chunk / 262_144) % 64);
    output += alphabet.charAt(Math.floor(chunk / 4096) % 64);

    if (second === undefined) {
      if (includePadding) {
        output += "==";
      }
      continue;
    }

    output += alphabet.charAt(Math.floor(chunk / 64) % 64);
    if (third === undefined) {
      if (includePadding) {
        output += "=";
      }
      continue;
    }

    output += alphabet.charAt(chunk % 64);
  }

  return output;
};

/** RFC 4648 base64 with padding, matching Buffer's base64 encoding. */
export const bytesToBase64 = (bytes: Uint8Array): string =>
  encodeBase64(bytes, BASE64_ALPHABET, true);

/** RFC 4648 section 5 base64url without padding, matching Buffer's base64url encoding. */
export const bytesToBase64Url = (bytes: Uint8Array): string =>
  encodeBase64(bytes, BASE64URL_ALPHABET, false);
