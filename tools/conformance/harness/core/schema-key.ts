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

/** Canonical content keys for JSON-resident schemas and precompiled validator registries. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Serialize a JSON schema with sorted object keys. The rebuilt objects use own
 * data properties, so a literal "__proto__" member survives as data instead of
 * collapsing through the inherited setter.
 */
export const canonicalSchemaKey = (value: unknown): string =>
  JSON.stringify(value, (_key, node: unknown) => {
    if (isRecord(node)) {
      return Object.fromEntries(
        Object.keys(node)
          .toSorted()
          .map((key) => [key, node[key]])
      );
    }
    return node;
  });
