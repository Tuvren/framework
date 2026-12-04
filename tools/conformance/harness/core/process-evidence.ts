import type { ConformanceCheckResult } from "./evidence.js";
import type { StepExecutionSupervisor } from "./step-execution.js";

const STDERR_TAIL_CHARS = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Finalize supervised process evidence after graceful cleanup has completed. */
export const recordSupervisedCheckCompletion = (
  result: ConformanceCheckResult,
  supervisor: StepExecutionSupervisor,
  storageIdentity?: { kind: string | undefined; storageRef: string }
): ConformanceCheckResult => {
  const primary = {
    name: "primary",
    ...(supervisor.current.pid === undefined
      ? {}
      : { pid: supervisor.current.pid }),
    ...(supervisor.current.runtimeId === undefined
      ? {}
      : { runtimeId: supervisor.current.runtimeId }),
    epochs: supervisor.history,
    exit: supervisor.current.exit,
    stderrTail: supervisor.stderr().slice(-STDERR_TAIL_CHARS),
  };
  const prior = result.details?.processes;
  const processes = Array.isArray(prior)
    ? prior.map((entry: unknown) =>
        isRecord(entry) && entry.name === "primary"
          ? { ...entry, ...primary }
          : entry
      )
    : [primary];
  return {
    ...result,
    details: {
      ...result.details,
      processes,
      ...(storageIdentity === undefined ? {} : { storageIdentity }),
      process: { epochs: supervisor.history },
    },
  };
};
