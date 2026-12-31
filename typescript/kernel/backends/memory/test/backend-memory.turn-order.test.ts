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

import { test, expect } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { selectKernelMutant } from "@tuvren/backend-testkit";

import { createRuntimeKernel } from "../../../runtime/src/index.js";
import {
  seedThread,
  turnCases,
  checkTurnHistory,
  checkTurnDrafts,
  checkOrderAfterSweep,
  checkRetainedArchive,
} from "../../../runtime/test/turn-order-histories.js";
import { createMemoryScopeStore, createMemoryBackend } from "../src/index.js";

const now = () => 1000;
const fresh = () => {
  const options = { store: createMemoryScopeStore() };
  return (clock: () => number, scope?: string) =>
    createMemoryBackend({
      asyncContext: new AsyncLocalStorage(),
      ...options,
      now: clock,
      scope,
    });
};
for (const { history, variant } of turnCases) {
  test(`Turn order ${history} ${variant}`, async () => {
    await checkTurnHistory(fresh(), history, variant);
  });
}
test("draft allocations abort and remain independent across Scopes", async () => {
  await checkTurnDrafts(fresh());
});
test("time and ID ranking rejects a valid immediate predecessor at runtime", async () => {
  const backend = fresh()(now);
  const { kernel, root } = await seedThread(backend, now);
  await kernel.turn.create("z", "thread", "main", null, root);
  await kernel.turn.create("a", "thread", "main", "z", root);
  const mutant = selectKernelMutant(
    "kernel.backend-spi.rank-turns-by-time-and-id"
  );
  const ranked = createRuntimeKernel({
    backend: mutant.wrapBackend(backend),
    now,
  });
  await expect(
    ranked.turn.create("b", "thread", "main", "a", root)
  ).rejects.toMatchObject({
    code: "kernel_runtime_turn_parent_not_immediate_predecessor",
  });
  expect(mutant.readActivation().activated).toBe(true);
  expect(await kernel.turn.get("b")).toBeNull();
  const accepted = await kernel.turn.create("b", "thread", "main", "a", root);
  expect(accepted.parentTurnId).toBe("a");
});

test("the next Turn follows all survivors after reclaiming a middle ordinal", async () => {
  await checkOrderAfterSweep(fresh());
});

test("a retained parent keeps its archive and content across repeated sweeps", async () => {
  await checkRetainedArchive(fresh());
});
