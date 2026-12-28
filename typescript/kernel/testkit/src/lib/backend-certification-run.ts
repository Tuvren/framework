import type { AdapterManifest } from "../../../../../tools/conformance/harness/core/adapter-manifest.js";
import {
  appendCleanupFailure,
  primaryError,
  ProcessStartError,
  readErrorMessage,
  StorageResourceError,
  withCheckCleanup,
  withCleanup,
} from "../../../../../tools/conformance/harness/core/check-cleanup.js";
import type { ScheduledCheck } from "../../../../../tools/conformance/harness/core/check-selection.js";
import {
  createCheckResult,
  planAttribution,
} from "../../../../../tools/conformance/harness/core/evidence.js";
import type { ConformanceCheckResult } from "../../../../../tools/conformance/harness/core/evidence.js";
import { isObservedHostExit } from "../../../../../tools/conformance/harness/core/host-exit.js";
import { createSerializedInProcessAdapterSession } from "../../../../../tools/conformance/harness/core/in-process-adapter-transport.js";
import { parseControlActivation } from "../../../../../tools/conformance/harness/core/negative-controls.js";
import type { Activation } from "../../../../../tools/conformance/harness/core/negative-controls.js";
import { recordSupervisedCheckCompletion } from "../../../../../tools/conformance/harness/core/process-evidence.js";
import type {
  StepExecutionHostExit,
  StepExecutionSupervisor,
} from "../../../../../tools/conformance/harness/core/step-execution.js";
import { validatePrecompiledAdapterDefinition } from "../../../../../tools/conformance/harness/precompiled-adapter-protocol.js";
import type { BackendCertificationAuthority } from "./backend-certification-authority.js";
import type {
  KernelConformanceBindingConfig,
  KernelSubstrateProcessBoundary,
} from "./kernel-binding-substrate.js";
import {
  createKernelConformanceBinding,
  MUTANT_ACTIVATION_OPERATION,
} from "./kernel-conformance-binding-host.js";
import { selectKernelMutant } from "./kernel-mutant-registry.js";

export interface BackendControlObservations {
  readonly activations: Activation[];
  readonly unanswered: string[];
}

const recordActivation = async (
  client: StepExecutionSupervisor["client"],
  observations: BackendControlObservations
): Promise<void> => {
  try {
    const outcome = await client.dispatch(
      MUTANT_ACTIVATION_OPERATION,
      {},
      {},
      undefined,
      10_000
    );
    const activation = parseControlActivation(outcome);
    if (activation === undefined) {
      observations.unanswered.push("invalid mutant activation response");
    } else {
      observations.activations.push(activation);
    }
  } catch (error: unknown) {
    observations.unanswered.push(readErrorMessage(error));
  }
};

const observeActivation = (
  supervisor: StepExecutionSupervisor,
  observations: BackendControlObservations
): StepExecutionSupervisor => {
  const sampled = new Set<number>();
  const sample = async () => {
    const { epoch } = supervisor.current;
    if (!sampled.has(epoch)) {
      sampled.add(epoch);
      await recordActivation(supervisor.client, observations);
    }
  };
  return {
    get client() {
      return supervisor.client;
    },
    get current() {
      return supervisor.current;
    },
    get history() {
      return supervisor.history;
    },
    fork: async () => observeActivation(await supervisor.fork(), observations),
    kill: async () => {
      // The fault receipt and hold are verified by the harness before kill.
      await sample();
      await supervisor.kill();
    },
    restart: async () => {
      await sample();
      await supervisor.restart();
    },
    respawn: async () => {
      await supervisor.respawn();
    },
    frames: () => supervisor.frames(),
    stderr: () => supervisor.stderr(),
    latestClient: () => supervisor.latestClient(),
    close: async () => {
      await sample();
      await supervisor.close();
    },
  };
};

const observeKill = (
  supervisor: StepExecutionSupervisor,
  boundary: KernelSubstrateProcessBoundary
): StepExecutionSupervisor => ({
  get client() {
    return supervisor.client;
  },
  get current() {
    const { hostExit: _ignored, ...current } = supervisor.current;
    return current;
  },
  get history() {
    return supervisor.history.map(({ hostExit: _ignored, ...epoch }) => epoch);
  },
  fork: async () => observeKill(await supervisor.fork(), boundary),
  kill: async () => {
    if (boundary.kill === undefined) {
      throw new Error("the process boundary cannot report forced death");
    }
    const { epoch } = supervisor.current;
    const receipt = await boundary.kill(supervisor);
    if (
      receipt.epoch !== epoch ||
      receipt.signal !== "SIGKILL" ||
      supervisor.current.exit?.signal !== receipt.signal ||
      supervisor.current.exit.code !== null
    ) {
      throw new Error(
        "the process boundary did not report matching forced death"
      );
    }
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
  },
});

const observeHost = (
  supervisor: StepExecutionSupervisor,
  boundary: KernelSubstrateProcessBoundary,
  identities = new Set<string>()
): StepExecutionSupervisor => {
  if (boundary.observeExit === undefined) {
    throw new Error("a host boundary requires exit observation");
  }
  const { observeExit } = boundary;
  const { kill } = boundary;
  const exits = new Map<number, StepExecutionHostExit>();
  let requestStarted = false;
  let observationFailed = false;
  const watch = () => {
    const { epoch, runtimeId } = supervisor.current;
    if (
      typeof runtimeId !== "string" ||
      runtimeId.length === 0 ||
      identities.has(runtimeId)
    ) {
      throw new Error(
        "host supervisor requires a fresh runtime identity for every epoch"
      );
    }
    identities.add(runtimeId);
    requestStarted = false;
    observationFailed = false;
    const observation = (async () => {
      try {
        const exit = await observeExit.call(boundary, supervisor);
        return { exit, beforeRequest: !requestStarted };
      } catch (error: unknown) {
        return { error };
      }
    })();
    return { epoch, runtimeId, observation };
  };
  let watched = watch();
  const recordExit = async (expected: "hard-terminated" | "clean") => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // oxlint-disable-next-line promise/avoid-new -- The host observation needs a portable, cancellable timeout.
    const timeout = new Promise<{ error: Error }>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          error: new Error("host supervisor did not observe runtime exit"),
        });
      }, 10_000);
    });
    const observed = await Promise.race([watched.observation, timeout]).finally(
      () => {
        clearTimeout(timer);
      }
    );
    if ("error" in observed) {
      observationFailed = true;
      throw observed.error;
    }
    const { exit } = observed;
    if (
      !isObservedHostExit(exit, expected) ||
      exit.epoch !== watched.epoch ||
      exit.runtimeId !== watched.runtimeId ||
      (expected === "hard-terminated" && observed.beforeRequest)
    ) {
      observationFailed = true;
      throw new Error(
        "host supervisor did not observe the expected runtime exit"
      );
    }
    exits.set(watched.epoch, exit);
  };
  const withObservedExit = (epoch: StepExecutionSupervisor["current"]) => {
    const { hostExit: _untrusted, ...native } = epoch;
    const hostExit = exits.get(epoch.epoch);
    return { ...native, ...(hostExit === undefined ? {} : { hostExit }) };
  };
  return {
    get client() {
      return supervisor.client;
    },
    get current() {
      return withObservedExit(supervisor.current);
    },
    get history() {
      return supervisor.history.map(withObservedExit);
    },
    fork: async () => {
      const child = await supervisor.fork();
      return await wrapStarted(child, () =>
        observeHost(child, boundary, identities)
      );
    },
    kill: async () => {
      if (kill === undefined) {
        throw new Error("the host boundary cannot perform hard termination");
      }
      await Promise.resolve();
      requestStarted = true;
      const receipt = await kill.call(boundary, supervisor);
      if (receipt.epoch !== watched.epoch) {
        throw new Error("host termination targeted the wrong epoch");
      }
      await recordExit("hard-terminated");
    },
    respawn: async () => {
      await supervisor.respawn();
      watched = watch();
    },
    restart: async () => {
      await supervisor.restart();
      await recordExit("clean");
      watched = watch();
    },
    frames: () => supervisor.frames(),
    stderr: () => supervisor.stderr(),
    latestClient: () => supervisor.latestClient(),
    close: async () => {
      await supervisor.close();
      if (!exits.has(watched.epoch) && !observationFailed) {
        await recordExit("clean");
      }
    },
  };
};

const wrapStarted = async (
  supervisor: StepExecutionSupervisor,
  wrap: () => StepExecutionSupervisor
): Promise<StepExecutionSupervisor> => {
  try {
    return wrap();
  } catch (error: unknown) {
    return await withCleanup(
      async () => {
        await Promise.resolve();
        throw error;
      },
      async () => {
        await supervisor.close();
      }
    );
  }
};

const verifySupervisedSessions = async (
  supervisor: StepExecutionSupervisor,
  validate: (client: StepExecutionSupervisor["client"]) => Promise<void>
): Promise<StepExecutionSupervisor> => {
  const verify = async () => {
    try {
      await validate(supervisor.client);
    } catch (error: unknown) {
      await withCleanup(
        async () => {
          await Promise.resolve();
          throw error;
        },
        async () => {
          await supervisor.close();
        }
      );
    }
  };
  await verify();
  return {
    get client() {
      return supervisor.client;
    },
    get current() {
      return supervisor.current;
    },
    get history() {
      return supervisor.history;
    },
    fork: async () =>
      await verifySupervisedSessions(await supervisor.fork(), validate),
    kill: async () => {
      await supervisor.kill();
    },
    respawn: async () => {
      await supervisor.respawn();
      await verify();
    },
    restart: async () => {
      await supervisor.restart();
      await verify();
    },
    frames: () => supervisor.frames(),
    stderr: () => supervisor.stderr(),
    latestClient: () => supervisor.latestClient(),
    close: async () => {
      await supervisor.close();
    },
  };
};

export const runBackendCertificationCheck = async (
  authority: BackendCertificationAuthority,
  config: KernelConformanceBindingConfig,
  manifest: AdapterManifest,
  boundary: KernelSubstrateProcessBoundary | undefined,
  { compiledCheck, plan }: ScheduledCheck,
  mutantId?: string,
  controlObservations?: BackendControlObservations
): Promise<ConformanceCheckResult> => {
  const { checkId } = compiledCheck.check;
  const replay = `certify ${manifest.implementationId} ${checkId}`;
  const { substrate } = config;
  const runManifest =
    mutantId === undefined ? manifest : { ...manifest, profiles: [] };
  try {
    let storage;
    try {
      storage = await substrate.provision();
    } catch (error: unknown) {
      throw new StorageResourceError("provision", error);
    }
    return await withCheckCleanup(
      async () => {
        const execution = authority.createStepExecution(async (storageRef) => {
          if (
            storageRef !== storage.storageRef ||
            substrate.readServerClockMs === undefined
          ) {
            throw new Error(
              "the check has no server-clock reader for this storage reference"
            );
          }
          return await substrate.readServerClockMs(storage);
        });
        const check = async (
          client: StepExecutionSupervisor["client"],
          supervisor?: StepExecutionSupervisor
        ) =>
          await execution.runCheck(
            client,
            runManifest,
            plan,
            compiledCheck,
            replay,
            true,
            authority.assertionDependencies,
            storage.storageRef,
            supervisor
          );
        if (boundary !== undefined) {
          const started = await boundary.start({
            binding: {
              adapterId: manifest.adapterId,
              implementationId: manifest.implementationId,
              capabilities: manifest.capabilities,
              profiles: mutantId === undefined ? (manifest.profiles ?? []) : [],
              ...(mutantId === undefined ? {} : { mutantId }),
            },
            packetId: plan.plan.packetId,
            planVersion: plan.plan.planVersion,
            validateHandshake: (capabilities) => {
              execution.validateAdapterHandshake(
                capabilities,
                runManifest,
                plan.plan.packetId,
                plan.plan.planVersion
              );
            },
          });
          const observedSupervisor = await wrapStarted(started, () =>
            boundary.transport === "host" && boundary.observeExit !== undefined
              ? observeHost(started, boundary)
              : observeKill(started, boundary)
          );
          const validatedSupervisor = await verifySupervisedSessions(
            observedSupervisor,
            async (client) => {
              const declaration = await client.initialize(
                plan.plan.packetId,
                plan.plan.planVersion
              );
              execution.validateAdapterHandshake(
                declaration,
                runManifest,
                plan.plan.packetId,
                plan.plan.planVersion
              );
            }
          );
          const supervisor =
            controlObservations === undefined
              ? validatedSupervisor
              : observeActivation(validatedSupervisor, controlObservations);
          const result = await withCheckCleanup(
            async () => await check(supervisor.client, supervisor),
            async () => {
              await supervisor.close();
            },
            (checkResult, error) =>
              appendCleanupFailure(checkResult, error, replay)
          );
          return recordSupervisedCheckCompletion(result, supervisor);
        }

        const binding = createKernelConformanceBinding({
          ...config,
          adapterId: manifest.adapterId,
          protocolStorageKind: "host",
          ...(mutantId === undefined
            ? {}
            : { mutant: selectKernelMutant(mutantId) }),
          substrate: {
            ...substrate,
            provision: async () => await substrate.provision(),
            close: async (instance) => {
              await substrate.close(instance);
            },
            release: async (resource) => {
              await substrate.release(resource);
            },
            open: async ({ storageRef }, options) => {
              if (storageRef !== storage.storageRef) {
                throw new Error(
                  "instance tried to attach to storage outside its check"
                );
              }
              return await substrate.open(storage, options);
            },
          },
        });
        const { session } = createSerializedInProcessAdapterSession({
          adapter: binding,
          timeoutMs: 30_000,
          validateDefinition: validatePrecompiledAdapterDefinition,
        });
        return await withCheckCleanup(
          async () => await check(session),
          async () => {
            if (controlObservations !== undefined) {
              await recordActivation(session, controlObservations);
            }
            await session.shutdown();
          },
          (result, error) => appendCleanupFailure(result, error, replay)
        );
      },
      async () => {
        await substrate.release(storage);
      },
      (result, error) => appendCleanupFailure(result, error, replay)
    );
  } catch (error: unknown) {
    return {
      ...createCheckResult(
        checkId,
        [
          {
            assertionId: `${checkId}.setup`,
            message: readErrorMessage(error),
            status: "fail",
          },
        ],
        planAttribution(manifest.adapterId, plan)
      ),
      failure: {
        classification:
          primaryError(error) instanceof ProcessStartError ||
          primaryError(error) instanceof StorageResourceError
            ? "environment"
            : "adapter_protocol",
        replay,
      },
    };
  }
};
