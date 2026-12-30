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

import { nextScopeState } from "@tuvren/backend-shared";
import type {
  BackendTransactionGuard,
  ScopeOperation,
} from "@tuvren/backend-shared";
import type { Scope } from "@tuvren/core";
import type { ScopeState } from "@tuvren/kernel-protocol";

import { persistenceError } from "./memory-backend-record-utils.js";
import { createEmptyState } from "./memory-backend-state.js";
import type { BackendState } from "./memory-backend-types.js";

/**
 * Shared in-memory substrate that keys every kernel store by Scope (ADR-0048
 * scope-keyed map realization; ADR-0049 scope-resolved identity). Each Scope owns
 * an independent `BackendState`, so two memory backends bound to different Scopes
 * but sharing one store never observe each other's objects, trees, nodes,
 * schemas, staging, or enumerations. Two backends bound to the *same* Scope and
 * store share that Scope's committed state (so a host can reconstruct a scoped
 * runtime per request and retain the tenant's durable state).
 *
 * Per-Scope transaction serialization lives here, so concurrent transactions
 * from multiple backend instances bound to the same store and Scope are
 * serialized exactly as a single backend instance would serialize its own.
 */
export class MemoryScopeStore {
  private readonly lifecycle = new Map<Scope, ScopeState>();
  private readonly states = new Map<Scope, BackendState>();
  private readonly owners = new Map<Scope, BackendTransactionGuard>();
  private readonly scopeQueues = new Map<Scope, Promise<void>>();

  /**
   * Returns the committed `BackendState` for a Scope, creating an empty one on
   * first use. Callers must hold the per-Scope lock (`runExclusive`) before
   * reading or committing so reads observe a stable committed snapshot.
   */
  getState(scope: Scope): BackendState {
    let state = this.states.get(scope);

    if (state === undefined) {
      state = createEmptyState();
      this.states.set(scope, state);
    }

    return state;
  }

  /** Replaces the committed `BackendState` for a Scope. */
  setState(scope: Scope, state: BackendState): void {
    this.states.set(scope, state);
  }

  getScopeState(scope: Scope): ScopeState {
    return this.lifecycle.get(scope) ?? "open";
  }

  /** Hold the Scope queue through this synchronous publication. */
  applyScopeOperation(scope: Scope, operation: ScopeOperation): ScopeState {
    const current = this.getScopeState(scope);
    const next = nextScopeState(current, operation);
    if (operation === "purge") {
      this.dropScope(scope);
    } else if (next !== current) {
      this.lifecycle.set(scope, next);
    }
    return next;
  }

  /** Remove content without removing the retirement marker or queue. */
  dropScope(scope: Scope): void {
    this.lifecycle.set(scope, "retired");
    this.states.delete(scope);
  }

  /**
   * Runs `work` with exclusive access to a Scope, serializing all transactions
   * for that Scope across every backend instance sharing this store. Distinct
   * Scopes never contend with one another.
   */
  async runExclusive<T>(
    scope: Scope,
    work: () => Promise<T>,
    owner?: BackendTransactionGuard
  ): Promise<T> {
    // Consult the current holder even if independent callers have joined
    // the queue or an alias supplies a different async context.
    if (this.owners.get(scope)?.isReentrant() === true) {
      throw persistenceError(
        "memory backend cannot queue nested work on the same Scope",
        "memory_backend_nested_transaction"
      );
    }
    const priorTransaction = this.scopeQueues.get(scope) ?? Promise.resolve();
    const { promise: gate, resolve: releaseQueue } =
      Promise.withResolvers<undefined>();
    const chainedTransaction = (async (): Promise<void> => {
      await priorTransaction;
      await gate;
    })();

    this.scopeQueues.set(scope, chainedTransaction);

    await priorTransaction;

    if (owner !== undefined) {
      this.owners.set(scope, owner);
    }
    try {
      return await work();
    } finally {
      this.owners.delete(scope);
      // oxlint-disable-next-line unicorn/no-useless-undefined -- Promise.withResolvers<undefined> requires an explicit completion value in declaration builds.
      releaseQueue(undefined);

      // Only retire the queue slot if it still holds the entry this call
      // installed. A later caller may have already chained onto it (or,
      // for a purge's `work`, `dropScope` may run first) — in that case the
      // slot belongs to that later caller now, and it must keep serializing
      // behind this call's gate until this call is genuinely done (KRT-BK003).
      if (this.scopeQueues.get(scope) === chainedTransaction) {
        this.scopeQueues.delete(scope);
      }
    }
  }
}

/**
 * Creates a shared scope-keyed memory substrate. Pass the returned store to
 * multiple `createMemoryBackend({ asyncContext, scope, store })` calls so each Scope is
 * isolated by construction while persisting across per-request backends.
 */
export const createMemoryScopeStore = (): MemoryScopeStore =>
  new MemoryScopeStore();
