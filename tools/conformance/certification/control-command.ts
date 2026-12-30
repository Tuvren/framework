import {
  CONTROL_DRIVER,
  CONTROL_INVOCATION,
} from "../meta-conformance/control-invocation.js";
import { LIVE_CONTROL_PARTITIONS } from "../meta-conformance/negative-control-config.js";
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

type Consumer = "bundle" | "durable" | "conformance";

export const testPartition = (
  consumer: Consumer,
  group = process.env.VERIFY_GROUP
): ControlPartition | undefined =>
  LIVE_CONTROL_PARTITIONS.find(
    (id) =>
      group === `${id}-certificates` &&
      consumer === (id === "memory" ? "bundle" : "durable")
  );

export const controlReportCommand = (
  consumer: Consumer,
  report: string,
  partition = testPartition(consumer)
): string[] => [
  CONTROL_DRIVER,
  ...(partition ? ["--ci-partition", partition] : []),
  // Four profile batches can provision databases at once. Bound connection
  // bursts on the shared storage runner to two checks per batch.
  ...(partition === "durable-shared" ? ["--concurrency", "2"] : []),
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
