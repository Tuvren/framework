import { expect, test } from "bun:test";

import { testkitUndetectedClaimFailures } from "../../scripts/publish-registry.js";

const decisions = {
  decisions: [
    { id: "OD-10", status: "closed" },
    { id: "OD-15", status: "open" },
  ],
};

const emptyRegisters = () =>
  new Map<string, Record<string, string>>([
    ["kernel.persistent-reopen", {}],
    ["kernel.process-crash", {}],
    ["kernel.shared-backend", {}],
    ["kernel.memory", {}],
    ["kernel.backend-spi", {}],
  ]);

test("publication admits empty testkit registers and remaining claims with closed rulings", () => {
  const registers = emptyRegisters();
  expect(testkitUndetectedClaimFailures(registers, decisions)).toEqual([]);
  registers.set("kernel.memory", { "memory.claim": "Deferred by OD-10." });
  registers.set("kernel.backend-spi", { "spi.claim": "Deferred by OD-10." });
  expect(testkitUndetectedClaimFailures(registers, decisions)).toEqual([]);
});

test("publication rejects durable gaps and memory or SPI claims without closed rulings", () => {
  const registers = emptyRegisters();
  registers.set("kernel.process-crash", {
    "crash.claim": "Deferred by OD-10.",
  });
  registers.set("kernel.memory", {
    "memory.claim": "Deferred by OD-15 and OD-99.",
  });
  registers.set("kernel.backend-spi", { "spi.claim": "Deferred." });
  expect(testkitUndetectedClaimFailures(registers, decisions)).toEqual([
    "kernel.process-crash must declare an empty undetected-claims register",
    "kernel.memory memory.claim cites OD-15, which is unknown or open",
    "kernel.memory memory.claim cites OD-99, which is unknown or open",
    "kernel.backend-spi spi.claim must cite a closed OD id",
  ]);
});
