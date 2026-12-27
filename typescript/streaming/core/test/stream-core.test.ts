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

import { describe, expect, spyOn, test } from "bun:test";

import type { TuvrenStreamEvent } from "@tuvren/core/events";
import { readFrameworkStreamFixtures } from "@tuvren/framework-testkit";

import {
  cloneTuvrenStreamEvent,
  createFixtureStream,
  createStreamAdapterWarningReporter,
  serializeTuvrenStreamEvent,
  teeTuvrenStreamEvents,
} from "../src/index.ts";

const EVENT_STREAMS_CONSUMED_PATTERN =
  /event streams may only be consumed once/u;
const LATE_SUBSCRIPTION_PATTERN =
  /must subscribe before source consumption begins/u;

const collectIteratorEvents = async <T>(
  iterator: AsyncIterator<T>
): Promise<T[]> => {
  const collected: T[] = [];

  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- This helper must pull the single-consumer iterator sequentially until completion.
    const nextEvent = await iterator.next();

    if (nextEvent.done === true) {
      return collected;
    }

    collected.push(nextEvent.value);
  }
};

const readErrorCode = (error: unknown): unknown => {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  return error.code;
};

const createInstrumentedSource = (
  events: readonly TuvrenStreamEvent[],
  failure?: Error
): {
  events: AsyncIterable<TuvrenStreamEvent>;
  produced: number;
  pulls: number;
  returned: number;
} => {
  let pulls = 0;
  let produced = 0;
  let returned = 0;

  return {
    get events(): AsyncIterable<TuvrenStreamEvent> {
      return {
        [Symbol.asyncIterator](): AsyncIterator<TuvrenStreamEvent> {
          return {
            // oxlint-disable-next-line typescript/promise-function-async -- The instrumented iterator intentionally returns already-settled promises to preserve its test timing.
            next(): Promise<IteratorResult<TuvrenStreamEvent>> {
              const event = events[pulls];
              pulls += 1;

              if (event === undefined) {
                if (failure !== undefined) {
                  return Promise.reject(failure);
                }
                return Promise.resolve({
                  done: true,
                  value: undefined,
                });
              }

              produced += 1;

              return Promise.resolve({
                done: false,
                value: cloneTuvrenStreamEvent(event),
              });
            },
            // oxlint-disable-next-line typescript/promise-function-async -- The instrumented iterator intentionally returns an already-settled cleanup promise.
            return(): Promise<IteratorResult<TuvrenStreamEvent>> {
              returned += 1;
              return Promise.resolve({
                done: true,
                value: undefined,
              });
            },
          };
        },
      };
    },
    get produced(): number {
      return produced;
    },
    get pulls(): number {
      return pulls;
    },
    get returned(): number {
      return returned;
    },
  };
};

const claimThreeReaders = (
  events: AsyncIterable<TuvrenStreamEvent>
): AsyncIterator<TuvrenStreamEvent>[] =>
  teeTuvrenStreamEvents(events, 3).map((branch) =>
    branch[Symbol.asyncIterator]()
  );

const collectStreamValues = async <T>(
  values: AsyncIterable<T>
): Promise<T[]> => {
  const collected: T[] = [];

  for await (const value of values) {
    collected.push(value);
  }

  return collected;
};

const waitForAsyncTurn = async (): Promise<void> => {
  await Promise.resolve();
};

const frameworkStreamFixtures = await readFrameworkStreamFixtures();

describe("stream-core", () => {
  test("tees one canonical stream into isolated single-consumer branches", async () => {
    let started = false;
    const source = (async function* source(): AsyncIterable<TuvrenStreamEvent> {
      started = true;

      for (const event of frameworkStreamFixtures.completedTurn) {
        yield cloneTuvrenStreamEvent(event);
      }
    })();
    const [leftBranch, rightBranch] = teeTuvrenStreamEvents(source, 2);

    expect(started).toBe(false);

    const leftEventsPromise = collectStreamValues(leftBranch);
    const rightEventsPromise = collectStreamValues(rightBranch);
    const [leftEvents, rightEvents] = await Promise.all([
      leftEventsPromise,
      rightEventsPromise,
    ]);

    expect(started).toBe(true);
    expect(leftEvents).toEqual([...frameworkStreamFixtures.completedTurn]);
    expect(rightEvents).toEqual([...frameworkStreamFixtures.completedTurn]);
    expect(leftEvents[0]).not.toBe(rightEvents[0]);

    if (
      leftEvents[0]?.type !== "turn.start" ||
      rightEvents[0]?.type !== "turn.start"
    ) {
      throw new Error("expected turn.start fixtures");
    }

    leftEvents[0].turnId = "mutated-left";
    expect(rightEvents[0].turnId).toBe("turn-main");

    expect(() => leftBranch[Symbol.asyncIterator]()).toThrow(
      EVENT_STREAMS_CONSUMED_PATTERN
    );
  });

  test("treats a truthy external iterator done value as completion", async () => {
    const source: AsyncIterable<TuvrenStreamEvent> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const done = await Promise.resolve(1);
            const result: IteratorResult<TuvrenStreamEvent, undefined> = {
              done: true,
              value: undefined,
            };
            // A foreign iterator can return a truthy non-boolean completion flag.
            Object.defineProperty(result, "done", { value: done });
            return result;
          },
        };
      },
    };
    const [branch] = teeTuvrenStreamEvents(source, 1);
    const iterator = branch[Symbol.asyncIterator]();
    const result = await iterator.next();

    expect(result).toEqual({
      done: true,
      value: undefined,
    });
  });

  test("dedupes warnings by code and swallows observer failures", () => {
    const warnings: string[] = [];
    const reportWarning = createStreamAdapterWarningReporter({
      onWarning(warning) {
        warnings.push(warning.code);

        if (warning.code === "first_warning") {
          throw new Error("observer failure should be ignored");
        }
      },
    });

    reportWarning({
      code: "first_warning",
      message: "one",
    });
    reportWarning({
      code: "first_warning",
      message: "duplicate",
    });
    reportWarning({
      code: "second_warning",
      message: "two",
    });

    expect(warnings).toEqual(["first_warning", "second_warning"]);
  });

  test("serializes Uint8Array payloads into JSON-safe marker objects", async () => {
    const [event] = await collectStreamValues(
      createFixtureStream([
        {
          data: new Uint8Array([1, 2, 3]),
          mediaType: "application/octet-stream",
          messageId: "message-binary",
          timestamp: 1,
          type: "file.done",
        },
      ])
    );

    if (event?.type !== "file.done") {
      throw new Error("expected file.done event");
    }

    const serialized = serializeTuvrenStreamEvent(event);

    expect(JSON.parse(serialized)).toEqual({
      data: {
        data: [1, 2, 3],
        type: "Uint8Array",
      },
      mediaType: "application/octet-stream",
      messageId: "message-binary",
      timestamp: 1,
      type: "file.done",
    });
  });

  test("stops the source when the only active branch returns and siblings were never claimed", async () => {
    const source = createInstrumentedSource(
      frameworkStreamFixtures.completedTurn
    );
    const [activeBranch] = teeTuvrenStreamEvents(source.events, 2);
    const iterator = activeBranch[Symbol.asyncIterator]();

    expect(await iterator.next()).toMatchObject({
      done: false,
      value: frameworkStreamFixtures.completedTurn[0],
    });

    await iterator.return?.();
    await waitForAsyncTurn();

    expect(source.returned).toBe(1);
    expect(source.produced).toBeLessThanOrEqual(2);
  });

  test("applies backpressure to claimed branches that have not started polling yet", async () => {
    const source = createInstrumentedSource(
      frameworkStreamFixtures.completedTurn
    );
    const [leftBranch, rightBranch] = teeTuvrenStreamEvents(source.events, 2);
    const leftIterator = leftBranch[Symbol.asyncIterator]();
    const rightIterator = rightBranch[Symbol.asyncIterator]();

    expect(await leftIterator.next()).toMatchObject({
      done: false,
      value: frameworkStreamFixtures.completedTurn[0],
    });
    await waitForAsyncTurn();

    // The idle claimed branch is allowed to hold one unread event, but it must
    // also hold upstream progress there until it either polls or closes.
    expect(source.produced).toBe(1);

    expect(await rightIterator.next()).toMatchObject({
      done: false,
      value: frameworkStreamFixtures.completedTurn[0],
    });

    await Promise.all([leftIterator.return?.(), rightIterator.return?.()]);
    await waitForAsyncTurn();
    expect(source.returned).toBe(1);
  });

  const roles = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ] as const;

  for (const [fast, middle, last] of roles) {
    for (const release of ["read", "cancel"] as const) {
      const label = release === "cancel" ? "control: " : "";
      test(`${label}staggered tee A=${fast} B=${middle} C=${last} advances on C's ${release}`, async () => {
        const events = frameworkStreamFixtures.completedTurn.slice(0, 2);
        const source = createInstrumentedSource(events);
        const readers = claimThreeReaders(source.events);
        const a = readers[fast];
        const b = readers[middle];
        const c = readers[last];
        const first = { done: false, value: events[0] };
        const second = { done: false, value: events[1] };
        const done = { done: true, value: undefined } as const;
        expect(source.pulls).toBe(0);

        let waiting: Promise<IteratorResult<TuvrenStreamEvent>>;
        const capacity = spyOn(Promise, "race");
        try {
          expect(await a.next()).toEqual(first);
          waiting = a.next();
          const [initial] = capacity.mock.results;
          if (initial?.type !== "return") {
            throw new Error("expected a capacity barrier for B and C");
          }
          expect(capacity.mock.calls[0][0]).toHaveLength(2);
          expect(await b.next()).toEqual(first);

          // The pump awaits this race first, so its new wait must now cover C alone.
          await initial.value;
          expect(capacity.mock.calls).toHaveLength(2);
          expect(capacity.mock.calls[1][0]).toHaveLength(1);
          expect(source.pulls).toBe(1);
        } finally {
          capacity.mockRestore();
        }

        if (release === "read") {
          expect(await c.next()).toEqual(first);
        } else {
          expect(await c.return?.()).toEqual(done);
        }
        expect(await waiting).toEqual(second);
        expect(source.pulls).toBe(2);
        expect(source.returned).toBe(0);

        expect(await b.next()).toEqual(second);
        if (release === "read") {
          expect(source.pulls).toBe(2);
          expect(await c.next()).toEqual(second);
          expect(await c.next()).toEqual(done);
        }
        expect(await a.next()).toEqual(done);
        expect(await b.next()).toEqual(done);
        expect(source.pulls).toBe(3);
        expect(source.returned).toBe(0);
      });
    }
  }

  test("control: a failed second pull rejects every open tee reader", async () => {
    const failure = new Error("second pull failed");
    const events = frameworkStreamFixtures.completedTurn.slice(0, 1);
    const source = createInstrumentedSource(events, failure);
    const [a, b, c] = claimThreeReaders(source.events);
    const first = { done: false, value: events[0] };
    expect(await a.next()).toEqual(first);
    const waiting = a.next();
    expect(await Promise.all([b.next(), c.next()])).toEqual([first, first]);
    const results = await Promise.allSettled([waiting, b.next(), c.next()]);
    for (const result of results) {
      expect(result).toEqual({ reason: failure, status: "rejected" });
    }
    expect(source.pulls).toBe(2);
  });

  test("control: only the last tee return releases a live source, once", async () => {
    const source = createInstrumentedSource(
      frameworkStreamFixtures.completedTurn
    );
    const [a, b, c] = claimThreeReaders(source.events);
    await a.next();
    await a.return?.();
    await b.return?.();
    expect(source.pulls).toBe(1);
    expect(source.returned).toBe(0);
    await c.return?.();
    expect(source.returned).toBe(1);
    await c.return?.();
    expect(source.returned).toBe(1);
    expect(source.pulls).toBe(1);
  });

  test("control: rejects a duplicate tee claim before the first pull", async () => {
    const source = createInstrumentedSource(
      frameworkStreamFixtures.completedTurn
    );
    const [branch] = teeTuvrenStreamEvents(source.events, 3);
    const reader = branch[Symbol.asyncIterator]();
    try {
      branch[Symbol.asyncIterator]();
      throw new Error("expected duplicate tee subscription to fail");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(readErrorCode(error)).toBe("event_stream_already_consumed");
    }
    expect(source.pulls).toBe(0);
    await reader.return?.();
  });

  test("replays the full prefix for branches that subscribe before source start and poll later", async () => {
    const source = createInstrumentedSource(
      frameworkStreamFixtures.completedTurn
    );
    const [leftBranch, rightBranch] = teeTuvrenStreamEvents(source.events, 2);
    const leftIterator = leftBranch[Symbol.asyncIterator]();
    const rightIterator = rightBranch[Symbol.asyncIterator]();
    const leftFirst = await leftIterator.next();

    expect(leftFirst).toMatchObject({
      done: false,
      value: frameworkStreamFixtures.completedTurn[0],
    });
    await waitForAsyncTurn();

    expect(source.produced).toBe(1);

    const [leftRest, rightEvents] = await Promise.all([
      collectIteratorEvents(leftIterator),
      collectIteratorEvents(rightIterator),
    ]);

    expect([leftFirst.value, ...leftRest]).toEqual([
      ...frameworkStreamFixtures.completedTurn,
    ]);
    expect(rightEvents).toEqual([...frameworkStreamFixtures.completedTurn]);
  });

  test("rejects branches that subscribe after source consumption has started", async () => {
    const source = createInstrumentedSource(
      frameworkStreamFixtures.completedTurn
    );
    const [leftBranch, rightBranch] = teeTuvrenStreamEvents(source.events, 2);
    const leftIterator = leftBranch[Symbol.asyncIterator]();

    await leftIterator.next();
    await waitForAsyncTurn();

    expect(() => rightBranch[Symbol.asyncIterator]()).toThrow(
      LATE_SUBSCRIPTION_PATTERN
    );

    try {
      rightBranch[Symbol.asyncIterator]();
      throw new Error("expected late tee subscription to fail");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(readErrorCode(error)).toBe("event_stream_subscription_too_late");
    }

    await leftIterator.return?.();
  });
});
