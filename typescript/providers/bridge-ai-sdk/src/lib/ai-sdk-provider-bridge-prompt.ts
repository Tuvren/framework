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

import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3ProviderTool,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolCallPart,
  LanguageModelV3ToolResult,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider";
import type {
  ProviderMediatedToolConfig,
  ProviderNativeToolDeclaration,
  TuvrenPrompt,
} from "@tuvren/provider-api";

import {
  bridgeError,
  cloneFileData,
  cloneJsonSchema,
  cloneJsonValue,
  cloneMetadataValue,
  isJsonValue,
  isPlainObject,
  mapAssistantReplayProviderOptions,
  mapPromptProviderOptions,
  mergePromptProviderNamespace,
  sanitizeRecord,
} from "./ai-sdk-provider-bridge-utils.js";

/** A single Tuvren prompt message (KrakenFrameworkSpecification §1.2). */
type TuvrenMessage = TuvrenPrompt["messages"][number];
/** A single content part of any Tuvren message that carries a `parts` array. */
type TuvrenPromptPart = Extract<
  TuvrenMessage,
  {
    parts: unknown[];
  }
>["parts"][number];
/** A single Tuvren client function tool definition (KrakenFrameworkSpecification §8.1). */
type TuvrenToolDefinition = NonNullable<TuvrenPrompt["tools"]>[number];

/**
 * Maps a user-message part to AI SDK content: `text` and `file` parts pass
 * through with replay `providerOptions`, and `structured` parts are
 * serialized to a `text` content entry.
 *
 * @throws {TuvrenProviderError} With code `unsupported_ai_sdk_prompt_part` for
 *   any other part type.
 */
const mapUserPart = (part: TuvrenPromptPart) => {
  if (
    part.type !== "text" &&
    part.type !== "file" &&
    part.type !== "structured"
  ) {
    throw bridgeError(
      "user messages only support text, file, and structured parts in the AI SDK bridge baseline",
      "unsupported_ai_sdk_prompt_part",
      { partType: part.type, role: "user" }
    );
  }

  switch (part.type) {
    case "text": {
      const providerOptions = mapPromptProviderOptions(part.providerMetadata);

      return {
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        text: part.text,
        type: "text",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "text" }
      >;
    }
    case "file": {
      const providerOptions = mapPromptProviderOptions(part.providerMetadata);

      return {
        data: cloneFileData(part.data),
        ...(typeof part.filename === "string"
          ? {
              filename: part.filename,
            }
          : {}),
        mediaType: part.mediaType,
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        type: "file",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "file" }
      >;
    }
    case "structured": {
      const providerOptions = mapPromptProviderOptions(part.providerMetadata);

      return {
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        text: JSON.stringify(part.data),
        type: "text",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "text" }
      >;
    }
    default: {
      throw bridgeError(
        "user messages only support text, file, and structured parts in the AI SDK bridge baseline",
        "unsupported_ai_sdk_prompt_part",
        {
          role: "user",
        }
      );
    }
  }
};

/**
 * Finds the first `tool_call` part in an assistant turn that carries a
 * Gemini `thoughtSignature` (checking `google` then `vertex` provider
 * metadata namespaces), or `undefined` if none does.
 */
const readFirstGoogleToolCallThoughtSignature = (
  parts: Extract<TuvrenMessage, { role: "assistant" }>["parts"]
): string | undefined => {
  for (const part of parts) {
    if (part.type !== "tool_call") {
      continue;
    }

    const providerMetadata = sanitizeRecord(part.providerMetadata);
    const googleMetadata = providerMetadata?.google;
    const vertexMetadata = providerMetadata?.vertex;

    if (
      isPlainObject(googleMetadata) &&
      typeof googleMetadata.thoughtSignature === "string"
    ) {
      return googleMetadata.thoughtSignature;
    }

    if (
      isPlainObject(vertexMetadata) &&
      typeof vertexMetadata.thoughtSignature === "string"
    ) {
      return vertexMetadata.thoughtSignature;
    }
  }

  return undefined;
};

/**
 * For Google/Vertex-active providers, copies the first `tool_call` part's
 * Gemini `thoughtSignature` onto any sibling `tool_call` part in the same
 * assistant turn that lacks one, so replaying a parallel tool-call turn does
 * not drop the signature Gemini requires on every call in the batch.
 * Non-Google providers and turns with no signature are returned unchanged.
 */
const propagateParallelToolCallThoughtSignatures = (
  activeProvider: string,
  parts: Extract<TuvrenMessage, { role: "assistant" }>["parts"]
): Extract<TuvrenMessage, { role: "assistant" }>["parts"] => {
  if (!(
    activeProvider.includes("google") || activeProvider.includes("vertex")
  )) {
    return parts;
  }

  const signature = readFirstGoogleToolCallThoughtSignature(parts);

  if (signature === undefined) {
    return parts;
  }

  const normalizePart = (
    part: Extract<TuvrenMessage, { role: "assistant" }>["parts"][number]
  ): Extract<TuvrenMessage, { role: "assistant" }>["parts"][number] => {
    if (part.type !== "tool_call") {
      return part;
    }

    const providerMetadata = sanitizeRecord(part.providerMetadata);
    const googleNamespace = activeProvider.includes("vertex")
      ? "vertex"
      : "google";
    const existingNamespace = providerMetadata?.[googleNamespace];

    if (
      isPlainObject(existingNamespace) &&
      typeof existingNamespace.thoughtSignature === "string"
    ) {
      return part;
    }

    return {
      ...part,
      providerMetadata: {
        ...providerMetadata,
        [googleNamespace]: mergePromptProviderNamespace(
          providerMetadata?.[googleNamespace],
          {
            thoughtSignature: signature,
          }
        ),
      },
    };
  };

  const [firstPart, ...remainingParts] = parts;
  return [normalizePart(firstPart), ...remainingParts.map(normalizePart)];
};

/**
 * Classifies a tool result's output for the AI SDK's tagged `tool-result`
 * output union: string outputs become `text`/`error-text`, JSON-serializable
 * outputs become `json`/`error-json` (cloned defensively), tagged by
 * `part.isError`.
 *
 * @throws {TuvrenProviderError} With code `invalid_ai_sdk_tool_result_output`
 *   when the output is neither a string nor JSON-serializable.
 */
const mapToolResultOutput = (
  part: Extract<TuvrenPromptPart, { type: "tool_result" }>
) => {
  if (typeof part.output === "string") {
    return part.isError === true
      ? { type: "error-text" as const, value: part.output }
      : { type: "text" as const, value: part.output };
  }

  if (isJsonValue(part.output)) {
    const value = cloneJsonValue(part.output);
    return part.isError === true
      ? { type: "error-json" as const, value }
      : { type: "json" as const, value };
  }

  throw bridgeError(
    "tool result output must be string or JSON-serializable to cross the AI SDK bridge baseline",
    "invalid_ai_sdk_tool_result_output",
    {
      toolName: part.name,
    }
  );
};

/**
 * Maps a `tool_result` part to an AI SDK `tool-result` content entry, mapping
 * its output via {@link mapToolResultOutput} and threading replay
 * `providerOptions`.
 */
const mapToolResultPart = (
  part: Extract<TuvrenPromptPart, { type: "tool_result" }>
) => {
  const providerOptions = mapPromptProviderOptions(part.providerMetadata);

  return {
    output: mapToolResultOutput(part),
    ...(providerOptions === undefined
      ? {}
      : {
          providerOptions,
        }),
    toolCallId: part.callId,
    toolName: part.name,
    type: "tool-result",
  } satisfies Extract<
    LanguageModelV3Message["content"][number],
    { type: "tool-result" }
  >;
};

/**
 * Maps an assistant-message part to AI SDK content: `text`, `reasoning`, and
 * `file` parts pass through with replay `providerOptions` filtered by
 * {@link mapAssistantReplayProviderOptions}; `tool_call` becomes a
 * `tool-call` content entry; `tool_result` delegates to
 * {@link mapToolResultPart}; and `structured` is serialized to a `text`
 * entry.
 *
 * @throws {TuvrenProviderError} With code `unsupported_ai_sdk_prompt_part` for
 *   any other part type.
 */
const mapAssistantPart = (activeProvider: string, part: TuvrenPromptPart) => {
  switch (part.type) {
    case "text": {
      const providerOptions = mapAssistantReplayProviderOptions(
        activeProvider,
        part
      );

      return {
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        text: part.text,
        type: "text",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "text" }
      >;
    }
    case "reasoning": {
      const providerOptions = mapAssistantReplayProviderOptions(
        activeProvider,
        part
      );

      return {
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        text: part.text,
        type: "reasoning",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "reasoning" }
      >;
    }
    case "file": {
      const providerOptions = mapAssistantReplayProviderOptions(
        activeProvider,
        part
      );

      return {
        data: cloneFileData(part.data),
        ...(typeof part.filename === "string"
          ? {
              filename: part.filename,
            }
          : {}),
        mediaType: part.mediaType,
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        type: "file",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "file" }
      >;
    }
    case "tool_call": {
      const providerOptions = mapAssistantReplayProviderOptions(
        activeProvider,
        part
      );

      return {
        input: cloneMetadataValue(part.input),
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        toolCallId: part.callId,
        toolName: part.name,
        type: "tool-call",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "tool-call" }
      >;
    }
    case "tool_result": {
      return mapToolResultPart(part);
    }
    case "structured": {
      const providerOptions = mapAssistantReplayProviderOptions(
        activeProvider,
        part
      );

      return {
        ...(providerOptions === undefined
          ? {}
          : {
              providerOptions,
            }),
        text: JSON.stringify(part.data),
        type: "text",
      } satisfies Extract<
        LanguageModelV3Message["content"][number],
        { type: "text" }
      >;
    }
    default: {
      throw bridgeError(
        "assistant messages contain a part that the AI SDK bridge baseline does not support",
        "unsupported_ai_sdk_prompt_part",
        {
          role: "assistant",
        }
      );
    }
  }
};

/**
 * Maps an assistant message's parts to AI SDK content, first threading
 * Gemini parallel tool-call thought signatures via
 * {@link propagateParallelToolCallThoughtSignatures} and then mapping each
 * part with {@link mapAssistantPart}.
 */
const mapAssistantParts = (
  activeProvider: string,
  parts: Extract<TuvrenMessage, { role: "assistant" }>["parts"]
): Extract<LanguageModelV3Message, { role: "assistant" }>["content"] => {
  const propagatedParts = propagateParallelToolCallThoughtSignatures(
    activeProvider,
    parts
  );

  return propagatedParts.map((part) => mapAssistantPart(activeProvider, part));
};

const mapProviderObservation = (
  part: Extract<TuvrenPromptPart, { type: "tool_result" }>,
  toolCallId: string
):
  | [LanguageModelV3ToolResultPart]
  | [LanguageModelV3ToolCallPart, LanguageModelV3ToolResultPart] => {
  const result = { ...mapToolResultPart(part), toolCallId };
  const mcp = readMcpResultIdentity(part.output);
  if (
    part.providerMetadata?.executionClass !== "provider-mediated" ||
    mcp?.name !== part.name ||
    mcp.serverLabel !== part.name ||
    typeof mcp.arguments !== "string"
  ) {
    return [result];
  }
  const toolName = `mcp.${part.name}`;
  let input: unknown;
  try {
    input = JSON.parse(mcp.arguments);
  } catch {
    return [{ ...result, toolName }];
  }
  return [
    { input, providerExecuted: true, toolCallId, toolName, type: "tool-call" },
    { ...result, toolName },
  ];
};

const mapToolMessage = (
  message: Extract<TuvrenMessage, { role: "tool" }>,
  requiresOriginalCall: ReadonlySet<string>
): LanguageModelV3Prompt => {
  const messages: LanguageModelV3Prompt = [];
  for (const part of message.parts) {
    const previous = messages.at(-1);
    const metadata = part.providerMetadata;
    if (metadata?.owner !== "provider") {
      const result = mapToolResultPart(part);
      if (previous?.role === "tool") {
        previous.content.push(result);
      } else {
        messages.push({ content: [result], role: "tool" });
      }
      continue;
    }
    const { providerCallId } = metadata;
    if (typeof providerCallId !== "string" || !providerCallId) {
      continue;
    }
    const content = mapProviderObservation(part, providerCallId);
    if (requiresOriginalCall.has(content[0].toolName)) {
      continue;
    }
    if (previous?.role === "assistant") {
      previous.content.push(...content);
    } else {
      messages.push({ content, role: "assistant" });
    }
  }
  return messages;
};

/**
 * Maps a non-tool Tuvren message to its AI SDK equivalent by role.
 *
 * @throws {TuvrenProviderError} With code `unsupported_ai_sdk_prompt_part` for
 *   an unrecognized message role.
 */
const mapPromptMessage = (
  activeProvider: string,
  message: Exclude<TuvrenMessage, { role: "tool" }>
): LanguageModelV3Message => {
  switch (message.role) {
    case "system": {
      return {
        content: message.content,
        role: "system",
      };
    }
    case "user": {
      return {
        content: message.parts.map((part) => mapUserPart(part)),
        role: "user",
      };
    }
    case "assistant": {
      return {
        content: mapAssistantParts(activeProvider, message.parts),
        role: "assistant",
      };
    }
    default: {
      throw bridgeError(
        "unsupported Tuvren message role in AI SDK prompt mapping",
        "unsupported_ai_sdk_prompt_part",
        {
          role: (message as { role?: unknown }).role,
        }
      );
    }
  }
};

/**
 * Maps the full Tuvren message list (KrakenFrameworkSpecification §1.2) into
 * an AI SDK `LanguageModelV3Prompt`. `activeProvider` drives
 * provider-specific replay behavior such as Gemini thought-signature
 * propagation.
 */
export const mapPromptMessages = (
  activeProvider: string,
  prompt: TuvrenPrompt,
  store: boolean
): LanguageModelV3Prompt => {
  // Responses serializes these as standalone outputs, but the original calls aren't staged.
  const requiresOriginalCall = new Set<string>();
  if (activeProvider === "openai.responses") {
    for (const tool of prompt.providerNativeTools ?? []) {
      if (
        tool.id === "openai.shell" ||
        (!store && tool.id === "openai.tool_search")
      ) {
        requiresOriginalCall.add(tool.name);
      }
    }
  }
  return prompt.messages.flatMap((message) =>
    message.role === "tool"
      ? mapToolMessage(message, requiresOriginalCall)
      : mapPromptMessage(activeProvider, message)
  );
};

/**
 * Maps a `TuvrenToolDefinition` (KrakenFrameworkSpecification §8.1) to an AI
 * SDK function tool, cloning the input schema defensively.
 */
export const mapToolDefinition = (
  tool: TuvrenToolDefinition
): LanguageModelV3FunctionTool => ({
  description: tool.description,
  inputSchema: cloneJsonSchema(tool.inputSchema),
  name: tool.name,
  type: "function",
});

/**
 * Maps provider-native declarations to `LanguageModelV3ProviderTool` entries
 * (AY002).
 *
 * @throws {Error} When a declaration id is not in `{provider}.{tool}` format.
 */
export const mapProviderNativeToolDeclarations = (
  declarations: ProviderNativeToolDeclaration[]
): LanguageModelV3ProviderTool[] =>
  declarations.map((decl) => {
    if (!decl.id.includes(".")) {
      throw new Error(
        `ProviderNativeToolDeclaration.id must be in "{provider}.{tool}" format, got: ${decl.id}`
      );
    }
    const separatorIndex = decl.id.indexOf(".");
    const id: `${string}.${string}` = `${decl.id.slice(
      0,
      separatorIndex
    )}.${decl.id.slice(separatorIndex + 1)}`;

    return {
      args: decl.args ?? {},
      id,
      name: decl.name,
      type: "provider",
    };
  });

/**
 * Maps provider-mediated MCP configs to the OpenAI `openai.mcp` provider
 * tool (AY004). The declaration owns the endpoint, label and allow-list.
 *
 * @throws {Error} When a config's `mediationType` is not `"mcp"`.
 */
export const mapProviderMediatedToolConfigs = (
  configs: ProviderMediatedToolConfig[]
): LanguageModelV3ProviderTool[] =>
  configs.map((config) => {
    if (config.mediationType !== "mcp") {
      throw new Error(
        `Unsupported mediationType ${JSON.stringify(config.mediationType)}: only "mcp" is supported`
      );
    }
    const options = { ...config.providerOptions };
    delete options.connectorId;
    delete options.serverUrl;
    return {
      args: {
        ...options,
        allowedTools: [config.name],
        serverLabel: config.name,
        ...(URL.canParse(config.endpoint)
          ? { serverUrl: config.endpoint }
          : { connectorId: config.endpoint }),
      },
      id: "openai.mcp",
      name: config.name,
      type: "provider",
    };
  });

/**
 * Builds the declared provider tool name set for conditional acceptance of
 * provider-owned results. Includes both native and mediated tool names. (AY002/AY004)
 */
export const buildDeclaredProviderToolNames = (
  providerNativeTools: ProviderNativeToolDeclaration[] | undefined,
  providerMediatedTools: ProviderMediatedToolConfig[] | undefined
): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const decl of providerNativeTools ?? []) {
    names.add(decl.name);
  }
  for (const config of providerMediatedTools ?? []) {
    names.add(config.name);
  }
  return names;
};

export interface ProviderToolIdentity {
  executionClass: "provider-native" | "provider-mediated";
  name: string;
}

export type ProviderToolClassLookup = (
  part: Extract<
    LanguageModelV3StreamPart,
    { type: "tool-call" | "tool-input-start" | "tool-result" }
  >
) => ProviderToolIdentity | undefined;

const readMcpResultIdentity = (result: unknown) =>
  isPlainObject(result) && result.type === "call" && "serverLabel" in result
    ? result
    : undefined;

export const providerToolResultError = (
  part: LanguageModelV3ToolResult,
  executionClass: ProviderToolIdentity["executionClass"]
): boolean | undefined =>
  executionClass === "provider-mediated" &&
  isPlainObject(part.result) &&
  part.result.error !== undefined &&
  part.result.error !== null
    ? true
    : part.isError;

const matchesExactResult = (
  part: LanguageModelV3ToolResult,
  exact: ProviderToolIdentity | undefined
): boolean => {
  const result = readMcpResultIdentity(part.result);
  return (
    result === undefined ||
    (!part.toolName.startsWith("mcp.") &&
      (exact?.executionClass !== "provider-mediated" ||
        (result.serverLabel === exact.name && result.name === exact.name)))
  );
};

export const buildProviderToolClassLookup = (
  prompt: TuvrenPrompt
): ProviderToolClassLookup | undefined => {
  const declared = new Map<string, ProviderToolIdentity>();
  for (const { name } of prompt.providerMediatedTools ?? []) {
    declared.set(name, { executionClass: "provider-mediated", name });
  }
  for (const { name } of prompt.providerNativeTools ?? []) {
    declared.set(name, { executionClass: "provider-native", name });
  }
  if (declared.size === 0) {
    return undefined;
  }

  const dynamic = new Map<string, string | null>();
  for (const { name } of prompt.providerMediatedTools ?? []) {
    const alias = `mcp.${name}`;
    dynamic.set(alias, declared.has(alias) || dynamic.has(alias) ? null : name);
  }

  // Responses supplies the server label only on the result. Retain IDs, not parts.
  const dynamicCalls = new Map<string, string | null>();
  return (part): ProviderToolIdentity | undefined => {
    const name = dynamic.get(part.toolName);
    const exact = declared.get(part.toolName);
    if (
      name === undefined ||
      (exact?.executionClass === "provider-native" && part.dynamic !== true)
    ) {
      if (part.type !== "tool-result") {
        return exact;
      }
      if (
        dynamicCalls.has(part.toolCallId) ||
        !matchesExactResult(part, exact)
      ) {
        return undefined;
      }
      return exact;
    }
    if (name === null || part.type === "tool-input-start") {
      return undefined;
    }
    const { toolCallId } = part;
    if (part.type === "tool-call") {
      if (
        part.dynamic !== true ||
        part.providerExecuted !== true ||
        dynamicCalls.has(toolCallId)
      ) {
        return undefined;
      }
      dynamicCalls.set(toolCallId, name);
    } else {
      const result = readMcpResultIdentity(part.result);
      if (
        dynamicCalls.get(toolCallId) !== name ||
        result?.name !== name ||
        result.serverLabel !== name
      ) {
        return undefined;
      }
      dynamicCalls.set(toolCallId, null);
    }
    return { executionClass: "provider-mediated", name };
  };
};
