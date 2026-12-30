import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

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

const failed = {
  arguments: JSON.stringify({ key: "missing" }),
  error: { message: "not found", type: "tool_execution_error" },
  id: "mcp_missing",
  name: declaration.name,
  server_label: declaration.name,
  status: "failed",
  type: "mcp_call",
};
const search = {
  action: { query: "books", type: "search" },
  id: "ws_books",
  status: "completed",
  type: "web_search_call",
};

const shell = { call_id: "shell_1", status: "completed" };
const toolSearch = { call_id: null, execution: "server", status: "completed" };
const nativeItems = [
  search,
  { ...shell, action: { commands: ["pwd"] }, id: "sh_1", type: "shell_call" },
  { ...shell, id: "sh_2", output: [], type: "shell_call_output" },
  { ...toolSearch, arguments: {}, id: "ts_1", type: "tool_search_call" },
  { ...toolSearch, id: "ts_2", tools: [], type: "tool_search_output" },
];
const nativeTools = [
  { id: "openai.web_search", name: "mcp.lookup" },
  {
    args: { environment: { type: "containerAuto" } },
    id: "openai.shell",
    name: "hosted",
  },
  { id: "openai.tool_search", name: "discover" },
];

const clientNames = [declaration.name, "mcp.lookup"];
const clientCalls = clientNames.map((name, index) => ({
  arguments: "{}",
  call_id: `call_${index}`,
  id: `fc_${index}`,
  name,
  status: "completed",
  type: "function_call",
}));
const answer = {
  content: [{ annotations: [], text: "done", type: "output_text" }],
  id: "msg_done",
  role: "assistant",
  status: "completed",
  type: "message",
};

interface OfflineItem {
  arguments?: unknown;
  id: string;
  type?: string;
}

const streamDeltas = (item: OfflineItem, index: number) => {
  const ids = { item_id: item.id, output_index: index };
  if (item.type === "function_call") {
    return [
      {
        ...ids,
        delta: item.arguments,
        type: "response.function_call_arguments.delta",
      },
    ];
  }
  if (item.type === "message") {
    return [
      {
        ...ids,
        content_index: 0,
        delta: "done",
        type: "response.output_text.delta",
      },
    ];
  }
  return [];
};

const offlineResponses = (
  firstOutput: readonly OfflineItem[] = items,
  nextOutput: readonly OfflineItem[] = firstOutput
) => {
  const requests: unknown[] = [];
  const offlineFetch: typeof fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(url, init);
      const body: unknown = await request.json();
      const output = requests.length === 0 ? firstOutput : nextOutput;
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
          ...output.flatMap((item, index) => [
            { item, output_index: index, type: "response.output_item.added" },
            ...streamDeltas(item, index),
            { item, output_index: index, type: "response.output_item.done" },
          ]),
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

const resultFor = (item: (typeof items)[number] | typeof failed) => ({
  arguments: item.arguments,
  name: item.name,
  ...("error" in item ? { error: item.error } : { output: item.output }),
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

const allowNative = { openai: { allowedTools: { toolNames: ["mcp.lookup"] } } };
const allowMediated = { openai: { allowedTools: { toolNames: ["lookup"] } } };
const noStore = { openai: { store: false } };

const requiredServer = (label: string) => ({
  mode: "required",
  tools: [{ server_label: label, type: "mcp" }],
  type: "allowed_tools",
});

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
      backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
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
          allowed_tools: [declaration.name],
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

  for (const scenario of ["same turn", "later turn"]) {
    test(`Responses MCP ${mode} keeps client names and IDs in the ${scenario}`, async () => {
      const mixed = scenario === "same turn";
      const { model, requests } = offlineResponses(
        mixed ? [...items, ...clientCalls] : clientCalls,
        [answer]
      );
      await using instance = await createTuvren({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
        runner: createReActRunner({ providerCallMode: mode }),
      });
      const { runtime } = instance;
      const thread = await runtime.createThread({});
      const executions: string[] = [];
      const bridge = createAiSdkProviderBridge({ model });
      const first = runtime.executeTurn({
        branchId: thread.branchId,
        config: {
          model: bridge,
          name: "primary",
          providerMediatedTools: mixed ? [declaration] : [],
          tools: clientNames.map((name) => ({
            description: "local lookup",
            execute() {
              executions.push(name);
              return "local";
            },
            inputSchema: { type: "object" },
            name,
          })),
        },
        signal: { parts: [{ text: "First", type: "text" }] },
        threadId: thread.threadId,
      });
      const events = await Array.fromAsync(first.events());
      expect(events.find((event) => event.type === "turn.end")?.status).toBe(
        "completed"
      );
      expect(executions.toSorted()).toEqual(clientNames.toSorted());
      expect(requests).toHaveLength(2);
      const expected = events
        .filter((event) => event.type === "tool.start")
        .filter((event) => event.attribution?.owner !== "provider")
        .map(({ callId, name }): unknown =>
          expect.objectContaining({
            call_id: callId,
            name,
            type: "function_call",
          })
        );
      expect(expected).toHaveLength(2);
      expect(requests[1]).toHaveProperty(
        "input",
        expect.arrayContaining(expected)
      );
      if (mixed) {
        expect(
          events.filter(
            (event) =>
              event.type === "tool.result" &&
              event.attribution?.owner === "provider"
          )
        ).toHaveLength(items.length);
        return;
      }
      const next = runtime.executeTurn({
        branchId: thread.branchId,
        config: {
          model: bridge,
          name: "primary",
          providerMediatedTools: [declaration],
        },
        signal: { parts: [{ text: "Next", type: "text" }] },
        threadId: thread.threadId,
      });
      const nextEvents = await Array.fromAsync(next.events());
      expect(
        nextEvents.find((event) => event.type === "turn.end")?.status
      ).toBe("completed");
      expect(requests).toHaveLength(3);
      expect(requests[2]).toHaveProperty(
        "input",
        expect.arrayContaining(expected)
      );
    });
  }

  for (const [name, choice, expected] of [
    ["lookup", "lookup", requiredServer("lookup")],
    [
      "inspect",
      { type: "tool", toolName: "inspect" },
      requiredServer("inspect"),
    ],
    [
      "unmatched string",
      "mcp.mcp.lookup",
      { name: "mcp.mcp.lookup", type: "function" },
    ],
    [
      "unmatched object",
      { type: "tool", toolName: "mcp.mcp.lookup" },
      { name: "mcp.mcp.lookup", type: "function" },
    ],
    ["control: client", "mcp.lookup", { name: "mcp.lookup", type: "function" }],
    ["control: native", "search", { type: "web_search" }],
  ] as const) {
    test(`Responses MCP ${mode} selects only ${name} on the wire`, async () => {
      const { model, requests } = offlineResponses([answer]);
      const bridge = createAiSdkProviderBridge({ model });
      const config = { settings: { toolChoice: choice } };
      await using instance = await createTuvren({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
        runner: createReActRunner({ providerCallMode: mode }),
      });
      const { runtime } = instance;
      const { branchId, threadId } = await runtime.createThread({});
      const handle = runtime.executeTurn({
        branchId,
        config: {
          model: {
            id: bridge.id,
            generate: async (prompt) =>
              await bridge.generate({ ...prompt, config }),
            stream: (prompt) => bridge.stream({ ...prompt, config }),
          },
          name: "primary",
          providerMediatedTools: [
            declaration,
            {
              ...declaration,
              name: "inspect",
              endpoint: "https://inspect.example.org/mcp",
            },
          ],
          providerNativeTools: [{ id: "openai.web_search", name: "search" }],
          tools: [
            {
              description: "client",
              execute: () => "local",
              inputSchema: { type: "object" },
              name: "mcp.lookup",
            },
          ],
        },
        signal: { parts: [{ text: "Choose", type: "text" }] },
        threadId,
      });
      const events = await Array.fromAsync(handle.events());
      expect(events.find((event) => event.type === "turn.end")?.status).toBe(
        "completed"
      );
      expect(requests).toHaveLength(1);
      for (const label of ["lookup", "inspect"]) {
        expect(requests[0]).toHaveProperty(
          "tools",
          expect.arrayContaining([
            expect.objectContaining({
              allowed_tools: [label],
              server_label: label,
              type: "mcp",
            }),
          ])
        );
      }
      expect(requests[0]).toHaveProperty("tool_choice", expected);
    });
  }

  for (const [
    layer,
    defaultProviderOptions,
    providerContinuity,
    providerOptions,
  ] of [
    ["default", allowNative, {}, noStore],
    ["continuity", allowMediated, allowNative, noStore],
    ["prompt", allowMediated, allowMediated, allowNative],
  ] as const) {
    test(`Responses MCP ${mode} keeps a removed native name unmatched in the ${layer} allow-list`, async () => {
      const { model, requests } = offlineResponses([answer]);
      const bridge = createAiSdkProviderBridge({
        defaultProviderOptions,
        model,
      });
      const overrides = {
        providerContinuity,
        config: { settings: { providerOptions } },
      };
      await using instance = await createTuvren({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
        runner: createReActRunner({ providerCallMode: mode }),
      });
      const { runtime } = instance;
      const { branchId, threadId } = await runtime.createThread({});
      const turn = async (providerNativeTools: typeof nativeTools) => {
        const handle = runtime.executeTurn({
          branchId,
          config: {
            model: {
              id: bridge.id,
              generate: async (prompt) =>
                await bridge.generate({ ...prompt, ...overrides }),
              stream: (prompt) => bridge.stream({ ...prompt, ...overrides }),
            },
            name: "primary",
            providerMediatedTools: [declaration],
            providerNativeTools,
          },
          signal: { parts: [{ text: "Choose", type: "text" }] },
          threadId,
        });
        const events = await Array.fromAsync(handle.events());
        expect(events.find((event) => event.type === "turn.end")?.status).toBe(
          "completed"
        );
      };
      await turn(nativeTools.slice(0, 1));
      await turn([]);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toHaveProperty("tool_choice.tools", [
        { type: "web_search" },
      ]);
      expect(requests[1]).toHaveProperty("tool_choice.tools", [
        { name: "mcp.lookup", type: "function" },
      ]);
    });
  }

  test(`Responses MCP ${mode} control: a provider allow-list keeps its public names`, async () => {
    const { model, requests } = offlineResponses();
    const bridge = createAiSdkProviderBridge({
      defaultProviderOptions: {
        openai: { allowedTools: { toolNames: [declaration.name] } },
      },
      model,
    });
    const prompt = { messages: [], providerMediatedTools: [declaration] };
    await (mode === "generate"
      ? bridge.generate(prompt)
      : Array.fromAsync(bridge.stream(prompt)));
    expect(requests[0]).toHaveProperty("tool_choice", {
      mode: "auto",
      tools: [{ server_label: declaration.name, type: "mcp" }],
      type: "allowed_tools",
    });
  });

  test(`Responses MCP ${mode} refuses a named choice excluded by the provider allow-list`, async () => {
    const { model, requests } = offlineResponses();
    const bridge = createAiSdkProviderBridge({
      defaultProviderOptions: {
        openai: { allowedTools: { toolNames: ["inspect"] } },
      },
      model,
    });
    const prompt = {
      config: { settings: { toolChoice: declaration.name } },
      messages: [],
      providerMediatedTools: [declaration, { ...declaration, name: "inspect" }],
    };
    const result =
      mode === "generate"
        ? bridge.generate(prompt)
        : Array.fromAsync(bridge.stream(prompt));
    expect(await captureRejection(result)).toMatchObject({
      code: "invalid_ai_sdk_bridge_config",
    });
    expect(requests).toHaveLength(0);
  });

  test(`Responses MCP ${mode} preserves read-only and approval filters for distinct names on one endpoint`, async () => {
    const names = [declaration.name, "inspect"];
    const { model, requests } = offlineResponses(
      items.map((item, index) => ({
        ...item,
        name: names[index],
        server_label: names[index],
      }))
    );
    const bridge = createAiSdkProviderBridge({ model });
    const prompt = {
      messages: [],
      providerMediatedTools: [
        {
          ...declaration,
          providerOptions: {
            allowedTools: { readOnly: true, toolNames: names },
            requireApproval: "always",
          },
        },
        {
          ...declaration,
          name: "inspect",
          providerOptions: {
            allowedTools: { readOnly: true },
            requireApproval: { never: { toolNames: ["inspect"] } },
          },
        },
      ],
    };
    const response =
      mode === "generate"
        ? await bridge.generate(prompt)
        : await Array.fromAsync(bridge.stream(prompt));
    const results = Array.isArray(response)
      ? response.filter((chunk) => chunk.type === "provider_tool_result")
      : response.providerToolResults;
    expect(results?.map(({ name }) => name)).toEqual(names);
    expect(requests[0]).toHaveProperty(
      "tools",
      names.map((name) => ({
        allowed_tools: { read_only: true, tool_names: [name] },
        require_approval:
          name === declaration.name
            ? "always"
            : { never: { tool_names: [name] } },
        server_label: name,
        server_url: declaration.endpoint,
        type: "mcp",
      }))
    );
  });

  test(`Responses MCP ${mode} refuses supplemental lists excluding the declaration before fetch`, async () => {
    const { model, requests } = offlineResponses();
    const bridge = createAiSdkProviderBridge({ model });
    const filters = [["other"], { readOnly: true, toolNames: [] }];
    const errors = await Promise.all(
      filters.map(async (allowedTools) => {
        const prompt = {
          messages: [],
          providerMediatedTools: [
            { ...declaration, providerOptions: { allowedTools } },
          ],
        };
        const result =
          mode === "generate"
            ? bridge.generate(prompt)
            : Array.fromAsync(bridge.stream(prompt));
        return await captureRejection(result);
      })
    );
    for (const error of errors) {
      expect(error).toMatchObject({
        code: "invalid_ai_sdk_bridge_config",
        details: { key: "allowedTools", name: declaration.name },
      });
    }
    expect(requests).toHaveLength(0);
  });

  for (const endpoint of [declaration.endpoint, "connector_dropbox"]) {
    test(`Responses MCP ${mode} restricts ${endpoint} to the admitted tool despite overrides`, async () => {
      const { model, requests } = offlineResponses();
      await using instance = await createTuvren({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
        runner: createReActRunner({ providerCallMode: mode }),
      });
      const { runtime } = instance;
      const { branchId, threadId } = await runtime.createThread({});
      const evaluated: string[] = [];
      const handle = runtime.executeTurn({
        branchId,
        config: {
          capabilityPolicyEngine: {
            evaluateExposure: (surfaces) =>
              surfaces.map(({ name }) => ({
                exposed: true,
                surfaceName: name,
              })),
            evaluateInvocation({ capabilityId, executionClass }) {
              evaluated.push(capabilityId);
              return {
                admitted: capabilityId === declaration.name,
                capabilityId,
                executionClass,
              };
            },
          },
          model: createAiSdkProviderBridge({ model }),
          name: "primary",
          providerMediatedTools: [
            {
              ...declaration,
              endpoint,
              providerOptions: {
                allowedTools: [declaration.name, "delete"],
                connectorId: "connector_other",
                serverLabel: "other",
                serverUrl: "https://other.example.org",
              },
            },
            { ...declaration, endpoint, name: "delete" },
          ],
        },
        signal: { parts: [{ text: "Look up both keys", type: "text" }] },
        threadId,
      });
      const events = await Array.fromAsync(handle.events());
      expect(events.find((event) => event.type === "turn.end")?.status).toBe(
        "completed"
      );
      expect(evaluated).toEqual([declaration.name, "delete"]);
      expect(requests[0]).toHaveProperty("tools", [
        {
          allowed_tools: [declaration.name],
          ...(endpoint === declaration.endpoint
            ? { server_url: endpoint }
            : { connector_id: endpoint }),
          require_approval: "never",
          server_label: declaration.name,
          type: "mcp",
        },
      ]);
    });
  }

  test(`Responses MCP ${mode} reports a failed call in history and public events without failing the turn`, async () => {
    const { model } = offlineResponses([failed]);
    await using instance = await createTuvren({
      backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
      runner: createReActRunner({ providerCallMode: mode }),
    });
    const { runtime } = instance;
    const { branchId, threadId } = await runtime.createThread({});
    const handle = runtime.executeTurn({
      branchId,
      config: {
        model: createAiSdkProviderBridge({ model }),
        name: "primary",
        providerMediatedTools: [declaration],
      },
      signal: { parts: [{ text: "Look up missing", type: "text" }] },
      threadId,
    });
    const events = await Array.fromAsync(handle.events());
    expect(events.find((event) => event.type === "turn.end")?.status).toBe(
      "completed"
    );
    const { messages } = await runtime.readBranchMessages({ branchId });
    const staged = messages.flatMap((message) =>
      "role" in message && message.role === "tool" ? message.parts : []
    );
    const failure = {
      callId: events.find((event) => event.type === "tool.start")?.callId,
      isError: true,
      name: declaration.name,
      output: { error: failed.error },
    };
    expect(
      events.filter((event) => event.type === "tool.result")
    ).toMatchObject([failure]);
    expect(staged).toMatchObject([
      { ...failure, providerMetadata: { providerCallId: failed.id } },
    ]);
  });

  for (const [scenario, output, firstStore, nextStore, tools] of [
    ["success", items, true, true],
    ["failure", [failed], true, true],
    ["success without storage", items, false, false],
    ["storage off then on", items, false, true],
    ["host sanitization", items, true, true],
    ["native alias", nativeItems, true, true, nativeTools],
    ["native alias without storage", nativeItems, false, false, nativeTools],
    ["removing native declarations", nativeItems, true, true, nativeTools],
  ] as const) {
    test(`Responses MCP ${mode} reconstructs the next request after ${scenario}`, async () => {
      await using instance = await createTuvren({
        backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
        runner: createReActRunner({ providerCallMode: mode }),
      });
      const { runtime } = instance;
      const { branchId, threadId } = await runtime.createThread({});
      const turn = async (text: "First" | "Next") => {
        const first = text === "First";
        const store = first ? firstStore : nextStore;
        const { model, requests } = offlineResponses(
          first ? output : [{ ...(tools ? search : items[0]), id: "next_id" }]
        );
        const handle = runtime.executeTurn({
          branchId,
          config: {
            model: createAiSdkProviderBridge({
              defaultProviderOptions: { openai: { store } },
              model,
            }),
            name: "primary",
            providerMediatedTools: [declaration],
            providerNativeTools:
              !first && scenario === "removing native declarations"
                ? tools.slice(0, 1)
                : tools,
            sanitizeToolResult:
              scenario === "host sanitization"
                ? (result) => ({ ...result, output: "replaced" })
                : undefined,
          },
          signal: { parts: [{ text, type: "text" }] },
          threadId,
        });
        const events = await Array.fromAsync(handle.events());
        expect(events.find((event) => event.type === "turn.end")?.status).toBe(
          "completed"
        );
        expect(requests).toHaveLength(1);
        expect(requests[0]).toHaveProperty("store", store);
        if (tools !== undefined && first) {
          expect(
            events.filter((event) => event.type === "tool.result")
          ).toMatchObject(
            tools.map(({ name }) => ({
              name,
              attribution: {
                executionClass: "provider-native",
                owner: "provider",
              },
            }))
          );
        }
        return requests[0];
      };
      await turn("First");
      const { messages } = await runtime.readBranchMessages({ branchId });
      const stored = messages.flatMap((message) =>
        "role" in message && message.role === "tool" ? message.parts : []
      );
      const outputs = stored.map((part) => part.output);
      if (tools) {
        expect(outputs).toEqual([
          { action: search.action },
          { output: [] },
          { tools: [] },
        ]);
      } else if (scenario === "host sanitization") {
        expect(outputs).toEqual(["replaced", "replaced"]);
      } else {
        expect(outputs).toEqual(
          scenario === "failure" ? [resultFor(failed)] : items.map(resultFor)
        );
      }
      const next = await turn("Next");
      if (scenario === "removing native declarations") {
        expect(next).toHaveProperty("tools", [
          expect.objectContaining({ type: "web_search" }),
          expect.objectContaining({ type: "mcp" }),
        ]);
      }
      expect(next).toHaveProperty("input", [
        { content: [{ text: "First", type: "input_text" }], role: "user" },
        ...stored.map((part, index) => ({
          content: [
            {
              text: `Provider tool "${tools?.[index]?.name ?? declaration.name}" (${scenario === "failure" ? "failed" : "succeeded"}): ${JSON.stringify(part.output)}`,
              type: "output_text",
            },
          ],
          role: "assistant",
        })),
        { content: [{ text: "Next", type: "input_text" }], role: "user" },
      ]);
      for (const type of [
        "item_reference",
        "function_call",
        "function_call_output",
      ]) {
        expect(next).not.toHaveProperty(
          "input",
          expect.arrayContaining([expect.objectContaining({ type })])
        );
      }
    });
  }

  test(`Responses MCP ${mode} rejects a mismatched server label`, async () => {
    const { model, requests } = offlineResponses(
      items.map((item) => ({ ...item, server_label: "other" }))
    );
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
