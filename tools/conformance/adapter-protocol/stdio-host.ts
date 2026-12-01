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

import { createInterface } from "node:readline";

import {
  AdapterHostFramePipeline,
  handleAdapterHostFrameLine,
} from "../harness/core/adapter-host-frame.js";
import type { StdioConformanceAdapter } from "../harness/core/adapter-host-frame.js";

export type {
  InstanceOptions,
  OpenInstanceOptions,
  StdioConformanceAdapter,
} from "../harness/core/adapter-host-frame.js";

const isAsyncIterableConsole = (
  value: Console
): value is Console & AsyncIterable<string> => Symbol.asyncIterator in value;

const readStdioLines = async function* readStdioLines(): AsyncIterable<string> {
  if (isAsyncIterableConsole(console)) {
    for await (const line of console) {
      yield line;
    }
    return;
  }

  const reader = createInterface({
    crlfDelay: Number.POSITIVE_INFINITY,
    input: process.stdin,
  });

  try {
    for await (const line of reader) {
      yield line;
    }
  } finally {
    reader.close();
  }
};

/** Stable adapter-protocol entry point over the portable frame handler. */
export const handleStdioAdapterLine = async (
  adapter: StdioConformanceAdapter,
  line: string
): Promise<unknown> => await handleAdapterHostFrameLine(adapter, line);

/** Node stdio wiring for the portable serialized-frame host pipeline. */
export const serveStdioAdapter = async (
  adapter: StdioConformanceAdapter
): Promise<void> => {
  const writeFrame = (frame: string): Promise<void> => {
    const written = Promise.withResolvers<undefined>();
    process.stdout.write(`${frame}\n`, (error) => {
      if (error === undefined || error === null) {
        written.resolve(undefined);
      } else {
        written.reject(error);
      }
    });
    return written.promise;
  };
  const pipeline = new AdapterHostFramePipeline(adapter, {
    writeFrame,
    writeFrameUnobserved: (frame) => {
      process.stdout.write(`${frame}\n`);
    },
    writeSerializationError: (message) => {
      process.stderr.write(
        `adapter response serialization failed: ${message}\n`
      );
    },
  });

  for await (const line of readStdioLines()) {
    pipeline.pushLine(line);
  }
  await pipeline.close();
};
