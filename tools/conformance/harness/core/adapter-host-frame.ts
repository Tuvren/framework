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

import { AdapterProtocolError } from "./adapter-protocol.js";
import type {
  AdapterCapabilities,
  AdapterControls,
  AdapterErrorEnvelope,
  OperationOutcome,
} from "./adapter-protocol.js";

export interface InstanceOptions {
  storageRef?: string;
  scope?: string;
  clock?: Record<string, unknown>;
}

export interface OpenInstanceOptions {
  storageRef: string;
  scope?: string;
}

/**
 * Adapter method bundle behind the serialized-frame host. Even in process,
 * callers interact with this object only by sending exact JSON-RPC text
 * through the frame pipeline below.
 */
export interface StdioConformanceAdapter {
  armFault?: (params: Record<string, unknown>) => Promise<OperationOutcome>;
  setClock?: (params: Record<string, unknown>) => Promise<OperationOutcome>;
  setNotificationSink?: (
    sink: (
      method: "faultReached",
      params: { token: string; processEpoch: number; phase: string }
    ) => Promise<void>
  ) => void;
  isLosslessRequest?: (method: string, params: unknown) => boolean;
  startOperation?: (
    operation: string,
    argumentsValue: unknown,
    instance: unknown
  ) => Promise<{ operationHandle: string }>;
  awaitOperation?: (operationHandle: string) => Promise<OperationOutcome>;
  cancelOperation?: (operationHandle: string, reason: string) => Promise<void>;
  createInstance?: (
    input: unknown,
    options: InstanceOptions
  ) => Promise<unknown>;
  openInstance?: (options: OpenInstanceOptions) => Promise<unknown>;
  destroyInstance?: (instance: unknown) => Promise<void>;
  dispatch: (
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown
  ) => OperationOutcome | Promise<OperationOutcome>;
  events?: (
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown
  ) => Promise<unknown[]> | AsyncIterable<unknown>;
  initialize: (
    packetId: string,
    planVersion: string
  ) => AdapterCapabilities | Promise<AdapterCapabilities>;
  inspectState?: (query: unknown, instance?: unknown) => Promise<unknown>;
  shutdown?: () => Promise<void>;
}

interface JsonRpcRequest {
  id: number | string;
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

class AdapterControlError extends Error {
  readonly envelope: AdapterErrorEnvelope;

  constructor(envelope: AdapterErrorEnvelope) {
    super(envelope.message);
    this.name = "AdapterControlError";
    this.envelope = envelope;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const collectEvents = async (
  events: AsyncIterable<unknown> | Iterable<unknown>
): Promise<unknown[]> => {
  const collected: unknown[] = [];

  for await (const event of events) {
    collected.push(event);
  }

  return collected;
};

const readControls = (value: unknown): AdapterControls => {
  if (!isRecord(value)) {
    return {};
  }

  const controls: {
    cancel?: {
      reason: string;
    };
    cancelAfterEvent?: string;
    deadlineMs?: number;
  } = {};

  if (isRecord(value.cancel) && typeof value.cancel.reason === "string") {
    controls.cancel = { reason: value.cancel.reason };
  }

  if (typeof value.cancelAfterEvent === "string") {
    controls.cancelAfterEvent = value.cancelAfterEvent;
  }

  if (typeof value.deadlineMs === "number") {
    controls.deadlineMs = value.deadlineMs;
  }

  return controls;
};

const adapterHostErrorResponse = (
  id: number | string | null,
  error: AdapterErrorEnvelope
) => ({
  error,
  id,
  jsonrpc: "2.0",
});

const PROTOCOL_ERROR_BRAND = Symbol.for(
  "tuvren.conformance.adapter-protocol-error"
);
const PROTOCOL_ERROR_CODES: ReadonlySet<unknown> = new Set([
  "operation_cancelled_before_entry",
  "adapter_instance_busy",
  "adapter_method_not_implemented",
  "backend_transaction_state",
]);

const readOwnDataValue = (target: object, key: PropertyKey): unknown =>
  Object.getOwnPropertyDescriptor(target, key)?.value;

const readProtocolErrorCode = (error: Error): string | undefined => {
  if (error instanceof AdapterProtocolError) {
    return error.code;
  }
  if (readOwnDataValue(error, PROTOCOL_ERROR_BRAND) !== true) {
    return undefined;
  }
  const code = readOwnDataValue(error, "code");
  return typeof code === "string" && PROTOCOL_ERROR_CODES.has(code)
    ? code
    : undefined;
};

const readErrorMessage = (error: unknown): string => {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "adapter host failed with an unreadable error";
  }
};

const createAdapterHostErrorEnvelope = (
  error: unknown
): AdapterErrorEnvelope => {
  if (error instanceof AdapterControlError) {
    return error.envelope;
  }
  return {
    code:
      (error instanceof Error ? readProtocolErrorCode(error) : undefined) ??
      "adapter_host_error",
    message: readErrorMessage(error),
  };
};

const isJsonRpcRequest = (value: unknown): value is JsonRpcRequest =>
  isRecord(value) &&
  value.jsonrpc === "2.0" &&
  (typeof value.id === "number" || typeof value.id === "string") &&
  typeof value.method === "string";

const readString = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }

  return value;
};

const createAdapterInstance = async (
  adapter: StdioConformanceAdapter,
  params: Record<string, unknown>
): Promise<unknown> => {
  if (adapter.createInstance === undefined) {
    return null;
  }
  if (params.clock !== undefined && !isRecord(params.clock)) {
    throw new Error("clock must be an object");
  }
  return await adapter.createInstance(params.input, {
    ...(params.storageRef === undefined
      ? {}
      : { storageRef: readString(params.storageRef, "storageRef") }),
    ...(params.scope === undefined
      ? {}
      : { scope: readString(params.scope, "scope") }),
    ...(isRecord(params.clock) ? { clock: params.clock } : {}),
  });
};

const openAdapterInstance = async (
  adapter: StdioConformanceAdapter,
  params: Record<string, unknown>
): Promise<unknown> => {
  if (adapter.openInstance === undefined) {
    throw new AdapterProtocolError(
      "adapter_method_not_implemented",
      "adapter does not support openInstance"
    );
  }
  return await adapter.openInstance({
    storageRef: readString(params.storageRef, "storageRef"),
    ...(params.scope === undefined
      ? {}
      : { scope: readString(params.scope, "scope") }),
  });
};

const dispatchOperationMethod = async (
  adapter: StdioConformanceAdapter,
  method: string,
  params: Record<string, unknown>
): Promise<unknown> => {
  switch (method) {
    case "startOperation": {
      if (adapter.startOperation === undefined) {
        throw new AdapterProtocolError(
          "adapter_method_not_implemented",
          "adapter does not support startOperation"
        );
      }
      return await adapter.startOperation(
        readString(params.operation, "operation"),
        params.arguments,
        params.instance
      );
    }
    case "awaitOperation": {
      if (adapter.awaitOperation === undefined) {
        throw new AdapterProtocolError(
          "adapter_method_not_implemented",
          "adapter does not support awaitOperation"
        );
      }
      return await adapter.awaitOperation(
        readString(params.operationHandle, "operationHandle")
      );
    }
    case "cancelOperation": {
      if (adapter.cancelOperation === undefined) {
        throw new AdapterProtocolError(
          "adapter_method_not_implemented",
          "adapter does not support cancelOperation"
        );
      }
      await adapter.cancelOperation(
        readString(params.operationHandle, "operationHandle"),
        readString(params.reason, "reason")
      );
      return null;
    }
    default:
      throw new Error(`unknown operation method ${method}`);
  }
};

const dispatchControl = async (
  method: "armFault" | "setClock",
  adapter: StdioConformanceAdapter,
  params: Record<string, unknown>
): Promise<unknown> => {
  const control = adapter[method];
  if (control === undefined) {
    throw new AdapterProtocolError(
      "adapter_method_not_implemented",
      `adapter does not support ${method}`
    );
  }
  const outcome = await control.call(adapter, params);
  if (outcome.kind === "error") {
    throw new AdapterControlError(outcome.error);
  }
  const value = isRecord(outcome.value) ? outcome.value.result : undefined;
  if (!isRecord(value)) {
    throw new Error(`${method} returned an invalid result`);
  }
  if (method === "armFault" && typeof value.token !== "string") {
    throw new Error("armFault returned an invalid token");
  }
  if (method === "setClock" && Object.keys(value).length !== 0) {
    throw new Error("setClock returned an invalid result");
  }
  return value;
};

const dispatchMethod = async (
  adapter: StdioConformanceAdapter,
  method: string,
  params: unknown
): Promise<unknown> => {
  const paramObject = isRecord(params) ? params : {};

  switch (method) {
    case "initialize": {
      return await adapter.initialize(
        readString(paramObject.packetId, "packetId"),
        readString(paramObject.planVersion, "planVersion")
      );
    }
    case "createInstance": {
      return await createAdapterInstance(adapter, paramObject);
    }
    case "openInstance": {
      return await openAdapterInstance(adapter, paramObject);
    }
    case "dispatch": {
      return await adapter.dispatch(
        readString(paramObject.operation, "operation"),
        paramObject.input,
        readControls(paramObject.controls),
        paramObject.instance
      );
    }
    case "armFault":
    case "setClock": {
      return await dispatchControl(method, adapter, paramObject);
    }
    case "startOperation":
    case "awaitOperation":
    case "cancelOperation": {
      return await dispatchOperationMethod(adapter, method, paramObject);
    }
    case "events": {
      return await collectEvents(
        adapter.events === undefined
          ? []
          : await adapter.events(
              readString(paramObject.operation, "operation"),
              paramObject.input,
              readControls(paramObject.controls),
              paramObject.instance
            )
      );
    }
    case "inspectState": {
      return adapter.inspectState === undefined
        ? null
        : await adapter.inspectState(paramObject.query, paramObject.instance);
    }
    case "destroyInstance": {
      if (adapter.destroyInstance !== undefined) {
        await adapter.destroyInstance(paramObject.instance);
      }
      return null;
    }
    case "shutdown": {
      if (adapter.shutdown !== undefined) {
        await adapter.shutdown();
      }
      return null;
    }
    default: {
      throw new AdapterProtocolError(
        "adapter_method_not_implemented",
        `unsupported adapter method ${method}`
      );
    }
  }
};

/** Handle one exact serialized JSON-RPC request line without host I/O. */
export const handleAdapterHostFrameLine = async (
  adapter: StdioConformanceAdapter,
  line: string
): Promise<unknown> => {
  let requestId: number | string | null = null;

  try {
    const request = JSON.parse(line) as unknown;

    if (!isJsonRpcRequest(request)) {
      return adapterHostErrorResponse(null, {
        code: "invalid_json_rpc_request",
        message: "request must be a JSON-RPC 2.0 object",
      });
    }

    // Once the frame is a valid JSON-RPC request, every host-side error must
    // echo the request id so the shared runner can correlate failures.
    requestId = request.id;
    const result = await dispatchMethod(
      adapter,
      request.method,
      request.params
    );
    return {
      id: request.id,
      jsonrpc: "2.0",
      result,
    };
  } catch (error: unknown) {
    return adapterHostErrorResponse(
      requestId,
      createAdapterHostErrorEnvelope(error)
    );
  }
};

export interface SerializedAdapterHostResponse {
  readonly frame: string;
  readonly serializationErrorMessage?: string;
}

/**
 * Serialize one host response with the exact lossless rejection and fallback
 * error-envelope behavior shared by stdio and serialized in-process transports.
 */
export const serializeAdapterHostResponseFrame = (
  response: unknown,
  lossless: boolean
): SerializedAdapterHostResponse => {
  try {
    const frame = JSON.stringify(response, (_key, value: unknown) => {
      if (
        typeof value === "bigint" ||
        typeof value === "function" ||
        typeof value === "symbol" ||
        (typeof value === "number" &&
          (!Number.isFinite(value) || (lossless && Object.is(value, -0))))
      ) {
        throw new TypeError("response contains a non-JSON value");
      }
      return value;
    });
    return { frame };
  } catch (error: unknown) {
    return {
      frame: JSON.stringify(
        adapterHostErrorResponse(
          isRecord(response) &&
            (typeof response.id === "number" || typeof response.id === "string")
            ? response.id
            : null,
          {
            code: "adapter_response_serialization_failed",
            message: "adapter response is not JSON-encodable",
          }
        )
      ),
      serializationErrorMessage:
        error instanceof Error ? error.message : String(error),
    };
  }
};

/** Parse, dispatch, and serialize one exact adapter request line. */
export const handleSerializedAdapterHostFrameLine = async (
  adapter: StdioConformanceAdapter,
  line: string
): Promise<SerializedAdapterHostResponse> => {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    request = undefined;
  }
  const lossless =
    isRecord(request) &&
    typeof request.method === "string" &&
    adapter.isLosslessRequest?.(request.method, request.params) === true;
  const response = await handleAdapterHostFrameLine(adapter, line);
  return serializeAdapterHostResponseFrame(response, lossless);
};

export const serializeAdapterHostNotification = (
  method: "faultReached",
  params: { token: string; processEpoch: number; phase: string }
): string => JSON.stringify({ jsonrpc: "2.0", method, params });

/** Serialized output port owned by a host runtime. */
export interface AdapterHostFrameSink {
  writeFrame(frame: string): Promise<void>;
  /** Fire-and-forget write used by the legacy lifecycle-deadline path. */
  writeFrameUnobserved(frame: string): void;
  writeSerializationError(message: string): void;
}

const BLOCKING_METHODS = [
  "dispatch",
  "createInstance",
  "openInstance",
  "events",
  "inspectState",
  "setClock",
  "armFault",
  "destroyInstance",
  "shutdown",
];

/**
 * Portable serialized-frame host pipeline. It owns request/response frame
 * handling, blocking-method ordering, lifecycle deadlines, notification frame
 * serialization, blank-line behavior, and lossless serialization fallback;
 * the sink owns only byte output and diagnostic output.
 */
export class AdapterHostFramePipeline {
  private readonly adapter: StdioConformanceAdapter;
  private blockingDispatch = Promise.resolve();
  private readonly inFlight = new Map<symbol, Promise<void>>();
  private readonly sink: AdapterHostFrameSink;
  private writeFailure: Error | undefined;

  constructor(adapter: StdioConformanceAdapter, sink: AdapterHostFrameSink) {
    this.adapter = adapter;
    this.sink = sink;
    adapter.setNotificationSink?.(async (method, params) => {
      await this.sink.writeFrame(
        serializeAdapterHostNotification(method, params)
      );
    });
  }

  /** Accept one line-split input frame. Blank transport noise stays silent. */
  pushLine(line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    this.launchResponse(line);
  }

  /** Wait for accepted work after input EOF and surface a retained write failure. */
  async close(): Promise<void> {
    await Promise.all(this.inFlight.values());
    if (this.writeFailure !== undefined) {
      throw this.writeFailure;
    }
  }

  private async respond(line: string): Promise<void> {
    const serialized = await handleSerializedAdapterHostFrameLine(
      this.adapter,
      line
    );
    if (serialized.serializationErrorMessage !== undefined) {
      this.sink.writeSerializationError(serialized.serializationErrorMessage);
    }
    await this.sink.writeFrame(serialized.frame);
  }

  private launchResponse(line: string): void {
    let predecessor = Promise.resolve();
    let bounded = false;
    const completed = Promise.withResolvers<undefined>();
    try {
      const request: unknown = JSON.parse(line);
      bounded =
        isRecord(request) &&
        (request.method === "destroyInstance" || request.method === "shutdown");
      if (
        isRecord(request) &&
        BLOCKING_METHODS.includes(String(request.method))
      ) {
        predecessor = this.blockingDispatch;
        this.blockingDispatch = Promise.all([
          predecessor,
          completed.promise,
        ]).then(() => undefined);
      }
    } catch {
      // Invalid frames are answered by handleAdapterHostFrameLine.
    }
    const taskId = Symbol("adapter response");
    const task = (async () => {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (bounded) {
            await Promise.race([
              predecessor,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new AdapterProtocolError(
                        "adapter_instance_busy",
                        "pending blocking dispatch exceeded lifecycle deadline"
                      )
                    ),
                  1000
                );
              }),
            ]);
          } else {
            await predecessor;
          }
        } catch (error: unknown) {
          let request: unknown;
          try {
            request = JSON.parse(line);
          } catch {
            request = undefined;
          }
          this.sink.writeFrameUnobserved(
            JSON.stringify(
              adapterHostErrorResponse(
                isJsonRpcRequest(request) ? request.id : null,
                createAdapterHostErrorEnvelope(error)
              )
            )
          );
          return;
        } finally {
          clearTimeout(timer);
        }
        await this.respond(line);
      } catch (error: unknown) {
        this.writeFailure =
          error instanceof Error ? error : new Error(String(error));
      } finally {
        completed.resolve(undefined);
        this.inFlight.delete(taskId);
      }
    })();
    this.inFlight.set(taskId, task);
  }
}
