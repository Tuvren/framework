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

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { ProviderStreamChunk } from "@tuvren/provider-api";

import { ASSISTANT_REASONING_REPLAY_PROVIDER_KEYS } from "./ai-sdk-provider-bridge-utils.js";

type ReasoningPart = Extract<
  LanguageModelV3StreamPart,
  { type: "reasoning-start" | "reasoning-delta" | "reasoning-end" }
>;

type Field = [namespace: string, key: string, value: string];

interface Block {
  deltas: number;
  // Two-element entries consume the next canonical signature, in order.
  fields: ([namespace: string, key: string] | Field)[];
}

interface Continuity {
  fields: Field[];
  signatures: Field[];
}

const collect = (part: ReasoningPart, start?: Continuity): Continuity => {
  const fields = start?.fields ?? [];
  const signatures: Field[] = [];
  for (const [namespace, keys] of Object.entries(
    ASSISTANT_REASONING_REPLAY_PROVIDER_KEYS
  )) {
    for (const key of keys) {
      const value = part.providerMetadata?.[namespace]?.[key];
      if (typeof value !== "string") {
        continue;
      }
      if (key === "signature" || key === "thoughtSignature") {
        signatures.push([namespace, key, value]);
      } else {
        fields.push([namespace, key, value]);
      }
    }
  }
  for (const field of start?.signatures ?? []) {
    if (!signatures.some(([namespace]) => namespace === field[0])) {
      signatures.push(field);
    }
  }
  return { fields, signatures };
};

export class ReasoningContinuity {
  private readonly blocks: Block[] = [];
  private readonly latest = new Map<string, Block>();
  private readonly starts = new Map<string, Continuity>();
  private readonly previous = new Map<string, string>();
  private open: Block | undefined;
  private interrupted = false;

  interrupt(): void {
    this.interrupted = this.open !== undefined;
  }

  close(): ProviderStreamChunk[] {
    if (!this.open) {
      return [];
    }
    this.open = undefined;
    this.previous.clear();
    this.interrupted = false;
    return [{ type: "reasoning_done" }];
  }

  map(part: ReasoningPart): ProviderStreamChunk[] {
    const { id } = part;
    const text = part.type === "reasoning-delta" ? part.delta : "";
    const { fields, signatures } = collect(part, this.starts.get(id));
    const redacted = fields.some(([, key]) => key === "redactedData");
    if (part.type === "reasoning-start" && !redacted) {
      if (fields.length || signatures.length) {
        this.starts.set(id, { fields, signatures });
      }
      return [];
    }
    this.starts.delete(id);

    const block = this.latest.get(id);
    if (part.type === "reasoning-end") {
      this.latest.delete(id);
      if (!block && !redacted) {
        return [];
      }
    }
    if (block && block !== this.open && !text) {
      block.fields.push(...fields, ...signatures);
      return [];
    }

    const split =
      text.length > 0 &&
      (this.interrupted ||
        signatures.some(
          ([namespace, , value]) =>
            this.previous.has(namespace) &&
            this.previous.get(namespace) !== value
        ));
    const chunks = block !== this.open || split ? this.close() : [];
    if (!this.open) {
      this.open = { deltas: 0, fields: [] };
      this.blocks.push(this.open);
      if (part.type !== "reasoning-end") {
        this.latest.set(id, this.open);
      }
    }
    this.open.fields.push(...fields);
    chunks.push(...this.deltas(this.open, part, signatures));
    if (part.type === "reasoning-end") {
      chunks.push(...this.close());
    }
    return chunks;
  }

  private deltas(
    block: Block,
    part: ReasoningPart,
    signatures: Field[]
  ): ProviderStreamChunk[] {
    const chunks: ProviderStreamChunk[] = [];
    const text = part.type === "reasoning-delta" ? part.delta : "";
    for (const [namespace, key, signature] of signatures) {
      if (
        part.type === "reasoning-end" &&
        this.previous.get(namespace) === signature
      ) {
        continue;
      }
      block.fields.push([namespace, key]);
      this.previous.set(namespace, signature);
      chunks.push({
        type: "reasoning_delta",
        text: chunks.length ? "" : text,
        signature,
      });
    }
    if (!chunks.length && (part.type === "reasoning-delta" || !block.deltas)) {
      chunks.push({ type: "reasoning_delta", text });
    }
    block.deltas += chunks.length;
    return chunks;
  }

  finish(
    metadata: Record<string, unknown> | undefined
  ): Record<string, unknown> | undefined {
    if (
      Object.hasOwn(metadata ?? {}, "reasoningDeltaBindings") ||
      !this.blocks.some((block) => block.fields.length)
    ) {
      return metadata;
    }
    return {
      ...metadata,
      reasoningDeltaBindings: {
        format: "tuvren.reasoning.v1",
        blocks: this.blocks,
      },
    };
  }
}
