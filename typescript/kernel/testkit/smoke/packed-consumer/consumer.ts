import assert from "node:assert/strict";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  certify,
  createBackendCertification,
  createStoredObjectRecord,
} from "@tuvren/backend-testkit";
import type {
  BackendCertificationEvidence,
  BackendCertificationInventory,
} from "@tuvren/backend-testkit";
import { createNodeProcessBoundary } from "@tuvren/backend-testkit/node";
import type { RuntimeBackend } from "@tuvren/kernel-protocol";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { snapshotSubstrate } from "./backend.ts";

const profiles = [
  "kernel.memory",
  "kernel.backend-spi",
  "kernel.persistent-reopen",
  "kernel.process-crash",
];

const installedEntries = [
  "@tuvren/backend-testkit",
  "@tuvren/backend-testkit/node",
  "@tuvren/backend-memory",
  "@tuvren/backend-shared",
  "@tuvren/core",
  "@tuvren/kernel-protocol",
  "@tuvren/kernel-runtime",
];

const assertLocalResolution = async (): Promise<void> => {
  const modules = path.join(await realpath(process.cwd()), "node_modules");
  await Promise.all(
    installedEntries.map(async (name) => {
      const file = fileURLToPath(import.meta.resolve(name));
      assert.ok(
        file.startsWith(`${modules}${path.sep}`),
        `Nonlocal package entry: ${name}`
      );
      assert.equal(await realpath(file), file, `Linked package entry: ${name}`);
      const entry = await lstat(file);
      assert.ok(entry.isFile(), `Missing package entry: ${name}`);
    })
  );
};

const environment = {
  backendVersion: "1.0.0",
  fingerprint: "packed Node consumer using independently persisted snapshots",
  toolchainVersion: process.version,
};

const cancellation = new AbortController();
const stop = () => {
  cancellation.abort(new Error("Packed consumer smoke interrupted"));
};

const crashProfile = "kernel.process-crash";

const createConfig = (profile: string, badCode = false) => {
  const substrate = snapshotSubstrate(process.cwd(), badCode);
  return {
    createKernel: createRuntimeKernel,
    environment,
    substrate: {
      ...substrate,
      provision: async () => {
        cancellation.signal.throwIfAborted();
        return await substrate.provision();
      },
      ...(profile === crashProfile
        ? {
            processBoundary: createNodeProcessBoundary({
              entrypoint: new URL("child.ts", import.meta.url),
            }),
          }
        : {}),
    },
  };
};

const assertReopen = async (): Promise<void> => {
  const substrate = snapshotSubstrate(process.cwd());
  const storage = await substrate.provision();
  const sentinel = await createStoredObjectRecord(
    new TextEncoder().encode(crypto.randomUUID()),
    Date.now()
  );
  const attached = async <T>(
    work: (backend: RuntimeBackend) => Promise<T>
  ): Promise<T> => {
    const instance = await substrate.open(storage, {});
    try {
      return await work(instance.backend);
    } finally {
      await substrate.close(instance);
    }
  };
  try {
    await attached(async (backend) => {
      await backend.transact(async (tx) => {
        await tx.objects.put(sentinel);
      });
    });
    const restored = await attached(
      async (backend) =>
        await backend.transact(
          async (tx) => await tx.objects.get(sentinel.hash)
        )
    );
    assert.deepEqual(restored, sentinel);
  } finally {
    await substrate.release(storage);
  }
  process.stdout.write(
    "backend-testkit packed consumer recovered its sentinel after close and reopen\n"
  );
};

const object = (value: unknown): Record<string, unknown> => {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
  return { ...value };
};

const sequence = (value: unknown): readonly unknown[] => {
  assert.ok(Array.isArray(value));
  return value;
};

const assertProcessRecovery = (
  evidence: BackendCertificationEvidence
): void => {
  assert.ok(evidence.checkResults.length > 0);
  for (const { details, assertionResults, checkId } of evidence.checkResults) {
    const fault = object(details?.fault);
    const armed = object(sequence(fault.armed)[0]);
    const receipt = object(sequence(fault.receipts)[0]);
    const [processEvidence] = sequence(details?.processes);
    const epochs = sequence(object(processEvidence).epochs);
    assert.equal(epochs.length, 2, checkId);
    const terminated = object(epochs[0]);
    const replacement = object(epochs[1]);
    assert.equal(armed.mode, "block", checkId);
    assert.equal(typeof armed.token, "string", checkId);
    assert.equal(typeof armed.point, "string", checkId);
    assert.ok(typeof receipt.phase === "string", checkId);
    assert.deepEqual(fault.activations, [armed.token], checkId);
    assert.equal(receipt.token, armed.token, checkId);
    assert.equal(receipt.phase, armed.point, checkId);
    assert.equal(receipt.processEpoch, 1, checkId);
    assert.equal(terminated.epoch, receipt.processEpoch, checkId);
    assert.deepEqual(
      terminated.exit,
      { code: null, signal: "SIGKILL" },
      checkId
    );
    assert.ok(typeof terminated.pid === "number", checkId);
    assert.ok(typeof replacement.pid === "number", checkId);
    assert.notEqual(replacement.pid, terminated.pid, checkId);
    assert.equal(replacement.epoch, 2, checkId);
    assert.deepEqual(replacement.exit, { code: 0, signal: null }, checkId);
    for (const suffix of [".faultActivated", ".processExit"]) {
      assert.ok(
        assertionResults.some(
          ({ assertionId, status }) =>
            assertionId.endsWith(suffix) && status === "pass"
        ),
        checkId
      );
    }
    const observations = sequence(details?.traceObservations).map(object);
    const outcome = object(
      observations.find(({ stepId }) => stepId === "visibleMessages")?.outcome
    );
    assert.equal(outcome.kind, "result", checkId);
    const recovered = sequence(object(outcome.value).result);
    assert.ok(
      recovered.length > 0,
      `Missing recovered message observation in ${checkId}`
    );
    process.stdout.write(
      `backend-testkit packed consumer observed ${receipt.phase} receipt, SIGKILL of PID ${terminated.pid}, and sentinel recovery in PID ${replacement.pid}\n`
    );
  }
};

const assertCertificate = async (
  evidence: BackendCertificationEvidence,
  profile: string,
  declared: BackendCertificationInventory
): Promise<void> => {
  const { certificate, checkResults, digests, inventory } = evidence;
  const failures = checkResults.filter(({ status }) => status === "fail");
  assert.deepEqual(
    failures.map(({ checkId, assertionResults }) => ({
      checkId,
      failures: assertionResults.find(({ status }) => status === "fail"),
    })),
    [],
    profile
  );
  assert.equal(evidence.status, "pass", profile);
  assert.deepEqual(
    certificate,
    { profile, complete: true, status: "certified" },
    inventory.controls?.failure ?? profile
  );
  assert.equal(evidence.implementationId, "foreign-snapshot");
  assert.equal(evidence.implementationProvenance, "host-declared");
  if (profile === crashProfile) {
    assert.equal(evidence.transport, "stdio");
    assert.equal(evidence.processBoundary?.kind, "node-child-process");
  } else {
    assert.equal(evidence.transport, "in-process");
    assert.equal(evidence.processBoundary, undefined);
  }
  assert.equal(digests?.implementation, evidence.implementationId);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(evidence.adapterManifest))
  );
  assert.equal(digests?.adapterManifest, Buffer.from(digest).toString("hex"));
  assert.deepEqual(inventory.applicability, { status: "applicable" });
  assert.equal(inventory.profile, profile);
  assert.deepEqual(inventory.faultPoints, declared.faultPoints);
  assert.deepEqual(
    inventory.checks.map(({ checkId, status }) => ({ checkId, status })),
    declared.checks.map(({ checkId, status }) => ({ checkId, status }))
  );
  assert.deepEqual(
    checkResults.map(({ checkId }) => checkId).toSorted(),
    inventory.checks
      .filter(({ status }) => status === "applicable")
      .map(({ checkId }) => checkId)
      .toSorted()
  );
  assert.ok(checkResults.length > 0);
  const registers = object(
    JSON.parse(await readFile("authority-registers.json", "utf-8"))
  );
  assert.ok(
    Object.hasOwn(registers, profile),
    `Missing authority register for ${profile}`
  );
  const register = object(registers[profile]);
  const expected = Object.entries(register)
    .map(([claimId, reason]) => {
      assert.ok(typeof reason === "string" && reason.length > 0);
      return { claimId, reason };
    })
    .toSorted((a, b) => a.claimId.localeCompare(b.claimId));
  assert.ok(evidence.undetectedClaims !== undefined);
  assert.deepEqual(
    [...evidence.undetectedClaims].toSorted((a, b) =>
      a.claimId.localeCompare(b.claimId)
    ),
    expected,
    profile
  );
  assert.equal(evidence.controlRunExecution, "in-process");
  assert.match(evidence.negativeControlRunId ?? "", /^[0-9a-f]{64}$/u);
  assert.equal(inventory.controls?.referenceMemory, undefined);
  assert.equal(inventory.controls?.referenceMemoryFailure, undefined);
  const run = inventory.controls?.run;
  assert.ok(run !== undefined);
  assert.equal(run.control.adapter, evidence.implementationId);
  assert.equal(run.profile, profile);
  assert.equal(run.control.execution, "in-process");
  assert.equal(run.control.status, "pass");
  assert.equal(run.control.postBaseline?.status, "pass");
  assert.deepEqual(run.notRun, []);
  assert.ok(run.mutants.length > 0);
  for (const mutant of run.mutants) {
    assert.equal(mutant.outcome, "killed", mutant.mutantId);
    assert.ok(mutant.activated && mutant.activationCount > 0, mutant.mutantId);
    assert.ok(
      mutant.designatedFailures.length > 0 ||
        mutant.expectedRejection !== undefined,
      mutant.mutantId
    );
  }
  process.stdout.write(
    `backend-testkit packed consumer ${profile} passed ${checkResults.length} checks and killed ${run.mutants.length} controls\n`
  );
};

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
try {
  await assertLocalResolution();
  await assertReopen();
  for (const profile of profiles) {
    cancellation.signal.throwIfAborted();
    process.stdout.write(
      `backend-testkit packed consumer running ${profile}\n`
    );
    const certification = createBackendCertification(createConfig(profile));
    // oxlint-disable-next-line no-await-in-loop -- Pair the inventory with each sequential profile run.
    const declared = await certification.inventory({ profile });
    // oxlint-disable-next-line no-await-in-loop -- Run the complete inventory and its controls in one isolated lane.
    const evidence = await certification.certify({ profile });
    cancellation.signal.throwIfAborted();
    // oxlint-disable-next-line no-await-in-loop -- Verify each complete certificate and its control linkage.
    await assertCertificate(evidence, profile, declared);
    if (profile === crashProfile) {
      assertProcessRecovery(evidence);
    }
  }

  const spiProfile = "kernel.backend-spi";
  const rejected = await certify(createConfig(spiProfile, true), {
    profile: spiProfile,
  });
  cancellation.signal.throwIfAborted();
  assert.equal(rejected.status, "pass");
  assert.equal(rejected.certificate?.status, "uncertified");
  assert.equal(rejected.negativeControlRunId, undefined);
  const failedControl = rejected.inventory.controls;
  const unactivated = failedControl?.run?.mutants.find(
    ({ mutantId }) =>
      mutantId === "kernel.backend-spi.ignore-immutable-staged-result-rejection"
  );
  assert.ok(unactivated !== undefined);
  assert.equal(unactivated.activated, false);
  assert.equal(unactivated.outcome, "invalid");
  assert.ok(
    failedControl?.referenceMemory !== undefined ||
      failedControl?.referenceMemoryFailure !== undefined
  );
  process.stdout.write(
    "backend-testkit packed consumer withheld certification for a noncanonical control rejection\n"
  );
  process.stdout.write(
    `backend-testkit packed consumer certified ${profiles.join(" ")}\n`
  );
} finally {
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
}
