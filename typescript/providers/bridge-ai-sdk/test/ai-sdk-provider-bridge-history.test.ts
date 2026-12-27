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

import { describe, expect, test } from "bun:test";

import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";

import { createAiSdkProviderBridge } from "../src/index.ts";
import {
  createGenerateResult,
  createMockModel,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

describe("provider-bridge-ai-sdk history replay", () => {
  for (const order of ["client first", "provider first"] as const) {
    test(`replays provider observations between signed reasoning and client calls (${order})`, async () => {
      let captured: LanguageModelV3CallOptions | undefined;
      const bridge = createAiSdkProviderBridge({
        model: createMockModel({
          doGenerate(options) {
            captured = options;
            return createGenerateResult();
          },
          provider: "openai.responses",
        }),
      });
      const output = {
        arguments: '{"key":"missing"}',
        error: "not found",
        name: "lookup",
        serverLabel: "lookup",
        type: "call",
      };
      const client = {
        callId: "client",
        name: "lookup",
        output: "local",
        type: "tool_result",
      } as const;
      const mediated = {
        callId: "framework-1",
        isError: true,
        name: "lookup",
        output,
        providerMetadata: {
          executionClass: "provider-mediated",
          owner: "provider",
          providerCallId: "mcp-1",
        },
        type: "tool_result",
      } as const;
      const native = {
        callId: "framework-2",
        name: "search",
        output: { results: [] },
        providerMetadata: {
          executionClass: "provider-native",
          openai: { itemId: "item-2", encryptedContent: "not output" },
          owner: "provider",
          providerCallId: "native-2",
        },
        type: "tool_result",
      } as const;
      const openai = { reasoningEncryptedContent: "signed" };
      await bridge.generate({
        messages: [
          {
            role: "assistant",
            parts: [
              {
                type: "reasoning",
                text: "thinking",
                redacted: false,
                providerMetadata: { openai },
              },
              {
                type: "tool_call",
                callId: client.callId,
                name: client.name,
                input: {},
              },
            ],
          },
          {
            role: "tool",
            parts:
              order === "client first"
                ? [client, mediated, native]
                : [mediated, native, client],
          },
        ],
      });
      expect(captured?.prompt).toEqual([
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "thinking",
              providerOptions: { openai },
            },
            {
              type: "text",
              text: `Provider tool "lookup" (failed): ${JSON.stringify(output)}`,
            },
            {
              type: "text",
              text: 'Provider tool "search" (succeeded): {"results":[]}',
            },
            {
              type: "tool-call",
              input: {},
              toolCallId: client.callId,
              toolName: client.name,
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              output: { type: "text", value: client.output },
              toolCallId: client.callId,
              toolName: client.name,
            },
          ],
        },
      ]);
    });
  }

  test("ends with assistant text for a provider result without a native ID", async () => {
    let captured: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        doGenerate(options) {
          captured = options;
          return createGenerateResult();
        },
      }),
    });
    const observation = {
      callId: "framework",
      name: "lookup",
      output: "replaced",
      providerMetadata: { owner: "provider" },
      type: "tool_result",
    } as const;
    await bridge.generate({
      messages: [
        { role: "user", parts: [{ type: "text", text: "Look up" }] },
        { role: "tool", parts: [observation] },
      ],
    });
    expect(captured?.prompt).toEqual([
      { role: "user", content: [{ type: "text", text: "Look up" }] },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: 'Provider tool "lookup" (succeeded): "replaced"',
          },
        ],
      },
    ]);
  });

  test("preserves generated text provider metadata on canonical text parts", async () => {
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate() {
          await Promise.resolve();
          return createGenerateResult({
            content: [
              {
                providerMetadata: {
                  openai: {
                    encryptedContent: "enc-text",
                  },
                },
                text: "hello",
                type: "text",
              },
            ],
          });
        },
      }),
    });

    const response = await bridge.generate({
      messages: [
        {
          parts: [{ text: "Hello", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(response.parts).toEqual([
      {
        providerMetadata: {
          openai: {
            encryptedContent: "enc-text",
          },
        },
        text: "hello",
        type: "text",
      },
    ]);
  });

  test("normalizes flat durable reasoning signatures for assistant replay", async () => {
    let capturedOptions: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate(options) {
          await Promise.resolve();
          capturedOptions = options;
          return createGenerateResult();
        },
      }),
    });

    await bridge.generate({
      messages: [
        {
          parts: [
            {
              providerMetadata: {
                signature: "sig-1",
              },
              redacted: false,
              text: "Thinking",
              type: "reasoning",
            },
          ],
          role: "assistant",
        },
        {
          parts: [{ text: "Continue", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(capturedOptions?.prompt).toEqual([
      {
        content: [
          {
            providerOptions: {
              anthropic: {
                signature: "sig-1",
              },
            },
            text: "Thinking",
            type: "reasoning",
          },
        ],
        role: "assistant",
      },
      {
        content: [{ text: "Continue", type: "text" }],
        role: "user",
      },
    ]);
  });

  test("replays OpenAI reasoning encrypted content on assistant reasoning parts", async () => {
    let capturedOptions: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate(options) {
          await Promise.resolve();
          capturedOptions = options;
          return createGenerateResult();
        },
        provider: "openai",
      }),
    });

    await bridge.generate({
      messages: [
        {
          parts: [
            {
              providerMetadata: {
                openai: {
                  reasoningEncryptedContent: "enc-1",
                },
              },
              redacted: false,
              text: "Thinking",
              type: "reasoning",
            },
          ],
          role: "assistant",
        },
        {
          parts: [{ text: "Continue", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(capturedOptions?.prompt).toEqual([
      {
        content: [
          {
            providerOptions: {
              openai: {
                reasoningEncryptedContent: "enc-1",
              },
            },
            text: "Thinking",
            type: "reasoning",
          },
        ],
        role: "assistant",
      },
      {
        content: [{ text: "Continue", type: "text" }],
        role: "user",
      },
    ]);
  });

  test("replays Google reasoning thought signatures on assistant reasoning parts", async () => {
    let capturedOptions: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate(options) {
          await Promise.resolve();
          capturedOptions = options;
          return createGenerateResult();
        },
        provider: "google",
      }),
    });

    await bridge.generate({
      messages: [
        {
          parts: [
            {
              providerMetadata: {
                google: {
                  thoughtSignature: "thought-1",
                },
              },
              redacted: false,
              text: "Thinking",
              type: "reasoning",
            },
          ],
          role: "assistant",
        },
        {
          parts: [{ text: "Continue", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(capturedOptions?.prompt).toEqual([
      {
        content: [
          {
            providerOptions: {
              google: {
                thoughtSignature: "thought-1",
              },
            },
            text: "Thinking",
            type: "reasoning",
          },
        ],
        role: "assistant",
      },
      {
        content: [{ text: "Continue", type: "text" }],
        role: "user",
      },
    ]);
  });

  test("replays Google thought signatures on assistant tool call parts", async () => {
    let capturedOptions: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate(options) {
          await Promise.resolve();
          capturedOptions = options;
          return createGenerateResult();
        },
        provider: "google",
      }),
    });

    await bridge.generate({
      messages: [
        {
          parts: [
            {
              callId: "call-1",
              input: {
                query: "docs",
              },
              name: "search",
              providerMetadata: {
                google: {
                  thoughtSignature: "thought-tool-1",
                },
              },
              type: "tool_call",
            },
          ],
          role: "assistant",
        },
        {
          parts: [{ text: "Continue", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(capturedOptions?.prompt).toEqual([
      {
        content: [
          {
            input: {
              query: "docs",
            },
            providerOptions: {
              google: {
                thoughtSignature: "thought-tool-1",
              },
            },
            toolCallId: "call-1",
            toolName: "search",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [{ text: "Continue", type: "text" }],
        role: "user",
      },
    ]);
  });

  test("propagates Google tool call thought signatures across parallel assistant tool calls", async () => {
    let capturedOptions: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate(options) {
          await Promise.resolve();
          capturedOptions = options;
          return createGenerateResult();
        },
        provider: "google",
      }),
    });

    await bridge.generate({
      messages: [
        {
          parts: [
            {
              callId: "call-1",
              input: {
                query: "docs",
              },
              name: "search",
              providerMetadata: {
                google: {
                  thoughtSignature: "parallel-thought-1",
                },
              },
              type: "tool_call",
            },
            {
              callId: "call-2",
              input: {
                to: "ops@example.com",
              },
              name: "email",
              type: "tool_call",
            },
          ],
          role: "assistant",
        },
        {
          parts: [{ text: "Continue", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(capturedOptions?.prompt).toEqual([
      {
        content: [
          {
            input: {
              query: "docs",
            },
            providerOptions: {
              google: {
                thoughtSignature: "parallel-thought-1",
              },
            },
            toolCallId: "call-1",
            toolName: "search",
            type: "tool-call",
          },
          {
            input: {
              to: "ops@example.com",
            },
            providerOptions: {
              google: {
                thoughtSignature: "parallel-thought-1",
              },
            },
            toolCallId: "call-2",
            toolName: "email",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [{ text: "Continue", type: "text" }],
        role: "user",
      },
    ]);
  });

  test("does not replay output-only assistant metadata into provider options", async () => {
    let capturedOptions: LanguageModelV3CallOptions | undefined;
    const bridge = createAiSdkProviderBridge({
      model: createMockModel({
        async doGenerate(options) {
          await Promise.resolve();
          capturedOptions = options;
          return createGenerateResult();
        },
      }),
    });

    await bridge.generate({
      messages: [
        {
          parts: [
            {
              providerMetadata: {
                mockProvider: {
                  requestId: "part-1",
                },
              },
              text: "hello",
              type: "text",
            },
            {
              providerMetadata: {
                signature: "sig-2",
              },
              redacted: false,
              text: "thinking",
              type: "reasoning",
            },
          ],
          providerMetadata: {
            aiSdkBridge: {
              requestBody: {
                replayed: false,
              },
            },
            mockProvider: {
              requestId: "req-1",
            },
          },
          role: "assistant",
        },
        {
          parts: [{ text: "Continue", type: "text" }],
          role: "user",
        },
      ],
    });

    expect(capturedOptions?.prompt).toEqual([
      {
        content: [
          {
            text: "hello",
            type: "text",
          },
          {
            providerOptions: {
              anthropic: {
                signature: "sig-2",
              },
            },
            text: "thinking",
            type: "reasoning",
          },
        ],
        role: "assistant",
      },
      {
        content: [{ text: "Continue", type: "text" }],
        role: "user",
      },
    ]);
  });
});
