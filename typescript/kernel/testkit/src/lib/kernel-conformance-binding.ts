import { TuvrenPersistenceError } from "@tuvren/core";
import type { KernelRecord } from "@tuvren/core";
import type { RuntimeBackend } from "@tuvren/kernel-protocol";
import {
  decodeDeterministicKernelRecord,
  encodeDeterministicKernelRecord,
  hashKernelRecord,
  hashOpaqueObjectBytes,
  hashTurnNodeIdentity,
  hashTurnTreeIdentity,
} from "@tuvren/kernel-protocol";

import { createDurableFaultControl } from "./durable-fault-control.js";
import { createFaultInjectingBackend } from "./fault-injecting-backend.js";
import { createKernelBarrierControl } from "./kernel-barrier-control.js";
import type { KernelBarrierOperationView } from "./kernel-barrier-control.js";
import { backendSpiBindings } from "./kernel-binding-backend-operations.js";
import {
  createBackendTransactions,
  isBackendRollbackRequest,
  probeBackendReentrancy,
} from "./kernel-binding-backend-transactions.js";
import { createOperationHandles } from "./kernel-binding-operation-handles.js";
import {
  KernelBindingConfigurationError,
  resolveKernelBindingCapabilities,
  validateBackendSpiMembers,
  validateKernelConformanceBindingConfig,
} from "./kernel-binding-substrate.js";
import type {
  KernelConformanceBindingConfig,
  KernelSubstrateStorage,
} from "./kernel-binding-substrate.js";
import { syscallBindings } from "./kernel-binding-syscall-operations.js";
import type { SyscallBinding } from "./kernel-binding-syscall-operations.js";
import { KernelBindingProtocolError } from "./kernel-conformance-binding-types.js";
import type {
  KernelBindingAdapterErrorEnvelope,
  KernelBindingOperationOutcome,
} from "./kernel-conformance-binding-types.js";
import { flushBackendDecoration } from "./kernel-mutant-backend.js";
import type { KernelMutantKernel } from "./kernel-mutant-types.js";
import {
  encodeObservationInteger,
  encodeObservationRecord,
} from "./kernel-observation-encoding.js";
import {
  createKernelFaultControl,
  createKernelTestClock,
} from "./kernel-test-controls.js";

const HEX_BYTES = /^(?:[0-9a-f]{2})*$/u;
const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readErrorCode = (error: unknown): string => {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = Reflect.get(error, "code");
    if (typeof code === "string") {
      return code;
    }
  }
  if (error instanceof Error) {
    return error.name;
  }
  return "unknown_error";
};

const readRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (!isPlainRecord(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
};

const readString = (value: unknown, label: string): string => {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSyscallBinding = (value: unknown): value is SyscallBinding =>
  isRecord(value) &&
  Array.isArray(value.arguments) &&
  (value.method === undefined || typeof value.method === "string") &&
  (value.target === undefined || typeof value.target === "string") &&
  (value.recordResult === undefined ||
    typeof value.recordResult === "boolean") &&
  (value.protocolErrors === undefined ||
    typeof value.protocolErrors === "boolean") &&
  (value.checkpoint === undefined || typeof value.checkpoint === "boolean") &&
  (value.protocolMethod === undefined ||
    typeof value.protocolMethod === "string");

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  isRecord(value) &&
  typeof Reflect.get(value, Symbol.asyncIterator) === "function";

const requireSingleTag = (value: Record<string, unknown>): void => {
  if (Object.keys(value).length !== 1) {
    throw new TypeError("syscall tags cannot contain extra fields");
  }
};

const decode = (value: unknown): KernelRecord => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0)
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decode);
  }
  if (!isRecord(value)) {
    throw new TypeError("syscall argument is not a lossless kernel value");
  }
  if (Object.hasOwn(value, "$bytes")) {
    requireSingleTag(value);
    if (typeof value.$bytes !== "string") {
      throw new TypeError("invalid syscall byte string tag");
    }
    if (!HEX_BYTES.test(value.$bytes)) {
      throw new TypeError("invalid syscall byte string");
    }
    return Uint8Array.from(
      (value.$bytes.match(/[0-9a-f]{2}/gu) ?? []).map((byte) =>
        Number.parseInt(byte, 16)
      )
    );
  }
  if (Object.hasOwn(value, "$map")) {
    requireSingleTag(value);
    if (!Array.isArray(value.$map)) {
      throw new TypeError("invalid syscall map tag");
    }
    const keys = new Set<string>();
    const entries: [string, KernelRecord][] = [];
    for (const entry of value.$map) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string"
      ) {
        throw new TypeError("invalid syscall map entry");
      }
      if (keys.has(entry[0])) {
        throw new TypeError("duplicate syscall map key");
      }
      keys.add(entry[0]);
      entries.push([entry[0], decode(entry[1])]);
    }
    return Object.fromEntries(entries);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, decode(entry)])
  );
};

const recordFields = new Set([
  "metadata",
  "transform",
  "adjustment",
  "resumptionSchema",
  "interruptPayload",
  "signals",
]);

const decodeNativeRecord = (value: unknown): KernelRecord => {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decodeNativeRecord);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        decodeNativeRecord(entry),
      ])
    );
  }
  return decode(value);
};

const encode = (value: unknown, record = false): unknown => {
  if (typeof value === "bigint") {
    if (value < -MAX_SAFE_INTEGER || value > MAX_SAFE_INTEGER) {
      throw new TypeError(
        "native integer exceeds the observation safe-integer domain"
      );
    }
    return Number(value);
  }
  if (typeof value === "number") {
    return encodeObservationInteger(value);
  }
  if (record) {
    return encodeObservationRecord(decodeNativeRecord(value));
  }
  if (value instanceof Uint8Array) {
    return {
      $bytes: [...value]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => encode(entry));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, encode(entry, recordFields.has(key))])
    );
  }
  return value;
};

const nativeErrorEnvelope = (
  error: unknown,
  ancestors = new Set<unknown>()
): KernelBindingAdapterErrorEnvelope => {
  if (ancestors.has(error)) {
    throw new TypeError("cyclic native error cause");
  }
  const chain = new Set([...ancestors, error]);
  const details: unknown =
    error instanceof Error || isRecord(error)
      ? Reflect.get(error, "details")
      : undefined;
  const cause: unknown =
    error instanceof Error || isRecord(error)
      ? Reflect.get(error, "cause")
      : undefined;
  return {
    ...(cause === undefined || isBackendRollbackRequest(cause)
      ? {}
      : { cause: nativeErrorEnvelope(cause, chain) }),
    code: readErrorCode(error),
    ...(details === undefined ? {} : { details: encode(details) }),
    message: error instanceof Error ? error.message : String(error),
  };
};

const backendError = (error: unknown): KernelBindingOperationOutcome => {
  if (error instanceof KernelBindingProtocolError) {
    throw error;
  }
  return { error: nativeErrorEnvelope(error), kind: "error" };
};

const invokeBinding = async (
  target: unknown,
  binding: SyscallBinding,
  input: unknown,
  method: string
): Promise<KernelBindingOperationOutcome> => {
  if (!isRecord(target)) {
    throw new TypeError("missing native syscall target");
  }
  const args = readRecord(decode(input), "syscall arguments");
  const invoke: unknown =
    target[typeof binding.method === "string" ? binding.method : method];
  if (typeof invoke !== "function") {
    if (binding.optional === true && invoke === undefined) {
      return { kind: "result", value: { result: { outcome: "unsupported" } } };
    }
    throw new TypeError("missing native syscall method");
  }
  const callArguments = binding.arguments.map((parameter: unknown) => {
    if (typeof parameter === "string") {
      return args[parameter];
    }
    if (
      isRecord(parameter) &&
      parameter.type === "string" &&
      typeof parameter.name === "string"
    ) {
      return readString(args[parameter.name], parameter.name);
    }
    throw new TypeError("invalid syscall parameter binding");
  });
  let value: unknown;
  try {
    value = await Reflect.apply(invoke, target, callArguments);
    if (isAsyncIterable(value)) {
      const entries: unknown[] = [];
      for await (const entry of value) {
        entries.push(entry);
      }
      value = entries;
    }
  } catch (error: unknown) {
    if (binding.protocolErrors === true) {
      throw error;
    }
    return backendError(error);
  }
  return {
    kind: "result",
    value: {
      result: encode(
        value === undefined ? {} : value,
        binding.recordResult === true
      ),
    },
  };
};

const requireOperationEntry = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) {
    throw new KernelBindingProtocolError(
      "operation_cancelled_before_entry",
      signal.reason instanceof Error
        ? signal.reason.message
        : String(signal.reason)
    );
  }
};

interface Instance {
  backend: RuntimeBackend;
  spiBackend: RuntimeBackend;
  cleanup: () => Promise<void>;
  validateSpiMembers: () => Promise<void>;
  kernel: KernelMutantKernel;
  createKernel: (backend?: RuntimeBackend) => KernelMutantKernel;
  checkpointKernel?: KernelMutantKernel;
  clock: AdapterClock;
  fault:
    | ReturnType<typeof createKernelFaultControl>
    | ReturnType<typeof createDurableFaultControl>;
  barrier: ReturnType<typeof createKernelBarrierControl>;
}

interface KernelOperationSelection {
  readonly barrierView?: KernelBarrierOperationView;
  readonly kernel: KernelMutantKernel;
}

const selectKernelForOperation = (
  opened: Instance,
  faultBackend: RuntimeBackend,
  operationBackend: RuntimeBackend,
  checkpoint: boolean,
  operationHandle: string | undefined,
  signal: AbortSignal | undefined
): KernelOperationSelection => {
  if (operationHandle !== undefined) {
    const barrierView = opened.barrier.backendForOperation(
      operationHandle,
      signal,
      operationBackend
    );
    return {
      barrierView,
      kernel: opened.createKernel(barrierView.backend),
    };
  }
  if (operationBackend !== faultBackend) {
    return { kernel: opened.createKernel(operationBackend) };
  }
  if (checkpoint && faultBackend !== opened.fault.backend) {
    opened.checkpointKernel ??= opened.createKernel(faultBackend);
    return { kernel: opened.checkpointKernel };
  }
  return { kernel: opened.kernel };
};

interface AdapterClock {
  backendNow: () => number;
  backendServer: () => boolean;
  set: (domain: unknown, nowMs: unknown, source: unknown) => Promise<void>;
  workerNow: () => number;
}

interface StorageLease {
  readonly storage: KernelSubstrateStorage;
  readonly owned: boolean;
  releasing?: Promise<void>;
  retiring?: boolean;
  users: number;
}

interface InstanceConfig {
  readonly scope?: string;
  readonly storageRef?: string;
}

interface InstanceState {
  backendPurged?: boolean;
  nestedCallBlocked?: boolean;
  backendTransactions: ReturnType<typeof createBackendTransactions>;
  backendClosed?: boolean;
  leaseDetached?: boolean;
  storageLease?: StorageLease;
  codec: {
    decodeDeterministicKernelRecord: typeof decodeDeterministicKernelRecord;
    encodeDeterministicKernelRecord: typeof encodeDeterministicKernelRecord;
    hashKernelRecord: typeof hashKernelRecord;
    hashOpaqueObjectBytes: typeof hashOpaqueObjectBytes;
    hashTurnNodeIdentity: typeof hashTurnNodeIdentity;
    hashTurnTreeIdentity: typeof hashTurnTreeIdentity;
  };
  config: InstanceConfig;
  clock: AdapterClock;
  fault?: ReturnType<typeof createDurableFaultControl>;
  attachBackend?: (backend: RuntimeBackend) => void;
  opened?: Promise<Instance>;
  destroying?: Promise<void>;
  reconfiguring?: boolean;
  inFlight: Set<Promise<KernelBindingOperationOutcome>>;
}

const isLiveInstance = (
  state: InstanceState | undefined
): state is InstanceState =>
  state !== undefined &&
  state.destroying === undefined &&
  state.backendClosed !== true &&
  state.backendPurged !== true;

const requireLiveInstance: (
  state: InstanceState | undefined
) => asserts state is InstanceState = (state) => {
  if (!isLiveInstance(state)) {
    throw new Error("syscall requires a live adapter instance");
  }
};

const rejectDuringReconfiguration = (state: InstanceState): void => {
  if (state.reconfiguring === true) {
    throw new KernelBindingProtocolError(
      "adapter_instance_busy",
      "adapter instance is switching its backend clock source"
    );
  }
};

const DESTRUCTION_DEADLINE_MS = 1000;

const closeWithin = async (
  close: () => Promise<void>,
  deadlineMs: number | undefined
): Promise<void> => {
  if (deadlineMs === undefined) {
    await close();
    return;
  }
  const expired = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    expired.resolve(undefined);
  }, deadlineMs);
  try {
    const [settled] = await Promise.race([
      Promise.allSettled([close()]),
      expired.promise.then(() => []),
    ]);
    if (settled?.status === "rejected") {
      throw settled.reason;
    }
  } finally {
    clearTimeout(timer);
  }
};

const spiFailure = (
  outcome: "rejected" | "rolledBack",
  error: KernelBindingAdapterErrorEnvelope
): KernelBindingOperationOutcome => ({
  kind: "result",
  value: {
    result: { outcome, error: { code: error.code, message: error.message } },
  },
});

const dispatchBackendSpi = async (
  state: InstanceState,
  backend: RuntimeBackend,
  binding: SyscallBinding,
  input: unknown,
  method: string
): Promise<KernelBindingOperationOutcome> => {
  const { backendTransactions: transactions } = state;
  const { repository } = binding;
  if (repository !== undefined) {
    const args = readRecord(input, "repository arguments");
    const handle = readString(args.transactionHandle, "transactionHandle");
    const outcome = await transactions.call(handle, async (tx) => {
      const target: unknown =
        repository === "transaction" ? tx : Reflect.get(tx, repository);
      return await invokeBinding(target, binding, input, method);
    });
    return binding.repositoryWrite === true && outcome.kind === "error"
      ? spiFailure("rejected", outcome.error)
      : outcome;
  }
  if (binding.method === "commit" || binding.method === "abort") {
    const args = readRecord(input, "transaction arguments");
    const handle = readString(args.transactionHandle, "transactionHandle");
    try {
      const result = await transactions.finish(handle, binding.method);
      return result.outcome === "poisoned"
        ? spiFailure("rolledBack", result.error)
        : { kind: "result", value: { result } };
    } catch (error: unknown) {
      if (
        binding.method === "commit" &&
        !(error instanceof KernelBindingProtocolError)
      ) {
        return spiFailure("rejected", nativeErrorEnvelope(error));
      }
      return backendError(error);
    }
  }
  transactions.requireIdle();
  if (binding.target === "backend") {
    return await invokeBinding(backend, binding, input, method);
  }
  const purge = backend.purgeScope?.bind(backend);
  const target = {
    health: async () => {
      const { ok } = await backend.health();
      return { ok };
    },
    open: async () => await transactions.open(backend),
    probeReentrancy: async (action: unknown) => {
      const observed = await probeBackendReentrancy(backend, action);
      if (observed.outcome === "blocked") {
        state.nestedCallBlocked = true;
      }
      return observed;
    },
    purgeScope:
      purge === undefined
        ? undefined
        : async () => {
            await purge();
            state.backendPurged = true;
            return { outcome: "purged" };
          },
  };
  return await invokeBinding(target, binding, input, method);
};

export const createKernelSyscallBindings = (
  config: KernelConformanceBindingConfig,
  reached: (receipt: {
    token: string;
    phase: string;
  }) => Promise<void> = async () => {
    await Promise.reject(
      new Error("fault notification transport is unavailable")
    );
  }
) => {
  const instances = new Map<string, InstanceState>();
  validateKernelConformanceBindingConfig(config);
  const storageLeases = new Map<string, StorageLease>();
  const released = new Set<string>();
  const capabilities = resolveKernelBindingCapabilities(config);
  const provisionLease = async (): Promise<StorageLease> => {
    if (
      config.substrate.durability === "durable" &&
      config.managedStorageProvisioning !== true
    ) {
      throw new Error("durable storageRef is required");
    }
    const lease: StorageLease = {
      owned: true,
      storage: await config.substrate.provision(),
      users: 1,
    };
    if (storageLeases.has(lease.storage.storageRef)) {
      throw new Error("substrate provisioned a duplicate storage reference");
    }
    storageLeases.set(lease.storage.storageRef, lease);
    return lease;
  };
  const attachLease = (storageRef: string): StorageLease => {
    if (config.substrate.durability === "process" && released.has(storageRef)) {
      throw new Error("cannot reuse a released substrate");
    }
    const existing = storageLeases.get(storageRef);
    if (existing?.retiring === true) {
      throw new Error("storage reference is being released");
    }
    const lease: StorageLease = existing ?? {
      owned: false,
      storage: { storageRef },
      users: 0,
    };
    if (config.substrate.concurrentAttachment !== true && lease.users > 0) {
      throw new Error("substrate does not support concurrent attachment");
    }
    lease.users += 1;
    storageLeases.set(storageRef, lease);
    return lease;
  };
  const acquireLease = async (storageRef?: string): Promise<StorageLease> =>
    storageRef === undefined ? await provisionLease() : attachLease(storageRef);
  const buildInstance = async (
    storageLease: StorageLease,
    options: {
      storageRef?: string;
      scope?: string;
    }
  ): Promise<string> => {
    const handle = crypto.randomUUID();
    const injectedClock = createKernelTestClock();
    let backendServer = false;
    const codec = {
      decodeDeterministicKernelRecord,
      hashKernelRecord,
      hashOpaqueObjectBytes,
      hashTurnNodeIdentity,
      hashTurnTreeIdentity,
    };
    const wrappedCodec = config.mutant?.wrapCodec(codec) ?? codec;
    const state: InstanceState = {
      clock: {
        ...injectedClock,
        backendServer: () => backendServer,
        set: async (domain, nowMs, source) => {
          state.backendTransactions.requireIdle();
          if (source === "server") {
            if (domain !== "backend" || nowMs !== undefined) {
              throw new TypeError(
                "server source requires the backend domain and no nowMs"
              );
            }
            if (
              config.substrate.readServerClockMs === undefined ||
              !capabilities.includes("clock.backend-server")
            ) {
              throw new TuvrenPersistenceError(
                "backend server clock is unavailable",
                {
                  code: "clock_source_unsupported",
                }
              );
            }
          } else if (source === undefined || source === "injected") {
            injectedClock.set(domain, nowMs);
          } else {
            throw new TypeError("unknown clock source");
          }
          const nextServer =
            domain === "backend" ? source === "server" : backendServer;
          if (nextServer !== backendServer && state.opened !== undefined) {
            state.reconfiguring = true;
            try {
              await Promise.allSettled(state.inFlight);
              const opened = await state.opened;
              state.backendTransactions.requireIdle();
              opened.barrier.close();
              await opened.cleanup();
              delete state.opened;
            } finally {
              delete state.reconfiguring;
            }
          }
          backendServer = nextServer;
        },
      },
      codec: {
        decodeDeterministicKernelRecord:
          wrappedCodec.decodeDeterministicKernelRecord,
        encodeDeterministicKernelRecord,
        hashKernelRecord: wrappedCodec.hashKernelRecord ?? hashKernelRecord,
        hashOpaqueObjectBytes: wrappedCodec.hashOpaqueObjectBytes,
        hashTurnNodeIdentity:
          wrappedCodec.hashTurnNodeIdentity ?? hashTurnNodeIdentity,
        hashTurnTreeIdentity:
          wrappedCodec.hashTurnTreeIdentity ?? hashTurnTreeIdentity,
      },
      config: { ...options },
      backendTransactions: createBackendTransactions(),
      inFlight: new Set(),
      storageLease,
    };
    if (config.substrate.durability === "durable") {
      let attached: RuntimeBackend | undefined;
      const requireBackend = (): RuntimeBackend => {
        if (attached === undefined) {
          throw new Error("durable backend is not initialized");
        }
        return attached;
      };
      const deferred: RuntimeBackend = {
        capabilities: () => requireBackend().capabilities(),
        health: async () => await requireBackend().health(),
        ...(capabilities.includes("kernel.backend-spi.scope-removal")
          ? {
              getScopeState: async () => {
                const backend = requireBackend();
                if (backend.getScopeState === undefined) {
                  throw new Error("backend getScopeState is unavailable");
                }
                return await backend.getScopeState();
              },
              beginScopeClosure: async () => {
                const backend = requireBackend();
                if (backend.beginScopeClosure === undefined) {
                  throw new Error("backend beginScopeClosure is unavailable");
                }
                return await backend.beginScopeClosure();
              },
              retireScope: async () => {
                const backend = requireBackend();
                if (backend.retireScope === undefined) {
                  throw new Error("backend retireScope is unavailable");
                }
                return await backend.retireScope();
              },
              purgeScope: async () => {
                const backend = requireBackend();
                if (backend.purgeScope === undefined) {
                  throw new Error("backend purgeScope is unavailable");
                }
                await backend.purgeScope();
              },
            }
          : {}),
        reclaim: async (reclamationOptions) => {
          const backend = requireBackend();
          if (backend.reclaim === undefined) {
            throw new Error("backend reclamation is unavailable");
          }
          return await backend.reclaim(reclamationOptions);
        },
        transact: async (work) => await requireBackend().transact(work),
      };
      state.fault = createDurableFaultControl(
        deferred,
        reached,
        config.mutant?.wrapFaultInjection
      );
      state.attachBackend = (backend) => {
        attached = backend;
      };
    }
    instances.set(handle, state);
    return await Promise.resolve(handle);
  };
  const createInstance = async (
    _input?: unknown,
    options: {
      storageRef?: string;
      scope?: string;
      clock?: Record<string, unknown>;
    } = {}
  ): Promise<string> => {
    if (options.clock !== undefined) {
      throw new KernelBindingProtocolError(
        "adapter_method_not_implemented",
        "initial clock configuration is not specified; set each clock domain explicitly"
      );
    }
    const storageLease = await acquireLease(options.storageRef);
    try {
      return await buildInstance(storageLease, options);
    } catch (error: unknown) {
      storageLease.users -= 1;
      if (storageLease.users === 0) {
        if (storageLease.owned) {
          await Promise.allSettled([retireLease(storageLease)]);
        } else {
          storageLeases.delete(storageLease.storage.storageRef);
        }
      }
      throw error;
    }
  };
  const retireLease = async (lease: StorageLease): Promise<void> => {
    lease.retiring = true;
    if (lease.owned) {
      lease.releasing ??= config.substrate.release(lease.storage);
      try {
        await lease.releasing;
      } catch (error: unknown) {
        delete lease.releasing;
        throw error;
      }
    }
    storageLeases.delete(lease.storage.storageRef);
    if (config.substrate.durability === "process") {
      released.add(lease.storage.storageRef);
    }
  };
  const destroyInstance = async (handle: unknown): Promise<void> => {
    if (typeof handle !== "string") {
      return;
    }
    const state = instances.get(handle);
    if (state === undefined) {
      return;
    }
    const instance = state.opened;
    const drain = async (): Promise<void> => {
      if (instance !== undefined) {
        const [opened] = await Promise.allSettled([instance]);
        if (opened?.status === "fulfilled") {
          opened.value.barrier.close();
        }
      }
      await Promise.allSettled(state.inFlight);
    };
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      expired.reject(
        new KernelBindingProtocolError(
          "adapter_instance_busy",
          "in-flight dispatch exceeded destruction deadline"
        )
      );
    }, DESTRUCTION_DEADLINE_MS);
    try {
      await Promise.race([drain(), expired.promise]);
    } finally {
      clearTimeout(timer);
    }
    if (state.backendClosed !== true) {
      const current = state.opened;
      if (instance !== undefined && current === instance) {
        const [settled] = await Promise.allSettled([instance]);
        if (settled?.status === "fulfilled") {
          settled.value.barrier.close();
          await closeWithin(
            settled.value.cleanup,
            state.nestedCallBlocked === true
              ? DESTRUCTION_DEADLINE_MS
              : undefined
          );
        }
      }
      state.backendClosed = true;
    }
    const { storageLease: lease } = state;
    if (lease !== undefined) {
      if (state.leaseDetached !== true) {
        lease.users -= 1;
        state.leaseDetached = true;
      }
      if (lease.users === 0) {
        await retireLease(lease);
      }
    }
    instances.delete(handle);
  };
  const dispatch = async (
    operation: string,
    input: unknown,
    handle: unknown,
    signal?: AbortSignal,
    operationHandle?: string
  ): Promise<KernelBindingOperationOutcome> => {
    const state =
      typeof handle === "string" ? instances.get(handle) : undefined;
    requireLiveInstance(state);
    const binding: unknown = Reflect.get(syscallBindings, operation);
    if (!isSyscallBinding(binding)) {
      throw new TypeError(`unsupported syscall ${operation}`);
    }
    const [, group, method] = operation.split(".");
    if (group === undefined || method === undefined) {
      throw new Error("invalid syscall operation");
    }
    rejectDuringReconfiguration(state);
    requireOperationEntry(signal);
    const eagerTarget: unknown =
      typeof binding.target === "string"
        ? Reflect.get(state, binding.target)
        : undefined;
    if (eagerTarget !== undefined) {
      state.backendTransactions.requireIdle();
      return await invokeBinding(eagerTarget, binding, input, method);
    }
    let pending = state.opened;
    if (pending === undefined) {
      pending = (async () => {
        const { clock } = state;
        if (state.storageLease === undefined) {
          throw new Error("adapter instance storage is unavailable");
        }
        const openedBackend = await config.substrate.open(
          state.storageLease.storage,
          {
            ...(clock.backendServer() ? {} : { now: clock.backendNow }),
            ...(state.config.scope === undefined
              ? {}
              : { scope: state.config.scope }),
          }
        );
        const wrappedBackend =
          config.mutant?.wrapBackend(openedBackend.backend, {
            instance: state,
            substrate: state.storageLease.storage,
          }) ?? openedBackend.backend;
        state.attachBackend?.(wrappedBackend);
        let memberValidation: Promise<void> | undefined;
        const validateSpiMembers = async (): Promise<void> => {
          memberValidation ??= validateBackendSpiMembers(
            openedBackend.backend,
            capabilities
          );
          try {
            await memberValidation;
          } catch (error: unknown) {
            if (!(error instanceof KernelBindingConfigurationError)) {
              memberValidation = undefined;
            }
            throw error;
          }
        };
        const backend = {
          backend: wrappedBackend,
          cleanup: async () => {
            try {
              await flushBackendDecoration(wrappedBackend);
            } finally {
              await config.substrate.close(openedBackend);
            }
          },
        };
        const fault =
          state.fault ??
          createKernelFaultControl(
            backend.backend,
            config.mutant?.wrapFaultInjection(createFaultInjectingBackend)
          );
        const barrier = createKernelBarrierControl(fault.backend);
        const createKernel = (kernelBackend = barrier.backend) => {
          const kernel = config.createKernel({
            backend: kernelBackend,
            now: clock.workerNow,
          });
          return config.mutant?.wrapKernel(kernel, kernelBackend) ?? kernel;
        };
        try {
          return {
            backend: barrier.backend,
            spiBackend: wrappedBackend,
            barrier,
            cleanup: backend.cleanup,
            validateSpiMembers,
            clock,
            createKernel,
            fault,
            kernel: createKernel(),
          };
        } catch (error: unknown) {
          await backend.cleanup();
          throw error;
        }
      })();
      state.opened = pending;
    }
    let opened: Instance;
    try {
      opened = await pending;
    } catch (error: unknown) {
      if (state.opened === pending) {
        delete state.opened;
      }
      throw error;
    }
    requireOperationEntry(signal);
    requireLiveInstance(state);
    if (Object.hasOwn(backendSpiBindings, operation)) {
      await opened.validateSpiMembers();
      requireOperationEntry(signal);
      requireLiveInstance(state);
      return await dispatchBackendSpi(
        state,
        opened.spiBackend,
        binding,
        input,
        method
      );
    }
    state.backendTransactions.requireIdle();
    const checkpoint = binding.checkpoint === true;
    const faultBackend =
      "backendForOperation" in opened.fault &&
      typeof opened.fault.backendForOperation === "function"
        ? opened.fault.backendForOperation({ checkpoint })
        : opened.fault.backend;
    const operationBackend =
      config.mutant?.wrapOperationBackend(faultBackend, {
        input,
        instance: state,
        operation,
        substrate: state.storageLease?.storage,
      }) ?? faultBackend;
    const { barrierView, kernel } = selectKernelForOperation(
      opened,
      faultBackend,
      operationBackend,
      checkpoint,
      operationHandle,
      signal
    );
    const target: unknown =
      typeof binding.target === "string"
        ? Reflect.get(opened, binding.target)
        : Reflect.get(kernel, group);
    const outcome = await invokeBinding(target, binding, input, method);
    barrierView?.throwIfInterrupted();
    return outcome;
  };
  const trackedDispatch = async (
    operation: string,
    input: unknown,
    handle: unknown,
    signal?: AbortSignal,
    operationHandle?: string
  ): Promise<KernelBindingOperationOutcome> => {
    const state =
      typeof handle === "string" ? instances.get(handle) : undefined;
    const pending = dispatch(operation, input, handle, signal, operationHandle);
    state?.inFlight.add(pending);
    try {
      return await pending;
    } finally {
      state?.inFlight.delete(pending);
    }
  };
  const handles = createOperationHandles(
    trackedDispatch,
    destroyInstance,
    async (handle) => {
      if (typeof handle === "string") {
        await Promise.allSettled([
          instances.get(handle)?.backendTransactions.abortOpen(),
        ]);
      }
    }
  );
  const closeInstance = async (handle: unknown): Promise<void> => {
    const state =
      typeof handle === "string" ? instances.get(handle) : undefined;
    if (state === undefined) {
      return;
    }
    state.destroying ??= handles.destroyInstance(handle);
    try {
      await state.destroying;
    } catch (error: unknown) {
      delete state.destroying;
      throw error;
    }
  };
  return {
    awaitOperation: handles.awaitOperation,
    cancelOperation: handles.cancelOperation,
    createInstance,
    destroyInstance: closeInstance,
    dispatch: trackedDispatch,
    has: (operation: string): boolean =>
      Object.hasOwn(syscallBindings, operation),
    instanceConfig: (_handle: unknown): KernelConformanceBindingConfig =>
      config,
    openInstance: async (options: {
      storageRef: string;
      scope?: string;
    }): Promise<string> => {
      if (config.substrate.durability === "process") {
        throw new KernelBindingProtocolError(
          "adapter_method_not_implemented",
          "memory storage cannot be reopened"
        );
      }
      return await createInstance(undefined, options);
    },
    protocolControl: async (
      method: string,
      input: Record<string, unknown>
    ): Promise<KernelBindingOperationOutcome> => {
      const entry = Object.entries(syscallBindings).find(
        ([, binding]) =>
          "protocolMethod" in binding && binding.protocolMethod === method
      );
      if (entry === undefined) {
        throw new Error(`unsupported control method ${method}`);
      }
      return await trackedDispatch(entry[0], input, input.instance);
    },
    shutdown: async (): Promise<void> => {
      await Promise.all(
        [...instances.keys()].map(async (handle) => {
          await closeInstance(handle);
        })
      );
    },
    startOperation: async (
      operation: string,
      input: unknown,
      instance: unknown
    ) => {
      if (!Object.hasOwn(syscallBindings, operation)) {
        throw new Error(`unsupported syscall ${operation}`);
      }
      const state =
        typeof instance === "string" ? instances.get(instance) : undefined;
      if (!isLiveInstance(state)) {
        throw new Error("syscall requires a live adapter instance");
      }
      return await handles.startOperation(operation, input, instance);
    },
  };
};
