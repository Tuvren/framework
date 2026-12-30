import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { hashOpaqueObjectBytes } from "@tuvren/kernel-protocol";
import type {
  RuntimeBackend,
  RuntimeBackendTx,
  StoredObject,
} from "@tuvren/kernel-protocol";

import { captureErrorCode } from "./sql-transaction-guard.js";

type Backend = RuntimeBackend & { close?: () => Promise<void> };
type Open = (scope: string) => Backend;
type Failure = "before" | "after";

export const commitFault = () => {
  let armed: Failure | undefined;
  const fail = (phase: Failure): void => {
    if (armed === phase) {
      armed = undefined;
      throw new Error(`interrupted ${phase} commit`);
    }
  };
  return {
    arm: (phase: Failure): void => {
      armed = phase;
    },
    startPhase: (phase: string) => {
      if (phase === "write") {
        fail("before");
      }
      return (): void => {
        if (phase === "write") {
          fail("after");
        }
      };
    },
  };
};

const record = async (byte: number): Promise<StoredObject> => {
  const bytes = Uint8Array.of(byte);
  return {
    bytes,
    byteLength: bytes.length,
    createdAtMs: 1,
    hash: await hashOpaqueObjectBytes(bytes),
    mediaType: "application/octet-stream",
  };
};

const read = async (backend: Backend, object: StoredObject) =>
  await backend.transact(async (tx) => await tx.objects.get(object.hash));

const write = async (backend: Backend, object: StoredObject) => {
  await backend.transact(async (tx) => {
    await tx.objects.put(object);
  });
};

const assertFenced = async (backend: Backend, object: StoredObject) => {
  await rejects(write(backend, object), { code: "scope_write_closed" });
  strictEqual(await read(backend, object), null);
};

const checkEveryWriter = async (tx: RuntimeBackendTx): Promise<void> => {
  // Even an empty batch or clear and a malformed write must hit the fence
  // before validation, deduplication or a repository-specific early return.
  const writes = [
    tx.branches.set,
    tx.objects.put,
    tx.observeAnnotations.set,
    tx.orderedPathChunks.put,
    tx.runs.set,
    tx.schemas.put,
    tx.stagedResults.clearRun,
    tx.stagedResults.set,
    tx.threads.put,
    tx.turnNodes.put,
    tx.turns.set,
    tx.turnTreePaths.putMany,
    tx.turnTrees.put,
  ];
  const codes = await Promise.all(
    writes.map(
      async (invoke) =>
        await captureErrorCode(() => Reflect.apply(invoke, undefined, [[]]))
    )
  );
  deepStrictEqual(
    codes,
    writes.map(() => "scope_write_closed")
  );
};

const checkNested = async (backend: Backend, prefix: string): Promise<void> => {
  const attempts = await backend.transact(async () => {
    await Promise.resolve();
    const nested = Promise.all([
      captureErrorCode(async () => await backend.getScopeState?.()),
      captureErrorCode(async () => await backend.beginScopeClosure?.()),
      captureErrorCode(async () => await backend.retireScope?.()),
      captureErrorCode(async () => await backend.purgeScope?.()),
    ]);
    return {
      nested,
      observed: await Promise.race([nested, setImmediate(null)]),
    };
  });
  await attempts.nested;
  deepStrictEqual(
    attempts.observed,
    Array.from({ length: 4 }, () => `${prefix}_backend_nested_transaction`)
  );
};

export const checkScopeRaces = async (
  open: Open,
  prefix: string,
  waitForQueue: (count: number) => Promise<void> = async () => {
    await setImmediate();
  }
) => {
  const writer = open("race");
  const owner = open("race");
  const stale = open("race");
  const other = open("neighbor");
  const early = await record(1);
  const late = await record(2);
  const release = Promise.withResolvers<null>();
  try {
    strictEqual(await stale.getScopeState?.(), "open");
    strictEqual(await writer.getScopeState?.(), "open");
    await checkNested(owner, prefix);
    await rejects(async () => await owner.retireScope?.(), {
      code: "scope_not_closing",
    });
    strictEqual(await owner.getScopeState?.(), "open");
    await write(other, early);

    const entered = Promise.withResolvers<RuntimeBackendTx>();
    const first = stale.transact(async (tx) => {
      entered.resolve(tx);
      await release.promise;
      // The closer already has an independent caller queued. A descendant
      // must fail before joining that queue, even through another context.
      await other.transact(async () => {
        await Promise.resolve();
        const denied = { code: `${prefix}_backend_nested_transaction` };
        await rejects(read(owner, early), denied);
        await rejects(async () => await owner.reclaim?.(), denied);
        await rejects(async () => await owner.getScopeState?.(), denied);
        await rejects(async () => await owner.beginScopeClosure?.(), denied);
        await rejects(async () => await owner.retireScope?.(), denied);
        await rejects(async () => await owner.purgeScope?.(), denied);
      });
      await tx.objects.put(early);
    });
    const escaped = await entered.promise;
    const close = owner.beginScopeClosure?.();
    ok(close);
    await waitForQueue(1);
    let admitted = false;
    const next = captureErrorCode(async () => {
      await writer.transact(async (tx) => {
        admitted = true;
        await tx.objects.put(late);
      });
    });
    try {
      await waitForQueue(2);
      await write(other, late);
      strictEqual(admitted, false);
    } finally {
      release.resolve(null);
    }
    deepStrictEqual(await Promise.all([first, close, next]), [
      undefined,
      "closing",
      "scope_write_closed",
    ]);
    strictEqual(admitted, true);
    strictEqual(
      await captureErrorCode(async () => {
        await escaped.objects.put(late);
      }),
      `${prefix}_backend_inactive_transaction_handle`
    );
    strictEqual(await stale.getScopeState?.(), "closing");
    deepStrictEqual(await read(owner, early), early);
    await assertFenced(stale, late);
    await stale.transact(checkEveryWriter);
    strictEqual(await stale.beginScopeClosure?.(), "closing");
    strictEqual(await stale.retireScope?.(), "retired");
    deepStrictEqual(await read(owner, early), early);
    strictEqual(await owner.beginScopeClosure?.(), "retired");
    strictEqual(await owner.retireScope?.(), "retired");
    await owner.transact(checkEveryWriter);
    await assertFenced(owner, late);
    ok(await owner.reclaim?.());
    await stale.purgeScope?.();
    await assertFenced(owner, early);
    await owner.purgeScope?.();
    strictEqual(await other.getScopeState?.(), "open");
    deepStrictEqual(await read(other, early), early);
    deepStrictEqual(await read(other, late), late);
    await write(other, await record(3));
  } finally {
    release.resolve(null);
    await Promise.all([
      owner.close?.(),
      stale.close?.(),
      other.close?.(),
      writer.close?.(),
    ]);
  }
};

const checkInterruption = async (
  open: Open,
  fault: ReturnType<typeof commitFault>,
  action: "beginScopeClosure" | "retireScope" | "purgeScope",
  phase: Failure
) => {
  const scope = action + phase;
  const saved = await record(1);
  const late = await record(2);
  const initial = action === "retireScope" ? "closing" : "open";
  const final = action === "beginScopeClosure" ? "closing" : "retired";
  const original = open(scope);
  try {
    await write(original, saved);
    if (initial === "closing") {
      strictEqual(await original.beginScopeClosure?.(), "closing");
    }
    fault.arm(phase);
    await rejects(async () => await original[action]?.(), {
      message: `interrupted ${phase} commit`,
    });
  } finally {
    await original.close?.();
  }
  const recovered = open(scope);
  try {
    const observed = phase === "before" ? initial : final;
    strictEqual(await recovered.getScopeState?.(), observed);
    deepStrictEqual(
      await read(recovered, saved),
      action === "purgeScope" && phase === "after" ? null : saved
    );
    if (observed === "open") {
      await write(recovered, late);
      deepStrictEqual(await read(recovered, late), late);
    } else {
      await assertFenced(recovered, late);
    }
    await recovered[action]?.();
    strictEqual(await recovered.getScopeState?.(), final);
    deepStrictEqual(
      await read(recovered, saved),
      action === "purgeScope" ? null : saved
    );
    await assertFenced(recovered, await record(3));
    ok(await recovered.reclaim?.());
    await recovered.purgeScope?.();
  } finally {
    await recovered.close?.();
  }
  const fresh = open(scope);
  try {
    strictEqual(await fresh.getScopeState?.(), "retired");
    await assertFenced(fresh, saved);
    await fresh.purgeScope?.();
  } finally {
    await fresh.close?.();
  }
};

export const checkScopeRecovery = async (
  open: Open,
  fault: ReturnType<typeof commitFault>
) => {
  for (const action of [
    "beginScopeClosure",
    "retireScope",
    "purgeScope",
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Only one commit at a time may consume the armed fault.
    await checkInterruption(open, fault, action, "before");
    // oxlint-disable-next-line no-await-in-loop -- Replay from separate storage with the opposite fault.
    await checkInterruption(open, fault, action, "after");
  }
};
