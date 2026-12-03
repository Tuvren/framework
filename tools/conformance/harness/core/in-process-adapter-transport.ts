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

import { AdapterHostFramePipeline } from "./adapter-host-frame.js";
import type { StdioConformanceAdapter } from "./adapter-host-frame.js";
import type {
  AdapterDefinitionValidator,
  AdapterJsonRpcSessionOptions,
  SerializedFrameTransport,
} from "./json-rpc-session.js";
import { AdapterJsonRpcSession } from "./json-rpc-session.js";
import type {
  AdapterTranscriptMark,
  StepExecutionClient,
} from "./step-execution.js";

/**
 * Serialized-frame in-process adapter transport. The
 * client side writes exact frame text; this endpoint line-splits that text and
 * feeds it to the same portable host frame pipeline used by stdio. It is not
 * a public backend-testkit API and it never invokes adapter methods on behalf
 * of a caller directly.
 */
export class SerializedInProcessAdapterTransport implements SerializedFrameTransport {
  private inputBuffer = "";
  private readonly pipeline: AdapterHostFramePipeline;
  private readonly receiveFrame: (line: string) => void;
  private stderrText = "";

  constructor(
    adapter: StdioConformanceAdapter,
    receiveFrame: (line: string) => void
  ) {
    this.receiveFrame = receiveFrame;
    this.pipeline = new AdapterHostFramePipeline(adapter, {
      writeFrame: (frame) => {
        this.receiveFrame(frame);
        return Promise.resolve();
      },
      writeFrameUnobserved: (frame) => {
        this.receiveFrame(frame);
      },
      writeSerializationError: (message) => {
        this.stderrText += `adapter response serialization failed: ${message}\n`;
      },
    });
  }

  /** Accept serialized output bytes from a client session as UTF-8 frame text. */
  writeFrame(frame: string): Promise<void> {
    this.inputBuffer += frame;

    for (;;) {
      const newline = this.inputBuffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = this.inputBuffer.slice(0, newline);
      this.inputBuffer = this.inputBuffer.slice(newline + 1);
      this.pipeline.pushLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }

    return Promise.resolve();
  }

  /** Flush an unterminated EOF line, if any, then wait for host work to drain. */
  async close(): Promise<void> {
    if (this.inputBuffer.length > 0) {
      const line = this.inputBuffer;
      this.inputBuffer = "";
      this.pipeline.pushLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    await this.pipeline.close();
  }

  /** Serialization diagnostics in the exact text shape written by stdio. */
  stderr(): string {
    return this.stderrText;
  }
}

class InProcessAdapterSession
  extends AdapterJsonRpcSession
  implements StepExecutionClient
{
  private readonly diagnostics: SerializedInProcessAdapterTransport;

  constructor(
    options: AdapterJsonRpcSessionOptions & {
      transport: SerializedInProcessAdapterTransport;
    }
  ) {
    super(options);
    this.diagnostics = options.transport;
  }

  override markTranscript(): AdapterTranscriptMark {
    return {
      ...super.markTranscript(),
      stderrOffset: this.diagnostics.stderr().length,
    };
  }

  stderrSince(mark: AdapterTranscriptMark): string {
    return this.diagnostics.stderr().slice(mark.stderrOffset);
  }

  exitStatus(): Promise<undefined> {
    // An in-process transport has no operating-system process exit to report.
    return Promise.resolve(undefined);
  }

  async shutdown(): Promise<void> {
    try {
      await this.request("shutdown", {}, 5000);
    } catch {
      // Shutdown is best-effort; close still drains already accepted frames.
    }
    await this.diagnostics.close();
  }

  terminationStatus(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  processId(): undefined {
    return undefined;
  }

  wasTerminatedBySupervisor(): boolean {
    return false;
  }
}

export interface SerializedInProcessAdapterSession {
  readonly session: AdapterJsonRpcSession &
    StepExecutionClient & {
      shutdown(): Promise<void>;
      terminationStatus(): Promise<undefined>;
      processId(): undefined;
      wasTerminatedBySupervisor(): boolean;
    };
  readonly transport: SerializedInProcessAdapterTransport;
}

/**
 * Compose the conformance-internal in-process prototype with a portable client
 * session. Schema validation remains injected driver composition; this helper
 * adds no runtime-specific authority or hidden object-call shortcut.
 */
export const createSerializedInProcessAdapterSession = (options: {
  adapter: StdioConformanceAdapter;
  onSessionFailure?: (error: Error) => void;
  timeoutMs?: number;
  validateDefinition: AdapterDefinitionValidator;
}): SerializedInProcessAdapterSession => {
  let session: InProcessAdapterSession | undefined;
  const transport = new SerializedInProcessAdapterTransport(
    options.adapter,
    (line) => {
      if (session === undefined) {
        throw new Error(
          "in-process adapter emitted a frame before session composition"
        );
      }
      session.receiveFrame(line);
    }
  );
  session = new InProcessAdapterSession({
    ...(options.onSessionFailure === undefined
      ? {}
      : { onSessionFailure: options.onSessionFailure }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    transport,
    validateDefinition: options.validateDefinition,
  });
  return { session, transport };
};
