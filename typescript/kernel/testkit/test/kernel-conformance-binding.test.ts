import { expect, test } from "bun:test";

import {
  createKernelConformanceBinding,
  KernelBindingConfigurationError,
} from "../src/index.ts";
import type {
  KernelBackendSubstrate,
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
