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

/**
 * Shared structural fakes for the `@tuvren/stream-ws` test suite (ADR-0063
 * composition: `binding → session → transport → socket`). These are plain
 * structural doubles, not `bun:test` test files — nothing here is a `test()`
 * or `describe()` block.
 */

import type {
  AttachedClientEndpoint,
  ClientInvocationEnvelope,
} from "@tuvren/core/capabilities";
import type { TuvrenStreamEvent } from "@tuvren/core/events";
import type { ExecutionHandle, ExecutionResult } from "@tuvren/core/execution";
import { createDuplexSessionBinding } from "@tuvren/host-session";
import type {
  DuplexSessionBinding,
  SessionOutboundFrame,
} from "@tuvren/host-session";
import { createRemoteClientSession } from "@tuvren/remote-session";
import type {
  RemoteClientSession,
  RemoteClientSessionOptions,
  RemoteClientSessionSink,
} from "@tuvren/remote-session";

import type { WsSocketSink } from "../src/lib/ws-session-transport.js";

export const SESSION_ID = "session-under-test";

const unusedClientEndpoint: AttachedClientEndpoint = {
  advertisedCapabilities: [],
  // oxlint-disable-next-line typescript/promise-function-async -- Return the direct rejected promise from this intentionally unused test endpoint.
  dispatch(): Promise<never> {
    return Promise.reject(new Error("clientEndpoint.dispatch is unused"));
  },
  endpointId: "unused-endpoint",
};

export interface FakeBinding {
  binding: DuplexSessionBinding;
  claimCount: () => number;
  dispatched: unknown[];
  outboundReturnCallCount: () => number;
}

/** A finite outbound iterable that observes `.return()` calls and closes normally after its frames are exhausted. */
export const createFiniteOutboundIterable = (
  frames: SessionOutboundFrame[]
): {
  iterable: AsyncIterable<SessionOutboundFrame>;
  returnCallCount: () => number;
} => {
  let index = 0;
  let returnCallCount = 0;

  const iterable: AsyncIterable<SessionOutboundFrame> = {
    [Symbol.asyncIterator](): AsyncIterator<SessionOutboundFrame> {
      return {
        // oxlint-disable-next-line eslint/require-await -- Intentionally synchronous resolution preserves deterministic test ordering.
        async next(): Promise<IteratorResult<SessionOutboundFrame>> {
          if (index >= frames.length) {
            return { done: true, value: undefined };
          }

          const value = frames[index];
          index += 1;
          return { done: false, value };
        },
        // oxlint-disable-next-line eslint/require-await -- Intentionally synchronous resolution preserves deterministic test ordering.
        async return(): Promise<IteratorResult<SessionOutboundFrame>> {
          returnCallCount += 1;
          index = frames.length;
          return { done: true, value: undefined };
        },
      };
    },
  };

  return { iterable, returnCallCount: () => returnCallCount };
};

/** An outbound iterable that yields its frames and then hangs forever, modeling a still-open live connection until `.return()` releases it. */
export const createHangingOutboundIterable = (
  frames: SessionOutboundFrame[] = []
): {
  iterable: AsyncIterable<SessionOutboundFrame>;
  returnCallCount: () => number;
} => {
  let index = 0;
  let returnCallCount = 0;

  const iterable: AsyncIterable<SessionOutboundFrame> = {
    [Symbol.asyncIterator](): AsyncIterator<SessionOutboundFrame> {
      return {
        // oxlint-disable-next-line typescript/promise-function-async -- Already-settled and pending iterator results must keep their established promise timing.
        next(): Promise<IteratorResult<SessionOutboundFrame>> {
          if (index < frames.length) {
            const value = frames[index];
            index += 1;
            return Promise.resolve({ done: false, value });
          }

          // oxlint-disable-next-line promise/avoid-new -- A never-settling promise models an open connection with no more frames.
          return new Promise<IteratorResult<SessionOutboundFrame>>(() => {
            // Never resolves: models an open connection with no more frames yet.
          });
        },
        // oxlint-disable-next-line eslint/require-await -- Intentionally synchronous resolution preserves deterministic test ordering.
        async return(): Promise<IteratorResult<SessionOutboundFrame>> {
          returnCallCount += 1;
          return { done: true, value: undefined };
        },
      };
    },
  };

  return { iterable, returnCallCount: () => returnCallCount };
};

export const emptyAsyncIterable = (): AsyncIterable<SessionOutboundFrame> => ({
  [Symbol.asyncIterator](): AsyncIterator<SessionOutboundFrame> {
    return {
      // oxlint-disable-next-line typescript/promise-function-async -- Returning the already-settled promise preserves deterministic iterator timing.
      next(): Promise<IteratorResult<SessionOutboundFrame>> {
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  },
});

/** A structural fake `DuplexSessionBinding`: records `outbound()` claims and `dispatchInbound()` calls; the session (and, transitively, the transport under test) only relies on the structural contract. */
export const createFakeBinding = (
  outbound?: {
    iterable: AsyncIterable<SessionOutboundFrame>;
    returnCallCount: () => number;
  },
  sessionId: string = SESSION_ID
): FakeBinding => {
  let claimCount = 0;
  const dispatched: unknown[] = [];

  const binding: DuplexSessionBinding = {
    clientEndpoint: unusedClientEndpoint,
    currentHandle(): never {
      throw new Error("currentHandle is unused in these tests");
    },
    dispatchInbound(frame: unknown): void {
      dispatched.push(frame);
    },
    outbound(): AsyncIterable<SessionOutboundFrame> {
      claimCount += 1;
      if (claimCount > 1) {
        throw new Error(
          "outbound() may only be called once per DuplexSessionBinding"
        );
      }

      return outbound?.iterable ?? emptyAsyncIterable();
    },
    sessionId,
  };

  return {
    binding,
    claimCount: () => claimCount,
    dispatched,
    outboundReturnCallCount: () => outbound?.returnCallCount() ?? 0,
  };
};

/** Builds a {@link RemoteClientSession} over a fake binding with test-friendly defaults (generous grace/timeout so they never fire incidentally; override per test as needed). */
export const createTestSession = (
  overrides: Partial<RemoteClientSessionOptions> & {
    binding: DuplexSessionBinding;
  }
): RemoteClientSession =>
  createRemoteClientSession({
    disconnectGraceMs: 10_000,
    dispatchTimeoutMs: 10_000,
    replayBufferCapacity: 100,
    ...overrides,
  });

// ---------------------------------------------------------------------------
// A real DuplexSessionBinding over a fake ExecutionHandle, for the one test
// scenario that needs a genuine client_invocation/client_result round trip
// (redelivery on reattach). Trimmed from
// typescript/host/remote-session/test/remote-client-session.test.ts's own
// fake: only a controllable events() source is needed, never
// resolveApproval/steer/cancel, and awaitResult() never settles on its own.
// ---------------------------------------------------------------------------

export class FakeEventSource implements AsyncIterable<TuvrenStreamEvent> {
  private claimed = false;
  private readonly closed = false;
  private readonly items: TuvrenStreamEvent[] = [];
  private readonly waiters: ((
    result: IteratorResult<TuvrenStreamEvent>
  ) => void)[] = [];

  push(event: TuvrenStreamEvent): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter({ done: false, value: event });
      return;
    }
    this.items.push(event);
  }

  [Symbol.asyncIterator](): AsyncIterator<TuvrenStreamEvent> {
    if (this.claimed) {
      throw new Error("FakeEventSource consumed twice");
    }
    this.claimed = true;
    return {
      // oxlint-disable-next-line typescript/promise-function-async -- The fake alternates between already-settled and externally-settled promises.
      next: (): Promise<IteratorResult<TuvrenStreamEvent>> => {
        const value = this.items.shift();
        if (value !== undefined) {
          return Promise.resolve({ done: false, value });
        }
        if (this.closed) {
          return Promise.resolve({ done: true, value: undefined });
        }
        // oxlint-disable-next-line promise/avoid-new -- The next pushed event settles this pending iterator promise.
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

export const createFakeExecutionHandle = (): {
  events: FakeEventSource;
  handle: ExecutionHandle;
} => {
  const events = new FakeEventSource();
  // oxlint-disable-next-line promise/avoid-new -- The fake result deliberately never settles during these transport tests.
  const neverSettles = new Promise<ExecutionResult>(() => {
    // Intentionally never resolves or rejects during these transport tests.
  });
  // oxlint-disable-next-line promise/prefer-await-to-then -- Attach a rejection sink without awaiting or changing the fake handle's timing.
  neverSettles.catch(() => {
    // The promise is deliberately detached; keep a defensive rejection sink.
  });

  const handle: ExecutionHandle = {
    // oxlint-disable-next-line typescript/promise-function-async -- Preserve the exact never-settling promise owned by this fake handle.
    awaitResult: () => neverSettles,
    cancel: () => {
      // Intentionally unused by the transport tests.
    },
    events: () => events,
    resolveApproval: () => {
      throw new Error("resolveApproval not used in this suite");
    },
    status: () => ({ iterationCount: 0, phase: "running" as const }),
    steer: () => {
      // Intentionally unused by the transport tests.
    },
  };

  return { events, handle };
};

/** A real `DuplexSessionBinding` (packet `tuvren.framework.host-session`) over a fake `ExecutionHandle`, for tests that need genuine `clientEndpoint.dispatch()` / `client_result` round trips rather than a structural outbound-frame fake. */
export const createRealBinding = (
  sessionId: string = SESSION_ID
): {
  binding: DuplexSessionBinding;
  events: FakeEventSource;
} => {
  const { events, handle } = createFakeExecutionHandle();
  const binding = createDuplexSessionBinding(handle, { sessionId });
  return { binding, events };
};

/** A bare `RemoteClientSessionSink` fake for tests that attach directly to a session (bypassing the WS transport entirely) to prime its replay buffer or observe raw session frames. */
export interface FakeSessionSink extends RemoteClientSessionSink {
  sent: { cursor: string | undefined; frame: SessionOutboundFrame }[];
}

export const createFakeSessionSink = (): FakeSessionSink => {
  const sent: {
    cursor: string | undefined;
    frame: SessionOutboundFrame;
  }[] = [];
  return {
    send(frame: SessionOutboundFrame, cursor?: string): void {
      sent.push({ cursor, frame });
    },
    sent,
  };
};

export interface FakeSink extends WsSocketSink {
  closes: { code: number; reason: string | undefined }[];
  sent: unknown[];
}

export const createFakeSink = (): FakeSink => {
  const sent: unknown[] = [];
  const closes: { code: number; reason: string | undefined }[] = [];

  return {
    close(code: number, reason?: string): void {
      closes.push({ code, reason });
    },
    closes,
    send(data: string): void {
      sent.push(JSON.parse(data));
    },
    sent,
  };
};

/** A fake sink whose `bufferedAmount()` is scripted call-by-call; the last scripted value repeats once the script is exhausted. */
export const createScriptedBufferedAmountSink = (
  script: number[]
): FakeSink => {
  const sink = createFakeSink();
  let index = 0;

  sink.bufferedAmount = (): number => {
    const value = script[Math.min(index, script.length - 1)];
    index += 1;
    return value;
  };

  return sink;
};

/**
 * Flushes the internal ingest promise chain so async processing (including a
 * resolved `authorize`, the handshake/replay sends, and any pending
 * microtask hops from the underlying session's own event pump) completes
 * before assertions run.
 */
export const drainMicrotasks = async (): Promise<void> => {
  /* oxlint-disable eslint/no-await-in-loop -- Each microtask turn must settle before scheduling the next to flush chained transport work deterministically. */
  for (let i = 0; i < 500; i += 1) {
    await Promise.resolve();
  }
  /* oxlint-enable eslint/no-await-in-loop */
};

export const flushMicrotasks = async (): Promise<void> => {
  await drainMicrotasks();
  // oxlint-disable-next-line promise/avoid-new -- A timer-backed promise advances the test through one macrotask turn.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
};

// oxlint-disable-next-line typescript/promise-function-async -- Return the timer-backed promise directly so callers observe the requested delay's established settlement timing.
export const delay = (ms: number): Promise<void> =>
  // oxlint-disable-next-line promise/avoid-new -- Tests require a timer-backed delay with the requested duration.
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const handshakeMessage = (
  overrides: Partial<{
    authToken: string;
    cursor: string;
    protocolVersion: string;
    sessionId: string;
  }> = {}
): string =>
  JSON.stringify({
    kind: "handshake",
    protocolVersion: "1",
    ...overrides,
  });

export const eventOutboundFrame = (
  event: TuvrenStreamEvent,
  sessionId: string = SESSION_ID
): SessionOutboundFrame => ({
  event,
  kind: "event",
  protocolVersion: "1",
  sessionId,
});

export const clientInvocationOutboundFrame = (
  sessionId: string = SESSION_ID,
  overrides: Partial<ClientInvocationEnvelope> = {}
): SessionOutboundFrame => {
  const invocation: ClientInvocationEnvelope = {
    callId: "call-1",
    capabilityId: "capability.example",
    input: { key: "value" },
    leaseToken: "lease-1",
    ...overrides,
  };

  return {
    invocation,
    kind: "client_invocation",
    protocolVersion: "1",
    sessionId,
  };
};
