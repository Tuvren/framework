import {
  CONTROL_DRIVER,
  CONTROL_INVOCATION,
} from "../meta-conformance/control-invocation.js";
import type { ControlPartition } from "../meta-conformance/negative-control-config.js";

// Preloaded before any marked Bun test file, and imported before discovery.
const invocation = process.env[CONTROL_INVOCATION];
delete process.env[CONTROL_INVOCATION];

export const controlReportEnvironment = (): NodeJS.ProcessEnv => ({
  ...process.env,
  // Match Bun test's default without overriding an explicit runtime choice.
  NODE_ENV: process.env.NODE_ENV ?? "test",
  ...(invocation === undefined ? {} : { [CONTROL_INVOCATION]: invocation }),
});

const coreProfiles = [
  "kernel.memory",
  "kernel.backend-spi",
  "kernel.backend-spi.transaction-clock",
  "kernel.backend-spi.scope-removal",
  "kernel.backend-spi.reclamation",
  "kernel.backend-spi.thread-enumeration",
];

const durableProfiles = [
  "kernel.persistent-reopen",
  "kernel.process-crash",
  "kernel.shared-backend",
  ...coreProfiles,
  "kernel.backend-spi.persistent-reopen",
];

const testPartition = (consumer: string): ControlPartition | undefined => {
  if (
    consumer === "bundle" &&
    process.env.VERIFY_GROUP === "memory-certificates"
  ) {
    return "memory";
  }
  if (
    consumer === "durable" &&
    process.env.VERIFY_GROUP === "durable-certificates"
  ) {
    return "durable";
  }
};

export const controlReportCommand = (
  consumer: "bundle" | "durable" | "conformance",
  report: string,
  partition = testPartition(consumer)
): string[] => [
  CONTROL_DRIVER,
  ...(partition ? ["--ci-partition", partition] : []),
  ...(consumer === "conformance"
    ? []
    : [
        "--port",
        "kernel",
        ...(consumer === "bundle" ? coreProfiles : durableProfiles).flatMap(
          (profile) => ["--profile", profile]
        ),
      ]),
  "--report-out",
  report,
];
