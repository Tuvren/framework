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

/** Structural async-context port backends may receive from their host. */
export interface BackendTransactionAsyncContext {
  readonly getStore: () => unknown;
  readonly run: <R>(store: object, callback: () => R) => R;
}

/**
 * Transaction reentrancy guard shared by kernel backends. Without an async
 * context the portable floor is the synchronous prefix of `work`; supplying a
 * causal async context extends the same marker across asynchronous continuations.
 */
export interface BackendTransactionGuard {
  readonly isReentrant: () => boolean;
  readonly isWithinTransactionContext: () => boolean;
  readonly runWork: <T>(work: () => Promise<T>) => Promise<T>;
}

const GUARD_MARKERS_KEY = Symbol.for(
  "tuvren.backend-transaction-guard.markers"
);

const isMarkerSet = (value: unknown): value is ReadonlySet<object> =>
  value instanceof Set;

const readActiveMarkers = (
  asyncContext: BackendTransactionAsyncContext
): ReadonlySet<object> | undefined => {
  const store = asyncContext.getStore();
  if (typeof store !== "object" || store === null) {
    return undefined;
  }
  const markers: unknown = Reflect.get(store, GUARD_MARKERS_KEY);
  return isMarkerSet(markers) ? markers : undefined;
};

export const createBackendTransactionGuard = (
  asyncContext?: BackendTransactionAsyncContext
): BackendTransactionGuard => {
  const marker = {};
  let depth = 0;
  const invoke = async <T>(work: () => Promise<T>): Promise<T> => {
    depth += 1;
    let result: Promise<T>;
    try {
      result = work();
    } catch (error: unknown) {
      depth -= 1;
      throw error;
    }
    depth -= 1;
    return await result;
  };
  const isMarked = (context: BackendTransactionAsyncContext): boolean =>
    readActiveMarkers(context)?.has(marker) === true;
  return {
    isReentrant: () =>
      depth > 0 || (asyncContext !== undefined && isMarked(asyncContext)),
    isWithinTransactionContext: () =>
      asyncContext === undefined || isMarked(asyncContext),
    runWork: async (work) => {
      if (asyncContext === undefined) {
        return await invoke(work);
      }
      const store = {};
      Object.defineProperty(store, GUARD_MARKERS_KEY, {
        value: new Set([...(readActiveMarkers(asyncContext) ?? []), marker]),
      });
      return await asyncContext.run(store, async () => await invoke(work));
    },
  };
};
