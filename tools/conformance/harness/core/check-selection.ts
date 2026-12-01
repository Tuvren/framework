/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/** Portable check-selection semantics: capability/required selection and server-clock detection. */

import type { AdapterManifest } from "./adapter-manifest.js";
import type { ConformanceEvidence } from "./evidence.js";
import { requiresHandleProtocolUpgrade } from "./operation-steps.js";
import type {
  CompiledConformancePlan,
  CompiledConformancePlanCheck,
} from "./plan.js";

interface SelectionInput {
  adapter: ReadonlySet<string>;
  checkId: string;
  protocolVersion: string;
  requested: ReadonlySet<string>;
  required: readonly string[];
  steps:
    | readonly { action?: string; arguments?: Record<string, unknown> }[]
    | undefined;
}

export const needsServerClock = (steps: SelectionInput["steps"]): boolean =>
  (steps ?? []).some((step) => {
    if (step.action !== "setClock") {
      return false;
    }
    const source = step.arguments?.source;
    return (
      source === "server" ||
      (typeof source === "object" &&
        source !== null &&
        (("$literal" in source && source.$literal === "server") ||
          "$ref" in source))
    );
  });

export const selectCheck = ({
  adapter,
  checkId,
  protocolVersion,
  requested,
  required: declared,
  steps,
}: SelectionInput): { checkId: string; selected: boolean; reason?: string } => {
  const required = needsServerClock(steps)
    ? [...new Set([...declared, "clock.backend-server"])]
    : declared;
  const missing = required.filter((capability) => !adapter.has(capability));
  const matches =
    requested.size === 0 ||
    required.some((capability) => requested.has(capability));
  const reasons: string[] = [];
  if (missing.length > 0) {
    reasons.push(`missing capabilities: ${missing.join(", ")}`);
  }
  if (!matches) {
    reasons.push(
      `outside requested capabilities: ${[...requested].join(", ")}`
    );
  }
  if (requiresHandleProtocolUpgrade(steps, protocolVersion)) {
    reasons.push(
      "requires adapter protocol >= 0.2.0 for operation handle steps"
    );
  }
  return {
    checkId,
    selected: reasons.length === 0,
    ...(reasons.length === 0 ? {} : { reason: reasons.join("; ") }),
  };
};

export interface ScheduledCheck {
  compiledCheck: CompiledConformancePlanCheck;
  index: number;
  plan: CompiledConformancePlan;
}

interface CheckSelectionOptions {
  readonly capabilities: readonly string[];
  readonly checks: readonly string[];
}

interface Shard {
  readonly count: number;
  readonly index: number;
}

export const selectChecks = (
  plans: readonly CompiledConformancePlan[],
  manifest: AdapterManifest,
  options: CheckSelectionOptions
): {
  applicable: ScheduledCheck[];
  selection: NonNullable<ConformanceEvidence["selection"]>;
} => {
  const adapterCapabilities = new Set(manifest.capabilities);
  const requestedCapabilities = new Set(options.capabilities);
  const requestedChecks = new Set(options.checks);
  const availableCapabilities = new Set<string>();
  const availableCheckIds = new Set<string>();
  const applicable: ScheduledCheck[] = [];
  const selection: { checkId: string; selected: boolean; reason?: string }[] =
    [];
  let index = 0;

  for (const plan of [...plans].toSorted((left, right) =>
    left.plan.planId.localeCompare(right.plan.planId)
  )) {
    for (const compiledCheck of [...plan.checks].toSorted((left, right) =>
      left.check.checkId.localeCompare(right.check.checkId)
    )) {
      const { check } = compiledCheck;
      availableCheckIds.add(check.checkId);

      if (requestedChecks.size > 0 && !requestedChecks.has(check.checkId)) {
        selection.push({
          checkId: check.checkId,
          reason: "not run: outside requested checks",
          selected: false,
        });
        continue;
      }

      const requiredCapabilities = [
        ...plan.plan.applicability.capabilities,
        ...(check.capabilities ?? []),
        ...(needsServerClock(check.steps) ? ["clock.backend-server"] : []),
      ];

      for (const capability of requiredCapabilities) {
        availableCapabilities.add(capability);
      }

      const entry = selectCheck({
        adapter: adapterCapabilities,
        checkId: check.checkId,
        protocolVersion: manifest.protocol.version,
        requested: requestedCapabilities,
        required: requiredCapabilities,
        steps: check.steps,
      });
      selection.push(entry);
      if (!entry.selected) {
        continue;
      }

      applicable.push({
        compiledCheck,
        index,
        plan,
      });
      index += 1;
    }
  }

  const unknownRequestedChecks = [...requestedChecks].filter(
    (checkId) => !availableCheckIds.has(checkId)
  );

  if (unknownRequestedChecks.length > 0) {
    throw new Error(
      `unknown --check value(s): ${unknownRequestedChecks.toSorted().join(", ")}`
    );
  }

  const unknownRequestedCapabilities = [...requestedCapabilities].filter(
    (capability) => !availableCapabilities.has(capability)
  );

  if (unknownRequestedCapabilities.length > 0) {
    throw new Error(
      `unknown --capability value(s): ${unknownRequestedCapabilities.toSorted().join(", ")}`
    );
  }

  return {
    applicable,
    selection,
  };
};

export const applyShard = (
  scheduled: readonly ScheduledCheck[],
  options: { readonly shard?: Shard }
): ScheduledCheck[] => {
  const { shard } = options;

  if (shard === undefined) {
    return [...scheduled];
  }

  return scheduled.filter(
    (_entry, index) => index % shard.count === shard.index
  );
};
