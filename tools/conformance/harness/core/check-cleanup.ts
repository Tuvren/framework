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

/** Portable cleanup composition semantics: cleanup error types and cleanup-failure result derivation. */

import { diagnosticAssertionIds } from "./assertion-id.js";
import type { ConformanceCheckResult } from "./evidence.js";

export class CleanupError extends Error {
  readonly result: unknown;
  readonly primaryError: unknown;
  readonly cleanupError: unknown;
  readonly hasResult: boolean;

  constructor(hasResult: boolean, value: unknown, cleanupError: unknown) {
    const describe = (error: unknown): string =>
      error instanceof Error ? error.message : String(error);
    super(
      `cleanup failed: ${describe(cleanupError)}${hasResult ? "" : `; check failed: ${describe(value)}`}`
    );
    this.name = "CleanupError";
    this.hasResult = hasResult;
    this.result = hasResult ? value : undefined;
    this.primaryError = hasResult ? undefined : value;
    this.cleanupError = cleanupError;
  }
}

export const withCleanup = async <T>(
  operation: () => Promise<T>,
  cleanup: () => Promise<void>
): Promise<T> => {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await operation() };
  } catch (error: unknown) {
    outcome = { ok: false, error };
  }
  try {
    await cleanup();
  } catch (cleanupError: unknown) {
    if (outcome.ok) {
      throw new CleanupError(true, outcome.value, cleanupError);
    }
    throw new CleanupError(false, outcome.error, cleanupError);
  }
  if (outcome.ok) {
    return outcome.value;
  }
  throw outcome.error;
};

export const readErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const primaryError = (error: unknown): unknown =>
  error instanceof CleanupError && !error.hasResult
    ? primaryError(error.primaryError)
    : error;

export const withCheckCleanup = async (
  operation: () => Promise<ConformanceCheckResult>,
  cleanup: () => Promise<void>,
  onCleanupFailure: (
    result: ConformanceCheckResult,
    error: CleanupError
  ) => ConformanceCheckResult
): Promise<ConformanceCheckResult> => {
  let result: ConformanceCheckResult | undefined;
  try {
    return await withCleanup(async () => {
      result = await operation();
      return result;
    }, cleanup);
  } catch (error: unknown) {
    if (error instanceof CleanupError && result !== undefined) {
      return onCleanupFailure(result, error);
    }
    throw error;
  }
};

export const appendCleanupFailure = (
  result: ConformanceCheckResult,
  error: CleanupError,
  replay?: string
): ConformanceCheckResult => {
  const failure =
    result.failure ??
    (replay === undefined
      ? undefined
      : { classification: "environment" as const, replay });
  return {
    ...result,
    status: "fail",
    assertionResults: [
      ...result.assertionResults,
      {
        assertionId: diagnosticAssertionIds(result.checkId).cleanup,
        message: readErrorMessage(error.cleanupError),
        status: "fail",
      },
    ],
    details: {
      ...result.details,
      cleanupError: readErrorMessage(error.cleanupError),
    },
    ...(failure === undefined ? {} : { failure }),
  };
};

/** Environment failure raised when an adapter executable cannot be started. */
export class ProcessStartError extends Error {
  constructor(executable: string, cause: unknown) {
    super(
      `adapter executable cannot be started: ${executable}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
    this.name = "ProcessStartError";
  }
}

/** Environment failure raised when check storage cannot be provisioned or swept. */
export class StorageResourceError extends Error {
  constructor(action: string, cause: unknown) {
    super(`failed to ${action} check storage`, { cause });
    this.name = "StorageResourceError";
  }
}
