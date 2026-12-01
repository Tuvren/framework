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

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const lexicalDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const utf8Encode = (text: string): Uint8Array => encoder.encode(text);

export const utf8Decode = (bytes: Uint8Array): string => decoder.decode(bytes);

/** Decode source text without consuming a leading byte-order mark. */
export const utf8DecodeLexical = (bytes: Uint8Array): string =>
  lexicalDecoder.decode(bytes);
