import { expect, test } from "bun:test";

import type {
  LanguageModelV3ToolCall,
  LanguageModelV3ToolResult,
} from "@ai-sdk/provider";

import { createAiSdkProviderBridge } from "../src/index.ts";
import {
  captureRejection,
  createGenerateResult,
  createMockModel,
  createUsage,
  streamFromParts,
} from "./ai-sdk-provider-bridge-test-helpers.ts";

const declaration = {
  endpoint: "https://catalog.example.org/mcp",
  mediationType: "mcp",
  name: "lookup",
} as const;
const prompt = { messages: [], providerMediatedTools: [declaration] };
const call = {
  dynamic: true,
  input: "{}",
  providerExecuted: true,
  toolCallId: "call_1",
  toolName: "mcp.lookup",
  type: "tool-call",
} as const;
const result = {
  result: {
    arguments: call.input,
    name: "lookup",
    serverLabel: "lookup",
    type: "call",
  },
  toolCallId: call.toolCallId,
  toolName: call.toolName,
  type: "tool-result",
} as const;
const withParts = (
  ...parts: (LanguageModelV3ToolCall | LanguageModelV3ToolResult)[]
) =>
  createAiSdkProviderBridge({
    model: createMockModel({
      doGenerate: () => createGenerateResult({ content: parts }),
      doStream: () => ({
        stream: streamFromParts([
          ...parts,
          {
            finishReason: { raw: "stop", unified: "stop" },
            type: "finish",
            usage: createUsage(1, 1),
          },
        ]),
      }),
      provider: "openai",
    }),
  });

test("orphan dynamic MCP call emits neither a result observation nor a client call", async () => {
  const bridge = withParts(call);
  const response = await bridge.generate(prompt);
  expect(response.parts).toEqual([]);
  expect(response.providerToolResults ?? []).toEqual([]);
  const chunks = await Array.fromAsync(bridge.stream(prompt));
  expect(chunks.map((chunk) => chunk.type)).toEqual(["finish"]);
});

for (const [reason, parts] of [
  [
    "undeclared result",
    [
      {
        ...result,
        toolName: "mcp.unknown",
        result: { ...result.result, name: "unknown" },
      },
    ],
  ],
  [
    "mismatched label on an exact-name result",
    [
      {
        ...result,
        toolName: declaration.name,
        result: { ...result.result, serverLabel: "other" },
      },
    ],
  ],
  [
    "mismatched name on an exact-name result",
    [
      {
        ...result,
        toolName: declaration.name,
        result: { ...result.result, name: "other" },
      },
    ],
  ],
  ["wrong call ID", [call, { ...result, toolCallId: "other" }]],
  [
    "wrong result name",
    [call, { ...result, result: { ...result.result, name: "other" } }],
  ],
  ["duplicate result", [call, result, result]],
] as const) {
  test(`control: rejects dynamic MCP attribution with ${reason}`, async () => {
    const bridge = withParts(...parts);
    const generateError = await captureRejection(bridge.generate(prompt));
    const streamError = await captureRejection(
      Array.fromAsync(bridge.stream(prompt))
    );
    expect(generateError).toMatchObject({
      code: "unsupported_ai_sdk_content",
      details: { partType: "tool-result" },
    });
    expect(streamError).toMatchObject({
      code: "unsupported_ai_sdk_stream_part",
    });
  });
}

test("a literal mcp-prefixed declaration cannot claim an undeclared Responses MCP result", async () => {
  const bridge = withParts(call, result);
  const literal = {
    messages: [],
    providerMediatedTools: [{ ...declaration, name: call.toolName }],
  };
  const generateError = await captureRejection(bridge.generate(literal));
  const streamError = await captureRejection(
    Array.fromAsync(bridge.stream(literal))
  );
  expect(generateError).toMatchObject({ code: "unsupported_ai_sdk_content" });
  expect(streamError).toMatchObject({ code: "unsupported_ai_sdk_stream_part" });
});

test("control: a dynamic MCP alias cannot select a colliding native declaration", async () => {
  const bridge = withParts(call, result);
  const collision = {
    ...prompt,
    providerNativeTools: [{ id: "openai.web_search", name: call.toolName }],
  };
  expect(await captureRejection(bridge.generate(collision))).toMatchObject({
    code: "unsupported_ai_sdk_content",
  });
  expect(
    await captureRejection(Array.fromAsync(bridge.stream(collision)))
  ).toMatchObject({
    code: "unsupported_ai_sdk_content",
  });
});

const ambiguous = {
  messages: [],
  providerMediatedTools: [
    declaration,
    { ...declaration, endpoint: "https://other.example.org/mcp" },
  ],
};
const duplicateError = {
  code: "invalid_ai_sdk_bridge_config",
  details: { name: declaration.name, reason: "duplicate_provider_tool_name" },
};

const mixed = {
  ...prompt,
  providerNativeTools: [{ id: "openai.web_search", name: declaration.name }],
};

const withNativeMcp = (serverLabel: string) => ({
  ...prompt,
  providerNativeTools: [
    {
      args: { serverLabel, serverUrl: "https://other.example.org/mcp" },
      id: "openai.mcp",
      name: "other",
    },
  ],
});

test("control: a distinct native MCP server label preserves mediated attribution", async () => {
  const bridge = withParts(call, result);
  const distinct = withNativeMcp("another");
  const response = await bridge.generate(distinct);
  expect(response.providerToolResults).toMatchObject([
    { executionClass: "provider-mediated", name: declaration.name },
  ]);
  const chunks = await Array.fromAsync(bridge.stream(distinct));
  expect(
    chunks.find((chunk) => chunk.type === "provider_tool_result")
  ).toMatchObject({
    name: declaration.name,
    providerMetadata: { executionClass: "provider-mediated" },
  });
});

for (const mode of ["generate", "stream"] as const) {
  for (const [scenario, data, isError] of [
    ["false application flag", { error: false, data: "OK" }, false],
    ["application error field", { error: "previous attempt" }, undefined],
    [
      "incomplete envelope",
      {
        type: "call",
        name: "lookup",
        serverLabel: "lookup",
        error: "previous attempt",
      },
      false,
    ],
    ["non-SDK error", { ...result.result, error: false }, false],
    ["control: explicit failure", { data: "failed" }, true],
  ] as const) {
    test(`${mode} respects the SDK failure flag for declared synthetic results (${scenario})`, async () => {
      const bridge = withParts({
        ...result,
        dynamic: true,
        isError,
        result: data,
        toolName: declaration.name,
      });
      const response =
        mode === "generate"
          ? await bridge.generate(prompt)
          : await Array.fromAsync(bridge.stream(prompt));
      const observation = Array.isArray(response)
        ? response.find((chunk) => chunk.type === "provider_tool_result")
        : response.providerToolResults?.[0];
      expect(observation).toMatchObject({
        name: declaration.name,
        result: data,
      });
      expect(observation?.isError).toBe(isError);
    });
  }

  for (const [scenario, duplicate] of [
    ["two mediated declarations sharing an exact name", ambiguous],
    ["native and mediated declarations sharing an exact name", mixed],
    [
      "a native MCP tool reusing a mediated server label",
      withNativeMcp(declaration.name),
    ],
  ] as const) {
    test(`${mode} refuses ${scenario} before calling the model`, async () => {
      const exact = {
        dynamic: true,
        result: { data: "fetched from MCP endpoint" },
        toolCallId: "ay007-mcp-call-1",
        toolName: declaration.name,
        type: "tool-result",
      } as const;
      let calls = 0;
      const bridge = createAiSdkProviderBridge({
        model: createMockModel({
          doGenerate() {
            calls += 1;
            return createGenerateResult({ content: [exact] });
          },
          doStream() {
            calls += 1;
            return {
              stream: streamFromParts([
                exact,
                {
                  finishReason: { raw: "stop", unified: "stop" },
                  type: "finish",
                  usage: createUsage(1, 1),
                },
              ]),
            };
          },
          provider: "openai",
        }),
      });
      const response =
        mode === "generate"
          ? bridge.generate(duplicate)
          : Array.fromAsync(bridge.stream(duplicate));
      expect(await captureRejection(response)).toMatchObject(duplicateError);
      expect(calls).toBe(0);
    });
  }
}

test("control: an ambiguous dynamic MCP name cannot select between endpoints", async () => {
  const bridge = withParts(call, result);
  const generateError = await captureRejection(bridge.generate(ambiguous));
  const streamError = await captureRejection(
    Array.fromAsync(bridge.stream(ambiguous))
  );
  expect(generateError).toMatchObject(duplicateError);
  expect(streamError).toMatchObject(duplicateError);
});
