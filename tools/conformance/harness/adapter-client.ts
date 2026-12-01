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
  AdapterCapabilities,
  AdapterControls,
  OperationOutcome,
} from "../adapter-protocol/index.js";
import { validateAdapterDefinition } from "../adapter-protocol/protocol-contract.js";
import type {
  AdapterFrame as CoreAdapterFrame,
  JsonRpcTranscriptMark,
} from "./core/json-rpc-session.js";
import { AdapterJsonRpcSession } from "./core/json-rpc-session.js";
import { StdioAdapterTransport } from "./stdio-transport.js";
import type { AdapterExit as StdioAdapterExit } from "./stdio-transport.js";

// biome-ignore lint/performance/noBarrelFile: stable harness client compatibility exports while semantics live in the portable core
export {
  AdapterRequestTimeoutError,
  previewFrames,
} from "./core/json-rpc-session.js";

export type AdapterFrame = CoreAdapterFrame;
export type AdapterExit = StdioAdapterExit;

export interface AdapterManifest {
  adapterId: string;
  authorityPackets: string[];
  boundary: string;
  capabilities: string[];
  command: string[];
  executable?: string;
  implementationId: string;
  language: string;
  profiles?: string[];
  storage?: "none" | "postgres-database" | "sqlite-directory";
  protocol: {
    name: "tuvren.conformance-adapter";
    transport: "json-rpc-2.0-stdio";
    version: string;
  };
  suiteId: string;
  suiteVersion: string;
}

export const adapterCommand = (
  manifest: Pick<AdapterManifest, "command" | "executable">
): string[] =>
  manifest.executable === undefined
    ? manifest.command
    : [manifest.executable, ...manifest.command.slice(1)];

export interface JsonRpcClientOptions {
  command: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  processGroup?: boolean;
}

/** Position in the frame and stderr streams where a check began. */
export interface AdapterTranscriptMark {
  frameSequence: number;
  startedAt: number;
  stderrOffset: number;
}

/**
 * Driver-facing adapter client facade. Protocol parsing, correlation,
 * transcript ordering, timeout state, lossless validation, and method-result
 * validation live in the portable session; process and stdio ownership live in
 * the Node transport. This class preserves the established harness-facing API
 * while only composing those two edges.
 */
export class JsonRpcAdapterClient {
  private clientClosed = false;
  private readonly processGroup: boolean;
  private readonly session: AdapterJsonRpcSession;
  private readonly timeoutMs: number;
  private readonly transport: StdioAdapterTransport;

  constructor(options: JsonRpcClientOptions) {
    this.processGroup = options.processGroup === true;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.transport = new StdioAdapterTransport(options);
    this.session = new AdapterJsonRpcSession({
      onSessionFailure: () => {
        this.transport.signal("SIGTERM");
      },
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
      transport: this.transport,
      validateDefinition: validateAdapterDefinition,
    });
    this.transport.onFrame((line) => {
      this.session.receiveFrame(line);
    });
    this.transport.onError((error) => {
      this.session.failSession(error);
    });
    this.transport.onExit(({ code, signal }) => {
      this.session.noteTransportEnded();
      const stderr = this.transport.stderrRetained();
      const message = `adapter process exited before completing all requests: code=${String(
        code
      )} signal=${String(signal)}${stderr.length > 0 ? ` stderr=${stderr}` : ""}`;
      this.session.rejectPending(() => new Error(message));
    });
  }

  setLosslessObservations(enabled: boolean): void {
    this.session.setLosslessObservations(enabled);
  }

  async initialize(
    packetId: string,
    planVersion: string
  ): Promise<AdapterCapabilities> {
    return await this.session.initialize(packetId, planVersion);
  }

  async createInstance(
    input: unknown,
    options: {
      storageRef?: string;
      scope?: string;
      clock?: Record<string, unknown>;
    } = {}
  ): Promise<unknown> {
    return await this.session.createInstance(input, options);
  }

  async openInstance(storageRef: string, scope?: string): Promise<unknown> {
    return await this.session.openInstance(storageRef, scope);
  }

  async dispatch(
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<OperationOutcome> {
    return await this.session.dispatch(
      operation,
      input,
      controls,
      instance,
      timeoutMs
    );
  }

  async startOperation(
    operation: string,
    argumentsValue: unknown,
    instance: unknown,
    timeoutMs?: number
  ): Promise<{ operationHandle: string }> {
    return await this.session.startOperation(
      operation,
      argumentsValue,
      instance,
      timeoutMs
    );
  }

  async armFault(
    instance: unknown,
    point: string,
    selector: unknown,
    occurrence: number,
    mode: "throw" | "block"
  ): Promise<{ token: string }> {
    return await this.session.armFault(
      instance,
      point,
      selector,
      occurrence,
      mode
    );
  }

  async waitForFaultReached(
    token: string,
    timeoutMs: number,
    afterSequence: number
  ): Promise<{ token: string; processEpoch: number; phase: string }> {
    return await this.session.waitForFaultReached(
      token,
      timeoutMs,
      afterSequence
    );
  }

  async awaitOperation(
    operationHandle: string,
    timeoutMs?: number
  ): Promise<OperationOutcome> {
    return await this.session.awaitOperation(operationHandle, timeoutMs);
  }

  async cancelOperation(
    operationHandle: string,
    reason: string,
    timeoutMs?: number
  ): Promise<void> {
    await this.session.cancelOperation(operationHandle, reason, timeoutMs);
  }

  async events(
    operation: string,
    input: unknown,
    controls: AdapterControls,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<unknown[]> {
    return await this.session.events(
      operation,
      input,
      controls,
      instance,
      timeoutMs
    );
  }

  async inspectState(
    query: unknown,
    instance?: unknown,
    timeoutMs?: number
  ): Promise<unknown> {
    return await this.session.inspectState(query, instance, timeoutMs);
  }

  async destroyInstance(instance: unknown): Promise<void> {
    await this.session.destroyInstance(instance);
  }

  async shutdown(): Promise<void> {
    if (this.clientClosed) {
      return;
    }
    this.clientClosed = true;
    try {
      if (
        !this.transport.hasExited() &&
        this.transport.childExitCode() === null &&
        this.transport.stdinWritable()
      ) {
        await this.session.request(
          "shutdown",
          {},
          this.processGroup ? 5000 : this.timeoutMs
        );
      }
    } catch {
      // Adapter shutdown is best-effort; request failures are already isolated
      // at check scope, and this path must only reclaim the process.
    }
    this.transport.closeInput();
    if (
      this.transport.processId() !== undefined &&
      (await this.terminationStatus(this.processGroup ? 5000 : 2000)) ===
        undefined
    ) {
      this.transport.signal("SIGTERM");
      if ((await this.terminationStatus()) === undefined) {
        this.transport.signal("SIGKILL");
        if ((await this.terminationStatus()) === undefined) {
          throw new Error("adapter process did not exit after SIGKILL");
        }
      }
    }
  }

  async terminate(signal: NodeJS.Signals): Promise<AdapterExit> {
    if (!this.transport.hasExited()) {
      this.transport.signal(signal);
    }
    const exit = await this.terminationStatus();
    if (exit === undefined) {
      throw new Error(`adapter failed to exit after ${signal}`);
    }
    return exit;
  }

  /** Starts a check's transcript and releases frames of earlier checks. */
  markTranscript(): AdapterTranscriptMark {
    const mark: JsonRpcTranscriptMark = this.session.markTranscript();
    return {
      ...mark,
      stderrOffset: this.transport.stderrOffset(),
    };
  }

  latestArrivalSequence(): number {
    return this.session.latestArrivalSequence();
  }

  nextFrameSequence(): number {
    return this.session.nextFrameSequence();
  }

  framesSince(mark: AdapterTranscriptMark): AdapterFrame[] {
    return this.session.framesSince(mark);
  }

  /** Stderr written since the mark, bounded to the retained buffer. */
  stderrSince(mark: AdapterTranscriptMark): string {
    return this.transport.stderrSince(mark.stderrOffset);
  }

  stderrTail(limit: number): string {
    return this.transport.stderrTail(limit);
  }

  /**
   * The adapter's exit status once it has exited, after its stdio streams
   * close or a short grace period so trailing stderr is captured.
   */
  async exitStatus(graceMs = 1000): Promise<AdapterExit | undefined> {
    return await this.transport.exitStatus(graceMs);
  }

  async terminationStatus(graceMs = 2000): Promise<AdapterExit | undefined> {
    return await this.transport.terminationStatus(graceMs);
  }

  processId(): number | undefined {
    return this.transport.processId();
  }

  signalProcessGroup(signal: NodeJS.Signals): void {
    this.transport.signalProcessGroup(signal);
  }

  wasTerminatedBySupervisor(): boolean {
    return this.transport.wasTerminatedBySupervisor();
  }
}
