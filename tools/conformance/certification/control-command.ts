import {
  CONTROL_DRIVER,
  CONTROL_INVOCATION,
} from "../meta-conformance/control-invocation.js";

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

export const controlReportCommand = (
  consumer: "bundle" | "durable" | "conformance",
  report: string
): string[] => [
  CONTROL_DRIVER,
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
