import { setImmediate } from "node:timers/promises";

import type { RuntimeBackend, RuntimeBackendTx } from "@tuvren/kernel-protocol";

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null
    ? Reflect.get(error, "code")
    : null;

export const captureErrorCode = async (
  operation: () => unknown
): Promise<unknown> => {
  try {
    await operation();
    return null;
  } catch (error: unknown) {
    return errorCode(error);
  }
};

interface SqlBackend extends RuntimeBackend {
  fsck: RuntimeBackend["health"];
}

export const observeSqlTransaction = async (backend: SqlBackend) => {
  const ready = Promise.withResolvers<RuntimeBackendTx>();
  const release = Promise.withResolvers<null>();
  const order: string[] = [];
  const completed: string[] = [];
  const owner = backend.transact(async (tx) => {
    await Promise.resolve();
    ready.resolve(tx);
    await release.promise;
    await tx.threads.get("missing");
    order.push("owner");
    // Bound the wait so a self-queued probe cannot strand the transaction.
    const probes = Promise.all([backend.health(), backend.fsck()]);
    const diagnostics = await Promise.race([probes, setImmediate(null)]);
    const nested = captureErrorCode(
      async () =>
        await backend.transact(async () => await Promise.resolve("nested"))
    );
    return { probes, diagnostics, nested };
  });
  const probe = async (method: "health" | "fsck") => {
    const result = await backend[method]();
    completed.push(method);
    return result;
  };
  try {
    const handle = await ready.promise;
    const read = async () => await handle.threads.get("missing");
    const live = await captureErrorCode(read);
    const queued = backend.transact(async () => {
      await Promise.resolve();
      order.push("queued");
    });
    const health = probe("health");
    const fsck = probe("fsck");
    await setImmediate();
    const premature = [...completed];
    release.resolve(null);
    const { probes, diagnostics, nested } = await owner;
    await queued;
    await probes;
    return {
      live,
      expired: await captureErrorCode(read),
      nested: await nested,
      order,
      diagnostics,
      independent: [await health, await fsck],
      premature,
    };
  } finally {
    release.resolve(null);
  }
};
