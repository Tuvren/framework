import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  createKernelConformanceBinding,
  KernelBindingConfigurationError,
  KernelBindingProtocolError,
} from "@tuvren/backend-testkit";
import type { KernelBackendSubstrate } from "@tuvren/backend-testkit";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { createMemoryKernelSubstrate } from "../../../../typescript/kernel/conformance-adapter/src/host-substrates.ts";
import {
  decorateBackend,
  decorateTransactions,
} from "../../../../typescript/kernel/testkit/src/lib/kernel-mutant-backend.ts";
import { validateAdapterDefinition } from "../../adapter-protocol/protocol-contract.ts";
import {
  readClaimedProfiles,
  readProfileAuthority,
} from "../../certification/profile.ts";
import {
  evaluateCertificationRules,
  parseOperationCatalog,
} from "../../plan-compiler/certification-rules.ts";
import type { ConformancePlan } from "../../plan-compiler/index.ts";
import { readPath } from "../core/assertion-path.ts";
import { selectChecks } from "../core/check-selection.ts";
import { createSerializedInProcessAdapterSession } from "../core/in-process-adapter-transport.ts";
import { assertProfileClaimInventory } from "../core/profile.ts";
import { kernelOperationCatalog } from "../generated/authority/index.ts";
import { readAdapterManifest, readPlans } from "../run-plans.ts";
import { runScheduledChecks } from "../run.ts";

const CORE_SPI = "kernel.backend-spi";
const TRANSACTION_CLOCK = "kernel.backend-spi.transaction-clock";
const SCOPE_PURGE = "kernel.backend-spi.scope-removal";
const RECLAMATION = "kernel.reclamation";
const THREAD_ENUMERATION = "kernel-protocol.thread.enumeration";
const optionalCapabilities = new Set([
  TRANSACTION_CLOCK,
  SCOPE_PURGE,
  RECLAMATION,
  THREAD_ENUMERATION,
]);

const omitOptionalMembers = (
  base: KernelBackendSubstrate,
  capabilities = base.capabilities.filter(
    (capability) => !optionalCapabilities.has(capability)
  )
): KernelBackendSubstrate => ({
  ...base,
  capabilities,
  open: async (storage, options) => {
    const opened = await base.open(storage, options);
    const wrapped = decorateTransactions(
      opened.backend,
      ({ now: _now, threads, ...tx }) => {
        const { list: _list, ...requiredThreads } = threads;
        return { ...tx, threads: requiredThreads };
      }
    );
    const {
      getScopeState: _state,
      beginScopeClosure: _close,
      retireScope: _retire,
      purgeScope: _purgeScope,
      reclaim: _reclaim,
      ...backend
    } = wrapped;
    return {
      ...opened,
      backend: {
        ...backend,
        capabilities: () => ({ "thread.enumeration": false }),
      },
    };
  },
});

const createSpiFixture = async (
  customize: (base: KernelBackendSubstrate) => KernelBackendSubstrate = (
    base
  ) => base
) => {
  const binding = createKernelConformanceBinding({
    createKernel: createRuntimeKernel,
    substrate: customize(createMemoryKernelSubstrate()),
  });
  const instance = await binding.createInstance();
  const dispatch = async (operation: string, input: object = {}) =>
    await binding.dispatch(`kernel.${operation}`, input, undefined, instance);
  return {
    binding,
    instance,
    dispatch,
    destroy: async () => {
      await binding.destroyInstance(instance);
    },
    open: async () => {
      const opened = await dispatch("backend.transaction.open");
      if (
        opened.kind !== "result" ||
        typeof opened.value !== "object" ||
        opened.value === null ||
        !("result" in opened.value)
      ) {
        throw new TypeError("expected a backend transaction open observation");
      }
      const { result } = opened.value;
      if (
        typeof result !== "object" ||
        result === null ||
        !("transactionHandle" in result) ||
        typeof result.transactionHandle !== "string"
      ) {
        throw new TypeError("expected a backend transaction handle");
      }
      return { transactionHandle: result.transactionHandle };
    },
  };
};

test("double open, stale handles, and backend calls in a transaction are protocol errors", async () => {
  const { dispatch, destroy, open } = await createSpiFixture();
  try {
    const handle = await open();
    const missing = { transactionHandle: "missing" };
    const attempts = [
      dispatch("backend.transaction.open"),
      dispatch("backend.transaction.commit", missing),
      dispatch("backend.transaction.abort", missing),
      dispatch("backend.objects.get", { ...missing, hash: "0".repeat(64) }),
      dispatch("backend.health"),
      dispatch("backend.reclaim"),
      dispatch("backend.getScopeState"),
      dispatch("backend.beginScopeClosure"),
      dispatch("backend.retireScope"),
      dispatch("backend.purgeScope"),
      dispatch("backend.transaction.probeReentrancy", { action: "transact" }),
    ];
    await Promise.all(
      attempts.map(async (attempt) => {
        await rejects(attempt, KernelBindingProtocolError);
      })
    );
    await dispatch("backend.transaction.abort", handle);
    await rejects(dispatch("backend.transaction.commit", handle), {
      code: "backend_transaction_state",
    });
  } finally {
    await destroy();
  }
});

test("wrapped rollback requests produce a closed abort result", async () => {
  const { dispatch, destroy, open } = await createSpiFixture((base) => ({
    ...base,
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          transact: async (work) => {
            try {
              return await opened.backend.transact(work);
            } catch (error: unknown) {
              throw new Error("transaction rolled back", { cause: error });
            }
          },
        }),
      };
    },
  }));
  try {
    expect(await dispatch("backend.transaction.abort", await open())).toEqual({
      kind: "result",
      value: { result: { outcome: "aborted" } },
    });
  } finally {
    await destroy();
  }
});

test("kernel syscalls and a server-clock switch reject while the backend transaction is open", async () => {
  const { binding, dispatch, destroy, instance, open } = await createSpiFixture(
    (base) => ({
      ...base,
      capabilities: [...base.capabilities, "clock.backend-server"],
      readServerClockMs: async () => await Promise.resolve(100),
    })
  );
  try {
    await open();
    await rejects(
      dispatch("store.has", { hash: "0".repeat(64) }),
      KernelBindingProtocolError
    );
    await rejects(
      binding.setClock({
        domain: "backend",
        instance,
        source: "server",
      }),
      KernelBindingProtocolError
    );
  } finally {
    await destroy();
  }
});

test("a failed rollback still closes the backend and releases owned storage", async () => {
  const teardown: string[] = [];
  const { destroy, open } = await createSpiFixture((base) => ({
    ...base,
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          transact: async (work) => {
            try {
              return await opened.backend.transact(work);
            } catch {
              teardown.push("rollback failed");
              throw new Error("backend rollback failure");
            }
          },
        }),
      };
    },
    close: async (instance) => {
      teardown.push("closed");
      await base.close(instance);
    },
    release: async (storage) => {
      teardown.push("released");
      await base.release(storage);
    },
  }));
  await open();
  await destroy();
  expect(teardown).toEqual(["rollback failed", "closed", "released"]);
});

test("optional backend methods can be absent while core SPI operations remain usable", async () => {
  const { dispatch, destroy, open } =
    await createSpiFixture(omitOptionalMembers);
  try {
    const handle = await open();
    const unsupported = {
      kind: "result",
      value: { result: { outcome: "unsupported" } },
    } as const;
    expect(await dispatch("backend.transaction.now", handle)).toEqual(
      unsupported
    );
    expect(await dispatch("backend.threads.list", handle)).toEqual(unsupported);
    expect(await dispatch("backend.transaction.commit", handle)).toEqual({
      kind: "result",
      value: { result: { outcome: "committed" } },
    });
    expect(await dispatch("backend.getScopeState")).toEqual(unsupported);
    expect(await dispatch("backend.beginScopeClosure")).toEqual(unsupported);
    expect(await dispatch("backend.retireScope")).toEqual(unsupported);
    expect(await dispatch("backend.purgeScope")).toEqual(unsupported);
    expect(await dispatch("backend.reclaim")).toEqual(unsupported);
    expect(
      await dispatch("backend.transaction.probeReentrancy", {
        action: "purgeScope",
      })
    ).toEqual(unsupported);
    expect(await dispatch("backend.health")).toEqual({
      kind: "result",
      value: { result: { ok: true } },
    });
  } finally {
    await destroy();
  }
});

test("the probe reports a rejection from the selected native action", async () => {
  const entries: string[] = [];
  const { dispatch, destroy } = await createSpiFixture((base) => ({
    ...base,
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          reclaim: async () => {
            entries.push("reclaim");
            return await Promise.reject(
              new Error("native rejection without a nested-transaction code")
            );
          },
        }),
      };
    },
  }));
  try {
    const outcome = await dispatch("backend.transaction.probeReentrancy", {
      action: "reclaim",
    });
    expect({ entries, outcome }).toEqual({
      entries: ["reclaim"],
      outcome: { kind: "result", value: { result: { outcome: "rejected" } } },
    });
  } finally {
    await destroy();
  }
});

const readSpiFailure = (outcome: { kind: string; value?: unknown }): object => {
  if (
    outcome.kind !== "result" ||
    typeof outcome.value !== "object" ||
    outcome.value === null ||
    !("result" in outcome.value) ||
    typeof outcome.value.result !== "object" ||
    outcome.value.result === null ||
    !("error" in outcome.value.result)
  ) {
    throw new TypeError("expected a native repository failure");
  }
  return outcome.value.result;
};

test("commit after a catalogued write rejection rolls back and returns the original error", async () => {
  const { dispatch, destroy, open } = await createSpiFixture();
  const bytes = "00ff80";
  const hash = createHash("sha256").update(bytes, "hex").digest("hex");
  const record = {
    byteLength: 3,
    bytes: { $bytes: bytes },
    createdAtMs: 1,
    hash,
    mediaType: "application/octet-stream",
  };
  try {
    const handle = await open();
    expect(
      await dispatch("backend.objects.put", { ...handle, record })
    ).toMatchObject({ kind: "result" });
    const rejected = await dispatch("backend.objects.put", {
      ...handle,
      record: { ...record, mediaType: "application/example" },
    });
    expect(rejected).toMatchObject({
      kind: "result",
      value: {
        result: {
          outcome: "rejected",
          error: { code: "immutable_record_conflict" },
        },
      },
    });
    await rejects(dispatch("backend.objects.has", { ...handle, hash }), {
      code: "backend_transaction_state",
    });
    expect(await dispatch("backend.transaction.commit", handle)).toEqual({
      kind: "result",
      value: {
        result: {
          ...readSpiFailure(rejected),
          outcome: "rolledBack",
        },
      },
    });
    const next = await open();
    expect(await dispatch("backend.objects.has", { ...next, hash })).toEqual({
      kind: "result",
      value: { result: false },
    });
    await dispatch("backend.transaction.commit", next);
  } finally {
    await destroy();
  }
});

test.each([false, true])(
  "grades a catalogued invariant rejection (as an operation error envelope: %s)",
  async (returnErrorEnvelope) => {
    const operation = "kernel.backend.branches.set";
    const code = "branch_head_lateral_move";
    const checkId = "kernel.backend-spi.reject.lateral-branch-move";
    const catalog = parseOperationCatalog(
      kernelOperationCatalog.parseJson(),
      kernelOperationCatalog.id
    );
    const operationEntry = catalog.operations.get(operation);
    expect(operationEntry?.invariantRejections).toContain(code);
    expect(operationEntry?.errors).not.toContain(code);

    const plan: ConformancePlan = {
      applicability: { capabilities: [CORE_SPI] },
      checks: [
        {
          assertions: [
            { equals: code, field: "$.adapterError.code", kind: "stateField" },
          ],
          checkId,
          operation,
        },
      ],
      packetId: catalog.packetId,
      planId: "invariant-rejection-envelope",
      planVersion: "1.0.0",
    };
    expect(
      evaluateCertificationRules(plan, catalog).some(
        (finding) =>
          finding.checkId === checkId && finding.rule === "observation-path"
      )
    ).toBe(true);

    const manifest = await readAdapterManifest(
      "typescript/kernel/conformance-adapter/adapter.json"
    );
    const plans = await readPlans(manifest, { packets: [], plans: [] });
    const { applicable } = selectChecks(plans, manifest, {
      capabilities: [CORE_SPI],
      checks: [checkId],
    });
    expect(applicable).toHaveLength(1);

    const binding = createKernelConformanceBinding({
      adapterId: manifest.adapterId,
      createKernel: createRuntimeKernel,
      profiles: manifest.profiles,
      substrate: createMemoryKernelSubstrate(),
    });
    const rejectedWrites: object[] = [];
    const [result] = await runScheduledChecks(
      manifest,
      applicable,
      1,
      (id) => `invariant-rejection:${id}`,
      true,
      undefined,
      () =>
        createSerializedInProcessAdapterSession({
          adapter: {
            ...binding,
            async dispatch(operationId, input, controls, instance) {
              const outcome = await binding.dispatch(
                operationId,
                input,
                controls,
                instance
              );
              if (
                operationId === operation &&
                outcome.kind === "result" &&
                readPath(outcome.value, "$.result.outcome") === "rejected"
              ) {
                rejectedWrites.push(readSpiFailure(outcome));
                if (returnErrorEnvelope) {
                  return {
                    kind: "error",
                    error: { code, message: "native rejection" },
                  };
                }
              }
              return outcome;
            },
          },
          timeoutMs: 30_000,
          validateDefinition: validateAdapterDefinition,
        }).session
    );
    expect(rejectedWrites).toHaveLength(1);
    expect(readPath(rejectedWrites[0], "$.outcome")).toBe("rejected");
    expect(readPath(rejectedWrites[0], "$.error.code")).toBe(code);
    expect(typeof readPath(rejectedWrites[0], "$.error.message")).toBe(
      "string"
    );
    if (returnErrorEnvelope) {
      expect(result?.checkResult.status).toBe("fail");
      expect(result?.checkResult.assertionResults).toContainEqual({
        assertionId: `${checkId}.nativeError`,
        message: `${operation} emitted undeclared native error ${code}`,
        status: "fail",
      });
    } else {
      expect(result?.checkResult.status).toBe("pass");
    }
  }
);

for (const member of [
  "getScopeState",
  "beginScopeClosure",
  "retireScope",
  "purgeScope",
] as const) {
  test(`a Scope removal declaration requires ${member} independently`, async () => {
    const { dispatch, destroy } = await createSpiFixture((base) => ({
      ...base,
      open: async (storage, options) => {
        const opened = await base.open(storage, options);
        const backend = decorateBackend(opened.backend, {});
        Reflect.deleteProperty(backend, member);
        return { ...opened, backend };
      },
    }));
    try {
      await rejects(
        dispatch("backend.health"),
        KernelBindingConfigurationError
      );
      await rejects(
        dispatch("backend.getScopeState"),
        KernelBindingConfigurationError
      );
    } finally {
      await destroy();
    }
  });
}

test("the binding forwards native Scope state and premature retirement errors", async () => {
  const { dispatch, destroy } = await createSpiFixture();
  try {
    expect(await dispatch("backend.retireScope")).toMatchObject({
      kind: "error",
      error: { code: "scope_not_closing" },
    });
    expect(await dispatch("backend.getScopeState")).toEqual({
      kind: "result",
      value: { result: "open" },
    });
  } finally {
    await destroy();
  }
});

for (const capability of optionalCapabilities) {
  test(`an opened backend must implement its ${capability} declaration`, async () => {
    const { dispatch, destroy } = await createSpiFixture((base) =>
      omitOptionalMembers(base, [CORE_SPI, capability])
    );
    try {
      await rejects(
        dispatch("backend.health"),
        KernelBindingConfigurationError
      );
    } finally {
      await destroy();
    }
  });
}

test("a nested call pending at the probe deadline reports blocked", async () => {
  const { promise: pendingReclaim } = Promise.withResolvers<never>();
  const { dispatch, destroy } = await createSpiFixture((base) => ({
    ...base,
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          reclaim: async () => await pendingReclaim,
        }),
      };
    },
  }));
  try {
    expect(
      await dispatch("backend.transaction.probeReentrancy", {
        action: "reclaim",
      })
    ).toEqual({
      kind: "result",
      value: { result: { outcome: "blocked" } },
    });
  } finally {
    await destroy();
  }
});

test("a backend with no optional SPI members passes normal core profile selection", async () => {
  const base = await readAdapterManifest(
    "typescript/kernel/conformance-adapter/adapter.json"
  );
  const substrate = omitOptionalMembers(createMemoryKernelSubstrate());
  const manifest = {
    ...base,
    capabilities: [...substrate.capabilities],
    profiles: [CORE_SPI],
  };
  const plans = await readPlans(manifest, { packets: [], plans: [] });
  const profiles = await readClaimedProfiles(
    manifest,
    manifest.authorityPackets
  );
  const authority = await readProfileAuthority(manifest.authorityPackets);
  const [profile] = profiles;
  if (profile?.profileId !== CORE_SPI) {
    throw new Error("expected the core SPI profile");
  }
  assertProfileClaimInventory(profile, plans, authority);
  const { applicable } = selectChecks(plans, manifest, {
    capabilities: [CORE_SPI],
    checks: [],
  });
  expect(
    [
      ...new Set(
        applicable.flatMap(
          ({ compiledCheck }) => compiledCheck.check.claimIds ?? []
        )
      ),
    ].toSorted()
  ).toEqual([...profile.claimIds].toSorted());
  const results = await runScheduledChecks(
    manifest,
    applicable,
    1,
    (id) => `core-spi:${id}`,
    true,
    undefined,
    () =>
      createSerializedInProcessAdapterSession({
        adapter: createKernelConformanceBinding({
          adapterId: manifest.adapterId,
          createKernel: createRuntimeKernel,
          profiles: manifest.profiles,
          substrate,
        }),
        timeoutMs: 30_000,
        validateDefinition: validateAdapterDefinition,
      }).session
  );
  expect(results).toHaveLength(applicable.length);
  expect(
    results
      .filter(({ checkResult }) => checkResult.status !== "pass")
      .map(({ checkResult }) => checkResult)
  ).toEqual([]);
});

const countTransactions = (
  base: KernelBackendSubstrate,
  counter: { transactions: number }
): KernelBackendSubstrate => ({
  ...base,
  open: async (storage, options) => {
    const opened = await base.open(storage, options);
    return {
      ...opened,
      backend: decorateBackend(opened.backend, {
        transact: async (work) => {
          counter.transactions += 1;
          return await opened.backend.transact(work);
        },
      }),
    };
  },
});

test("optional members are validated on the first SPI dispatch, not for syscall-only instances", async () => {
  const undeclared = { transactions: 0 };
  const declared = { transactions: 0 };
  const baseline = await createSpiFixture((base) =>
    countTransactions(omitOptionalMembers(base), undeclared)
  );
  const fixture = await createSpiFixture((base) =>
    countTransactions(base, declared)
  );
  try {
    const hash = "0".repeat(64);
    await baseline.dispatch("store.has", { hash });
    await fixture.dispatch("store.has", { hash });
    expect(declared.transactions).toBe(undeclared.transactions);
    await fixture.dispatch("backend.health");
    expect(declared.transactions).toBe(undeclared.transactions + 1);
    await fixture.dispatch("backend.health");
    expect(declared.transactions).toBe(undeclared.transactions + 1);
  } finally {
    await baseline.destroy();
    await fixture.destroy();
  }
});

test("a transient failure of the member validation is retried while a configuration failure is kept", async () => {
  const transient = new Error("connection reset");
  let failuresLeft = 1;
  const flaky = await createSpiFixture((base) => ({
    ...base,
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          transact: async (work) => {
            if (failuresLeft > 0) {
              failuresLeft -= 1;
              throw transient;
            }
            return await opened.backend.transact(work);
          },
        }),
      };
    },
  }));
  const counter = { transactions: 0 };
  const misconfigured = await createSpiFixture((base) =>
    countTransactions(
      omitOptionalMembers(base, [CORE_SPI, TRANSACTION_CLOCK]),
      counter
    )
  );
  try {
    await rejects(flaky.dispatch("backend.health"), transient);
    const retried = await flaky.dispatch("backend.health");
    expect(retried.kind).toBe("result");
    await rejects(
      misconfigured.dispatch("backend.health"),
      KernelBindingConfigurationError
    );
    const afterFirst = counter.transactions;
    await rejects(
      misconfigured.dispatch("backend.health"),
      KernelBindingConfigurationError
    );
    expect(counter.transactions).toBe(afterFirst);
  } finally {
    await flaky.destroy();
    await misconfigured.destroy();
  }
});

test("teardown bounds a substrate close that hangs after a blocked probe", async () => {
  const teardown: string[] = [];
  const { promise: neverSettles } = Promise.withResolvers<never>();
  const { dispatch, destroy } = await createSpiFixture((base) => ({
    ...base,
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          reclaim: async () => await neverSettles,
        }),
      };
    },
    close: async () => {
      teardown.push("close requested");
      await neverSettles;
    },
    release: async (storage) => {
      teardown.push("released");
      await base.release(storage);
    },
  }));
  expect(
    await dispatch("backend.transaction.probeReentrancy", {
      action: "reclaim",
    })
  ).toEqual({
    kind: "result",
    value: { result: { outcome: "blocked" } },
  });
  await destroy();
  expect(teardown).toEqual(["close requested", "released"]);
});

const holdValidation = () => {
  const gate = Promise.withResolvers<undefined>();
  const entered = Promise.withResolvers<undefined>();
  const calls = { close: 0, transact: 0 };
  const customize = (base: KernelBackendSubstrate): KernelBackendSubstrate => ({
    ...base,
    capabilities: [...base.capabilities, "clock.backend-server"],
    close: async (instance) => {
      calls.close += 1;
      await base.close(instance);
    },
    open: async (storage, options) => {
      const opened = await base.open(storage, options);
      return {
        ...opened,
        backend: decorateBackend(opened.backend, {
          transact: async (work) => {
            calls.transact += 1;
            if (calls.transact === 1) {
              entered.resolve(undefined);
              await gate.promise;
            }
            return await opened.backend.transact(work);
          },
        }),
      };
    },
    readServerClockMs: async () => await Promise.resolve(100),
  });
  return { calls, customize, entered: entered.promise, gate };
};

test("destroying an instance while member validation is pending opens no native transaction", async () => {
  const held = holdValidation();
  const { dispatch, destroy } = await createSpiFixture(held.customize);
  const opening = dispatch("backend.transaction.open");
  const outcome = opening.then(
    () => "opened",
    (error: unknown) => (error instanceof Error ? error.message : "")
  );
  await held.entered;
  const destroying = destroy();
  await delay(10);
  held.gate.resolve(undefined);
  await destroying;
  expect(await outcome).toContain("live adapter instance");
  expect(held.calls.transact).toBe(1);
});

test("a server-clock switch waits for a pending open, refuses to close over its transaction, and rejects dispatches during the transition", async () => {
  const held = holdValidation();
  const { binding, dispatch, destroy, instance } = await createSpiFixture(
    held.customize
  );
  try {
    const opening = dispatch("backend.transaction.open");
    await held.entered;
    const switching = binding
      .setClock({ domain: "backend", instance, source: "server" })
      .then(
        () => "switched",
        (error: unknown) =>
          error instanceof KernelBindingProtocolError ? error.code : "other"
      );
    await delay(10);
    await rejects(dispatch("backend.health"), {
      code: "adapter_instance_busy",
    });
    await rejects(dispatch("store.has", { hash: "0".repeat(64) }), {
      code: "adapter_instance_busy",
    });
    held.gate.resolve(undefined);
    expect(await switching).toBe("backend_transaction_state");
    expect(held.calls.close).toBe(0);
    const opened = await opening;
    if (
      opened.kind !== "result" ||
      typeof opened.value !== "object" ||
      opened.value === null ||
      !("result" in opened.value)
    ) {
      throw new TypeError("expected an open transaction");
    }
    expect(opened.value.result).toHaveProperty("transactionHandle");
    expect(
      await dispatch("backend.transaction.abort", opened.value.result as object)
    ).toEqual({ kind: "result", value: { result: { outcome: "aborted" } } });
    await binding.setClock({ domain: "backend", instance, source: "server" });
    expect(held.calls.close).toBe(1);
  } finally {
    await destroy();
  }
});

test("kernel codec and fault controls reject while a backend transaction is open, including on durable instances", async () => {
  const memory = createMemoryKernelSubstrate();
  const binding = createKernelConformanceBinding({
    createKernel: createRuntimeKernel,
    managedStorageProvisioning: true,
    substrate: { ...memory, durability: "durable" },
  });
  const instance = await binding.createInstance();
  try {
    const dispatch = async (operation: string, input: object = {}) =>
      await binding.dispatch(`kernel.${operation}`, input, undefined, instance);
    const opened = await dispatch("backend.transaction.open");
    const attempts = [
      dispatch("codec.encode", { record: { $bytes: "00" } }),
      dispatch("fault.arm", {
        mode: "throw",
        occurrence: 1,
        point: "before-commit",
        selector: {},
      }),
    ];
    for (const attempt of attempts) {
      await rejects(attempt, { code: "backend_transaction_state" });
    }
    if (
      opened.kind !== "result" ||
      typeof opened.value !== "object" ||
      opened.value === null ||
      !("result" in opened.value)
    ) {
      throw new TypeError("expected an open transaction");
    }
    await dispatch("backend.transaction.abort", opened.value.result as object);
    expect(
      await dispatch("codec.encode", { record: { $bytes: "00" } })
    ).toMatchObject({ kind: "result" });
  } finally {
    await binding.destroyInstance(instance);
  }
});
