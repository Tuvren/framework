import { REBUILD_KERNEL_ADAPTER_STEP } from "./lib/generated-prerequisites.js";
import {
  CERTIFICATION_TOOLING_ACCEPTANCE_TESTS,
  createVerificationPhases,
  runVerificationMain,
  TOOLING_ACCEPTANCE_STEP,
} from "./verify.js";
import type { VerificationPhase, VerificationStep } from "./verify.js";

export const CI_GROUPS = [
  "durable-shared-certificates",
  "durable-local-certificates",
  "durable-shared-controls",
  "durable-local-controls",
  "memory-certificates",
  "memory-controls",
  "quality",
  "tools",
  "harness",
  "compatibility",
  "packages",
  "adapters",
  "conformance",
] as const;

type Group = (typeof CI_GROUPS)[number];

const needsRustAdapter = new Set<Group>([
  "harness",
  "adapters",
  "conformance",
  "memory-certificates",
  "memory-controls",
]);

const bundleTests = new Map<string, readonly Group[]>([
  [
    "tools/conformance/certification/bundle-contract.test.ts",
    ["memory-certificates"],
  ],
  [
    "tools/conformance/certification/durable-bundle-contract.test.ts",
    ["durable-local-certificates", "durable-shared-certificates"],
  ],
]);

const conformancePartitions = new Map<Group, string>([
  ["conformance", "memory-targets"],
  ["tools", "durable-targets"],
  ["memory-controls", "memory"],
  ["durable-local-controls", "durable-local"],
  ["durable-shared-controls", "durable-shared"],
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
    return group === "quality" ? [step] : [];
  }
  switch (step.id) {
    case "Rust kernel certification":
      return rustSteps(group, step);
    case "certificate artifact prerequisites":
      return ["packages", "adapters", "conformance"].includes(group)
        ? []
        : [step];
    case TOOLING_ACCEPTANCE_STEP.id:
      return selectTests(step, group, (file) => toolingGroup(file) === group);
    case "transition-line targeted builds":
      // Certificate jobs already built the kernel graph above.
      return ["quality", "packages", "adapters", "conformance"].includes(group)
        ? [step]
        : [];
    case REBUILD_KERNEL_ADAPTER_STEP.id:
      return ["tools", "harness", "compatibility"].includes(group)
        ? []
        : [step];
    case "built-adapter tooling acceptance suites":
      return selectTests(step, group, (file) =>
        (bundleTests.get(file) ?? ["adapters"]).includes(group)
      );
    case "transition-line targeted tests":
      return group === "packages" ? [step] : [];
    case "boundary-owned conformance suites": {
      const partition = conformancePartitions.get(group);
      return partition
        ? [
            {
              id: step.id,
              command: [...step.command, "--ci-partition", partition],
            },
          ]
        : [];
    }
    default:
      return group === "quality" ? [step] : [];
  }
};

const toolingGroup = (file: string): Group => {
  // The format-drift probe runs the pinned Cargo and rustfmt.
  if (file === "tools/scripts/generated-prerequisites.test.ts") {
    return "quality";
  }
  // Publication checks exercise the full compatibility inventory.
  if (file === "tools/scripts/lib/conformance-contract.test.ts") {
    return "compatibility";
  }
  return CERTIFICATION_TOOLING_ACCEPTANCE_TESTS.includes(file)
    ? "harness"
    : "tools";
};

const selectTests = (
  step: VerificationStep,
  group: Group,
  include: (file: string) => boolean
): VerificationStep[] => {
  const [runner, action, ...files] = step.command;
  if (runner !== "bun" || action !== "test" || files.length === 0) {
    throw new Error(`Cannot partition ${step.id}`);
  }
  const selected = files.filter(include);
  if (selected.length === 0) {
    return [];
  }
  if (group !== "adapters") {
    const parallel = group === "harness" ? ["--parallel=2"] : [];
    return [
      { id: step.id, command: [runner, action, ...parallel, ...selected] },
    ];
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
  process.env.VERIFY_GROUP = group;
  await runVerificationMain(createCiPhases(group));
}
