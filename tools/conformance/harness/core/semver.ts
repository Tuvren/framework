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

const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const NUMERIC_IDENTIFIER = /^\d+$/u;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}

const parseVersion = (version: string): ParsedVersion => {
  const match = VERSION_PATTERN.exec(version);
  if (match === null) {
    throw new Error(`invalid semantic version ${version}`);
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
};

const compareNumbers = (left: number, right: number): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const comparePrereleaseIdentifier = (left: string, right: string): number => {
  const leftNumeric = NUMERIC_IDENTIFIER.test(left);
  const rightNumeric = NUMERIC_IDENTIFIER.test(right);

  if (leftNumeric && rightNumeric) {
    return compareNumbers(Number(left), Number(right));
  }
  if (leftNumeric) {
    return -1;
  }
  if (rightNumeric) {
    return 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const comparePrerelease = (
  left: readonly string[],
  right: readonly string[]
): number => {
  if (left.length === 0 && right.length === 0) {
    return 0;
  }
  if (left.length === 0) {
    return 1;
  }
  if (right.length === 0) {
    return -1;
  }

  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const result = comparePrereleaseIdentifier(
      left[index] ?? "",
      right[index] ?? ""
    );
    if (result !== 0) {
      return result;
    }
  }

  return compareNumbers(left.length, right.length);
};

/**
 * Compare semantic-version precedence. Build metadata is ignored exactly as
 * semantic versioning requires. This is intentionally small and portable; the
 * conformance harness uses it only for already validated protocol versions.
 */
export const compareSemanticVersions = (
  leftVersion: string,
  rightVersion: string
): -1 | 0 | 1 => {
  const left = parseVersion(leftVersion);
  const right = parseVersion(rightVersion);
  const core =
    compareNumbers(left.major, right.major) ||
    compareNumbers(left.minor, right.minor) ||
    compareNumbers(left.patch, right.patch);
  if (core !== 0) {
    return core < 0 ? -1 : 1;
  }

  const prerelease = comparePrerelease(left.prerelease, right.prerelease);
  if (prerelease === 0) {
    return 0;
  }
  return prerelease < 0 ? -1 : 1;
};
