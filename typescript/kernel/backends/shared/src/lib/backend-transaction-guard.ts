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

/** Host port that isolates callers and propagates the store across suspension. */
export interface BackendTransactionAsyncContext {
  readonly getStore: () => unknown;
  readonly run: <R>(store: object, callback: () => R) => R;
}

/**
 * Transaction reentrancy guard shared by kernel backends. In explicit limited
 * mode the portable floor is the synchronous prefix of `work`; supplying a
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

// A descendant can retain markers from several loaded copies of this module.
// Publish expiry on the marker itself so every copy can prune it independently.
const EXPIRED = Symbol.for("tuvren.backend-transaction-guard.expired");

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

// A synchronous constructor can verify store installation and restoration.
// The host must also propagate the store across asynchronous continuations.
const validateContext = (context: BackendTransactionAsyncContext): void => {
  if (
    typeof context?.getStore === "function" &&
    typeof context.run === "function"
  ) {
    const previous = context.getStore();
    const probe = {};
    const token = {};
    const result = context.run(probe, () =>
      context.getStore() === probe ? token : null
    );
    if (result === token && Object.is(context.getStore(), previous)) {
      return;
    }
  }
  throw new TypeError(
    'Supply a working asyncContext or explicitly select "limited" on portable hosts'
  );
};

export const createBackendTransactionGuard = (
  asyncContext: BackendTransactionAsyncContext | "limited"
): BackendTransactionGuard => {
  if (asyncContext !== "limited") {
    validateContext(asyncContext);
  }
  // A detached descendant can retain its store after settlement. Each run
  // needs its own identity so that store cannot authorize a later handle.
  const active = new Set<object>();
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
  const isMarked = (context: BackendTransactionAsyncContext): boolean => {
    const markers = readActiveMarkers(context);
    for (const marker of active) {
      if (markers?.has(marker) === true) {
        return true;
      }
    }
    return false;
  };
  return {
    isReentrant: () =>
      depth > 0 || (asyncContext !== "limited" && isMarked(asyncContext)),
    isWithinTransactionContext: () =>
      asyncContext === "limited" || isMarked(asyncContext),
    runWork: async (work) => {
      if (asyncContext === "limited") {
        return await invoke(work);
      }
      const marker = { [EXPIRED]: false };
      const markers = new Set<object>();
      for (const ancestor of readActiveMarkers(asyncContext) ?? []) {
        if (Reflect.get(ancestor, EXPIRED) !== true) {
          markers.add(ancestor);
        }
      }
      markers.add(marker);
      const store = {};
      Object.defineProperty(store, GUARD_MARKERS_KEY, {
        value: markers,
      });
      active.add(marker);
      try {
        return await asyncContext.run(store, async () => await invoke(work));
      } finally {
        marker[EXPIRED] = true;
        active.delete(marker);
      }
    },
  };
};
