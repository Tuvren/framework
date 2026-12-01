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

/** Portable operation-handle step execution semantics. */

import type { OperationOutcome } from "./adapter-protocol.js";
import type { ConformancePlanStep } from "./plan.js";
import { compareSemanticVersions } from "./semver.js";
import type { CaptureStore } from "./step-arguments.js";
import { ArgumentResolutionError } from "./step-arguments.js";

export const isOperationHandleStep = (step: { action?: string }): boolean =>
  step.action === "start" ||
  step.action === "await" ||
  step.action === "cancel";

const readStringArgument = (input: unknown, key: string): string => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ArgumentResolutionError(`${key} requires an arguments object`);
  }
  const value: unknown = Reflect.get(input, key);
  if (typeof value !== "string" || value.length === 0) {
    throw new ArgumentResolutionError(`${key} must be a non-empty string`);
  }
  return value;
};

/** Minimal operation-handle client surface required by handle-step execution; the stdio driver client satisfies it structurally. */
export interface AdapterOperationHandleClient {
  startOperation(
    operation: string,
    argumentsValue: unknown,
    instance: unknown,
    timeoutMs?: number
  ): Promise<{ operationHandle: string }>;
  awaitOperation(
    operationHandle: string,
    timeoutMs?: number
  ): Promise<OperationOutcome>;
  cancelOperation(
    operationHandle: string,
    reason: string,
    timeoutMs?: number
  ): Promise<void>;
}

export const runOperationHandleStep = async (
  client: AdapterOperationHandleClient,
  step: ConformancePlanStep,
  input: unknown,
  instance: unknown,
  started: Map<string, string>,
  timeoutMs?: number
): Promise<
  | OperationOutcome
  | { kind: "started"; operationHandle: string }
  | { kind: "cancelled" }
> => {
  if (step.arguments === undefined) {
    throw new ArgumentResolutionError(
      "operation handle steps require explicit arguments"
    );
  }
  if (step.action === "start") {
    const receipt = await client.startOperation(
      step.operation,
      input,
      instance,
      timeoutMs
    );
    if (started.has(receipt.operationHandle)) {
      throw new Error("adapter reused an operation handle");
    }
    started.set(receipt.operationHandle, step.operation);
    return { kind: "started", operationHandle: receipt.operationHandle };
  }
  const operationHandle = readStringArgument(input, "operationHandle");
  if (started.get(operationHandle) !== step.operation) {
    throw new ArgumentResolutionError(
      "operation handle does not belong to this check and operation"
    );
  }
  if (step.action === "await") {
    return await client.awaitOperation(operationHandle, timeoutMs);
  }
  if (step.action === "cancel") {
    await client.cancelOperation(
      operationHandle,
      readStringArgument(input, "reason"),
      timeoutMs
    );
    return { kind: "cancelled" };
  }
  throw new Error("unsupported operation handle step");
};

export const recordHandleCapture = (
  name: string | undefined,
  handle: string,
  store: CaptureStore,
  handles: Record<string, string>
): void => {
  if (name === undefined) {
    return;
  }
  if (store.declared.has(name)) {
    throw new ArgumentResolutionError(`capture ${name} is already defined`);
  }
  store.declared.add(name);
  handles[name] = handle;
};

export const requiresHandleProtocolUpgrade = (
  steps: readonly { action?: string }[] | undefined,
  version: string
): boolean =>
  compareSemanticVersions(version, "0.2.0") < 0 &&
  (steps ?? []).some(isOperationHandleStep);
