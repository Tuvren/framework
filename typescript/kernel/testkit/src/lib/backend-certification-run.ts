import type { AdapterManifest } from "../../../../../tools/conformance/harness/core/adapter-manifest.js";
import {
  appendCleanupFailure,
  readErrorMessage,
  withCheckCleanup,
} from "../../../../../tools/conformance/harness/core/check-cleanup.js";
import type { ScheduledCheck } from "../../../../../tools/conformance/harness/core/check-selection.js";
import { createCheckResult } from "../../../../../tools/conformance/harness/core/evidence.js";
import type { ConformanceCheckResult } from "../../../../../tools/conformance/harness/core/evidence.js";
import { createSerializedInProcessAdapterSession } from "../../../../../tools/conformance/harness/core/in-process-adapter-transport.js";
import { recordSupervisedCheckCompletion } from "../../../../../tools/conformance/harness/core/process-evidence.js";
import type { StepExecutionSupervisor } from "../../../../../tools/conformance/harness/core/step-execution.js";
import { validatePrecompiledAdapterDefinition } from "../../../../../tools/conformance/harness/precompiled-adapter-protocol.js";
import type { BackendCertificationAuthority } from "./backend-certification-authority.js";
import type {
  KernelConformanceBindingConfig,
  KernelSubstrateProcessBoundary,
} from "./kernel-binding-substrate.js";
import { createKernelConformanceBinding } from "./kernel-conformance-binding-host.js";
import { selectKernelMutant } from "./kernel-mutant-registry.js";

const observeKill = (
  supervisor: StepExecutionSupervisor,
  boundary: KernelSubstrateProcessBoundary
): StepExecutionSupervisor => ({
  get client() {
    return supervisor.client;
  },
  get current() {
    return supervisor.current;
  },
  get history() {
    return supervisor.history;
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

export const runBackendCertificationCheck = async (
  authority: BackendCertificationAuthority,
  config: KernelConformanceBindingConfig,
  manifest: AdapterManifest,
  boundary: KernelSubstrateProcessBoundary | undefined,
  { compiledCheck, plan }: ScheduledCheck,
  mutantId?: string
): Promise<ConformanceCheckResult> => {
  const { checkId } = compiledCheck.check;
  const replay = `certify ${manifest.implementationId} ${checkId}`;
  const { substrate } = config;
  const runManifest =
    mutantId === undefined ? manifest : { ...manifest, profiles: [] };
  try {
    const storage = await substrate.provision();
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
          const supervisor = observeKill(
            await boundary.start({
              binding: {
                adapterId: manifest.adapterId,
                implementationId: manifest.implementationId,
                capabilities: manifest.capabilities,
                profiles:
                  mutantId === undefined ? (manifest.profiles ?? []) : [],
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
            }),
            boundary
          );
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
      ...createCheckResult(checkId, [
        {
          assertionId: `${checkId}.setup`,
          message: readErrorMessage(error),
          status: "fail",
        },
      ]),
      failure: { classification: "environment", replay },
    };
  }
};
