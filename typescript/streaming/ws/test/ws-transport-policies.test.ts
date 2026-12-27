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

import { describe, expect, jest, spyOn, test } from "bun:test";

import type { SessionOutboundFrame } from "@tuvren/host-session";
import { encodeResumeCursor, streamAdapterFixtures } from "@tuvren/stream-core";

import { createWsSessionTransport } from "../src/lib/ws-session-transport.js";
import {
  clientInvocationOutboundFrame,
  createFakeBinding,
  createFakeSessionSink,
  createFakeSink,
  createFiniteOutboundIterable,
  createHangingOutboundIterable,
  createRealBinding,
  createScriptedBufferedAmountSink,
  createTestSession,
  delay,
  drainMicrotasks,
  eventOutboundFrame,
  flushMicrotasks,
  handshakeMessage,
  SESSION_ID,
} from "./session-test-helpers.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasKind = (value: unknown, kind: string): boolean =>
  isRecord(value) && value.kind === kind;

const requireRecord = (
  value: unknown,
  message: string
): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error(message);
  }
  return value;
};

describe("createWsSessionTransport: option validation", () => {
  test("heartbeat.intervalMs must be a positive finite number", () => {
    const fake = createFakeBinding();
    const session = createTestSession({ binding: fake.binding });
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: 0, timeoutMs: 10 },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: -5, timeoutMs: 10 },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: Number.POSITIVE_INFINITY, timeoutMs: 10 },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
  });

  test("heartbeat.timeoutMs must be a positive finite number", () => {
    const fake = createFakeBinding();
    const session = createTestSession({ binding: fake.binding });
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: 10, timeoutMs: 0 },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: 10, timeoutMs: Number.NaN },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
  });

  test("heartbeat.timeoutMs may be less than, equal to, or greater than intervalMs", () => {
    const fakeLess = createFakeBinding();
    const sessionLess = createTestSession({ binding: fakeLess.binding });
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: 20, timeoutMs: 5 },
        session: sessionLess,
        sink: createFakeSink(),
      })
    ).not.toThrow();

    const fakeEqual = createFakeBinding();
    const sessionEqual = createTestSession({ binding: fakeEqual.binding });
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: 20, timeoutMs: 20 },
        session: sessionEqual,
        sink: createFakeSink(),
      })
    ).not.toThrow();

    const fakeGreater = createFakeBinding();
    const sessionGreater = createTestSession({ binding: fakeGreater.binding });
    expect(() =>
      createWsSessionTransport({
        heartbeat: { intervalMs: 20, timeoutMs: 60 },
        session: sessionGreater,
        sink: createFakeSink(),
      })
    ).not.toThrow();
  });

  test("backpressure.maxBufferedBytes must be a positive finite number", () => {
    const fake = createFakeBinding();
    const session = createTestSession({ binding: fake.binding });
    expect(() =>
      createWsSessionTransport({
        backpressure: { maxBufferedBytes: 0 },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
    expect(() =>
      createWsSessionTransport({
        backpressure: { maxBufferedBytes: -1 },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
    expect(() =>
      createWsSessionTransport({
        backpressure: { maxBufferedBytes: Number.POSITIVE_INFINITY },
        session,
        sink: createFakeSink(),
      })
    ).toThrow(RangeError);
  });
});

describe("createWsSessionTransport: heartbeat / half-open detection", () => {
  const INTERVAL_MS = 15;
  const TIMEOUT_MS = 40;

  test("a silent peer is closed with 4004 and the timeout warning after no inbound activity", async () => {
    const fake = createFakeBinding(createHangingOutboundIterable());
    const session = createTestSession({ binding: fake.binding });
    const sink = createFakeSink();
    const warnings: string[] = [];
    const transport = createWsSessionTransport({
      heartbeat: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS },
      onWarning: (warning) => {
        warnings.push(warning.code);
      },
      session,
      sink,
    });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    // At least one ping must fire before the first timeout can.
    await delay(INTERVAL_MS + TIMEOUT_MS + 150);

    expect(sink.sent.some((message) => hasKind(message, "ping"))).toBe(true);
    expect(sink.closes).toEqual([
      {
        code: 4004,
        reason: "no inbound activity within the configured heartbeat timeout",
      },
    ]);
    expect(warnings).toContain("ws_transport_heartbeat_timeout");
  });

  test("a peer that answers every ping with pong keeps the connection open across several intervals", async () => {
    const fake = createFakeBinding(createHangingOutboundIterable());
    const session = createTestSession({ binding: fake.binding });
    const transportRef: { current?: { ingest: (data: string) => void } } = {};
    const sink = createFakeSink();
    const baseSend = sink.send.bind(sink);
    sink.send = (data: string): void => {
      baseSend(data);
      const parsed: unknown = JSON.parse(data);
      if (hasKind(parsed, "ping")) {
        queueMicrotask(() => {
          transportRef.current?.ingest(JSON.stringify({ kind: "pong" }));
        });
      }
    };

    const transport = createWsSessionTransport({
      heartbeat: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS },
      session,
      sink,
    });
    transportRef.current = transport;

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    await delay(INTERVAL_MS * 8);

    const pingCount = sink.sent.filter((message) =>
      hasKind(message, "ping")
    ).length;
    expect(pingCount).toBeGreaterThanOrEqual(3);
    expect(sink.closes).toEqual([]);
    transport.close();
  });

  test("inbound frame traffic (not only pong) counts as heartbeat liveness", async () => {
    const fake = createFakeBinding(createHangingOutboundIterable());
    const session = createTestSession({ binding: fake.binding });
    const sink = createFakeSink();
    const transport = createWsSessionTransport({
      heartbeat: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS },
      session,
      sink,
    });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    // Let the first ping go out, then answer with plain frame traffic
    // instead of a pong before its timeout would fire.
    await delay(INTERVAL_MS + 5);
    transport.ingest(
      JSON.stringify({ frame: { kind: "cancel" }, kind: "frame" })
    );

    // Without the liveness reset, the first ping's timeout would have fired
    // well before this point (INTERVAL_MS + TIMEOUT_MS from start).
    await delay(TIMEOUT_MS);

    expect(sink.closes).toEqual([]);
    transport.close();
  });

  test("timers are cleaned up after close: no further sink activity after a wait longer than the interval", async () => {
    const fake = createFakeBinding(createHangingOutboundIterable());
    const session = createTestSession({ binding: fake.binding });
    const sink = createFakeSink();
    const transport = createWsSessionTransport({
      heartbeat: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS },
      session,
      sink,
    });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    transport.close();
    const sentAtClose = sink.sent.length;
    const closesAtClose = sink.closes.length;

    await delay(INTERVAL_MS * 6);

    expect(sink.sent).toHaveLength(sentAtClose);
    expect(sink.closes).toHaveLength(closesAtClose);
  });

  test("heartbeat is disabled (no timers run) when the option is omitted", async () => {
    const fake = createFakeBinding(createHangingOutboundIterable());
    const session = createTestSession({ binding: fake.binding });
    const sink = createFakeSink();
    const transport = createWsSessionTransport({ session, sink });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    await delay(200);

    expect(sink.sent.some((message) => hasKind(message, "ping"))).toBe(false);
    expect(sink.closes).toEqual([]);
    transport.close();
  });
});

describe("createWsSessionTransport: bounded backpressure", () => {
  test("a live pump send that would overflow the budget closes with 4005 instead of sending it", async () => {
    const invocationFrame = clientInvocationOutboundFrame();
    const fake = createFakeBinding(
      createFiniteOutboundIterable([invocationFrame])
    );
    const session = createTestSession({ binding: fake.binding });
    // handshake_ack read is not scripted against the budget (no pump send
    // yet); the pump's first send reads a bufferedAmount over budget.
    const sink = createScriptedBufferedAmountSink([500]);
    const warnings: string[] = [];
    const transport = createWsSessionTransport({
      backpressure: { maxBufferedBytes: 100 },
      onWarning: (warning) => {
        warnings.push(warning.code);
      },
      session,
      sink,
    });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    // Only the handshake_ack was sent; the overflowing frame must not be.
    expect(sink.sent).toEqual([
      {
        kind: "handshake_ack",
        protocolVersion: "1",
        resumeStatus: "none",
        sessionId: SESSION_ID,
      },
    ]);
    expect(sink.closes).toEqual([
      {
        code: 4005,
        reason:
          "outbound socket buffer exceeded the configured backpressure budget",
      },
    ]);
    expect(warnings).toContain("ws_transport_backpressure_exceeded");
  });

  test("a replayed frame sent during handshake that would overflow the budget closes with 4005", async () => {
    // Prime the session's replay buffer via a first attach/detach cycle,
    // then reconnect with a cursor so the handshake's replay flush has
    // frames to send.
    const sourceEvents = streamAdapterFixtures.completedTurn;
    const outboundFrames = sourceEvents.map((event) =>
      eventOutboundFrame(event)
    );
    const fake = createFakeBinding(
      createHangingOutboundIterable(outboundFrames)
    );
    const session = createTestSession({ binding: fake.binding });

    const primerSink = createFakeSessionSink();
    session.attach(primerSink);
    await flushMicrotasks();
    const resumeCursor = primerSink.sent[0]?.cursor;
    if (resumeCursor === undefined) {
      throw new Error(
        "expected the primed event frame to carry a resume cursor"
      );
    }
    session.detach();

    const sink = createScriptedBufferedAmountSink([500]);
    const warnings: string[] = [];
    const transport = createWsSessionTransport({
      backpressure: { maxBufferedBytes: 100 },
      onWarning: (warning) => {
        warnings.push(warning.code);
      },
      session,
      sink,
    });

    transport.start();
    transport.ingest(handshakeMessage({ cursor: resumeCursor }));
    await flushMicrotasks();

    // Only the handshake_ack was sent before the replay flush's own
    // backpressure check tripped.
    expect(sink.sent).toEqual([
      {
        kind: "handshake_ack",
        protocolVersion: "1",
        resumeStatus: "resumed",
        sessionId: SESSION_ID,
      },
    ]);
    expect(sink.closes).toEqual([
      {
        code: 4005,
        reason:
          "outbound socket buffer exceeded the configured backpressure budget",
      },
    ]);
    expect(warnings).toContain("ws_transport_backpressure_exceeded");
  });

  test("no bufferedAmount capability on the sink disables enforcement even with the option set", async () => {
    const invocationFrame = clientInvocationOutboundFrame();
    const fake = createFakeBinding(
      createFiniteOutboundIterable([invocationFrame])
    );
    const session = createTestSession({ binding: fake.binding });
    // This sink deliberately has no bufferedAmount capability.
    const sink = createFakeSink();
    const transport = createWsSessionTransport({
      backpressure: { maxBufferedBytes: 1 },
      session,
      sink,
    });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    expect(sink.closes).toEqual([]);
    const frameMessage = requireRecord(
      sink.sent[1],
      "expected the live outbound frame envelope"
    );
    expect(frameMessage.frame).toEqual(invocationFrame);
  });

  test("backpressure option absent disables enforcement even when the sink reports a large bufferedAmount", async () => {
    const invocationFrame = clientInvocationOutboundFrame();
    const fake = createFakeBinding(
      createFiniteOutboundIterable([invocationFrame])
    );
    const session = createTestSession({ binding: fake.binding });
    const sink = createScriptedBufferedAmountSink([1_000_000]);
    const transport = createWsSessionTransport({ session, sink });

    transport.start();
    transport.ingest(handshakeMessage());
    await flushMicrotasks();

    expect(sink.closes).toEqual([]);
    const frameMessage = requireRecord(
      sink.sent[1],
      "expected the live outbound frame envelope"
    );
    expect(frameMessage.frame).toEqual(invocationFrame);
  });
});

test("transport.close propagates a session detach failure (control)", async () => {
  const { binding } = createFakeBinding(createHangingOutboundIterable());
  const session = createTestSession({
    binding,
    clock: {
      clearTimeout: () => {},
      scheduleTimeout: () => {
        throw new Error("disconnect grace scheduling failed");
      },
    },
  });
  const transport = createWsSessionTransport({
    session,
    sink: createFakeSink(),
  });
  transport.start();
  transport.ingest(handshakeMessage());
  await drainMicrotasks();
  try {
    expect(() => {
      transport.close();
    }).toThrow("disconnect grace scheduling failed");
  } finally {
    session.close();
  }
});

describe("createWsSessionTransport: same-session recovery after a throwing send", () => {
  const source = streamAdapterFixtures.completedTurn.slice(0, 7);
  const [start] = source;
  if (start?.type !== "turn.start") {
    throw new Error("expected a turn start");
  }
  const wireEvents = source.map((event, sequence) => ({
    cursor: encodeResumeCursor({ sequence, turnId: start.turnId, v: 1 }),
    frame: eventOutboundFrame(event),
    kind: "frame",
  }));
  const invocation = {
    callId: "reconnect-call",
    capabilityId: "capability.reconnect",
    idempotencyKey: "original-key",
    input: {},
    leaseToken: "original-lease",
  };
  const request = {
    frame: clientInvocationOutboundFrame(SESSION_ID, invocation),
    kind: "frame",
  };
  const ack = {
    kind: "handshake_ack",
    protocolVersion: "1",
    resumeStatus: "resumed",
    sessionId: SESSION_ID,
  };
  const burst = [ack, ...wireEvents.slice(1, 3), request];
  const afterPing = [...burst, { kind: "ping" }];
  const failures = {
    "acknowledgement (control)": [ack],
    "first replay frame": burst.slice(0, 2),
    "invocation redelivery": burst,
    "first live frame": [...afterPing, wireEvents[3]],
    pong: [...afterPing, { kind: "pong" }],
  };

  const cases = Object.entries(failures).flatMap(
    ([failure, expectedAttempts]) => [
      { expectedAttempts, failure, throwOnClose: false },
      { expectedAttempts, failure, throwOnClose: true },
    ]
  );
  for (const { expectedAttempts, failure, throwOnClose } of cases) {
    const closeFailure = throwOnClose ? " and a throwing close" : "";
    test(`reattaches after a failed ${failure} send${closeFailure}`, async () => {
      const { binding, events } = createRealBinding();
      const sessionTimers = new Map<unknown, number>();
      const disconnectGraceMs = 30_000;
      const session = createTestSession({
        binding,
        clock: {
          clearTimeout: (handle) => {
            sessionTimers.delete(handle);
          },
          scheduleTimeout: (callback, ms) => {
            sessionTimers.set(callback, ms);
            return callback;
          },
        },
        disconnectGraceMs,
      });
      let pushed = 0;
      const pushThrough = async (sequence: number): Promise<void> => {
        for (const event of source.slice(pushed, sequence + 1)) {
          events.push(event);
          pushed += 1;
        }
        await drainMicrotasks();
      };
      const primer = createFakeSessionSink();
      session.attach(primer);
      await pushThrough(0);
      const dispatch = binding.clientEndpoint.dispatch(invocation);
      await drainMicrotasks();
      expect(primer.sent).toEqual([
        { cursor: wireEvents[0]?.cursor, frame: eventOutboundFrame(start) },
        { cursor: undefined, frame: request.frame },
      ]);
      session.detach();
      await pushThrough(2);

      let lastGoodCursor = primer.sent[0]?.cursor;
      const detach = spyOn(session, "detach");
      const attempts: unknown[] = [];
      const socket = createFakeSink();
      socket.send = (data) => {
        const message: unknown = JSON.parse(data);
        attempts.push(message);
        if (attempts.length === expectedAttempts.length) {
          throw new Error("socket send failed");
        }
        if (isRecord(message) && typeof message.cursor === "string") {
          lastGoodCursor = message.cursor;
        }
      };
      if (throwOnClose) {
        const close = socket.close.bind(socket);
        socket.close = (code, reason) => {
          close(code, reason);
          throw new Error("socket close failed");
        };
      }
      const heartbeat = { intervalMs: 100, timeoutMs: 200 };
      const warnings: string[] = [];
      const failed = createWsSessionTransport({
        heartbeat,
        onWarning: (warning) => {
          warnings.push(warning.code);
        },
        session,
        sink: socket,
      });
      const sink = createFakeSink();
      const replacement = createWsSessionTransport({
        heartbeat,
        session,
        sink,
      });
      jest.useFakeTimers();
      try {
        failed.start();
        failed.ingest(
          handshakeMessage({ cursor: lastGoodCursor, sessionId: SESSION_ID })
        );
        await drainMicrotasks();
        if (failure === "first live frame" || failure === "pong") {
          jest.advanceTimersByTime(heartbeat.intervalMs);
          expect(jest.getTimerCount()).toBe(2);
          if (failure === "pong") {
            failed.ingest(JSON.stringify({ kind: "ping" }));
            await drainMicrotasks();
          } else {
            await pushThrough(3);
          }
        }
        expect(attempts).toEqual(expectedAttempts);
        expect(session.isEnded()).toBe(false);
        expect(warnings).not.toContain("ws_transport_inbound_dispatch_failed");
        expect(socket.closes.map(({ code }) => code)).toEqual([1011]);
        expect(detach).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
        expect([...sessionTimers.values()]).toEqual([disconnectGraceMs]);

        await pushThrough(4);
        const lastGood = wireEvents.findIndex(
          (event) => event.cursor === lastGoodCursor
        );
        const suffix = wireEvents.slice(lastGood + 1, 5);
        replacement.start();
        replacement.ingest(
          handshakeMessage({ cursor: lastGoodCursor, sessionId: SESSION_ID })
        );
        await drainMicrotasks();
        expect(sink.sent).toEqual([ack, ...suffix, request]);

        failed.close();
        expect(socket.closes).toHaveLength(1);
        expect(detach).toHaveBeenCalledTimes(1);
        await pushThrough(6);
        expect(sink.sent).toEqual([
          ack,
          ...suffix,
          request,
          ...wireEvents.slice(5),
        ]);
        expect(attempts).toEqual(expectedAttempts);
        const result = {
          callId: invocation.callId,
          content: { ok: true },
          leaseToken: invocation.leaseToken,
        };
        replacement.ingest(
          JSON.stringify({
            frame: {
              correlationId: "answer",
              kind: "client_result",
              protocolVersion: "1",
              result,
              sessionId: SESSION_ID,
            },
            kind: "frame",
          })
        );
        const settled = await dispatch;
        expect(settled.content).toEqual(result.content);
        expect(sink.closes).toEqual([]);
        expect(sessionTimers.size).toBe(0);
      } finally {
        failed.close();
        replacement.close();
        session.close();
        detach.mockRestore();
        jest.useRealTimers();
      }
    });
  }
});

describe("createWsSessionTransport: overflow keeps the unsent event frame resumable", () => {
  test("an event frame recorded before an overflow close replays on the next transport over the SAME session", async () => {
    const eventFrames: SessionOutboundFrame[] =
      streamAdapterFixtures.completedTurn.slice(0, 3).map((event) => ({
        event,
        kind: "event",
        protocolVersion: "1",
        sessionId: SESSION_ID,
      }));
    const fake = createFakeBinding(createHangingOutboundIterable(eventFrames));
    const session = createTestSession({ binding: fake.binding });

    // The first two event sends stay under budget (the handshake ack is not
    // budget-checked); the third event's pre-send check reports an
    // over-budget socket.
    const overflowSink = createScriptedBufferedAmountSink([0, 0, 999]);
    const firstTransport = createWsSessionTransport({
      backpressure: { maxBufferedBytes: 100 },
      session,
      sink: overflowSink,
    });

    firstTransport.start();
    firstTransport.ingest(handshakeMessage());
    await flushMicrotasks();

    expect(overflowSink.closes).toEqual([
      {
        code: 4005,
        reason:
          "outbound socket buffer exceeded the configured backpressure budget",
      },
    ]);

    // Two live event envelopes made it onto the wire; the third was
    // sequenced and recorded by the session (event recording happens
    // unconditionally, before the budget check ever runs) but never sent.
    const sentFrames = overflowSink.sent.filter((message) =>
      hasKind(message, "frame")
    );

    expect(sentFrames).toHaveLength(2);

    const lastSentFrame = sentFrames.at(-1);
    if (!isRecord(lastSentFrame) || typeof lastSentFrame.cursor !== "string") {
      throw new Error("expected the last sent frame to carry a resume cursor");
    }
    const lastReceivedCursor = lastSentFrame.cursor;
    const secondSink = createFakeSink();
    const secondTransport = createWsSessionTransport({
      session,
      sink: secondSink,
    });

    secondTransport.start();
    secondTransport.ingest(handshakeMessage({ cursor: lastReceivedCursor }));
    await flushMicrotasks();

    const ack = requireRecord(
      secondSink.sent[0],
      "expected a handshake acknowledgement"
    );

    expect(ack.resumeStatus).toBe("resumed");

    const replayed = secondSink.sent
      .slice(1)
      .filter((message) => hasKind(message, "frame"));

    // Exactly the recorded-but-unsent third frame comes back.
    expect(replayed).toHaveLength(1);
    const replayedMessage = requireRecord(
      replayed[0],
      "expected one replayed frame envelope"
    );
    const replayedFrame = requireRecord(
      replayedMessage.frame,
      "expected a replayed session frame"
    );
    const replayedEvent = requireRecord(
      replayedFrame.event,
      "expected a replayed stream event"
    );
    const expectedEvent = streamAdapterFixtures.completedTurn.at(2);
    if (expectedEvent === undefined) {
      throw new Error(
        "expected the completed-turn fixture to contain a third event"
      );
    }
    expect(replayedEvent.type).toBe(expectedEvent.type);

    secondTransport.close();
  });
});
