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

import { afterEach, test } from "bun:test";

import { createStoredObjectRecord } from "@tuvren/backend-testkit";

import {
  checkDurableBytes,
  checkRetainingControls,
} from "../../shared/test/durable-byte-ownership.js";
import { createPostgresBackend } from "../src/index.js";
import {
  cleanupAllocatedSchemas,
  createPostgresTestBackendOptions,
} from "./postgres-test-helpers.js";

afterEach(cleanupAllocatedSchemas);

test("isolates input and returned object bytes through reopen", async () => {
  const options = createPostgresTestBackendOptions();
  const object = await createStoredObjectRecord(new Uint8Array([1, 2, 3]), 1);
  await checkDurableBytes(() => createPostgresBackend(options), object);
});

test("the byte probe detects retained input and output buffers", async () => {
  const object = await createStoredObjectRecord(new Uint8Array([1, 2, 3]), 1);
  await checkRetainingControls(object);
});
