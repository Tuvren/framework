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
  ListThreadsCursorPayload,
  RuntimeBackend,
  RuntimeBackendTx,
  StoredBranch,
} from "@tuvren/kernel-protocol";

import { scopeMaintenance } from "./scope-maintenance.js";

const beforeClose = new WeakMap<RuntimeBackend, () => Promise<void>>();

export const flushBackendDecoration = async (
  backend: RuntimeBackend
): Promise<void> => {
  await beforeClose.get(backend)?.();
};

export interface BackendDecoration {
  readonly beforeClose?: () => Promise<void>;
  readonly health?: RuntimeBackend["health"];
  readonly getScopeState?: RuntimeBackend["getScopeState"];
  readonly beginScopeClosure?: RuntimeBackend["beginScopeClosure"];
  readonly retireScope?: RuntimeBackend["retireScope"];
  readonly purgeScope?: RuntimeBackend["purgeScope"];
  readonly reclaim?: RuntimeBackend["reclaim"];
  readonly transact?: RuntimeBackend["transact"];
}

export const readErrorCode = (error: unknown): string | undefined => {
  const code: unknown =
    typeof error === "object" && error !== null
      ? Reflect.get(error, "code")
      : undefined;
  return typeof code === "string" ? code : undefined;
};

const forwardOptionalMethod = (
  inner: RuntimeBackend,
  decorated: RuntimeBackend,
  key: "close" | "destroy",
  before?: () => Promise<void>
): void => {
  const method: unknown = Reflect.get(inner, key);
  if (typeof method === "function") {
    Reflect.set(decorated, key, async (...args: unknown[]): Promise<void> => {
      await before?.();
      await Reflect.apply(method, inner, args);
    });
  }
};

/** Wraps a backend while preserving the capabilities it does not mutate. */
export const decorateBackend = (
  inner: RuntimeBackend,
  decoration: BackendDecoration
): RuntimeBackend => {
  const reclaim = decoration.reclaim ?? inner.reclaim?.bind(inner);

  const decorated: RuntimeBackend = {
    capabilities: () => inner.capabilities(),
    health: decoration.health ?? (async () => await inner.health()),
    transact:
      decoration.transact ??
      (async <T>(work: (tx: RuntimeBackendTx) => Promise<T>) =>
        await inner.transact(work)),
    ...(reclaim === undefined ? {} : { reclaim }),
    ...scopeMaintenance(inner),
    ...(decoration.getScopeState === undefined
      ? {}
      : { getScopeState: decoration.getScopeState }),
    ...(decoration.beginScopeClosure === undefined
      ? {}
      : { beginScopeClosure: decoration.beginScopeClosure }),
    ...(decoration.retireScope === undefined
      ? {}
      : { retireScope: decoration.retireScope }),
    ...(decoration.purgeScope === undefined
      ? {}
      : { purgeScope: decoration.purgeScope }),
  };

  if (decoration.beforeClose !== undefined) {
    beforeClose.set(decorated, decoration.beforeClose);
  }
  forwardOptionalMethod(inner, decorated, "close", decoration.beforeClose);
  forwardOptionalMethod(inner, decorated, "destroy");
  return decorated;
};

export const decorateTransactions = (
  inner: RuntimeBackend,
  decorateTx: (tx: RuntimeBackendTx) => RuntimeBackendTx,
  decoration: Omit<BackendDecoration, "transact"> = {}
): RuntimeBackend =>
  decorateBackend(inner, {
    ...decoration,
    transact: async <T>(work: (tx: RuntimeBackendTx) => Promise<T>) =>
      await inner.transact(async (tx) => await work(decorateTx(tx))),
  });

const isMemberContainer = (value: unknown): value is object =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array);

const bindMember = (member: unknown, receiver: object): unknown => {
  if (typeof member === "function") {
    return (...args: unknown[]): unknown =>
      Reflect.apply(member, receiver, args);
  }
  return isMemberContainer(member) ? bindMembers(member) : member;
};

/**
 * Copies every member reachable through the prototype chain onto a plain
 * object, binding functions to their original receiver, so object spread
 * keeps the members of class-based repositories.
 */
const bindMembers = <Target extends object>(target: Target): Target => {
  const snapshot = { ...target };
  const seen = new Set<PropertyKey>();
  for (
    let owner: object | null = target;
    owner !== null && owner !== Object.prototype;
    owner = Reflect.getPrototypeOf(owner)
  ) {
    for (const key of Reflect.ownKeys(owner)) {
      if (key === "constructor" || seen.has(key)) {
        continue;
      }
      seen.add(key);
      Object.defineProperty(snapshot, key, {
        configurable: true,
        enumerable: true,
        value: bindMember(Reflect.get(target, key, target), target),
        writable: true,
      });
    }
  }
  return snapshot;
};

const spreadableBackends = new WeakSet<object>();

/** A proxy cannot report a different value for a read-only own property. */
const acceptsInPlaceWrites = (backend: object): boolean =>
  Object.isExtensible(backend) &&
  Object.values(Object.getOwnPropertyDescriptors(backend)).every(
    (descriptor) =>
      descriptor.configurable === true || descriptor.writable === true
  );

/**
 * Hands wrappers a view of the backend whose transactions survive object
 * spread. Reads fall through to the original and assignments write through
 * to it, so in-place mutation still reaches the object the substrate closes.
 */
export const withSpreadableTransactions = (
  inner: RuntimeBackend
): RuntimeBackend => {
  if (spreadableBackends.has(inner)) {
    return inner;
  }
  if (!acceptsInPlaceWrites(inner)) {
    const copy = decorateTransactions(inner, bindMembers);
    spreadableBackends.add(copy);
    return copy;
  }
  const transact = async <T>(
    work: (tx: RuntimeBackendTx) => Promise<T>
  ): Promise<T> =>
    await inner.transact(async (tx) => await work(bindMembers(tx)));
  const overridden = new Set<PropertyKey>(["transact"]);
  const view = new Proxy(inner, {
    get: (target, key) => {
      if (overridden.has(key)) {
        return transact;
      }
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === "function"
        ? (...args: unknown[]): unknown => Reflect.apply(member, target, args)
        : member;
    },
    set: (target, key, value) => {
      overridden.delete(key);
      return Reflect.set(target, key, value, target);
    },
  });
  spreadableBackends.add(view);
  return view;
};

/** Marks a wrapper result as already safe to hand to later seams. */
export const markSpreadable = (backend: RuntimeBackend): RuntimeBackend => {
  spreadableBackends.add(backend);
  return backend;
};

const listThreadBranches = async (
  tx: RuntimeBackendTx,
  threadIds: readonly string[],
  index = 0,
  branches: StoredBranch[] = []
): Promise<StoredBranch[]> => {
  const threadId = threadIds[index];
  if (threadId === undefined) {
    return branches;
  }
  branches.push(...(await tx.branches.listByThread(threadId)));
  return await listThreadBranches(tx, threadIds, index + 1, branches);
};

const listThreadIds = async (
  tx: RuntimeBackendTx,
  cursor?: ListThreadsCursorPayload,
  threadIds: string[] = []
): Promise<string[]> => {
  const page = await tx.threads.list?.(
    cursor === undefined ? undefined : { cursor }
  );
  if (page === undefined) {
    return threadIds;
  }
  threadIds.push(...page.threads.map((thread) => thread.threadId));
  return page.nextCursor === undefined
    ? threadIds
    : await listThreadIds(tx, page.nextCursor, threadIds);
};

/** Every branch in the backend's Scope, read through thread enumeration. */
export const listAllBranches = async (
  tx: RuntimeBackendTx
): Promise<StoredBranch[]> =>
  await listThreadBranches(tx, await listThreadIds(tx));
