import type { StepExecutionHostExit } from "./step-execution.js";

/** Validate a host supervisor's observed native exit without inventing POSIX fields. */
export const isObservedHostExit = (
  value: unknown,
  disposition: StepExecutionHostExit["disposition"]
): value is StepExecutionHostExit => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  if (
    !("runtimeId" in value) ||
    typeof value.runtimeId !== "string" ||
    value.runtimeId.length === 0 ||
    !("epoch" in value) ||
    typeof value.epoch !== "number" ||
    !Number.isSafeInteger(value.epoch) ||
    value.epoch < 1 ||
    !("disposition" in value) ||
    value.disposition !== disposition ||
    !("nativeExit" in value) ||
    value.nativeExit == null
  ) {
    return false;
  }
  const native = value.nativeExit;
  if (
    disposition === "hard-terminated" &&
    (native === 0 ||
      (typeof native === "object" &&
        native !== null &&
        "code" in native &&
        native.code === 0))
  ) {
    return false;
  }
  try {
    const serialized = JSON.stringify(native);
    return (
      serialized !== undefined &&
      serialized !== "{}" &&
      serialized !== "[]" &&
      serialized !== "null"
    );
  } catch {
    return false;
  }
};
