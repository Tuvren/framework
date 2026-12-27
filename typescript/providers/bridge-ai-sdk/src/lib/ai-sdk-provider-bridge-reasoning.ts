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

export class ReasoningContinuity {
  private readonly blocks: Block[] = [];
  private block: Block = { deltas: 0, fields: [] };
  private readonly pending = new Map<string, Field>();
  private readonly previous = new Map<string, string>();
  private interrupted = false;

  interrupt(): void {
    this.interrupted = this.block.deltas > 0;
  }

  private close(): void {
    if (this.block.deltas) {
      this.blocks.push(this.block);
    }
    this.block = { deltas: 0, fields: [] };
    this.previous.clear();
    this.interrupted = false;
  }

  private collect(part: ReasoningPart) {
    const signatures: Field[] = [];
    let redacted = false;
    for (const [namespace, keys] of Object.entries(
      ASSISTANT_REASONING_REPLAY_PROVIDER_KEYS
    )) {
      for (const key of keys) {
        const value = part.providerMetadata?.[namespace]?.[key];
        if (typeof value !== "string") {
          continue;
        }
        if (key !== "signature" && key !== "thoughtSignature") {
          this.block.fields.push([namespace, key, value]);
          redacted ||= key === "redactedData";
          continue;
        }
        if (part.type === "reasoning-start") {
          this.pending.set(namespace, [namespace, key, value]);
        } else {
          this.pending.delete(namespace);
          if (
            part.type !== "reasoning-end" ||
            this.previous.get(namespace) !== value
          ) {
            signatures.push([namespace, key, value]);
          }
        }
      }
    }
    if (part.type !== "reasoning-start") {
      signatures.push(...this.pending.values());
      this.pending.clear();
    }
    return { signatures, redacted };
  }

  map(part: ReasoningPart): ProviderStreamChunk[] {
    const text = part.type === "reasoning-delta" ? part.delta : "";
    if (this.interrupted && text) {
      this.close();
    }
    const { signatures, redacted } = this.collect(part);
    const chunks: ProviderStreamChunk[] = [];
    for (const [namespace, key, signature] of signatures) {
      this.block.fields.push([namespace, key]);
      this.previous.set(namespace, signature);
      chunks.push({
        type: "reasoning_delta",
        text: chunks.length ? "" : text,
        signature,
      });
    }
    if (
      !chunks.length &&
      (part.type === "reasoning-delta" || (redacted && !this.block.deltas))
    ) {
      chunks.push({ type: "reasoning_delta", text });
    }
    this.block.deltas += chunks.length;
    if (part.type === "reasoning-end") {
      this.close();
      chunks.push({ type: "reasoning_done" });
    }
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
