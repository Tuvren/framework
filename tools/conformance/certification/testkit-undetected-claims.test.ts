import { expect, test } from "bun:test";

import profiles from "../../../spec/conformance/kernel/profiles.json" with { type: "json" };
import {
  checkTestkitUndetectedClaims,
  testkitUndetectedClaimFailures,
} from "../../scripts/publish-registry.js";
import { createAuthorityTextDocumentFromText } from "../harness/core/authority-source.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import { loadCertificationAuthorityInput } from "./schema-validation.js";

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

const expectFailure = async (run: Promise<unknown>, message: string) => {
  let failure: unknown;
  try {
    await run;
  } catch (error: unknown) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain(message);
};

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

test("publication checks the real profile inventory and both missing and unknown register claims", async () => {
  const source = createRepositoryAuthoritySource();
  const original = await loadCertificationAuthorityInput(source);
  const registerPath = "spec/conformance/kernel/kernel-memory-undetected.json";
  const document = await source.readText(registerPath);
  const register = document.parseJson();
  if (
    typeof register !== "object" ||
    register === null ||
    Array.isArray(register)
  ) {
    throw new Error("invalid memory register");
  }
  const entries = Object.entries(register);
  const [first] = entries;
  if (first === undefined) {
    throw new Error("memory register has no gap");
  }
  const check = async (value: object) =>
    await checkTestkitUndetectedClaims({
      ...original,
      source: {
        ...source,
        readText: async (id) =>
          id === registerPath
            ? createAuthorityTextDocumentFromText(id, JSON.stringify(value))
            : await source.readText(id),
      },
    });
  await expectFailure(check(Object.fromEntries(entries.slice(1))), first[0]);
  await expectFailure(
    check({ ...register, "kernel.unknown": "OD-28: unknown claim" }),
    "kernel.unknown"
  );
  expect(await check(register)).toEqual([]);
  const optionalPath =
    "spec/conformance/kernel/kernel-backend-spi-transaction-clock-undetected.json";
  await expectFailure(
    checkTestkitUndetectedClaims({
      ...original,
      source: {
        ...source,
        readText: async (id) =>
          id === optionalPath
            ? createAuthorityTextDocumentFromText(
                id,
                JSON.stringify({ "kernel.optional.unknown": "unknown claim" })
              )
            : await source.readText(id),
      },
    }),
    "kernel.optional.unknown"
  );
});

test("publication rejects a profile that omits a plan claim", async () => {
  const source = createRepositoryAuthoritySource();
  const original = await loadCertificationAuthorityInput(source);
  const path = "spec/conformance/kernel/profiles.json";
  const document = structuredClone(profiles);
  const profile = document.profiles.find(
    (entry) => entry.profileId === "kernel.memory"
  );
  const claim = profile?.claimIds?.[0];
  if (profile === undefined || typeof claim !== "string") {
    throw new TypeError("missing memory profile claim");
  }
  profile.claimIds = profile.claimIds.slice(1);
  await expectFailure(
    checkTestkitUndetectedClaims({
      ...original,
      source: {
        ...source,
        readText: async (id) =>
          id === path
            ? createAuthorityTextDocumentFromText(id, JSON.stringify(document))
            : await source.readText(id),
      },
    }),
    claim
  );
});
