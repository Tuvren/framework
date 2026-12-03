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

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Interface } from "node:readline";
import { Writable } from "node:stream";
import type { WritableStreamDefaultWriter } from "node:stream/web";

import type { SerializedFrameTransport } from "./core/json-rpc-session.js";

export interface AdapterExit {
  code: number | null;
  signal: string | null;
}

export interface StdioAdapterTransportOptions {
  command: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  processGroup?: boolean;
}

const MAX_RETAINED_STDERR_CHARS = 65_536;

/**
 * Node driver edge for child-process stdio. It owns spawning, stream and
 * readline lifetime, stderr capture, exit/close observation, signaling, and
 * process-group behavior; portable JSON-RPC semantics stay outside this module.
 */
export class StdioAdapterTransport implements SerializedFrameTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly closed: Promise<void>;
  private exit: AdapterExit | undefined;
  private exited = false;
  private readonly exitObserved: Promise<void>;
  private readonly exitListeners: ((exit: AdapterExit) => void)[] = [];
  private readonly frameListeners: ((line: string) => void)[] = [];
  private readonly errorListeners: ((error: Error) => void)[] = [];
  private readonly lines: Interface;
  private readonly processGroup: boolean;
  private stderr = "";
  private stderrTotal = 0;
  private supervisorTerminated = false;
  private readonly writer: WritableStreamDefaultWriter<unknown>;

  constructor(options: StdioAdapterTransportOptions) {
    const [command, ...args] = options.command;

    if (command === undefined) {
      throw new Error("adapter command must not be empty");
    }

    this.processGroup = options.processGroup === true;
    this.child = spawn(command, args, {
      cwd: options.cwd,
      detached: this.processGroup,
      ...(options.env === undefined ? {} : { env: options.env }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.lines = createInterface({ input: this.child.stdout });
    this.writer = Writable.toWeb(this.child.stdin).getWriter();

    this.lines.on("line", (line) => {
      for (const listener of this.frameListeners) {
        listener(line);
      }
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      this.stderrTotal += text.length;
      this.stderr = (this.stderr + text).slice(-MAX_RETAINED_STDERR_CHARS);
    });
    const closed = Promise.withResolvers<void>();
    this.closed = closed.promise;
    const exitObserved = Promise.withResolvers<void>();
    this.exitObserved = exitObserved.promise;
    this.child.on("close", () => {
      closed.resolve();
    });
    this.child.on("error", (error) => {
      for (const listener of this.errorListeners) {
        listener(error);
      }
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exit = { code, signal };
      exitObserved.resolve();
      for (const listener of this.exitListeners) {
        listener(this.exit);
      }
    });
  }

  onFrame(listener: (line: string) => void): void {
    this.frameListeners.push(listener);
  }

  onError(listener: (error: Error) => void): void {
    this.errorListeners.push(listener);
  }

  onExit(listener: (exit: AdapterExit) => void): void {
    this.exitListeners.push(listener);
  }

  /** Write exact serialized frame bytes to child stdin. */
  async writeFrame(frame: string): Promise<void> {
    await this.writer.write(frame);
  }

  /** Close input ownership in the same order as the legacy fused client. */
  closeInput(): void {
    this.lines.close();
    this.writer.releaseLock();
    this.child.stdin.end();
  }

  stdinWritable(): boolean {
    return this.child.stdin.writable;
  }

  childExitCode(): number | null {
    return this.child.exitCode;
  }

  hasExited(): boolean {
    return this.exited;
  }

  currentExit(): AdapterExit | undefined {
    return this.exit;
  }

  stderrOffset(): number {
    return this.stderrTotal;
  }

  stderrSince(offset: number): string {
    const written = this.stderrTotal - offset;
    return written <= 0 ? "" : this.stderr.slice(-written);
  }

  stderrTail(limit: number): string {
    return this.stderr.slice(-limit);
  }

  stderrRetained(): string {
    return this.stderr;
  }

  /**
   * The adapter's exit status once it has exited, after its stdio streams
   * close or a short grace period so trailing stderr is captured.
   */
  async exitStatus(graceMs = 1000): Promise<AdapterExit | undefined> {
    if (this.exit === undefined) {
      return undefined;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    clearTimeout(timer);
    return this.exit;
  }

  async terminationStatus(graceMs = 2000): Promise<AdapterExit | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.exitObserved,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    clearTimeout(timer);
    return this.exit;
  }

  processId(): number | undefined {
    return this.child.pid;
  }

  signalProcessGroup(signal: NodeJS.Signals): void {
    if (!this.processGroup || this.child.pid === undefined) {
      return;
    }
    try {
      process.kill(-this.child.pid, signal);
    } catch (error: unknown) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ESRCH"
      )) {
        throw error;
      }
    }
  }

  wasTerminatedBySupervisor(): boolean {
    return this.supervisorTerminated;
  }

  signal(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (this.processGroup && pid !== undefined) {
      try {
        process.kill(-pid, signal);
        this.supervisorTerminated = true;
      } catch (error: unknown) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        )) {
          throw error;
        }
      }
      return;
    }
    this.supervisorTerminated = this.child.kill(signal);
  }
}
