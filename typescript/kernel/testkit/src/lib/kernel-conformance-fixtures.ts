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

import {
  assertRecoveryState,
  assertStagedResult,
  assertTurnTreeChangeSet,
  assertTurnTreeSchema,
} from "@tuvren/kernel-protocol";
import type {
  RecoveryState,
  StagedResult,
  TurnTreeChangeSet,
  TurnTreeSchema,
} from "@tuvren/kernel-protocol";

import {
  canonicalTurnTreeSchemaFixtureData,
  kernelProtocolDeterministicFixtureData,
  kernelProtocolLogicalFixtureData,
} from "../generated/kernel-conformance-fixtures.js";

/**
 * Deterministic-encoding fixtures loaded from the checked-in kernel
 * conformance suite manifest (`spec/conformance/kernel/scenarios/suite-manifest.json`):
 * canonical CBOR/hash values a reference implementation must reproduce
 * byte-for-byte. See {@link kernelProtocolDeterministicFixtures}.
 */
export interface KernelProtocolDeterministicFixtureSet {
  rawOpaqueBytes: number[];
  rawOpaqueBytesSha256Hex: string;
  turnNodeIdentityRecord: {
    consumedStagedResults: StagedResult[];
    eventHash: string;
    previousTurnNodeHash: string | null;
    schemaId: string;
    turnTreeHash: string;
  };
  turnNodeIdentityRecordCborHex: string;
  turnNodeIdentityRecordSha256Hex: string;
  turnTreeSchemaRecord: TurnTreeSchema;
  turnTreeSchemaRecordCborHex: string;
  turnTreeSchemaRecordSha256Hex: string;
}

/**
 * Logical (non-deterministic-encoding) fixtures loaded from the same
 * checked-in manifest as {@link KernelProtocolDeterministicFixtureSet}. See
 * {@link kernelProtocolLogicalFixtures}.
 */
export interface KernelProtocolLogicalFixtureSet {
  branchHeadListEntry: [string, string];
  recoveryState: RecoveryState;
  turnTreeChangeSet: TurnTreeChangeSet;
}

const LOWERCASE_HEX_PATTERN = /^[0-9a-f]+$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const loadCanonicalKernelTestSchema = (): TurnTreeSchema => {
  const parsedFixture: unknown = canonicalTurnTreeSchemaFixtureData;
  assertTurnTreeSchema(parsedFixture, "canonicalKernelTestSchemaFixture");
  return parsedFixture;
};

const assertNumberArray: (
  value: unknown,
  label: string
) => asserts value is readonly number[] = (
  value: unknown,
  label: string
): asserts value is readonly number[] => {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }

  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "number") {
      throw new TypeError(`${label}[${index}] must be a number`);
    }
  }
};

const assertHexString: (
  value: unknown,
  label: string
) => asserts value is string = (
  value: unknown,
  label: string
): asserts value is string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }

  if (!LOWERCASE_HEX_PATTERN.test(value)) {
    throw new Error(`${label} must be lowercase hexadecimal`);
  }
};

const assertHashString: (
  value: unknown,
  label: string
) => asserts value is string = (
  value: unknown,
  label: string
): asserts value is string => {
  assertHexString(value, label);

  if (value.length !== 64) {
    throw new Error(
      `${label} must be a 64-character lowercase hexadecimal hash`
    );
  }
};

const assertTurnNodeIdentityRecord: (
  value: unknown,
  label: string
) => asserts value is KernelProtocolDeterministicFixtureSet["turnNodeIdentityRecord"] = (
  value: unknown,
  label: string
): asserts value is KernelProtocolDeterministicFixtureSet["turnNodeIdentityRecord"] => {
  if (Array.isArray(value)) {
    throw new TypeError(`${label}.consumedStagedResults must be an array`);
  }

  if (!isRecord(value)) {
    throw new Error(`${label} must be an object`);
  }

  if (!Array.isArray(value.consumedStagedResults)) {
    throw new TypeError(`${label}.consumedStagedResults must be an array`);
  }

  for (const [index, stagedResult] of value.consumedStagedResults.entries()) {
    assertStagedResult(
      stagedResult,
      `${label}.consumedStagedResults[${index}]`
    );
  }

  assertHashString(value.eventHash, `${label}.eventHash`);

  if (value.previousTurnNodeHash !== null) {
    assertHashString(
      value.previousTurnNodeHash,
      `${label}.previousTurnNodeHash`
    );
  }

  if (typeof value.schemaId !== "string") {
    throw new TypeError(`${label}.schemaId must be a string`);
  }

  assertHashString(value.turnTreeHash, `${label}.turnTreeHash`);
};

const assertKernelProtocolDeterministicFixtureSet: (
  value: unknown
) => asserts value is KernelProtocolDeterministicFixtureSet = (
  value: unknown
): asserts value is KernelProtocolDeterministicFixtureSet => {
  if (Array.isArray(value)) {
    throw new TypeError("rawOpaqueBytes must be an array");
  }

  if (!isRecord(value)) {
    throw new Error("kernel deterministic fixture set must be an object");
  }

  assertNumberArray(value.rawOpaqueBytes, "rawOpaqueBytes");
  assertHashString(value.rawOpaqueBytesSha256Hex, "rawOpaqueBytesSha256Hex");
  assertTurnTreeSchema(value.turnTreeSchemaRecord, "turnTreeSchemaRecord");
  assertHexString(
    value.turnTreeSchemaRecordCborHex,
    "turnTreeSchemaRecordCborHex"
  );
  assertHashString(
    value.turnTreeSchemaRecordSha256Hex,
    "turnTreeSchemaRecordSha256Hex"
  );
  assertTurnNodeIdentityRecord(
    value.turnNodeIdentityRecord,
    "turnNodeIdentityRecord"
  );
  assertHexString(
    value.turnNodeIdentityRecordCborHex,
    "turnNodeIdentityRecordCborHex"
  );
  assertHashString(
    value.turnNodeIdentityRecordSha256Hex,
    "turnNodeIdentityRecordSha256Hex"
  );
};

const loadKernelProtocolDeterministicFixtures =
  (): KernelProtocolDeterministicFixtureSet => {
    const parsedFixture: unknown = kernelProtocolDeterministicFixtureData;
    assertKernelProtocolDeterministicFixtureSet(parsedFixture);
    return parsedFixture;
  };

/**
 * The canonical turn-tree schema fixture the conformance suite manifest
 * defines, loaded and validated once at module load. Callers that need a
 * private mutable copy should clone it (see
 * `createCanonicalKernelTestSchema` in kernel-test-fixtures.js) rather than
 * mutate this shared instance.
 */
export const canonicalKernelTestSchemaFixture: TurnTreeSchema =
  loadCanonicalKernelTestSchema();

const assertKernelProtocolLogicalFixtureSet: (
  value: unknown
) => asserts value is KernelProtocolLogicalFixtureSet = (
  value: unknown
): asserts value is KernelProtocolLogicalFixtureSet => {
  if (Array.isArray(value)) {
    throw new TypeError("branchHeadListEntry must be a two-item tuple");
  }

  if (!isRecord(value)) {
    throw new Error("kernel logical fixture set must be an object");
  }

  if (
    !Array.isArray(value.branchHeadListEntry) ||
    value.branchHeadListEntry.length !== 2
  ) {
    throw new Error("branchHeadListEntry must be a two-item tuple");
  }

  const branchId: unknown = value.branchHeadListEntry[0];
  const turnNodeHash: unknown = value.branchHeadListEntry[1];

  if (typeof branchId !== "string") {
    throw new TypeError("branchHeadListEntry[0] must be a string");
  }

  assertHashString(turnNodeHash, "branchHeadListEntry[1]");
  assertRecoveryState(value.recoveryState, "recoveryState");
  assertTurnTreeChangeSet(
    value.turnTreeChangeSet,
    canonicalKernelTestSchemaFixture,
    "turnTreeChangeSet"
  );
};

const loadKernelProtocolLogicalFixtures =
  (): KernelProtocolLogicalFixtureSet => {
    const parsedFixture: unknown = kernelProtocolLogicalFixtureData;
    assertKernelProtocolLogicalFixtureSet(parsedFixture);
    return parsedFixture;
  };
/** Loaded, schema-validated deterministic-encoding conformance fixtures. */
export const kernelProtocolDeterministicFixtures: KernelProtocolDeterministicFixtureSet =
  loadKernelProtocolDeterministicFixtures();
/** Loaded, schema-validated logical conformance fixtures. */
export const kernelProtocolLogicalFixtures: KernelProtocolLogicalFixtureSet =
  loadKernelProtocolLogicalFixtures();
