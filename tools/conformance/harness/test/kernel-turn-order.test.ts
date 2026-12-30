import { expect, test } from "bun:test";

import fixture from "../../../../spec/conformance/kernel/fixtures/lineage/turn-order.json";
import { loadConformancePlan } from "../../plan-compiler/index.ts";

const representatives = [
  ["root", "ascending"],
  ["archived", "descending"],
  ["archivedMixed", "mixed"],
  ["olderMain", "descending"],
  ["staleFork", "ascending"],
  ["invalidUpdate", "increasing"],
  ["advancing", "ascending"],
  ["invalidArrival", "descending"],
] as const;

const { histories, variants } = fixture.input;
const nodeRef = (node: string) => ({
  $ref:
    node === "R"
      ? "capture.thread.rootTurnNodeHash"
      : `capture.${node}.turnNodeHash`,
});

test("representative syscall inputs match the neutral Turn histories", async () => {
  const { plan, fixtures } = await loadConformancePlan(
    "spec/conformance/kernel/plans/kernel-protocol-core-syscall.json"
  );
  expect(fixtures.get("order")).toEqual(fixture);
  expect(histories.staleFork.slice(0, -1)).toEqual(histories.fork);
  const prefix = "kernel.syscall.turn_order.";
  const checks = plan.checks.filter(({ checkId }) =>
    checkId.startsWith(prefix)
  );
  expect(checks).toHaveLength(8);

  for (const [name, variant] of representatives) {
    const history = name === "archivedMixed" ? "archived" : name;
    const turnId = (slot: number) => ({
      $ref: `fixture.input.variants.${variant}.ids.${slot}`,
    });
    const check = checks.find(({ checkId }) => checkId === prefix + name);
    expect(check?.fixture).toBe("order");
    const steps = check?.steps ?? [];
    const actions = histories[history];
    const clocks = variants[variant].tied
      ? ["tieMs"]
      : actions.map((_, i) => `histories.${history}.${i}.atMs`);
    expect(
      steps
        .filter((step) => step.operation === "kernel.clock.set")
        .map((step) => step.arguments)
    ).toEqual(
      clocks.flatMap((path) =>
        ["backend", "worker"].map((domain) => ({
          domain,
          nowMs: { $ref: `fixture.input.${path}` },
        }))
      )
    );
    const writes = steps.filter((step) =>
      [
        "kernel.turn.create",
        "kernel.branch.create",
        "kernel.run.create",
        "kernel.turn.updateHead",
      ].includes(step.operation)
    );
    expect(writes).toHaveLength(actions.length);
    for (const [index, action] of actions.entries()) {
      const step = writes[index];
      if (action.action === "fork") {
        expect(step).toMatchObject({
          operation: "kernel.branch.create",
          arguments: {
            branchId: "fork",
            fromTurnNodeHash: nodeRef(action.node),
          },
        });
        continue;
      }
      if (action.slot === undefined || !step) {
        throw new Error(`Missing slot or step for ${history} at ${index}`);
      }
      expect(step.arguments?.turnId).toEqual(turnId(action.slot));
      if (action.action === "checkpoint") {
        expect(step.operation).toBe("kernel.run.create");
        expect(steps.find((item) => item.stepId === action.node)).toMatchObject(
          {
            operation: "kernel.run.completeStep",
            arguments: { runId: step.arguments?.runId },
          }
        );
      } else if (action.action === "create" && action.parent !== undefined) {
        expect(step).toMatchObject({
          operation: "kernel.turn.create",
          arguments: {
            branchId: action.branch,
            parentTurnId: action.parent === null ? null : turnId(action.parent),
            startTurnNodeHash: nodeRef(action.node),
          },
        });
      } else {
        expect(step).toMatchObject({
          operation: "kernel.turn.updateHead",
          arguments: { headTurnNodeHash: nodeRef(action.node) },
        });
      }
      if ("error" in action) {
        expect(step.assertions).toContainEqual({
          kind: "stateField",
          field: "$.adapterError.code",
          equals: action.error,
        });
      }
    }
  }
});
