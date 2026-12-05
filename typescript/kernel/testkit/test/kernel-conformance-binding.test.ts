import { expect, test } from "bun:test";

import type { RuntimeBackend } from "@tuvren/kernel-protocol";

import {
  createKernelConformanceBinding,
  KernelBindingConfigurationError,
} from "../src/index.ts";
import type {
  KernelBackendSubstrate,
  KernelConformanceBindingConfig,
  KernelMutantKernel,
} from "../src/index.ts";

const substrate = (
  claims: readonly string[],
  readServerClockMs?: KernelBackendSubstrate["readServerClockMs"]
): KernelBackendSubstrate => ({
  capabilities: claims,
  concurrentAttachment: true,
  durability: "process",
  implementationId: "invalid-clock-claim-probe",
  storageKind: "none",
  close: async () => {
    await Promise.resolve();
  },
  open: async () => {
    await Promise.resolve();
    throw new Error("substrate open is not reached");
  },
  provision: async () => await Promise.resolve({ storageRef: "memory-probe" }),
  release: async () => {
    await Promise.resolve();
  },
  ...(readServerClockMs === undefined ? {} : { readServerClockMs }),
});

const createKernel = (): KernelMutantKernel => {
  throw new Error("kernel construction is not reached");
};

test("rejects a server-clock capability claim without a substrate reader", () => {
  expect(() =>
    createKernelConformanceBinding({
      adapterId: "invalid-clock-claim-probe",
      createKernel,
      substrate: substrate(["clock.backend-server"], undefined),
    })
  ).toThrow(KernelBindingConfigurationError);
});

test("rejects a shared-backend profile claim without a substrate reader", () => {
  expect(() =>
    createKernelConformanceBinding({
      adapterId: "invalid-shared-backend-probe",
      createKernel,
      profiles: ["kernel.shared-backend"],
      substrate: substrate([], undefined),
    })
  ).toThrow(KernelBindingConfigurationError);
});

test("accepts a server-clock claim when the substrate supplies a reader", () => {
  expect(() =>
    createKernelConformanceBinding({
      adapterId: "valid-clock-claim-probe",
      createKernel,
      substrate: substrate(
        ["clock.backend-server"],
        async () => await Promise.resolve(1)
      ),
    })
  ).not.toThrow();
});

const durableSubstrate = (
  overrides: Partial<KernelBackendSubstrate> = {}
): KernelBackendSubstrate => ({
  ...substrate(["clock.backend-server"], async () => await Promise.resolve(1)),
  durability: "durable",
  implementationId: "durable-profile-probe",
  storageKind: "sqlite-directory",
  ...overrides,
});

const profilesFor = (
  config: Partial<KernelConformanceBindingConfig> & {
    substrate: KernelBackendSubstrate;
  }
): readonly string[] | undefined =>
  createKernelConformanceBinding({ createKernel, ...config }).initialize(
    "packet",
    "1.0.0"
  ).profiles;

test("derives kernel.process-crash only from a killable boundary", () => {
  expect(profilesFor({ substrate: durableSubstrate() })).not.toContain(
    "kernel.process-crash"
  );
  expect(
    profilesFor({
      processBoundary: { kind: "supervised" },
      substrate: durableSubstrate(),
    })
  ).toContain("kernel.process-crash");
  expect(() =>
    createKernelConformanceBinding({
      createKernel,
      profiles: ["kernel.process-crash"],
      substrate: durableSubstrate(),
    })
  ).toThrow(KernelBindingConfigurationError);
});

test("derives kernel.shared-backend only with an independent boundary, reader, concurrent attachment and server clock", () => {
  expect(profilesFor({ substrate: durableSubstrate() })).not.toContain(
    "kernel.shared-backend"
  );
  const independent = {
    kind: "host",
    description: "Independent runtimes",
    transport: "host" as const,
    start: async () => await Promise.reject(new Error("not started")),
    observeExit: async () => await Promise.reject(new Error("not observed")),
  };
  expect(
    profilesFor({
      substrate: durableSubstrate({ processBoundary: independent }),
    })
  ).toContain("kernel.shared-backend");
  const unsupported = [
    durableSubstrate({
      processBoundary: independent,
      concurrentAttachment: false,
    }),
    durableSubstrate({ processBoundary: independent, capabilities: [] }),
  ];
  for (const candidate of unsupported) {
    expect(profilesFor({ substrate: candidate })).not.toContain(
      "kernel.shared-backend"
    );
    expect(() =>
      createKernelConformanceBinding({
        createKernel,
        profiles: ["kernel.shared-backend"],
        substrate: candidate,
      })
    ).toThrow(KernelBindingConfigurationError);
  }
  expect(
    profilesFor({
      capabilities: [],
      substrate: durableSubstrate(),
    })
  ).not.toContain("kernel.shared-backend");
});

test("durable createInstance requires a storage reference unless managed provisioning is enabled", async () => {
  const provisioned: string[] = [];
  const candidate = durableSubstrate({
    provision: async () => {
      provisioned.push("one");
      return await Promise.resolve({ storageRef: "managed-one" });
    },
  });
  const strict = createKernelConformanceBinding({
    createKernel,
    substrate: candidate,
  });
  let rejected = "";
  try {
    await strict.createInstance();
  } catch (error: unknown) {
    rejected = error instanceof Error ? error.message : "";
  }
  expect(rejected).toContain("durable storageRef is required");
  expect(provisioned).toEqual([]);
  const managed = createKernelConformanceBinding({
    createKernel,
    managedStorageProvisioning: true,
    substrate: candidate,
  });
  const handle = await managed.createInstance();
  expect(provisioned).toEqual(["one"]);
  await managed.destroyInstance(handle);
});

test("advertises the backend SPI profile by default", () => {
  const candidate = substrate([]);
  expect(profilesFor({ substrate: candidate })).toEqual([
    "kernel.memory",
    "kernel.backend-spi",
  ]);
  expect(profilesFor({ substrate: candidate, capabilities: [] })).toEqual([
    "kernel.memory",
  ]);
});

test("rejects every explicit profile the substrate cannot back", () => {
  const unbacked: [string, Partial<KernelConformanceBindingConfig>][] = [
    ["kernel.persistent-reopen", { substrate: substrate([]) }],
    [
      "kernel.backend-spi.persistent-reopen",
      { substrate: substrate(["kernel.persistence.durable"]) },
    ],
    [
      "kernel.backend-spi.persistent-reopen",
      { substrate: durableSubstrate({ capabilities: [] }) },
    ],
    ["kernel.process-crash", { substrate: substrate([]) }],
    [
      "kernel.shared-backend",
      {
        substrate: substrate(
          ["clock.backend-server"],
          async () => await Promise.resolve(1)
        ),
      },
    ],
    ["kernel.backend-spi", { capabilities: [], substrate: substrate([]) }],
    ["kernel.unknown-profile", { substrate: substrate([]) }],
  ];
  for (const [profile, config] of unbacked) {
    expect(() =>
      createKernelConformanceBinding({
        createKernel,
        profiles: [profile],
        substrate: substrate([]),
        ...config,
      })
    ).toThrow(KernelBindingConfigurationError);
  }
});

test("accepts explicit profiles the substrate backs", () => {
  const candidate = durableSubstrate({
    capabilities: [
      "clock.backend-server",
      "kernel.backend-spi",
      "kernel.persistence.durable",
    ],
  });
  expect(
    profilesFor({
      processBoundary: { kind: "supervised" },
      profiles: [
        "kernel.memory",
        "kernel.persistent-reopen",
        "kernel.backend-spi",
        "kernel.backend-spi.persistent-reopen",
        "kernel.process-crash",
        "kernel.shared-backend",
      ],
      substrate: candidate,
    })
  ).toHaveLength(6);
});

const isKernelStub = (value: unknown): value is KernelMutantKernel =>
  typeof value === "object" && value !== null;

const createKernelStub = (): KernelMutantKernel => {
  const stub: unknown = Object.create(null);
  if (!isKernelStub(stub)) {
    throw new Error("kernel stub is unavailable");
  }
  return stub;
};

test("destroyInstance does not close a backend a server-clock switch already closed", async () => {
  const closes: string[] = [];
  const gate = Promise.withResolvers<undefined>();
  const closeStarted = Promise.withResolvers<undefined>();
  const fakeBackend: RuntimeBackend = {
    capabilities: () => ({ "thread.enumeration": false }),
    health: async () => await Promise.resolve({ ok: true as const }),
    transact: async () => await Promise.reject(new Error("unused")),
  };
  const candidate: KernelBackendSubstrate = {
    ...substrate(
      ["clock.backend-server"],
      async () => await Promise.resolve(1)
    ),
    close: async () => {
      closes.push("close");
      closeStarted.resolve(undefined);
      await gate.promise;
    },
    open: async () => await Promise.resolve({ backend: fakeBackend }),
  };
  const binding = createKernelConformanceBinding({
    createKernel: createKernelStub,
    substrate: candidate,
  });
  const handle = await binding.createInstance();
  await Promise.allSettled([
    binding.dispatch(
      "kernel.store.put",
      { blob: { $bytes: "cafe" } },
      {},
      handle
    ),
  ]);
  const switching = binding.dispatch(
    "kernel.clock.set",
    { domain: "backend", source: "server" },
    {},
    handle
  );
  await closeStarted.promise;
  const destroying = binding.destroyInstance(handle);
  await Bun.sleep(20);
  gate.resolve(undefined);
  await Promise.allSettled([switching]);
  await destroying;
  expect(closes).toEqual(["close"]);
});
