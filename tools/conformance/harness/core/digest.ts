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

import { bytesToHex } from "./bytes.js";

export type Sha256HexDigest = (bytes: Uint8Array) => Promise<string>;

const subtleCrypto = (): SubtleCrypto => {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new Error("WebCrypto subtle digest is unavailable");
  }
  return subtle;
};

/** One-shot SHA-256 over the web-standard asynchronous digest interface. */
export const sha256HexDigest: Sha256HexDigest = async (bytes) => {
  // WebCrypto accepts ArrayBuffer-backed views but not SharedArrayBuffer-backed
  // views. Copying once creates the required ordinary ArrayBuffer at the web
  // API boundary without narrowing the portable input type or using a cast.
  const digestInput = new Uint8Array(bytes.length);
  digestInput.set(bytes);
  const digest = await subtleCrypto().digest("SHA-256", digestInput);
  return bytesToHex(new Uint8Array(digest));
};
