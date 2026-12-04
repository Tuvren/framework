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

import { expect, test } from "bun:test";

import {
  createHashFromIndex,
  createStoredTurnNodeRecord,
} from "@tuvren/backend-testkit";
import { TuvrenPersistenceError } from "@tuvren/core";

import { assertReclamationSurvivorInvariants } from "../src/lib/postgres-reclamation-validation.js";
import { createEmptyState } from "../src/lib/postgres-records.js";

test("reclamation survivor validation keeps the PostgreSQL missing-object diagnostic", async () => {
  const missingHash = createHashFromIndex(900);
  const node = await createStoredTurnNodeRecord({
    consumedStagedResults: [
      {
        objectHash: missingHash,
        objectType: "application/octet-stream",
        status: "completed",
        taskId: "task",
        timestamp: 1,
      },
    ],
    createdAtMs: 1,
    eventHash: null,
    previousTurnNodeHash: null,
    schemaId: "schema",
    turnTreeHash: createHashFromIndex(901),
  });
  const state = createEmptyState();
  state.turnNodes.set(node.hash, node);

  try {
    assertReclamationSurvivorInvariants(state);
    throw new Error("expected a missing object rejection");
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(TuvrenPersistenceError);
    expect(error).toMatchObject({
      code: "postgres_backend_missing_object_reference",
      details: {
        hash: missingHash,
        label: "turnNode.consumedStagedResultsCbor",
      },
      message:
        "turnNode.consumedStagedResultsCbor must reference an existing object",
    });
  }
});
