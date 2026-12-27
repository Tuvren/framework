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

import type { TurnDeadline } from "./runtime-core-bounds.js";

/** Only the turn timer interrupts the wait. Cancellation and lease loss still
 * let cooperative work return to the normal progress/authority checks. */
export const awaitBeforeDeadline = async <T>(
  work: Promise<T>,
  deadline?: TurnDeadline
): Promise<T | undefined> => {
  if (deadline === undefined) {
    return await work;
  }
  const expiry = Promise.withResolvers<undefined>();
  const stop = () => {
    expiry.resolve(undefined);
  };
  const { signal } = deadline;
  if (signal.aborted) {
    stop();
  } else {
    signal.addEventListener("abort", stop, { once: true });
  }
  try {
    const result = await Promise.race([expiry.promise, work]);
    return deadline.sample() ? undefined : result;
  } catch (error: unknown) {
    if (!deadline.sample()) {
      throw error;
    }
    return undefined;
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

/**
 * True when the value is an enforceable timeout: defined, finite, and
 * strictly positive. Anything else means "no timeout".
 */
const hasTimeout = (timeoutMilliseconds: number | undefined): boolean =>
  timeoutMilliseconds !== undefined &&
  Number.isFinite(timeoutMilliseconds) &&
  timeoutMilliseconds > 0;

/**
 * Runs an action with an optional wall-clock timeout, used for tool
 * `execute` calls and `aroundTool` handler invocations in the tool-execution
 * gateway as well as extension hook invocations in extension-runtime.ts.
 *
 * When `timeoutMilliseconds` is undefined, non-finite, or not positive, the
 * action has only the turn deadline. Otherwise it also races a timer: on expiry,
 * `options.onTimeout` fires first with the created error (callers use it to
 * abort the signal handed to the action) and the returned promise then
 * rejects with that error. The race does not cancel the underlying action by
 * itself — cooperative cancellation happens only through the caller's
 * `onTimeout` abort. The timer is always cleared, win or lose.
 *
 * @param action - Work to run; may be synchronous or promise-returning.
 * @param timeoutMilliseconds - Timeout budget; see above for the values that
 *   disable it.
 * @param createTimeoutError - Factory for the rejection error, invoked only
 *   on expiry so messages can embed call-specific context.
 * @param options - Optional `onTimeout` hook invoked with the created error
 *   before rejection.
 * @returns The action's result, or `undefined` if the turn deadline elapsed.
 * @throws {Error} The `createTimeoutError()` error on expiry, or whatever the action
 *   itself rejects with.
 */
export const runWithTimeout = async <T>(
  action: () => Promise<T> | T,
  timeoutMilliseconds: number | undefined,
  createTimeoutError: () => Error,
  options?: {
    deadline?: TurnDeadline;
    onTimeout?: (error: Error) => void;
  }
): Promise<T | undefined> => {
  if (!hasTimeout(timeoutMilliseconds)) {
    return await awaitBeforeDeadline(
      Promise.resolve(action()),
      options?.deadline
    );
  }

  const { promise: timeoutPromise, reject: rejectTimeout } =
    Promise.withResolvers<never>();
  const timeoutId = setTimeout(() => {
    const timeoutError = createTimeoutError();
    options?.onTimeout?.(timeoutError);
    rejectTimeout(timeoutError);
  }, timeoutMilliseconds);

  try {
    return await awaitBeforeDeadline(
      Promise.race([Promise.resolve(action()), timeoutPromise]),
      options?.deadline
    );
  } finally {
    clearTimeout(timeoutId);
  }
};
