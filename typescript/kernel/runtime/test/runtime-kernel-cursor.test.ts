import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { createMemoryBackend } from "@tuvren/backend-memory";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { TEST_SCHEMA } from "./runtime-kernel-test-helpers.ts";

test("thread.list emits the byte-identical base64url cursor shape", async () => {
  const kernel = createRuntimeKernel({
    backend: createMemoryBackend({ asyncContext: new AsyncLocalStorage() }),
    now: () => 1,
  });
  const schemaId = await kernel.schema.register(TEST_SCHEMA);
  await kernel.thread.create("thread_a", schemaId, "branch_a");
  await kernel.thread.create("thread_b", schemaId, "branch_b");

  const first = await kernel.thread.list({ limit: 1 });
  expect(first.nextCursor).toBe(
    "eyJraW5kIjoibGlzdC10aHJlYWRzIiwibGFzdENyZWF0ZWRBdE1zIjoxLCJsYXN0VGhyZWFkSWQiOiJ0aHJlYWRfYSIsInYiOjF9"
  );
  const second = await kernel.thread.list({
    cursor: first.nextCursor,
    limit: 1,
  });
  expect(second.threads.map((thread) => thread.threadId)).toEqual(["thread_b"]);
});
