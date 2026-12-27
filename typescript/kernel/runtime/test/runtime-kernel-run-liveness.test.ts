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

import Ajv2020 from "ajv/dist/2020.js";

import catalog from "../../../../spec/conformance/kernel/operations.json" with { type: "json" };
import encoding from "../../../../tools/schemas/conformance-observation-encoding.schema.json" with { type: "json" };
import {
  rejectionOf,
  createThreadFixture,
} from "./runtime-kernel-test-helpers.ts";

describe("createRuntimeKernel run liveness", () => {
  test("run.completeStep omits lease for an unleased run", async () => {
    const { kernel, threadId, branchId, rootTurnNodeHash, schemaId } =
      await createThreadFixture();
    const { turnId } = await kernel.turn.create(
      "turn_unleased",
      threadId,
      branchId,
      null,
      rootTurnNodeHash
    );
    const { runId } = await kernel.run.create(
      "run_unleased",
      turnId,
      branchId,
      schemaId,
      rootTurnNodeHash,
      [{ deterministic: false, id: "iterate", sideEffects: true }]
    );
    const result = await kernel.run.completeStep(runId, "iterate");
    expect(result.checkpointed).toBe(true);
    expect(Object.hasOwn(result, "lease")).toBe(false);
  });

  test("run.completeStep returns only the public rotated lease and retains stored ownership", async () => {
    const fixture = await createThreadFixture({
      branchId: "branch_leased_complete_step",
      now: () => 10,
      threadId: "thread_leased_complete_step",
    });
    const turn = await fixture.kernel.turn.create(
      "turn_leased_complete_step",
      fixture.threadId,
      fixture.branchId,
      null,
      fixture.rootTurnNodeHash
    );
    const leasedRun = await fixture.kernel.runLiveness.createLeasedRun({
      branchId: fixture.branchId,
      executionOwnerId: "owner-alpha",
      leaseExpiresAtMs: 50,
      runId: "run_leased_complete_step",
      schemaId: fixture.schemaId,
      startTurnNodeHash: fixture.rootTurnNodeHash,
      steps: [{ deterministic: false, id: "iterate", sideEffects: true }],
      turnId: turn.turnId,
    });

    await fixture.kernel.run.beginStep(leasedRun.runId, "iterate");
    const stepResult = await fixture.kernel.run.completeStep(
      leasedRun.runId,
      "iterate"
    );

    const { lease } = stepResult;
    if (lease === undefined || leasedRun.fencingToken === undefined) {
      throw new Error("expected both initial and rotated leases");
    }
    const leaseSchema = catalog.operations.find(
      (operation) => operation.operationId === "kernel.run.completeStep"
    )?.observation.result?.properties?.lease;
    if (leaseSchema === undefined) {
      throw new Error("missing kernel.run.completeStep lease schema");
    }
    const ajv = new Ajv2020();
    ajv.addSchema(encoding);
    const validate = ajv.compile(leaseSchema);
    expect(new Set(Reflect.ownKeys(lease))).toEqual(
      new Set(["fencingToken", "leaseExpiresAtMs"])
    );
    expect(validate(lease), ajv.errorsText(validate.errors)).toBe(true);
    expect(validate({ ...lease, executionOwnerId: "owner-alpha" })).toBe(false);
    expect(stepResult.checkpointed).toBe(true);
    expect(lease.fencingToken).not.toBe(leasedRun.fencingToken);
    expect(leasedRun.leaseExpiresAtMs).toBe(50);
    expect(lease.leaseExpiresAtMs).toBe(50);
    const stored = await fixture.backend.transact(
      async (tx) => await tx.runs.get(leasedRun.runId)
    );
    expect(stored?.status).toBe("running");
    expect(stored?.executionOwnerId).toBe("owner-alpha");
    expect(stored?.fencingToken).toBe(lease.fencingToken);
    expect(stored?.leaseExpiresAtMs).toBe(lease.leaseExpiresAtMs);

    const staleTokenError = await rejectionOf(
      fixture.kernel.runLiveness.renewLease(
        leasedRun.runId,
        "owner-alpha",
        leasedRun.fencingToken,
        75
      )
    );
    expect(staleTokenError).toMatchObject({ code: "run_lease_token_mismatch" });

    const renewed = await fixture.kernel.runLiveness.renewLease(
      leasedRun.runId,
      "owner-alpha",
      lease.fencingToken,
      75
    );
    expect(typeof renewed.fencingToken).toBe("string");
    expect(renewed.leaseExpiresAtMs).toBe(75);
  });
});
