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

import { UnresolvedOperandError } from "./assertion-operand-error.js";
import { bytesEqual } from "./bytes.js";
import type { KernelIdentity } from "./kernel-integrity.js";
import type {
  ConformancePlanAssertion,
  ConformancePlanReference,
} from "./plan.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const relative = (value: unknown, path: string): unknown => {
  if (path === "$") {
    return value;
  }
  if (!path.startsWith("$.")) {
    throw new Error(`unsupported reference path ${path}`);
  }
  let current = value;
  for (const key of path.slice(2).split(".")) {
    if (Array.isArray(current)) {
      current = current[Number(key)];
    } else if (isRecord(current) && Object.hasOwn(current, key)) {
      current = current[key];
    } else {
      throw new UnresolvedOperandError(`unresolved reference path ${path}`);
    }
  }
  if (current === undefined) {
    throw new UnresolvedOperandError(`unresolved reference path ${path}`);
  }
  return current;
};
const referencesAt = (value: unknown, path: string): unknown[] => {
  const star = path.indexOf(".*");
  if (star === -1) {
    const resolved = relative(value, path);
    return Array.isArray(resolved) ? resolved : [resolved];
  }
  const collection = relative(value, path.slice(0, star));
  let entries: unknown[] | undefined;
  if (Array.isArray(collection)) {
    entries = collection;
  } else if (isRecord(collection)) {
    entries = Object.values(collection);
  }
  if (entries === undefined) {
    throw new Error(`reference wildcard requires a collection: ${path}`);
  }
  return entries.flatMap((entry: unknown) =>
    referencesAt(entry, `$${path.slice(star + 2)}`)
  );
};

const verifyTargets = async (
  observed: unknown,
  reference: ConformancePlanReference,
  identity: KernelIdentity
): Promise<ReadonlySet<string> | false> => {
  const targets: unknown[] = Array.isArray(observed) ? observed : [observed];
  const byHash = new Set<string>();
  for (const target of targets) {
    const computed = await identity.computeIdentity(
      reference.recordType,
      relative(target, reference.valuePath ?? "$")
    );
    let hash: unknown = computed;
    if (reference.hashPath !== undefined) {
      hash = relative(target, reference.hashPath);
    } else if (isRecord(target) && Object.hasOwn(target, "hash")) {
      ({ hash } = target);
    }
    if (typeof hash !== "string" || byHash.has(hash)) {
      throw new Error("reference targets require unique hashes");
    }
    if (hash !== computed) {
      return false;
    }
    byHash.add(hash);
  }
  return byHash;
};

const verifyReferences = async (
  value: unknown,
  reference: ConformancePlanReference,
  resolve: (path: string) => unknown,
  identity: KernelIdentity
): Promise<number | false> => {
  const byHash = await verifyTargets(
    resolve(reference.targetPath),
    reference,
    identity
  );
  if (byHash === false) {
    return false;
  }
  const hashes = referencesAt(value, reference.path);
  const collection =
    reference.path.includes(".*") ||
    Array.isArray(relative(value, reference.path));
  if (collection && reference.length === undefined) {
    throw new Error("reference collections require explicit length");
  }
  if (reference.length !== undefined) {
    const length =
      typeof reference.length === "string"
        ? resolve(reference.length)
        : reference.length;
    if (length !== hashes.length) {
      return false;
    }
  }
  let verified = 0;
  for (const hash of hashes) {
    if (hash === null) {
      if (reference.nullable !== true) {
        return false;
      }
      continue;
    }
    if (typeof hash !== "string") {
      throw new TypeError("reference must be a hash or null");
    }
    if (!byHash.has(hash)) {
      return false;
    }
    verified += 1;
  }
  return verified;
};

export const evaluateIntegrity = async (
  assertion: ConformancePlanAssertion,
  resolve: (path: string) => unknown,
  identity: KernelIdentity
): Promise<boolean> => {
  if (assertion.path === undefined) {
    throw new Error("integrity assertion requires path");
  }
  const value = resolve(assertion.path);
  if (assertion.kind === "referenceWalk") {
    if (
      assertion.references === undefined ||
      assertion.references.length === 0
    ) {
      throw new Error("referenceWalk requires declared references");
    }
    const outcomes: (number | false)[] = [];
    for (const reference of assertion.references) {
      outcomes.push(
        await verifyReferences(value, reference, resolve, identity)
      );
    }
    return (
      outcomes.every((outcome) => outcome !== false) &&
      outcomes.some((outcome) => outcome > 0)
    );
  }
  if (assertion.equalsPath === undefined) {
    throw new Error("integrity assertion requires equalsPath");
  }
  const expected = resolve(assertion.equalsPath);
  if (assertion.kind === "digest") {
    return (await identity.digestBytes(value)) === expected;
  }
  if (assertion.recordType === undefined) {
    throw new Error("integrity assertion requires recordType");
  }
  if (assertion.kind === "identity") {
    return (
      (await identity.computeIdentity(assertion.recordType, value)) === expected
    );
  }
  if (assertion.kind === "canonicalCbor") {
    return bytesEqual(
      identity.encodeIdentity(assertion.recordType, value),
      identity.observationBytes(expected)
    );
  }
  throw new Error(`unsupported integrity assertion ${assertion.kind}`);
};
