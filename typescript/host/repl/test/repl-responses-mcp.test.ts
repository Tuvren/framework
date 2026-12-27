import { expect, test } from "bun:test";

import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { createMemoryBackend } from "@tuvren/backend-memory";
import { createAiSdkProviderBridge } from "@tuvren/provider-bridge-ai-sdk";
import { createReActRunner } from "@tuvren/runner-react";
import { createTuvren } from "@tuvren/sdk";
import type { TuvrenProvider } from "@tuvren/sdk";

const declaration = {
  endpoint: "https://catalog.example.org/mcp",
  mediationType: "mcp",
  name: "lookup",
} as const;
const items = ["first", "second"].map((key) => ({
  arguments: JSON.stringify({ key }),
  id: `mcp_${key}`,
  name: declaration.name,
  output: `value:${key}`,
  server_label: declaration.name,
  status: "completed",
  type: "mcp_call",
}));

const offlineResponses = (serverLabel: string = declaration.name) => {
  const output = items.map((item) => ({ ...item, server_label: serverLabel }));
  const requests: unknown[] = [];
  const offlineFetch: typeof fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(url, init);
      const body: unknown = await request.json();
      requests.push(body);
      const response = {
        created_at: 1_760_000_000,
        id: "resp_1",
        model: "gpt-4o",
        output,
        status: "completed",
      };
      if (
        typeof body === "object" &&
        body !== null &&
        "stream" in body &&
        body.stream === true
      ) {
        const events = [
          ...output.map((item, index) => ({
            item,
            output_index: index,
            type: "response.output_item.done",
          })),
          { response, type: "response.completed" },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "content-type": "text/event-stream" },
          }
        );
      }
      return Response.json(response);
    },
    {
      preconnect: () => {
        throw new Error("offline only");
      },
    }
  );
  const openai = createOpenAI({
    apiKey: "offline",
    baseURL: "https://offline.invalid/v1",
    fetch: offlineFetch,
  });
  return { model: openai("gpt-4o"), openai, requests };
};

const resultFor = (item: (typeof items)[number]) => ({
  arguments: item.arguments,
  name: item.name,
  output: item.output,
  serverLabel: item.server_label,
  type: "call",
});

const captureRejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("Expected bridge rejection");
};

for (const mode of ["generate", "stream"] as const) {
  test(`Responses MCP ${mode} control: installed SDK emits dynamic calls paired by native ID`, async () => {
    const { model } = offlineResponses();
    const options: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          args: {
            serverLabel: declaration.name,
            serverUrl: declaration.endpoint,
          },
          id: "openai.mcp",
          name: declaration.name,
          type: "provider",
        },
      ],
    };
    const response =
      mode === "generate"
        ? await model.doGenerate(options)
        : await model.doStream(options);
    const parts =
      "content" in response
        ? response.content
        : await Array.fromAsync(response.stream);
    expect(model.provider).toBe("openai.responses");
    expect(
      parts.filter(
        (part) => part.type === "tool-call" || part.type === "tool-result"
      )
    ).toMatchObject(
      items.flatMap((item) => [
        {
          dynamic: true,
          input: item.arguments,
          providerExecuted: true,
          toolCallId: item.id,
          toolName: "mcp.lookup",
          type: "tool-call",
        },
        {
          providerMetadata: { openai: { itemId: item.id } },
          result: resultFor(item),
          toolCallId: item.id,
          toolName: "mcp.lookup",
          type: "tool-result",
        },
      ])
    );
  });

  test(`Responses MCP ${mode} sends the endpoint and attributes each result to its own provider call`, async () => {
    const { model, requests } = offlineResponses();
    const bridge = createAiSdkProviderBridge({ model });
    const results: unknown[] = [];
    const observed: TuvrenProvider = {
      async generate(prompt) {
        const response = await bridge.generate(prompt);
        results.push(...(response.providerToolResults ?? []));
        return response;
      },
      id: bridge.id,
      async *stream(prompt) {
        for await (const chunk of bridge.stream(prompt)) {
          if (chunk.type === "provider_tool_result") {
            results.push(chunk);
          }
          yield chunk;
        }
      },
    };
    await using instance = await createTuvren({
      backend: createMemoryBackend(),
      runner: createReActRunner({ providerCallMode: mode }),
    });
    const { runtime } = instance;
    const { branchId, threadId } = await runtime.createThread({});
    let localCalls = 0;
    const handle = runtime.executeTurn({
      branchId,
      config: {
        model: observed,
        name: "primary",
        providerMediatedTools: [declaration],
        tools: [
          {
            description: "local lookup",
            execute() {
              localCalls += 1;
              return "local";
            },
            inputSchema: { type: "object" },
            name: declaration.name,
          },
        ],
      },
      signal: { parts: [{ text: "Look up both keys", type: "text" }] },
      threadId,
    });
    const events = await Array.fromAsync(handle.events());
    expect(requests).toHaveLength(1);
    expect(requests[0]).toHaveProperty(
      "tools",
      expect.arrayContaining([
        expect.objectContaining({
          server_label: declaration.name,
          server_url: declaration.endpoint,
          type: "mcp",
        }),
      ])
    );
    if (mode === "stream") {
      expect(requests[0]).toHaveProperty("stream", true);
    } else {
      expect(requests[0]).not.toHaveProperty("stream", true);
    }
    expect(events.find((event) => event.type === "turn.end")?.status).toBe(
      "completed"
    );
    expect(localCalls).toBe(0);
    expect(events.filter((event) => event.type === "tool.audit")).toHaveLength(
      0
    );
    const starts = events.filter((event) => event.type === "tool.start");
    const ends = events.filter((event) => event.type === "tool.result");
    expect(starts).toHaveLength(items.length);
    expect(ends).toHaveLength(items.length);
    expect(new Set(starts.map((event) => event.callId)).size).toBe(
      items.length
    );
    const { messages } = await runtime.readBranchMessages({ branchId });
    const staged = messages.flatMap((message) =>
      "role" in message && message.role === "tool" ? message.parts : []
    );
    expect(staged).toHaveLength(items.length);
    expect(results).toHaveLength(items.length);
    for (const [index, item] of items.entries()) {
      const callId = starts[index]?.callId;
      const attribution = {
        executionClass: "provider-mediated",
        owner: "provider",
      };
      const identity = { callId, name: declaration.name };
      const providerMetadata = {
        ...attribution,
        openai: { itemId: item.id },
        providerCallId: item.id,
      };
      expect(callId).toBeString();
      expect(callId).not.toBe(item.id);
      expect(results[index]).toMatchObject({
        ...(mode === "generate"
          ? { callId, executionClass: attribution.executionClass }
          : { type: "provider_tool_result" }),
        name: declaration.name,
        providerCallId: item.id,
        providerMetadata,
        result: resultFor(item),
      });
      expect(staged[index]).toMatchObject({
        ...identity,
        output: resultFor(item),
        providerMetadata,
        type: "tool_result",
      });
      const eventIdentity = {
        ...identity,
        attribution: { ...attribution, capabilityId: declaration.name },
      };
      expect(starts[index]).toMatchObject(eventIdentity);
      expect(ends[index]).toMatchObject({
        ...eventIdentity,
        output: resultFor(item),
      });
    }
  });

  test(`Responses MCP ${mode} rejects a mismatched server label`, async () => {
    const { model, requests } = offlineResponses("other");
    const bridge = createAiSdkProviderBridge({ model });
    const prompt = { messages: [], providerMediatedTools: [declaration] };
    const result =
      mode === "generate"
        ? bridge.generate(prompt)
        : Array.fromAsync(bridge.stream(prompt));
    expect(await captureRejection(result)).toMatchObject({
      code:
        mode === "generate"
          ? "unsupported_ai_sdk_content"
          : "unsupported_ai_sdk_stream_part",
      details: { partType: "tool-result" },
    });
    expect(requests).toHaveLength(1);
  });
}

for (const providerOptions of [
  undefined,
  { serverLabel: declaration.name, serverUrl: declaration.endpoint },
]) {
  test(`Responses MCP control: OpenAI bridge ID cannot enable chat${providerOptions ? " with supplemental options" : ""}`, async () => {
    const { openai, requests } = offlineResponses();
    const bridge = createAiSdkProviderBridge({
      id: "openai",
      model: openai.chat("gpt-4o"),
    });
    const prompt = {
      messages: [],
      providerMediatedTools: [
        providerOptions ? { ...declaration, providerOptions } : declaration,
      ],
    };
    const generateError = await captureRejection(bridge.generate(prompt));
    const streamError = await captureRejection(
      Array.fromAsync(bridge.stream(prompt))
    );
    const unsupportedModel = {
      code: "invalid_ai_sdk_bridge_config",
      details: {
        activeProvider: "openai.chat",
        reason: "provider_mediated_tools_require_openai",
      },
    };
    expect(generateError).toMatchObject(unsupportedModel);
    expect(streamError).toMatchObject(unsupportedModel);
    expect(requests).toHaveLength(0);
  });
}
