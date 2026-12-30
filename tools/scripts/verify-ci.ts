import { REBUILD_KERNEL_ADAPTER_STEP } from "./lib/generated-prerequisites.js";
import {
  CERTIFICATION_TOOLING_ACCEPTANCE_TESTS,
  createVerificationPhases,
  runVerificationMain,
  TOOLING_ACCEPTANCE_STEP,
} from "./verify.js";
import type { VerificationPhase, VerificationStep } from "./verify.js";

export const CI_GROUPS = [
  "quality",
  "tools",
  "harness",
  "packages",
  "adapters",
  "certificates",
  "conformance",
] as const;

type Group = (typeof CI_GROUPS)[number];

const needsBuild = new Set<Group>([
  "packages",
  "adapters",
  "certificates",
  "conformance",
]);
const needsRustAdapter = new Set<Group>([
  "harness",
  "adapters",
  "certificates",
]);

const bundleTests = new Set([
  "tools/conformance/certification/bundle-contract.test.ts",
  "tools/conformance/certification/durable-bundle-contract.test.ts",
]);

const rustSteps = (
  group: Group,
  step: VerificationStep
): VerificationStep[] => {
  if (needsRustAdapter.has(group)) {
    return [
      {
        id: "Rust adapter prerequisite",
        command: ["bun", "run", "nx", "run", "kernel-rust-certification:build"],
      },
    ];
  }
  return group === "quality" ? [step] : [];
};

// Preserve the order and resource boundaries of the release plan. Each
// runner has its own checkout, so it must build the artifacts it consumes.
const selectStep = (
  group: Group,
  phase: VerificationPhase,
  step: VerificationStep
): VerificationStep[] => {
  if (phase.id === "generated prerequisites") {
    return [step];
  }
  if (phase.id === "proving-host scenarios and package smokes") {
    return group === "packages" ? [step] : [];
  }
  switch (step.id) {
    case "Rust kernel certification":
      return rustSteps(group, step);
    case "certificate artifact prerequisites":
      return needsBuild.has(group) ? [] : [step];
    case TOOLING_ACCEPTANCE_STEP.id:
      return selectTests(step, group, (file) =>
        CERTIFICATION_TOOLING_ACCEPTANCE_TESTS.includes(file)
          ? "harness"
          : "tools"
      );
    case "transition-line targeted builds":
    case REBUILD_KERNEL_ADAPTER_STEP.id:
      return needsBuild.has(group) ? [step] : [];
    case "built-adapter tooling acceptance suites":
      return selectTests(step, group, (file) =>
        bundleTests.has(file) ? "certificates" : "adapters"
      );
    case "transition-line targeted tests":
      return group === "packages" ? [step] : [];
    case "boundary-owned conformance suites":
      return group === "conformance" ? [step] : [];
    default:
      return group === "quality" ? [step] : [];
  }
};

const selectTests = (
  step: VerificationStep,
  group: Group,
  owner: (file: string) => Group
): VerificationStep[] => {
  const [runner, action, ...files] = step.command;
  if (runner !== "bun" || action !== "test" || files.length === 0) {
    throw new Error(`Cannot partition ${step.id}`);
  }
  const selected = files.filter((file) => owner(file) === group);
  if (selected.length === 0) {
    return [];
  }
  if (group !== "adapters") {
    return [{ ...step, command: [runner, action, ...selected] }];
  }
  // This suite compares the entire PostgreSQL database inventory across
  // process epochs. No other file may provision a database during it.
  const isolated = "tools/conformance/harness/test/durable-instance.test.ts";
  const parallel = selected.filter((file) => file !== isolated);
  if (!selected.includes(isolated) || parallel.length === 0) {
    throw new Error("Missing adapter tests for CI");
  }
  return [
    {
      id: "adapter process and storage isolation",
      command: [runner, action, isolated],
    },
    {
      id: step.id,
      command: [runner, action, "--parallel=3", ...parallel],
    },
  ];
};

export const createCiPhases = (group: Group): VerificationPhase[] =>
  createVerificationPhases().flatMap((phase) => {
    const steps = phase.steps.flatMap((step) => selectStep(group, phase, step));
    return steps.length > 0 ? [{ ...phase, steps }] : [];
  });

if (import.meta.main) {
  const [argument, ...extra] = process.argv.slice(2);
  const group = CI_GROUPS.find((id) => id === argument);
  if (!group || extra.length > 0) {
    throw new Error(
      `Expected one verification group from ${CI_GROUPS.join(", ")}`
    );
  }
  await runVerificationMain(createCiPhases(group));
}
