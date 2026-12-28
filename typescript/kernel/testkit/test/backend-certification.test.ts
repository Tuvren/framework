// oxlint-disable-next-line eslint/max-classes-per-file -- Exercise both substrate and environment prototype getters.
import { describe, expect, test } from "bun:test";

import { createRuntimeKernel } from "@tuvren/kernel-runtime";
import { spawn } from "bun";

import controlAuthority from "../../../../spec/conformance/kernel/negative-controls.json" with { type: "json" };
import scopeIsolationPlan from "../../../../spec/conformance/kernel/plans/kernel-scope-isolation-syscall.json" with { type: "json" };
import { createAuthorityTextDocumentFromText } from "../../../../tools/conformance/harness/core/authority-source.js";
import {
  controlOutcomes,
  controlRunId,
} from "../../../../tools/conformance/harness/core/control-link.js";
import { assertConformanceEvidence } from "../../../../tools/scripts/lib/conformance-contract.js";
import { createSqliteKernelSubstrate } from "../../conformance-adapter/src/host-substrates.js";
import { certify, createBackendCertification } from "../src/index.js";
import { loadBackendCertificationAuthority } from "../src/lib/backend-certification-authority.js";
import { runBackendCertificationControls } from "../src/lib/backend-certification-controls.js";
import { createBackendCertificationWithControls } from "../src/lib/backend-certification.js";
import type { BackendControlRunContext } from "../src/lib/backend-certification.js";
import type {
  KernelBackendSubstrate,
  KernelSubstrateInstance,
  KernelSubstrateOpenOptions,
  KernelSubstrateStorage,
} from "../src/lib/kernel-binding-substrate.js";
import { withNodeFixture } from "./fixtures/build-node-fixture.js";
import { memoryCertificationConfig } from "./fixtures/certification-memory-substrate.js";

const memoryConfig = memoryCertificationConfig();
const memory = createBackendCertification(memoryConfig);
const scopeCheckId = "kernel.syscall.scope-isolation.own_content";
const scopePlan = {
  packetId: scopeIsolationPlan.packetId,
  planId: scopeIsolationPlan.planId,
  planVersion: scopeIsolationPlan.planVersion,
};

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

test("certification rejects missing and unknown gaps and stale claims proved by its controls", async () => {
  const authority = await loadBackendCertificationAuthority();
  const registerPath = "spec/conformance/kernel/kernel-memory-undetected.json";
  const document = await authority.input.source.readText(registerPath);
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
  const certification = (value: object) =>
    createBackendCertificationWithControls(
      memoryConfig,
      runBackendCertificationControls,
      undefined,
      async () =>
        await Promise.resolve({
          ...authority,
          input: {
            ...authority.input,
            source: {
              ...authority.input.source,
              readText: async (id) =>
                id === registerPath
                  ? createAuthorityTextDocumentFromText(
                      id,
                      JSON.stringify(value)
                    )
                  : await authority.input.source.readText(id),
            },
          },
        })
    );
  await expectFailure(
    certification(Object.fromEntries(entries.slice(1))).certify(),
    first[0]
  );
  await expectFailure(
    certification({ ...register, "kernel.unknown": "unknown claim" }).certify(),
    "kernel.unknown"
  );
  const detected = "kernel.syscall.round-trip.same-instance.object";
  const evidence = await certification({
    ...register,
    [detected]: "incorrectly recorded gap",
  }).certify();
  expect(evidence.certificate?.status).toBe("uncertified");
  expect(evidence.negativeControlRunId).toBeUndefined();
  expect(evidence.inventory.controls?.failure).toContain(
    `stale detected claims: ${detected}`
  );
}, 120_000);

test("certification rejects a profile that omits a plan claim", async () => {
  const authority = await loadBackendCertificationAuthority();
  const profile = authority.profiles.find(
    ({ profileId }) => profileId === "kernel.memory"
  );
  const claim = profile?.claimIds[0];
  if (profile === undefined || claim === undefined) {
    throw new Error("missing memory profile claim");
  }
  const modified = { ...profile, claimIds: profile.claimIds.slice(1) };
  const certification = createBackendCertificationWithControls(
    memoryConfig,
    undefined,
    undefined,
    async () =>
      await Promise.resolve({
        ...authority,
        profiles: authority.profiles.map((entry) =>
          entry === profile ? modified : entry
        ),
      })
  );
  await expectFailure(certification.certify(), claim);
});

test("class substrate lifecycle methods retain their original receiver", async () => {
  class ClassSubstrate implements KernelBackendSubstrate {
    readonly #delegate = memoryConfig.substrate;
    readonly calls: string[] = [];
    get implementationId() {
      return this.#delegate.implementationId;
    }
    get durability() {
      return this.#delegate.durability;
    }
    get storageKind() {
      return this.#delegate.storageKind;
    }
    get capabilities() {
      return this.#delegate.capabilities;
    }
    async provision() {
      this.calls.push("provision");
      return await this.#delegate.provision();
    }
    async open(
      storage: KernelSubstrateStorage,
      options: KernelSubstrateOpenOptions
    ) {
      this.calls.push("open");
      return await this.#delegate.open(storage, options);
    }
    async close(instance: KernelSubstrateInstance) {
      this.calls.push("close");
      await this.#delegate.close(instance);
    }
    async release(storage: KernelSubstrateStorage) {
      this.calls.push("release");
      await this.#delegate.release(storage);
    }
  }
  const substrate = new ClassSubstrate();
  const certification = createBackendCertification({
    ...memoryConfig,
    substrate,
  });
  const inventory = await certification.inventory();
  const selected = inventory.checks.find(({ checkId }) =>
    checkId.startsWith("kernel.syscall.")
  );
  if (selected === undefined) {
    throw new Error("missing check");
  }
  const result = await certification.certify({ checks: [selected.checkId] });
  expect(
    result.checkResults.find(({ checkId }) => checkId === selected.checkId)
      ?.status
  ).toBe("pass");
  expect(substrate.calls).toContain("provision");
  expect(substrate.calls).toContain("open");
  expect(substrate.calls).toContain("close");
  expect(substrate.calls).toContain("release");
});

test("certification requires and records declared environment evidence", async () => {
  let failure: unknown;
  try {
    await certify({ ...memoryConfig, environment: undefined });
  } catch (error: unknown) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("environment fingerprint");
  const { checks } = await memory.inventory();
  const [selected] = checks;
  if (selected === undefined) {
    throw new Error("missing check");
  }
  const result = await memory.certify({ checks: [selected.checkId] });
  expect(result.environment).toMatchObject(memoryConfig.environment ?? {});
});

test("certification snapshots prototype environment getters for evidence and completeness", async () => {
  class Environment {
    reads = 0;
    get toolchainVersion() {
      this.reads += 1;
      return "fixture runtime";
    }
    get backendVersion() {
      this.reads += 1;
      return "fixture backend";
    }
    get fingerprint() {
      this.reads += 1;
      return "fixture fingerprint";
    }
  }
  const environment = new Environment();
  const evidence = await createBackendCertificationWithControls(
    { ...memoryConfig, environment },
    interimMemoryReport
  ).certify();
  expect(environment.reads).toBe(3);
  expect(evidence.environment).toMatchObject({
    toolchainVersion: "fixture runtime",
    backendVersion: "fixture backend",
    fingerprint: "fixture fingerprint",
  });
  expect(evidence.certificate?.complete).toBe(true);
  expect(evidence.certificate?.status).toBe("certified");
  assertConformanceEvidence(evidence, "prototype environment evidence");
});

test("certification rejects missing and blank environment fields", async () => {
  for (const field of [
    "toolchainVersion",
    "backendVersion",
    "fingerprint",
  ] as const) {
    for (const invalid of ["missing", "blank", "non-string"] as const) {
      const environment = {
        toolchainVersion: "runtime",
        backendVersion: "backend",
        fingerprint: "fingerprint",
      };
      if (invalid === "missing") {
        Reflect.deleteProperty(environment, field);
      } else if (invalid === "blank") {
        environment[field] = "  ";
      } else {
        Reflect.set(environment, field, 42);
      }
      let failure: unknown;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Check each invalid declaration independently.
        await certify({ ...memoryConfig, environment });
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain("environment fingerprint");
    }
  }
});

test("boundary handshake failures are adapter protocol failures", async () => {
  const substrate = createSqliteKernelSubstrate();
  const certification = createBackendCertification({
    ...memoryConfig,
    substrate: {
      ...substrate,
      processBoundary: {
        kind: "host",
        description: "Test handshake failure",
        transport: "host",
        start: async () =>
          await Promise.reject(new TypeError("invalid initialize response")),
      },
    },
  });
  const result = await certification.certify({ checks: [scopeCheckId] });
  expect(
    result.checkResults.find(({ checkId }) => checkId === scopeCheckId)
  ).toMatchObject({
    status: "fail",
    assertionResults: [
      { assertionId: `${scopeCheckId}.setup`, status: "fail" },
    ],
    failure: { classification: "adapter_protocol" },
    details: { adapterId: result.adapterManifest.adapterId, ...scopePlan },
  });
});

await memory.register({ describe, test });

test("node:test registers every selected check and the inventory with zero skips", async () => {
  const inventory = await memory.inventory();
  expect(inventory.checks.every(({ status }) => status === "applicable")).toBe(
    true
  );
  await withNodeFixture(
    "certification-node-registration",
    async (node, entrypoint) => {
      const child = spawn({
        cmd: [node, "--test", "--test-reporter=tap", entrypoint],
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(
        exit,
        `${stdout
          .split("\n")
          .filter((line) => line.includes("not ok") || line.includes("error:"))
          .slice(0, 15)
          .join("\n")}\n${stderr}`
      ).toBe(0);
      expect(stdout).toContain(`# pass ${inventory.checks.length + 1}\n`);
      expect(stdout).toContain("# skipped 0\n");
    }
  );
}, 60_000);

test("filtered registration fails the inventory test", async () => {
  const { checks } = await memory.inventory();
  const [first] = checks;
  expect(first?.status).toBe("applicable");
  if (first === undefined) {
    throw new Error("the profile has no checks");
  }
  const registered = new Map<string, () => void | Promise<void>>();
  await memory.register(
    {
      // The host registration port accepts the runner's synchronous callbacks.
      // oxlint-disable-next-line promise/prefer-await-to-callbacks
      describe: (_name, register) => {
        register();
      },
      test: (name, run) => registered.set(name, run),
    },
    { checks: [first.checkId] }
  );
  expect([...registered.keys()]).toEqual([
    first.checkId,
    "certification inventory",
  ]);
  expect(registered.get("certification inventory")).toThrow(
    "inventory was filtered"
  );
});

test("a missing required capability fails the claimed profile without issuing a certificate", async () => {
  const result = await certify(
    {
      ...memoryConfig,
      substrate: {
        ...memoryConfig.substrate,
        capabilities: memoryConfig.substrate.capabilities.filter(
          (capability) => capability !== "kernel.barrier"
        ),
      },
    },
    { profile: "kernel.memory" }
  );
  expect(result.status).toBe("fail");
  expect(result.certificate?.complete).toBe(false);
  expect(
    result.inventory.checks.some(({ status }) => status === "not_applicable")
  ).toBe(true);
  expect(result.inventory.applicability).toEqual({
    status: "not_applicable",
    reason: "missing capabilities: kernel.barrier",
  });
});

test("a boundary without a forced-death reporter leaves kernel.process-crash unclaimable", async () => {
  const substrate = createSqliteKernelSubstrate();
  const certification = createBackendCertification({
    createKernel: createRuntimeKernel,
    environment: memoryConfig.environment,
    substrate: {
      ...substrate,
      processBoundary: {
        kind: "example",
        description: "Test boundary without forced death",
        transport: "host",
        start: async () => await Promise.reject(new Error("must not start")),
      },
    },
  });
  const inventory = await certification.inventory({
    profile: "kernel.process-crash",
  });
  expect(inventory.applicability).toEqual({
    status: "not_applicable",
    reason:
      "requires durable storage and a process boundary that reports forced death",
  });
  const evidence = await certification.certify({
    profile: "kernel.process-crash",
  });
  expect(evidence.status).toBe("fail");
  expect(evidence.checkResults).toHaveLength(1);
  expect(evidence.checkResults[0]?.checkId).toBe(
    "profile.kernel.process-crash.inventory"
  );
  expect(evidence.checkResults[0]?.details).toBeUndefined();
});

test("the public inventory reports the unreachable commit-outcome fault without failing memory or merging profiles", async () => {
  const evidence = await memory.certify();
  expect(evidence.status).toBe("pass");
  expect(
    evidence.checkResults.find(({ checkId }) => checkId === scopeCheckId)
  ).toMatchObject({
    status: "pass",
    details: { adapterId: evidence.adapterManifest.adapterId, ...scopePlan },
  });
  expect(evidence.certificate?.complete).toBe(true);
  expect(evidence.negativeControlRunId).toBeDefined();
  expect(evidence.controlRunExecution).toBe("in-process");
  expect(evidence.inventory.controls?.referenceMemory).toBeUndefined();
  expect(evidence.inventory.controls?.run?.control.postBaseline?.status).toBe(
    "pass"
  );
  const required = controlAuthority.controls
    .filter(({ profiles }) => profiles.includes("kernel.memory"))
    .map(({ mutantId }) => mutantId)
    .toSorted();
  expect(
    evidence.inventory.controls?.run?.mutants
      .filter(({ outcome }) => outcome === "killed")
      .map(({ mutantId }) => mutantId)
      .toSorted()
  ).toEqual(required);
  expect(evidence.inventory.faultPoints).toContainEqual({
    point: "commit-outcome-unknown",
    status: "unsupported",
    reason:
      "the RuntimeBackend transaction seam cannot observe this fault point",
  });
  const spi = await memory.inventory({ profile: "kernel.backend-spi" });
  expect(spi.applicability.status).toBe("applicable");
  expect(spi.checks.length).toBeGreaterThan(0);
  const memoryIds = new Set(
    evidence.inventory.checks.map(({ checkId }) => checkId)
  );
  expect(spi.checks.some(({ checkId }) => memoryIds.has(checkId))).toBe(false);
  expect(evidence.adapterManifest.protocol.transport).toBe("in-process");
  expect(evidence.adapterManifest.storage).toBe("host");
  assertConformanceEvidence(evidence, "portable memory certification evidence");
});

test("a host control setup failure withholds the certificate and runs reference memory only for diagnosis", async () => {
  const options = { profile: "kernel.backend-spi.transaction-clock" };
  const inventory = await memory.inventory(options);
  const baselineChecks = inventory.checks.filter(
    ({ status }) => status === "applicable"
  ).length;
  let provisions = 0;
  const substrate: KernelBackendSubstrate = {
    ...memoryConfig.substrate,
    provision: async () => {
      provisions += 1;
      if (provisions === baselineChecks + 1) {
        throw new Error("injected control provisioning failure");
      }
      return await memoryConfig.substrate.provision();
    },
  };
  const evidence = await certify({ ...memoryConfig, substrate }, options);
  expect(evidence.checkResults.every(({ status }) => status === "pass")).toBe(
    true
  );
  expect(evidence.certificate?.status).toBe("uncertified");
  expect(evidence.negativeControlRunId).toBeUndefined();
  expect(evidence.controlRunExecution).toBeUndefined();
  expect(evidence.inventory.controls?.run?.profile).toBe(options.profile);
  expect(evidence.inventory.controls?.run?.totals.invalid).toBe(1);
  expect(evidence.inventory.controls?.referenceMemory?.profile).toBe(
    "kernel.memory"
  );
  expect(evidence.inventory.controls?.referenceMemory?.totals.invalid).toBe(0);
  expect(
    evidence.inventory.controls?.referenceMemory?.totals.killed
  ).toBeGreaterThan(0);
});

const interimMemoryReport = async (
  { manifest, digests, profile, positiveResults }: BackendControlRunContext,
  omitObservedBranch = false
) => {
  const { implementation, adapterManifest, ...verifierDigests } = digests;
  const conditionalAssertions = positiveResults.flatMap(
    ({ assertionResults }) =>
      assertionResults.filter(
        ({ when, status }) => when === "applied" && status === "pass"
      )
  );
  expect(conditionalAssertions.length).toBeGreaterThan(0);
  const controls = new Map(
    controlAuthority.controls.map((control) => [control.mutantId, control])
  );
  const reports = [
    {
      mode: "enforcing",
      counted: true,
      profile: profile.profileId,
      control: {
        adapter: manifest.adapterId,
        execution: "in-process",
        status: "pass",
        conditionalAssertions: omitObservedBranch ? [] : conditionalAssertions,
        postBaseline: { status: "pass", conditionalAssertions },
      },
      findings: [],
      notRun: [],
      mutants: profile.negativeControls.map((mutantId) => {
        const control = controls.get(mutantId);
        if (control === undefined) {
          throw new Error(`missing control authority for ${mutantId}`);
        }
        return {
          mutantId,
          kind: control.kind,
          outcome: "killed",
          activated: true,
          expectedRejection: control.expectedRejection,
          designatedAssertionsEvaluated: control.designatedAssertions,
          designatedFailures: control.designatedAssertions,
          detectionChecks: control.claimIds,
        };
      }),
    },
  ];
  const identity = {
    profile: profile.profileId,
    status: "pass" as const,
    verifierDigests,
    adapters: [
      { adapter: manifest.adapterId, adapterManifest, implementation },
    ],
    outcomes: controlOutcomes(reports),
  };
  return {
    controlRun: { ...identity, id: await controlRunId(identity) },
    reports,
  };
};

test("certificate linkage requires the observed conditional branch only", async () => {
  const observed = await createBackendCertificationWithControls(
    memoryConfig,
    interimMemoryReport
  ).certify();
  expect(observed.certificate?.status).toBe("certified");
  expect(observed.negativeControlRunId).toBeDefined();
  expect(observed.controlRunExecution).toBe("in-process");
  expect(
    observed.checkResults.some(({ assertionResults }) =>
      assertionResults.some(({ when }) => when === "not_applied")
    )
  ).toBe(true);

  const missing = await createBackendCertificationWithControls(
    memoryConfig,
    async (context) => await interimMemoryReport(context, true)
  ).certify();
  expect(missing.certificate?.status).toBe("uncertified");
  expect(missing.negativeControlRunId).toBeUndefined();
});

test("the runner rejects an undelegated mismatching handshake and closes the child", async () => {
  await withNodeFixture(
    "certification-node-child",
    async (node, entrypoint) => {
      const { pathToFileURL } = await import("node:url");
      const { createNodeProcessBoundary } = await import("../src/node.js");
      const substrate = createSqliteKernelSubstrate();
      const delegate = createNodeProcessBoundary({
        entrypoint: pathToFileURL(entrypoint),
        executable: node,
        args: ["sqlite"],
      });
      let closed = false;
      const certification = createBackendCertification({
        ...memoryConfig,
        substrate: {
          ...substrate,
          processBoundary: {
            ...delegate,
            start: async (options) => {
              const supervisor = await delegate.start({
                ...options,
                validateHandshake: () => {},
              });
              return new Proxy(supervisor, {
                get(target, key, receiver) {
                  if (key === "client") {
                    return new Proxy(target.client, {
                      get(client, member, clientReceiver) {
                        if (member === "initialize") {
                          return async (packet: string, version: string) => ({
                            ...(await client.initialize(packet, version)),
                            adapterId: "mismatched-adapter",
                          });
                        }
                        const value: unknown = Reflect.get(
                          client,
                          member,
                          clientReceiver
                        );
                        return value;
                      },
                    });
                  }
                  if (key === "close") {
                    return async () => {
                      await target.close();
                      closed = target.current.exit !== undefined;
                    };
                  }
                  const value: unknown = Reflect.get(target, key, receiver);
                  return value;
                },
              });
            },
          },
        },
      });
      const inventory = await certification.inventory();
      const [check] = inventory.checks;
      if (check === undefined) {
        throw new Error("missing check");
      }
      const evidence = await certification.certify({ checks: [check.checkId] });
      expect(evidence.status).toBe("fail");
      expect(evidence.checkResults[0]?.failure?.classification).toBe(
        "adapter_protocol"
      );
      expect(closed).toBe(true);
    }
  );
}, 30_000);
