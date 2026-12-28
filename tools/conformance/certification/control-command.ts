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
  "tools/conformance/meta-conformance/negative-controls.ts",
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
