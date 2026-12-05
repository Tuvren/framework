import { readFile } from "node:fs/promises";

import { deriveKernelSubstrateProfiles } from "@tuvren/backend-testkit";
import type { BackendCertificationConfig } from "@tuvren/backend-testkit";

/** Check the legacy adapter declaration against the public wrapper's actual substrate. */
export const validateAdapterIdentity = async (
  config: BackendCertificationConfig,
  args: readonly string[]
): Promise<{ profiles: string[]; checkOnly: boolean }> => {
  const remaining = [...args];
  let adapterPath: string | undefined;
  if (remaining[0] === "--adapter") {
    remaining.shift();
    adapterPath = remaining.shift();
    if (adapterPath === undefined || adapterPath.startsWith("--")) {
      throw new Error("--adapter requires a manifest path");
    }
  }
  const checkOnly = remaining[0] === "--check-adapter";
  if (checkOnly) {
    remaining.shift();
  }
  if (checkOnly && (adapterPath === undefined || remaining.length > 0)) {
    throw new Error("--check-adapter requires exactly one adapter manifest");
  }
  if (adapterPath !== undefined) {
    const manifest: unknown = JSON.parse(await readFile(adapterPath, "utf-8"));
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      Array.isArray(manifest)
    ) {
      throw new Error("invalid adapter manifest");
    }
    const record = Object.fromEntries(Object.entries(manifest));
    const profiles = deriveKernelSubstrateProfiles(config).toSorted();
    if (
      record.adapterId !== config.substrate.implementationId ||
      record.implementationId !== config.substrate.implementationId ||
      record.storage !== config.substrate.storageKind ||
      record.boundary !== "kernel" ||
      !Array.isArray(record.profiles) ||
      !record.profiles.every(
        (profile: unknown) => typeof profile === "string"
      ) ||
      JSON.stringify(record.profiles.toSorted()) !== JSON.stringify(profiles)
    ) {
      throw new Error(
        `adapter manifest does not match substrate identity, storage, and profiles: ${adapterPath}`
      );
    }
    if (checkOnly) {
      console.info(
        `public-backend-adapter: ${adapterPath} ${config.substrate.implementationId}`
      );
    }
  }
  return { profiles: remaining, checkOnly };
};
