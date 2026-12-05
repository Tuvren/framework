import { certifyMemory } from "../../certification/memory.ts";
import { assertCertified } from "../../certification/runner.ts";

export const memory = {
  async test() {
    if (
      Reflect.has(globalThis, "process") ||
      Reflect.has(globalThis, "Buffer")
    ) {
      throw new Error(
        "workerd unexpectedly exposes Node compatibility globals"
      );
    }
    const evidence = await certifyMemory("workerd");
    assertCertified(evidence);
    console.info(
      JSON.stringify({
        profile: evidence.certificate?.profile,
        checks: evidence.summary.passedChecks,
        controls: evidence.inventory.controls?.run?.totals.killed,
        negativeControlRunId: evidence.negativeControlRunId,
      })
    );
  },
};
