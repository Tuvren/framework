import { expect, test } from "bun:test";
import { pathToFileURL } from "node:url";

import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { JsonRpcAdapterClient } from "../../../../tools/conformance/harness/adapter-client.js";
import {
  controlOutcomes,
  controlRunId,
} from "../../../../tools/conformance/harness/core/control-link.js";
import { sha256HexDigest } from "../../../../tools/conformance/harness/core/digest.js";
import type { ConformanceCheckResult } from "../../../../tools/conformance/harness/core/evidence.js";
import type {
  StepExecutionHostExit,
  StepExecutionSupervisor,
} from "../../../../tools/conformance/harness/core/step-execution.js";
import { assertConformanceEvidence } from "../../../../tools/scripts/lib/conformance-contract.js";
import {
  createPostgresKernelSubstrate,
  createSqliteKernelSubstrate,
} from "../../conformance-adapter/src/host-substrates.js";
import { createBackendCertificationWithControls } from "../src/lib/backend-certification.js";
import type { BackendControlRunContext } from "../src/lib/backend-certification.js";
import type { KernelSubstrateProcessBoundary } from "../src/lib/kernel-binding-substrate.js";
import { createNodeProcessBoundary } from "../src/node.js";
import { withNodeFixture } from "../test/fixtures/build-node-fixture.js";

const crashAssertion =
  "kernel.syscall.process-crash.before_commit.pendingNode.1.resultField";

// Isolate certificate linkage from the implementation-matched controls supplied by the release lane.
const interimCrashControlReport = async ({
  digests,
  profile,
  manifest,
}: BackendControlRunContext) => {
  const { implementation, adapterManifest, ...verifierDigests } = digests;
  const assertion =
    profile.profileId === "kernel.backend-spi.transaction-clock"
      ? "kernel.backend-spi.transaction-now.1.resultField"
      : crashAssertion;
  const reports = [
    {
      mode: "enforcing",
      counted: true,
      profile: profile.profileId,
      control: {
        adapter: manifest.adapterId,
        execution: "in-process",
        status: "pass",
        postBaseline: { status: "pass" },
      },
      findings: [],
      notRun: [],
      mutants: profile.negativeControls.map((mutantId) => ({
        mutantId,
        kind: "implementation",
        outcome: "killed",
        activated: true,
        designatedAssertionsEvaluated: [assertion],
        designatedFailures: [assertion],
      })),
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const list = (value: unknown): readonly unknown[] => {
  if (!Array.isArray(value)) {
    throw new TypeError("expected a receipt or process list");
  }
  return value;
};

const assertCrashReceipt = (check: ConformanceCheckResult): void => {
  const { fault, processes } = check.details ?? {};
  if (!isRecord(fault)) {
    throw new TypeError("missing fault details");
  }
  const [armed] = list(fault.armed);
  const [receipt] = list(fault.receipts);
  if (!isRecord(armed) || !isRecord(receipt)) {
    throw new TypeError("missing fault arming or receipt");
  }
  expect(armed.mode).toBe("block");
  expect(typeof armed.token).toBe("string");
  expect(typeof armed.point).toBe("string");
  expect(fault.activations).toEqual([armed.token]);
  expect(receipt.token).toBe(armed.token);
  expect(receipt.phase).toBe(armed.point);
  expect(receipt.processEpoch).toBe(1);

  const [primary] = list(processes);
  if (!isRecord(primary)) {
    throw new TypeError("missing primary process");
  }
  const epochs = list(primary.epochs);
  expect(epochs).toHaveLength(2);
  const [terminated, recovered] = epochs;
  if (!isRecord(terminated) || !isRecord(recovered)) {
    throw new TypeError("missing terminated and replacement process epochs");
  }
  expect(typeof terminated.pid).toBe("number");
  expect(typeof recovered.pid).toBe("number");
  expect(terminated.pid).not.toBe(recovered.pid);
  expect(terminated.epoch).toBe(receipt.processEpoch);
  expect(terminated.exit).toEqual({ code: null, signal: "SIGKILL" });
  expect(recovered.epoch).toBe(2);
  expect(recovered.exit).toEqual({ code: 0, signal: null });

  for (const suffix of [".faultActivated", ".processExit"]) {
    expect(
      check.assertionResults.some(
        ({ assertionId, status }) =>
          assertionId.endsWith(suffix) && status === "pass"
      )
    ).toBe(true);
  }
};

// This test boundary uses a real child as an independent host runtime, but
// exposes an opaque runtime identity and observes the native exit separately.
const hostBoundary = (
  nodeBoundary: KernelSubstrateProcessBoundary,
  mode:
    | "normal"
    | "silent"
    | "early"
    | "soft"
    | "wrong-runtime"
    | "reused-runtime"
    | "reused-fork-runtime"
    | "bad-next-handshake"
    | "missing-fork-runtime" = "normal",
  onForkClose?: () => void
): KernelSubstrateProcessBoundary => {
  let handshakes = 0;
  const wrap = (
    supervisor: StepExecutionSupervisor,
    forked = false
  ): StepExecutionSupervisor => {
    const identities = new Map<number, string>();
    const runtimeId = (epoch: number) => {
      let id = identities.get(epoch);
      if (id === undefined) {
        id =
          mode === "reused-runtime" || mode === "reused-fork-runtime"
            ? "same-runtime"
            : crypto.randomUUID();
        identities.set(epoch, id);
      }
      return id;
    };
    const epoch = (value: StepExecutionSupervisor["current"]) => ({
      epoch: value.epoch,
      runtimeId:
        mode === "missing-fork-runtime" && forked
          ? undefined
          : runtimeId(value.epoch),
    });
    return {
      get client() {
        const { client } = supervisor;
        if (mode !== "bad-next-handshake") {
          return client;
        }
        return new Proxy(client, {
          get(target, property, receiver) {
            if (property === "initialize") {
              return async (packet: string, version: string) => {
                const declaration = await target.initialize(packet, version);
                handshakes += 1;
                return handshakes === 1
                  ? declaration
                  : { ...declaration, adapterId: "wrong-adapter" };
              };
            }
            const value: unknown = Reflect.get(target, property, receiver);
            return value;
          },
        });
      },
      get current() {
        return epoch(supervisor.current);
      },
      get history() {
        return supervisor.history.map(epoch);
      },
      fork: async () => wrap(await supervisor.fork(), true),
      kill: async () => {
        await supervisor.kill();
      },
      respawn: async () => {
        await supervisor.respawn();
      },
      restart: async () => {
        await supervisor.restart();
      },
      frames: () => supervisor.frames(),
      stderr: () => supervisor.stderr(),
      latestClient: () => supervisor.latestClient(),
      close: async () => {
        await supervisor.close();
        if (
          forked &&
          (mode === "missing-fork-runtime" || mode === "reused-fork-runtime")
        ) {
          onForkClose?.();
          throw new Error("fork cleanup fixture failure");
        }
      },
    };
  };
  return {
    kind: "observed-host-runtime",
    description: "Independent host runtime with native exit observation",
    transport: "host",
    start: async (options) => wrap(await nodeBoundary.start(options)),
    kill: async (supervisor) => {
      const { epoch } = supervisor.current;
      await supervisor.kill();
      return { epoch };
    },
    observeExit: async (supervisor) => {
      const { epoch, runtimeId } = supervisor.current;
      const { client } = supervisor;
      if (
        runtimeId === undefined ||
        !(client instanceof JsonRpcAdapterClient)
      ) {
        throw new Error("missing native supervisor");
      }
      if (mode === "early") {
        return {
          epoch,
          runtimeId,
          disposition: "hard-terminated",
          nativeExit: { requestOnly: true },
        };
      }
      if (mode === "silent") {
        // oxlint-disable-next-line promise/avoid-new -- Model a supervisor that never emits an exit event.
        return await new Promise<StepExecutionHostExit>(() => {
          // Intentionally remain pending.
        });
      }
      const exit = await client.terminationStatus(30_000);
      if (exit === undefined) {
        throw new Error("native exit was not observed");
      }
      if (exit.code === null && exit.signal === "SIGKILL") {
        return {
          epoch,
          runtimeId: mode === "wrong-runtime" ? "different-runtime" : runtimeId,
          disposition: mode === "soft" ? "clean" : "hard-terminated",
          nativeExit: exit,
        };
      }
      if (exit.code === 0 && exit.signal === null) {
        return { epoch, runtimeId, disposition: "clean", nativeExit: exit };
      }
      throw new Error("unexpected native exit");
    },
  };
};

test.each([
  [
    "sqlite",
    "kernel.process-crash",
    "kernel.syscall.process-crash.before_commit",
  ],
  [
    "sqlite",
    "kernel.persistent-reopen",
    "kernel.syscall.reopen.close_reopen_checkpoint",
  ],
  ["postgres", "kernel.shared-backend", "kernel.syscall.shared_writer.race"],
] as const)(
  "rejects a mismatching handshake after starting a %s runtime",
  async (backend, profile, checkId) => {
    await withNodeFixture(
      "certification-node-child",
      async (node, entrypoint) => {
        const substrate =
          backend === "sqlite"
            ? createSqliteKernelSubstrate()
            : createPostgresKernelSubstrate();
        const boundary = hostBoundary(
          createNodeProcessBoundary({
            entrypoint: pathToFileURL(entrypoint),
            executable: node,
            args: [backend],
          }),
          "bad-next-handshake"
        );
        const certification = createBackendCertificationWithControls({
          createKernel: createRuntimeKernel,
          environment: {
            toolchainVersion: process.version,
            backendVersion: "workspace",
            fingerprint: "handshake fixture",
          },
          substrate: { ...substrate, processBoundary: boundary },
        });
        const evidence = await certification.certify({
          profile,
          checks: [checkId],
        });
        expect(
          evidence.checkResults.find((check) => check.checkId === checkId)
            ?.status
        ).toBe("fail");
        expect(JSON.stringify(evidence.checkResults)).toContain(
          "wrong-adapter"
        );
      }
    );
  },
  60_000
);

test("clean-only host observations support non-crash checks and reject crash applicability", async () => {
  await withNodeFixture(
    "certification-node-child",
    async (node, entrypoint) => {
      const substrate = createSqliteKernelSubstrate();
      const { kill: _kill, ...boundary } = hostBoundary(
        createNodeProcessBoundary({
          entrypoint: pathToFileURL(entrypoint),
          executable: node,
          args: ["sqlite"],
        })
      );
      const certification = createBackendCertificationWithControls(
        {
          createKernel: createRuntimeKernel,
          environment: {
            toolchainVersion: "fixture runtime",
            backendVersion: "workspace",
            fingerprint: "clean host fixture",
          },
          substrate: { ...substrate, processBoundary: boundary },
        },
        interimCrashControlReport
      );
      const crash = await certification.inventory({
        profile: "kernel.process-crash",
      });
      expect(crash.applicability.status).toBe("not_applicable");
      const evidence = await certification.certify({
        profile: "kernel.backend-spi.transaction-clock",
      });
      expect(evidence.status).toBe("pass");
      expect(evidence.certificate?.complete).toBe(true);
      expect(evidence.certificate?.status).toBe("certified");
      expect(evidence.checkResults.length).toBeGreaterThan(0);
      for (const check of evidence.checkResults) {
        expect(check.status).toBe("pass");
        const [primary] = list(check.details?.processes);
        if (!isRecord(primary)) {
          throw new Error("missing host process");
        }
        const [epoch] = list(primary.epochs);
        if (!isRecord(epoch)) {
          throw new Error("missing host epoch");
        }
        expect(epoch.hostExit).toMatchObject({
          disposition: "clean",
          nativeExit: { code: 0, signal: null },
        });
      }
    }
  );
}, 60_000);

test.each(["missing-fork-runtime", "reused-fork-runtime"] as const)(
  "a fork with %s closes its child and retains the primary failure",
  async (mode) => {
    await withNodeFixture(
      "certification-node-child",
      async (node, entrypoint) => {
        let childCloses = 0;
        const substrate = createPostgresKernelSubstrate();
        const boundary = hostBoundary(
          createNodeProcessBoundary({
            entrypoint: pathToFileURL(entrypoint),
            executable: node,
            args: ["postgres"],
          }),
          mode,
          () => {
            childCloses += 1;
          }
        );
        const certification = createBackendCertificationWithControls({
          createKernel: createRuntimeKernel,
          environment: {
            toolchainVersion: "fixture runtime",
            backendVersion: "workspace",
            fingerprint: "fork cleanup fixture",
          },
          substrate: { ...substrate, processBoundary: boundary },
        });
        const evidence = await certification.certify({
          profile: "kernel.shared-backend",
          checks: ["kernel.syscall.shared_writer.race"],
        });
        const check = evidence.checkResults.find(
          ({ checkId }) => checkId === "kernel.syscall.shared_writer.race"
        );
        expect(check?.status).toBe("fail");
        expect(childCloses).toBe(1);
        expect(JSON.stringify(check)).toContain("fresh runtime identity");
        expect(JSON.stringify(check)).toContain("fork cleanup fixture failure");
      }
    );
  },
  60_000
);

test("a crash step fails explicitly if host termination becomes unavailable", async () => {
  await withNodeFixture(
    "certification-node-child",
    async (node, entrypoint) => {
      const substrate = createSqliteKernelSubstrate();
      const base = hostBoundary(
        createNodeProcessBoundary({
          entrypoint: pathToFileURL(entrypoint),
          executable: node,
          args: ["sqlite"],
        })
      );
      let available = true;
      const boundary: KernelSubstrateProcessBoundary = {
        ...base,
        get kill() {
          return available ? base.kill : undefined;
        },
        start: async (options) => {
          const started = await base.start(options);
          available = false;
          return started;
        },
      };
      const certification = createBackendCertificationWithControls({
        createKernel: createRuntimeKernel,
        environment: {
          toolchainVersion: "fixture runtime",
          backendVersion: "workspace",
          fingerprint: "unavailable termination fixture",
        },
        substrate: { ...substrate, processBoundary: boundary },
      });
      const evidence = await certification.certify({
        profile: "kernel.process-crash",
        checks: ["kernel.syscall.process-crash.before_commit"],
      });
      expect(evidence.checkResults[0]?.status).toBe("fail");
      expect(JSON.stringify(evidence.checkResults[0])).toContain(
        "the host boundary cannot perform hard termination"
      );
    }
  );
}, 60_000);

test("host termination is observed independently and retains native exit evidence", async () => {
  await withNodeFixture(
    "certification-node-child",
    async (node, entrypoint) => {
      const substrate = createSqliteKernelSubstrate();
      const boundary = hostBoundary(
        createNodeProcessBoundary({
          entrypoint: pathToFileURL(entrypoint),
          executable: node,
          args: ["sqlite"],
        })
      );
      const certification = createBackendCertificationWithControls(
        {
          createKernel: createRuntimeKernel,
          environment: {
            toolchainVersion: process.version,
            backendVersion: "workspace",
            fingerprint: "host observation fixture",
          },
          substrate: { ...substrate, processBoundary: boundary },
        },
        interimCrashControlReport
      );
      const evidence = await certification.certify({
        profile: "kernel.process-crash",
      });
      expect(evidence.status).toBe("pass");
      expect(evidence.certificate?.status).toBe("certified");
      expect(evidence.transport).toBe("host");
      for (const check of evidence.checkResults) {
        const [primary] = list(check.details?.processes);
        if (!isRecord(primary)) {
          throw new Error("missing host process");
        }
        const [dead, fresh] = list(primary.epochs);
        if (!isRecord(dead) || !isRecord(fresh)) {
          throw new Error("missing host epochs");
        }
        expect(dead.pid).toBeUndefined();
        expect(dead.runtimeId).not.toBe(fresh.runtimeId);
        expect(dead.hostExit).toMatchObject({
          disposition: "hard-terminated",
          nativeExit: { code: null, signal: "SIGKILL" },
        });
        expect(fresh.hostExit).toMatchObject({
          disposition: "clean",
          nativeExit: { code: 0, signal: null },
        });
      }
    }
  );
}, 180_000);

test("host crash rejects request-only, soft, mismatched, and reused identities", async () => {
  await withNodeFixture(
    "certification-node-child",
    async (node, entrypoint) => {
      for (const mode of [
        "silent",
        "early",
        "soft",
        "wrong-runtime",
        "reused-runtime",
      ] as const) {
        const substrate = createSqliteKernelSubstrate();
        const boundary = hostBoundary(
          createNodeProcessBoundary({
            entrypoint: pathToFileURL(entrypoint),
            executable: node,
            args: ["sqlite"],
          }),
          mode
        );
        const certification = createBackendCertificationWithControls(
          {
            createKernel: createRuntimeKernel,
            environment: {
              toolchainVersion: process.version,
              backendVersion: "workspace",
              fingerprint: "host rejection fixture",
            },
            substrate: { ...substrate, processBoundary: boundary },
          },
          interimCrashControlReport
        );
        // Keep one isolated process and storage resource active per rejection case.
        // oxlint-disable-next-line eslint/no-await-in-loop
        const evidence = await certification.certify({
          profile: "kernel.process-crash",
          checks: ["kernel.syscall.process-crash.before_commit"],
        });
        const check = evidence.checkResults.find(
          ({ checkId }) =>
            checkId === "kernel.syscall.process-crash.before_commit"
        );
        expect(check?.status, mode).toBe("fail");
        expect(evidence.certificate?.status, mode).toBe("uncertified");
      }
    }
  );
}, 180_000);

test("SQLite and PostgreSQL Node child deaths match durable fault receipts", async () => {
  await withNodeFixture(
    "certification-node-child",
    async (node, entrypoint) => {
      const backends = [
        ["sqlite", createSqliteKernelSubstrate()],
        ["postgres", createPostgresKernelSubstrate()],
      ] as const;
      await Promise.all(
        backends.map(async ([backend, substrate]) => {
          const certification = createBackendCertificationWithControls(
            {
              createKernel: createRuntimeKernel,
              environment: {
                toolchainVersion: process.version,
                backendVersion: "workspace",
                fingerprint: `node crash fixture: ${backend}`,
              },
              substrate: {
                ...substrate,
                processBoundary: createNodeProcessBoundary({
                  entrypoint: pathToFileURL(entrypoint),
                  executable: node,
                  args: [backend],
                }),
              },
            },
            interimCrashControlReport
          );
          const evidence = await certification.certify({
            profile: "kernel.process-crash",
          });
          expect(
            evidence.status,
            JSON.stringify(
              evidence.checkResults
                .filter(({ status }) => status !== "pass")
                .map(({ checkId, assertionResults }) => [
                  checkId,
                  assertionResults.find(({ status }) => status === "fail")
                    ?.message,
                ])
            )
          ).toBe("pass");
          expect(evidence.checkResults).toHaveLength(4);
          for (const check of evidence.checkResults) {
            assertCrashReceipt(check);
          }
          assertConformanceEvidence(
            evidence,
            `${backend} process certification evidence`
          );
          expect(evidence.certificate?.status).toBe("certified");
          expect(evidence.implementationId).toBe(substrate.implementationId);
          expect(evidence.digests?.implementation).toBe(
            substrate.implementationId
          );
          expect(evidence.digests?.adapterManifest).toBe(
            await sha256HexDigest(
              new TextEncoder().encode(JSON.stringify(evidence.adapterManifest))
            )
          );
          expect(evidence.negativeControlRunId).toMatch(/^[0-9a-f]{64}$/u);
          expect(evidence.transport).toBe("stdio");
          expect(evidence.processBoundary?.kind).toBe("node-child-process");
          expect(evidence.implementationProvenance).toBe("host-declared");
        })
      );
    }
  );
}, 180_000);
