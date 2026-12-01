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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const valuesAreEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => valuesAreEqual(entry, right[index]))
    );
  }

  if (isRecord(left) || isRecord(right)) {
    if (!(isRecord(left) && isRecord(right))) {
      return false;
    }

    if (Array.isArray(left.$map) && Array.isArray(right.$map)) {
      const unmatched = [...right.$map];
      return (
        left.$map.length === unmatched.length &&
        left.$map.every((entry: unknown) => {
          const index = unmatched.findIndex(
            (candidate: unknown) =>
              Array.isArray(entry) &&
              entry.length === 2 &&
              Array.isArray(candidate) &&
              candidate.length === 2 &&
              valuesAreEqual(entry[0], candidate[0]) &&
              valuesAreEqual(entry[1], candidate[1])
          );
          if (index === -1) {
            return false;
          }
          unmatched.splice(index, 1);
          return true;
        })
      );
    }

    const leftKeys = Object.keys(left).toSorted();
    const rightKeys = Object.keys(right).toSorted();

    // JSON object field order is language-specific, so equality is structural
    // and key-order independent across TypeScript/Rust adapter observations.
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key, index) =>
          key === rightKeys[index] && valuesAreEqual(left[key], right[key])
      )
    );
  }

  return false;
};
