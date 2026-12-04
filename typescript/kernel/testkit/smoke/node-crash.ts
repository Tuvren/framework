import { expect, test } from "bun:test";
import { pathToFileURL } from "node:url";

import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import {
  controlOutcomes,
  controlRunId,
} from "../../../../tools/conformance/harness/core/control-link.js";
import { sha256HexDigest } from "../../../../tools/conformance/harness/core/digest.js";
import type { ConformanceCheckResult } from "../../../../tools/conformance/harness/core/evidence.js";
import { assertConformanceEvidence } from "../../../../tools/scripts/lib/conformance-contract.js";
import {
  createPostgresKernelSubstrate,
  createSqliteKernelSubstrate,
} from "../../conformance-adapter/src/host-substrates.js";
import { createBackendCertificationWithControls } from "../src/lib/backend-certification.js";
import type { BackendControlRunContext } from "../src/lib/backend-certification.js";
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
        designatedAssertionsEvaluated: [crashAssertion],
        designatedFailures: [crashAssertion],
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
