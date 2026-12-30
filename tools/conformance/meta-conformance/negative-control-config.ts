export const LIVE_CONTROL_PARTITIONS = [
  "memory",
  "durable-local",
  "durable-shared",
] as const;

export type ControlPartition =
  | (typeof LIVE_CONTROL_PARTITIONS)[number]
  | "durable";

interface ControlCapabilities {
  capabilities: readonly string[];
}

// The durable bundle contract exercises both storage models in one test.
export const controlPartition = (manifest: ControlCapabilities) =>
  manifest.capabilities.includes("kernel.persistence.durable")
    ? "durable"
    : "memory";

export const liveControlPartition = (manifest: ControlCapabilities) => {
  if (controlPartition(manifest) === "memory") {
    return "memory";
  }
  return manifest.capabilities.includes("kernel.shared-lease-clock")
    ? "durable-shared"
    : "durable-local";
};

export interface NegativeControlPortConfig {
  activationOperation: string;
  branchAdapters?: readonly string[];
  capabilities?: readonly string[];
  mutants?: readonly string[];
  unsupportedReasons?: Readonly<Record<string, string>>;
  controlAdapter: string;
  mutantAdapter: string;
  mutantEnv: string;
  packet: string;
  port: string;
  profile: string;
}

const kernel = {
  activationOperation: "kernel.mutant.activation",
  mutantEnv: "TUVREN_KERNEL_MUTANT",
  packet: "spec/kernel/authority-packet.json",
  port: "kernel",
};

const kernelSyscallAndCodec = ["kernel.syscall", "kernel.codec"] as const;
const kernelBackendSpi = ["kernel.backend-spi"] as const;
const spiTransactionClock = "kernel.backend-spi.transaction-clock";
const spiScopePurge = "kernel.backend-spi.scope-removal";

const durable = (
  backend: "sqlite" | "postgres",
  profile: string,
  capabilities: readonly string[] = kernelSyscallAndCodec
): NegativeControlPortConfig => ({
  ...kernel,
  controlAdapter: `typescript/kernel/conformance-adapter/adapter-${backend}.json`,
  mutantAdapter: `typescript/kernel/conformance-adapter/adapter-${backend}-mutant.json`,
  unsupportedReasons: {},
  capabilities,
  profile,
});

export const NEGATIVE_CONTROL_PORTS: readonly NegativeControlPortConfig[] = [
  {
    ...kernel,
    capabilities: kernelSyscallAndCodec,
    branchAdapters: [
      "typescript/kernel/conformance-adapter/adapter-postgres.json",
    ],
    controlAdapter: "typescript/kernel/conformance-adapter/adapter.json",
    mutantAdapter: "typescript/kernel/conformance-adapter/adapter-mutant.json",
    profile: "kernel.memory",
  },
  {
    ...kernel,
    controlAdapter: "rust/kernel-conformance-adapter/adapter.json",
    mutantAdapter: "rust/kernel-conformance-adapter/adapter-mutant.json",
    mutants: [
      "kernel.wrong-opaque-object-hash",
      "kernel.drop-uncommitted-staged-result-on-recovery",
      "kernel.delete-object-reachable-through-live-root",
    ],
    unsupportedReasons: {
      "kernel.round-trip.truncate-large-object":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.discard-schema-paths":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.rotate-manifest-segments":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.shift-thread-schema":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.shift-branch-thread":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.invent-parent-turn":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.drop-node-event":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.discard-interrupt-detail":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.shift-lease-owner":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.round-trip.rewind-run-step-index":
        "no Rust reproduction yet; this control decorates the TypeScript RuntimeBackend repository interface",
      "kernel.accept-duplicate-map-key": "no Rust reproduction yet; not run",
      "kernel.accept-float64-value": "no Rust reproduction yet; not run",
      "kernel.accept-indefinite-length-array":
        "no Rust reproduction yet; not run",
      "kernel.accept-indefinite-length-map":
        "no Rust reproduction yet; not run",
      "kernel.accept-indefinite-length-text-string":
        "no Rust reproduction yet; not run",
      "kernel.accept-non-minimal-length-head":
        "no Rust reproduction yet; not run",
      "kernel.accept-noncanonical-cbor": "no Rust reproduction yet; not run",
      "kernel.accept-stale-head-update": "no Rust reproduction yet; not run",
      "kernel.accept-stale-owner-after-takeover":
        "no Rust reproduction yet; not run",
      "kernel.accept-tagged-value": "no Rust reproduction yet; not run",
      "kernel.accept-trailing-bytes": "no Rust reproduction yet; not run",
      "kernel.accept-truncated-input": "no Rust reproduction yet; not run",
      "kernel.accept-unsafe-negint": "no Rust reproduction yet; not run",
      "kernel.accept-unsafe-uint": "no Rust reproduction yet; not run",
      "kernel.accept-unsorted-map-keys": "no Rust reproduction yet; not run",
      "kernel.append-phantom-thread-member":
        "no Rust reproduction yet; not run",
      "kernel.corrupt-branch-head-list": "no Rust reproduction yet; not run",
      "kernel.corrupt-node-walk-lineage": "no Rust reproduction yet; not run",
      "kernel.corrupt-own-scope-store-read":
        "no Rust reproduction yet; not run",
      "kernel.corrupt-schema-roundtrip": "no Rust reproduction yet; not run",
      "kernel.corrupt-tree-manifest": "no Rust reproduction yet; not run",
      "kernel.disorder-schema-paths": "no Rust reproduction yet; not run",
      "kernel.drop-canonical-map-entry": "no Rust reproduction yet; not run",
      "kernel.drop-consumed-staged-result-on-recovery":
        "no Rust reproduction yet; EPIC-DS owns dropping a consumed staged result on recovery",
      "kernel.fault-seam-never-fires": "no Rust reproduction yet; not run",
      "kernel.ignore-thread-list-cursor": "no Rust reproduction yet; not run",
      "kernel.invert-expired-run-membership":
        "no Rust reproduction yet; not run",
      "kernel.leak-sibling-scope-threads": "no Rust reproduction yet; not run",
      "kernel.lease-takeover-before-expiry":
        "no Rust reproduction yet; not run",
      "kernel.list-paused-run-as-expired": "no Rust reproduction yet; not run",
      "kernel.misreport-diff-schema-rejection":
        "no Rust reproduction yet; not run",
      "kernel.misreport-duplicate-path-rejection":
        "no Rust reproduction yet; not run",
      "kernel.misreport-event-object-rejection":
        "no Rust reproduction yet; not run",
      "kernel.misreport-required-path-rejection":
        "no Rust reproduction yet; not run",
      "kernel.misreport-step-order-rejection":
        "no Rust reproduction yet; not run",
      "kernel.never-sweep-eligible-objects":
        "no Rust reproduction yet; not run",
      "kernel.noncanonical-changed-paths-order":
        "no Rust reproduction yet; not run",
      "kernel.promote-staged-before-checkpoint":
        "no Rust reproduction yet; not run",
      "kernel.release-object-consumed-by-live-lineage":
        "no Rust reproduction yet; not run",
      "kernel.resolve-object-across-scopes":
        "no Rust reproduction yet; DS owns the scope-resolution mutant",
      "kernel.reverse-modify-transform-order":
        "no Rust reproduction yet; not run",
      "kernel.rewind-completed-step-on-recovery":
        "no Rust reproduction yet; EPIC-DS owns rewinding the last completed step on recovery",
      "kernel.shift-staged-result-timestamp":
        "no Rust reproduction yet; not run",
      "kernel.stale-preemption-empty-checkpoint":
        "no Rust reproduction yet; not run",
      "kernel.sweep-inside-grace-window": "no Rust reproduction yet; not run",
      "kernel.wrong-schema-record-hash": "no Rust reproduction yet; not run",
      "kernel.wrong-turn-node-record-hash": "no Rust reproduction yet; not run",
      "kernel.wrong-turn-tree-hash": "no Rust reproduction yet; not run",
    },
    profile: "kernel.memory",
  },
  durable("sqlite", "kernel.memory"),
  durable("postgres", "kernel.memory"),
  durable("sqlite", "kernel.persistent-reopen"),
  durable("postgres", "kernel.persistent-reopen"),
  durable("sqlite", "kernel.backend-spi.persistent-reopen", kernelBackendSpi),
  durable("postgres", "kernel.backend-spi.persistent-reopen", kernelBackendSpi),
  durable("sqlite", "kernel.process-crash"),
  durable("postgres", "kernel.process-crash"),
  durable("postgres", "kernel.shared-backend"),
  ...[
    { profile: "kernel.backend-spi", capabilities: kernelBackendSpi },
    { profile: spiTransactionClock, capabilities: [spiTransactionClock] },
    { profile: spiScopePurge, capabilities: [spiScopePurge] },
    {
      profile: "kernel.backend-spi.reclamation",
      capabilities: kernelBackendSpi,
    },
    {
      profile: "kernel.backend-spi.thread-enumeration",
      capabilities: kernelBackendSpi,
    },
  ].flatMap(({ profile, capabilities }) => [
    {
      ...kernel,
      controlAdapter: "typescript/kernel/conformance-adapter/adapter.json",
      mutantAdapter:
        "typescript/kernel/conformance-adapter/adapter-mutant.json",
      capabilities,
      profile,
    },
    durable("sqlite", profile, capabilities),
    durable("postgres", profile, capabilities),
  ]),
];
