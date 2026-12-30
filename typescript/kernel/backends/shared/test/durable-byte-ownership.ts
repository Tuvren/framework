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

import { deepStrictEqual, ok, rejects } from "node:assert/strict";

import type { RuntimeBackend, StoredObject } from "@tuvren/kernel-protocol";

interface DurableStore extends RuntimeBackend {
  close: () => Promise<void>;
}

interface ObjectAccess {
  read: () => Promise<StoredObject | null>;
  write: (record: StoredObject) => Promise<void>;
}

const mutateAndRead = async (
  { read, write }: ObjectAccess,
  record: StoredObject
) => {
  const expected = [...record.bytes];
  await write(record);
  record.bytes[0] = 255 - record.bytes[0];
  const output = await read();
  ok(output);
  deepStrictEqual([...output.bytes], expected, "retained input bytes");
  output.bytes[1] = 255 - output.bytes[1];
  const fresh = await read();
  ok(fresh);
  deepStrictEqual([...fresh.bytes], expected, "retained output bytes");
  return expected;
};

export const checkDurableBytes = async (
  open: () => DurableStore,
  record: StoredObject
) => {
  let backend = open();
  const read = async () =>
    await backend.transact(async (tx) => await tx.objects.get(record.hash));
  try {
    const expected = await mutateAndRead(
      {
        read,
        write: async (value) => {
          await backend.transact(async (tx) => {
            await tx.objects.put(value);
          });
        },
      },
      record
    );
    await backend.close();
    backend = open();
    const reopened = await read();
    ok(reopened);
    deepStrictEqual([...reopened.bytes], expected);
  } finally {
    await backend.close();
  }
};

export const checkRetainingControls = async (record: StoredObject) => {
  let stored: StoredObject | null = null;
  const read = async () => await Promise.resolve(stored);
  await rejects(
    mutateAndRead(
      {
        read,
        write: async (value) => {
          stored = await Promise.resolve(value);
        },
      },
      structuredClone(record)
    ),
    /retained input bytes/u
  );
  await rejects(
    mutateAndRead(
      {
        read,
        write: async (value) => {
          stored = await Promise.resolve(structuredClone(value));
        },
      },
      record
    ),
    /retained output bytes/u
  );
};
