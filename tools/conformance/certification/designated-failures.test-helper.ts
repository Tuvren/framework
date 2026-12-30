import { expect } from "bun:test";

export const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("expected an object");
  }
  return Object.fromEntries(Object.entries(value));
};
export const string = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new TypeError("expected a string");
  }
  return value;
};

interface MemoryScope {
  adapter: string;
  applicableAssertions: ReadonlySet<string>;
  profileClaims: ReadonlySet<string>;
  profileAssertions: ReadonlySet<string>;
}

const checkApplicableDesignations = (
  failures: readonly unknown[],
  claimIds: readonly unknown[],
  assertions: readonly unknown[],
  { applicableAssertions, profileClaims, profileAssertions }: MemoryScope
) => {
  const scoped = claimIds.some((claim) => profileClaims.has(string(claim)));
  const applicable = assertions.filter(
    (assertion) =>
      typeof assertion === "string" &&
      applicableAssertions.has(assertion) &&
      (!scoped || profileAssertions.has(assertion))
  );
  expect(applicable.length).toBeGreaterThan(0);
  for (const assertion of failures) {
    expect(applicable).toContain(assertion);
  }
};

export const checkDesignatedFailures = (
  report: unknown,
  manifest: unknown,
  memory?: MemoryScope
): void => {
  const { reports } = record(report);
  const { controls } = record(manifest);
  if (!(Array.isArray(reports) && Array.isArray(controls))) {
    throw new TypeError("missing control results");
  }
  for (const value of reports) {
    const port = record(value);
    if (port.profile !== "kernel.memory") {
      continue;
    }
    const adapter = string(record(port.control).adapter);
    if (!Array.isArray(port.mutants)) {
      throw new TypeError("missing mutant results");
    }
    for (const result of port.mutants) {
      const mutant = record(result);
      if (mutant.outcome !== "killed" || mutant.kind !== "implementation") {
        continue;
      }
      const control = controls
        .map(record)
        .find((entry) => entry.mutantId === mutant.mutantId);
      if (
        control === undefined ||
        !Array.isArray(control.designatedAssertions) ||
        !Array.isArray(control.claimIds) ||
        !Array.isArray(mutant.designatedFailures)
      ) {
        throw new TypeError("missing designated assertion evidence");
      }
      expect(mutant.designatedFailures.length).toBeGreaterThan(0);
      if (memory?.adapter === adapter) {
        checkApplicableDesignations(
          mutant.designatedFailures,
          control.claimIds,
          control.designatedAssertions,
          memory
        );
      }
    }
  }
};
