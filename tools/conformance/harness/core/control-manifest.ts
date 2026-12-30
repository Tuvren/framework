import type { CertificationAuthorityInput } from "./certification-schemas.js";
import type { claimAssertions } from "./claim-coverage.js";
import type { ControlEntry } from "./negative-controls.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readString = (value: unknown): string =>
  typeof value === "string" ? value : "";

const readStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

interface ControlCheck {
  checkId: string;
  assertions: ReturnType<typeof claimAssertions>;
}

export const conditionalCheckIds = (
  checks: readonly ControlCheck[],
  conditionalAssertions: readonly string[]
): string[] => {
  const required = new Set(conditionalAssertions);
  return checks.flatMap(({ checkId, assertions }) =>
    assertions.some(({ assertionId }) => required.has(assertionId))
      ? [checkId]
      : []
  );
};

/** Keep each control's complete detection surface, including step assertions. */
export const checksForControl = (
  control: ControlEntry,
  checks: readonly ControlCheck[]
): string[] =>
  checks
    .filter(({ assertions }) =>
      assertions.some(({ assertionId, claimIds }) =>
        control.kind === "implementation"
          ? control.designatedAssertions?.includes(assertionId) === true
          : claimIds.some((id) => control.claimIds.includes(id))
      )
    )
    .map(({ checkId }) => checkId);

/** Baselines cover conditional branches first, then each mutant's detection checks in order. */
export const planControlChecks = (
  controls: readonly ControlEntry[],
  applicableChecks: readonly ControlCheck[],
  conditionalAssertions: readonly string[]
) => {
  const baseline = new Set(
    conditionalCheckIds(applicableChecks, conditionalAssertions)
  );
  const mutants = controls.map((control) => {
    const checkIds = checksForControl(control, applicableChecks);
    for (const id of checkIds) {
      baseline.add(id);
    }
    return { control, checkIds };
  });
  return { mutants, baselineChecks: [...baseline] };
};

const readControlEntries = (value: unknown): ControlEntry[] =>
  (Array.isArray(value) ? value : []).filter(isRecord).map((control) => ({
    activation: {
      signal: isRecord(control.activation)
        ? readString(control.activation.signal)
        : "",
    },
    claimIds: readStrings(control.claimIds),
    ...(control.designatedAssertions === undefined
      ? {}
      : { designatedAssertions: readStrings(control.designatedAssertions) }),
    ...(typeof control.expectedRejection === "string"
      ? { expectedRejection: control.expectedRejection }
      : {}),
    kind: readString(control.kind),
    mutantId: readString(control.mutantId),
    profiles: readStrings(control.profiles),
  }));

/** Read the negative-control manifest selected by the packet and validate it before use. */
export const readNegativeControlManifestFromAuthority = async (
  packetPath: string,
  input: CertificationAuthorityInput
): Promise<{ controls: ControlEntry[]; path: string }> => {
  const packetSource = await input.source.readText(packetPath);
  const packet = packetSource.parseJson();
  const path = isRecord(packet) ? packet.negativeControlManifest : undefined;
  if (typeof path !== "string") {
    throw new TypeError(
      `${packetPath} does not reference a negativeControlManifest`
    );
  }
  const manifestSource = await input.source.readText(path);
  const manifest = manifestSource.parseJson();
  const failures = [
    ...input.schemas.validateDocument("negativeControlManifest", manifest),
    ...input.schemas.collectIntegrityFailures(
      "negativeControlManifest",
      manifest
    ),
  ];
  if (failures.length > 0 || !isRecord(manifest)) {
    throw new Error(
      `${path} is not a valid negative-control manifest: ${failures.join("; ")}`
    );
  }
  return { controls: readControlEntries(manifest.controls), path };
};

export const selectProfileControls = (
  controls: readonly ControlEntry[],
  profile: {
    readonly profileId: string;
    readonly negativeControls: readonly string[];
  }
): ControlEntry[] => {
  const selected = controls.filter((control) =>
    control.profiles.includes(profile.profileId)
  );
  const unexpected = selected.filter(
    ({ mutantId }) => !profile.negativeControls.includes(mutantId)
  );
  const missing = profile.negativeControls.filter(
    (id) => !selected.some(({ mutantId }) => mutantId === id)
  );
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `${profile.profileId} negative-control inventory mismatch: ${[...unexpected.map(({ mutantId }) => mutantId), ...missing].join(", ")}`
    );
  }
  return selected;
};
