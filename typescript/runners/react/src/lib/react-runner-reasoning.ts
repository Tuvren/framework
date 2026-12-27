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

import { TuvrenProviderError } from "@tuvren/core";
import { REDACTED } from "@tuvren/core/security";
import type { TuvrenModelResponse } from "@tuvren/provider-api";

export interface ReasoningBlock {
  kind: "reasoning";
  done: boolean;
  text: string;
  signatures: string[];
  deltas: number;
}

type Fields = Record<string, Record<string, string>>;
type Bindings = Map<ReasoningBlock, Fields>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasSignature = (metadata: Record<string, unknown>): boolean =>
  Object.values(metadata).some(
    (value) =>
      isRecord(value) &&
      (typeof value.signature === "string" ||
        typeof value.thoughtSignature === "string")
  );

const legacyRedactions = (
  blocks: ReasoningBlock[],
  bridge: unknown
): Bindings => {
  const empty = blocks.filter(
    (block) => !block.text && block.signatures.length === 0
  );
  const result: Bindings = new Map();
  if (
    !empty.length ||
    !isRecord(bridge) ||
    !Array.isArray(bridge.streamPartMetadata)
  ) {
    return result;
  }
  const payloads = new Map<string, string | undefined>();
  const signed = new Set<string>();
  for (const entry of bridge.streamPartMetadata) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      (entry.type !== "reasoning-start" &&
        entry.type !== "reasoning-delta" &&
        entry.type !== "reasoning-end") ||
      !isRecord(entry.providerMetadata)
    ) {
      continue;
    }
    if (hasSignature(entry.providerMetadata)) {
      signed.add(entry.id);
    }
    const { anthropic } = entry.providerMetadata;
    const payload = isRecord(anthropic) ? anthropic.redactedData : undefined;
    payloads.set(
      entry.id,
      typeof payload === "string" ? payload : payloads.get(entry.id)
    );
  }
  const values = [...payloads].flatMap(([id, value]) =>
    value === undefined || signed.has(id) ? [] : [value]
  );
  if (values.length !== empty.length || values.includes(REDACTED)) {
    return result;
  }
  for (const [index, block] of empty.entries()) {
    const redactedData = values[index];
    if (redactedData !== undefined) {
      result.set(block, { anthropic: { redactedData } });
    }
  }
  return result;
};

const isList = (value: unknown): value is unknown[] => Array.isArray(value);

const readField = (
  field: unknown,
  signatures: Iterator<string>
): [string, string, string] | undefined => {
  if (!isList(field)) {
    return undefined;
  }
  const [namespace, key, payload] = field;
  const signatureField =
    (namespace === "anthropic" && key === "signature") ||
    ((namespace === "google" || namespace === "vertex") &&
      key === "thoughtSignature");
  if (field.length === 2 && signatureField) {
    const signature = signatures.next();
    return signature.done === true
      ? undefined
      : [namespace, key, signature.value];
  }
  if (
    field.length === 3 &&
    typeof payload === "string" &&
    (signatureField ||
      (namespace === "anthropic" && key === "redactedData") ||
      ((namespace === "openai" || namespace === "azure") &&
        key === "reasoningEncryptedContent"))
  ) {
    return [namespace, key, payload];
  }
  return undefined;
};

export const resolveReasoning = (
  blocks: ReasoningBlock[],
  metadata: Record<string, unknown> | undefined
): Bindings => {
  const record = metadata?.reasoningDeltaBindings;
  if (!isRecord(record) || record.format !== "tuvren.reasoning.v1") {
    return legacyRedactions(blocks, metadata?.aiSdkBridge);
  }
  delete metadata?.reasoningDeltaBindings;
  if (
    Object.keys(record).length !== 2 ||
    !isList(record.blocks) ||
    record.blocks.length !== blocks.length
  ) {
    return new Map();
  }
  const result: Bindings = new Map();
  for (const [index, block] of blocks.entries()) {
    const entry = record.blocks[index];
    if (
      !isRecord(entry) ||
      Object.keys(entry).length !== 2 ||
      entry.deltas !== block.deltas ||
      !isList(entry.fields)
    ) {
      return new Map();
    }
    const fields: Fields = {};
    const signatures = block.signatures.values();
    for (const field of entry.fields) {
      const binding = readField(field, signatures);
      if (!binding) {
        return new Map();
      }
      const [namespace, key, value] = binding;
      (fields[namespace] ??= {})[key] = value;
    }
    if (signatures.next().done !== true) {
      return new Map();
    }
    if (entry.fields.length) {
      result.set(block, fields);
    }
  }
  return result;
};

export const finalizeReasoningPart = (
  part: ReasoningBlock,
  partial: boolean,
  fields: Fields | undefined
):
  | Extract<TuvrenModelResponse["parts"][number], { type: "reasoning" }>
  | undefined => {
  const signature = part.signatures.at(-1);
  const redacted =
    part.text.length === 0 && fields?.anthropic?.redactedData !== undefined;
  if (!part.text && !redacted && signature === undefined) {
    if (partial) {
      return undefined;
    }
    throw new TuvrenProviderError(
      "provider stream produced empty reasoning without redacted metadata",
      { code: "react_runner_invalid_provider_stream" }
    );
  }
  return {
    providerMetadata:
      fields ?? (signature === undefined ? undefined : { signature }),
    redacted,
    text: part.text,
    type: "reasoning",
  };
};
