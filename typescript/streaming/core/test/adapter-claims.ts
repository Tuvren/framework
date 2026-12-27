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

import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import type { TuvrenStreamEvent } from "@tuvren/core/events";

import type { teeTuvrenStreamEvents } from "../src/index.ts";

const events: readonly TuvrenStreamEvent[] = [
  { threadId: "thread", timestamp: 1, turnId: "turn", type: "turn.start" },
  { iterationCount: 1, timestamp: 2, type: "iteration.start" },
  { iterationCount: 1, timestamp: 3, type: "iteration.end" },
  { status: "completed", timestamp: 4, turnId: "turn", type: "turn.end" },
];

const sourceEvents = async function* sourceEvents() {
  yield* events;
};

interface Projection {
  adapt: (
    branch: AsyncIterable<TuvrenStreamEvent>,
    observe: <T>(input: AsyncIterable<T>) => AsyncIterable<T>
  ) => AsyncIterable<unknown>;
  first: object;
  name: string;
  tee: typeof teeTuvrenStreamEvents;
}

const setup = (
  { adapt, tee }: Projection,
  {
    cleanupFailure,
    failure,
    gate,
  }: {
    cleanupFailure?: Error;
    failure?: Error;
    gate?: Promise<void>;
  } = {}
) => {
  const source = { closes: 0, pulls: 0 };
  const inputs: { claims: number; releases: number }[] = [];
  const observe = <T>(input: AsyncIterable<T>): AsyncIterable<T> => {
    const counts = { claims: 0, releases: 0 };
    inputs.push(counts);
    return {
      [Symbol.asyncIterator]() {
        counts.claims += 1;
        const reader = input[Symbol.asyncIterator]();
        return {
          next: async () => await reader.next(),
          async return() {
            counts.releases += 1;
            await gate;
            await reader.return?.();
            if (cleanupFailure !== undefined) {
              throw cleanupFailure;
            }
            return { done: true, value: undefined };
          },
        };
      },
    };
  };
  const [branch, direct] = tee(
    {
      [Symbol.asyncIterator]() {
        const reader = sourceEvents();
        return {
          async next() {
            source.pulls += 1;
            if (failure !== undefined && source.pulls === 2) {
              throw failure;
            }
            return await reader.next();
          },
          async return() {
            source.closes += 1;
            return await reader.return();
          },
        };
      },
    },
    2
  );
  const output = adapt(observe(branch), observe);
  const sibling = direct[Symbol.asyncIterator]();
  return { inputs, output, sibling, source };
};

export const testAdapterClaims = (projection: Projection): void => {
  const adapt = (source: AsyncIterable<TuvrenStreamEvent>) =>
    projection.adapt(source, (input) => input)[Symbol.asyncIterator]();

  describe(`${projection.name} claim`, () => {
    test("the first next pulls the source before returning", async () => {
      let pulls = 0;
      const adapter = adapt({
        async *[Symbol.asyncIterator]() {
          pulls += 1;
          yield* events;
        },
      });
      expect(pulls).toBe(0);
      const first = adapter.next();
      expect(pulls).toBe(1);
      expect(await first).toMatchObject({
        done: false,
        value: projection.first,
      });
      await adapter.return?.();
    });

    test("the first requester wins a single-consumer source", async () => {
      let claimed = false;
      const consumed = new Error("already consumed");
      const source = {
        async *[Symbol.asyncIterator]() {
          if (claimed) {
            throw consumed;
          }
          claimed = true;
          yield* events;
        },
      };
      const adapter = adapt(source);
      const direct = source[Symbol.asyncIterator]();
      const requests = await Promise.allSettled([
        adapter.next(),
        direct.next(),
      ]);
      expect(requests).toMatchObject([
        {
          status: "fulfilled",
          value: { done: false, value: projection.first },
        },
        { reason: consumed, status: "rejected" },
      ]);
      await adapter.return?.();
    });

    test("multiple pulls look up the input next method once", async () => {
      let lookups = 0;
      const reader = sourceEvents();
      const adapter = adapt({
        [Symbol.asyncIterator]: () => ({
          get next() {
            lookups += 1;
            return async () => await reader.next();
          },
          return: async () => await reader.return(),
        }),
      });
      expect(await adapter.next()).toMatchObject({ done: false });
      expect(await adapter.next()).toMatchObject({ done: false });
      await adapter.return?.();
      expect(lookups).toBe(1);
    });

    for (const started of [false, true]) {
      test(`${started ? "started" : "unread"} closes a callable return without bind`, async () => {
        const reader = sourceEvents();
        let releases = 0;
        const input: AsyncIterator<TuvrenStreamEvent> = {
          next: async () => await reader.next(),
        };
        const adapter = adapt({ [Symbol.asyncIterator]: () => input });
        if (started) {
          await adapter.next();
        }
        const close = async () => {
          releases += 1;
          return await reader.return();
        };
        Object.setPrototypeOf(close, null);
        input.return = close;
        await adapter.return?.();
        expect(releases).toBe(1);
      });

      const state = started ? "control: started" : "unread";
      for (const repeated of [false, true]) {
        test(`${state} ${repeated ? "repeated returns release" : "return releases"} each input before sibling progress`, async () => {
          const { inputs, output, sibling, source } = setup(projection);
          expect(inputs).toEqual(
            inputs.map(() => ({ claims: 1, releases: 0 }))
          );
          const adapter = output[Symbol.asyncIterator]();
          if (started) {
            expect(await adapter.next()).toMatchObject({
              done: false,
              value: projection.first,
            });
          }
          expect(await adapter.return?.("first")).toEqual({
            done: true,
            value: "first",
          });
          if (repeated) {
            expect(await adapter.return?.("again")).toEqual({
              done: true,
              value: "again",
            });
          }
          expect(inputs).toEqual(
            inputs.map(() => ({ claims: 1, releases: 1 }))
          );
          expect(source).toEqual({ closes: 0, pulls: started ? 1 : 0 });
          expect(await sibling.next()).toEqual({
            done: false,
            value: events[0],
          });
          expect(await sibling.next()).toEqual({
            done: false,
            value: events[1],
          });
          expect(source.closes).toBe(0);
          expect(source.pulls).toBeLessThan(events.length);
          await sibling.return?.();
          expect(source.closes).toBe(1);
          await sibling.return?.();
          expect(source.closes).toBe(1);
          expect(inputs).toEqual(
            inputs.map(() => ({ claims: 1, releases: 1 }))
          );
        });
      }

      test(`${state} repeated returns preserve the sibling's source failure`, async () => {
        const failure = new Error("second pull failed");
        const { inputs, output, sibling } = setup(projection, { failure });
        const adapter = output[Symbol.asyncIterator]();
        if (started) {
          await adapter.next();
        }
        await adapter.return?.();
        await adapter.return?.();
        expect(inputs).toEqual(inputs.map(() => ({ claims: 1, releases: 1 })));
        expect(await sibling.next()).toEqual({ done: false, value: events[0] });
        expect(await Promise.allSettled([sibling.next()])).toEqual([
          { reason: failure, status: "rejected" },
        ]);
      });

      test(`${state} throw releases once and rejects with the consumer error`, async () => {
        const { inputs, output, sibling, source } = setup(projection);
        const adapter = output[Symbol.asyncIterator]();
        if (started) {
          await adapter.next();
        }
        const error = new Error("consumer stopped");
        expect(await Promise.allSettled([adapter.throw?.(error)])).toEqual([
          { reason: error, status: "rejected" },
        ]);
        expect(await adapter.next()).toEqual({ done: true, value: undefined });
        await adapter.return?.();
        expect(inputs).toEqual(inputs.map(() => ({ claims: 1, releases: 1 })));
        expect(source).toEqual({ closes: 0, pulls: started ? 1 : 0 });
        await sibling.return?.();
        expect(source.closes).toBe(1);
      });

      test(`${state} concurrent returns queue behind input cleanup`, async () => {
        const gate = Promise.withResolvers<undefined>();
        const { inputs, output, sibling, source } = setup(projection, {
          gate: gate.promise,
        });
        const adapter = output[Symbol.asyncIterator]();
        const first = started ? adapter.next() : undefined;
        const closing = adapter.return?.("first");
        const again = adapter.return?.("again");
        const after = adapter.next();
        if (started) {
          expect(await first).toMatchObject({
            done: false,
            value: projection.first,
          });
        }
        await setImmediate();
        expect(inputs.at(-1)?.releases).toBe(1);
        expect(Bun.peek.status(closing)).toBe("pending");
        expect(Bun.peek.status(again)).toBe("pending");
        expect(Bun.peek.status(after)).toBe("pending");
        gate.resolve(undefined);
        expect(await closing).toEqual({ done: true, value: "first" });
        expect(await again).toEqual({ done: true, value: "again" });
        expect(await after).toEqual({ done: true, value: undefined });
        expect(inputs).toEqual(inputs.map(() => ({ claims: 1, releases: 1 })));
        expect(source.closes).toBe(0);
        await sibling.return?.();
        expect(source.closes).toBe(1);
      });
    }

    test("unread return queues a reentrant next without pulling or releasing twice", async () => {
      const gate = Promise.withResolvers<undefined>();
      const { inputs, output, sibling, source } = setup(projection, {
        gate: gate.promise,
      });
      const adapter = output[Symbol.asyncIterator]();
      let later: Promise<IteratorResult<unknown>> | undefined;
      const closing = adapter.return?.({
        // oxlint-disable-next-line unicorn/no-thenable -- Exercise synchronous reentry during thenable assimilation.
        get then() {
          later = adapter.next();
          return (resolve: (value: number) => void) => {
            resolve(5);
          };
        },
      });
      await setImmediate();
      gate.resolve(undefined);
      expect(await closing).toEqual({ done: true, value: 5 });
      const next = await later;
      expect({ inputs, next, source }).toEqual({
        inputs: inputs.map(() => ({ claims: 1, releases: 1 })),
        next: { done: true, value: undefined },
        source: { closes: 0, pulls: 0 },
      });
      await sibling.return?.();
    });

    test("unread throw settles before the next request", async () => {
      const { output, sibling } = setup(projection);
      const adapter = output[Symbol.asyncIterator]();
      const error = new Error("consumer stopped");
      const thrown = adapter.throw?.(error);
      const next = adapter.next();
      expect(await Promise.allSettled([Promise.race([thrown, next])])).toEqual([
        { reason: error, status: "rejected" },
      ]);
      expect(await next).toEqual({ done: true, value: undefined });
      await sibling.return?.();
    });

    test("unread return preserves a rejected value over a cleanup failure", async () => {
      const { inputs, output, sibling } = setup(projection, {
        cleanupFailure: new Error("cleanup failed"),
      });
      const adapter = output[Symbol.asyncIterator]();
      const error = new Error("return value failed");
      const closing = adapter.return?.(Promise.reject(error));
      expect(await Promise.allSettled([closing])).toEqual([
        { reason: error, status: "rejected" },
      ]);
      expect(inputs).toEqual(inputs.map(() => ({ claims: 1, releases: 1 })));
      await sibling.return?.();
    });

    test("control: open adapter holds the first event and backpressures the second pull", async () => {
      const { inputs, output, sibling, source } = setup(projection);
      expect(inputs).toEqual(inputs.map(() => ({ claims: 1, releases: 0 })));
      expect(await sibling.next()).toEqual({ done: false, value: events[0] });
      const second = sibling.next();
      await setImmediate();
      expect(source.pulls).toBe(1);
      expect(Bun.peek.status(second)).toBe("pending");
      const adapter = output[Symbol.asyncIterator]();
      expect(await adapter.next()).toMatchObject({
        done: false,
        value: projection.first,
      });
      expect(await second).toEqual({ done: false, value: events[1] });
      await adapter.return?.();
      await sibling.return?.();
      expect(source.closes).toBe(1);
    });

    test("control: source failure reaches both open readers", async () => {
      const failure = new Error("second pull failed");
      const { output, sibling } = setup(projection, { failure });
      const adapter = output[Symbol.asyncIterator]();
      await Promise.all([adapter.next(), sibling.next()]);
      const rejected = { reason: failure, status: "rejected" } as const;
      expect(
        await Promise.allSettled([adapter.next(), sibling.next()])
      ).toEqual([rejected, rejected]);
    });
  });
};
