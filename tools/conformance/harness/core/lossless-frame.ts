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

/**
 * Portable observation frame encoding error behind the stable driver-facing
 * compatibility export. The class and `name` value preserve existing diagnostics.
 */
export class ObservationEncodingError extends Error {
  override name = "ObservationEncodingError";
}

const TOKEN =
  /"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]|true|false|null/gu;
const NONZERO_DIGIT = /[1-9]/u;
const NUMBER =
  /^-?(?<whole>\d+)(?:\.(?<fraction>\d+))?(?:[eE](?<exponent>[+-]?\d+))?$/u;

const assertIntegerToken = (token: string): void => {
  const number = Number(token);
  const groups = NUMBER.exec(token)?.groups;
  if (
    groups === undefined ||
    !Number.isSafeInteger(number) ||
    Object.is(number, -0)
  ) {
    throw new ObservationEncodingError(
      `noncanonical integer in adapter frame: ${token}`
    );
  }
  const fraction = groups.fraction ?? "";
  const digits = `${groups.whole}${fraction}`;
  const places = fraction.length - Number(groups.exponent ?? "0");
  if (places > 0 && NONZERO_DIGIT.test(digits.slice(-places))) {
    throw new ObservationEncodingError(
      `fractional integer in adapter frame: ${token}`
    );
  }
};

const recordObjectKey = (
  keys: Set<string> | null | undefined,
  token: string
): void => {
  if (keys === undefined || keys === null) {
    return;
  }
  const key: unknown = JSON.parse(token);
  if (typeof key !== "string") {
    throw new ObservationEncodingError("invalid object key");
  }
  if (keys.has(key)) {
    throw new ObservationEncodingError(
      `duplicate object key in adapter frame: ${key}`
    );
  }
  keys.add(key);
};

/** Inspect tokens before JSON.parse discards repeated keys or rounds numbers. */
export const assertLosslessFrame = (text: string): void => {
  const stack: (Set<string> | null)[] = [];
  let previous = "";
  for (const match of text.matchAll(TOKEN)) {
    const [token] = match;
    if (token === "{") {
      stack.push(new Set());
    } else if (token === "[") {
      stack.push(null);
    } else if (token === "}" || token === "]") {
      stack.pop();
    } else if (
      token.startsWith('"') &&
      (previous === "{" || previous === ",")
    ) {
      recordObjectKey(stack.at(-1), token);
    } else if (NUMBER.test(token)) {
      assertIntegerToken(token);
    }
    previous = token;
  }
};
