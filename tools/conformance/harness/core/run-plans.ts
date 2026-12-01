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

import type { AdapterManifest } from "./adapter-manifest.js";
import type { AuthoritySource } from "./authority-source.js";
import {
  assessConformancePlan,
  assertCertificationEnforcement,
  loadCertificationAuthority,
} from "./certification-assessment.js";
import type { CertificationAuthorityInput } from "./certification-schemas.js";
import type { ControlInputValidationFactory } from "./control-input.js";
import type {
  CompiledConformancePlan,
  ConformancePlanValidatorFactory,
} from "./plan.js";
import {
  loadConformancePlanFromAuthority,
  PLAN_SCHEMA_AUTHORITY_ID,
} from "./plan.js";

interface AuthorityPacketManifest {
  conformancePlans?: {
    path: string;
    planId: string;
    planVersion: string;
  }[];
  packetId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAuthorityPacketManifest = (
  value: unknown
): value is AuthorityPacketManifest =>
  isRecord(value) &&
  typeof value.packetId === "string" &&
  (value.conformancePlans === undefined ||
    (Array.isArray(value.conformancePlans) &&
      value.conformancePlans.every(
        (entry: unknown) =>
          isRecord(entry) &&
          typeof entry.path === "string" &&
          typeof entry.planId === "string" &&
          typeof entry.planVersion === "string"
      )));

const readAuthorityPacket = async (
  source: AuthoritySource,
  path: string
): Promise<AuthorityPacketManifest> => {
  const value = (await source.readText(path)).parseJson();
  if (!isAuthorityPacketManifest(value)) {
    throw new Error(`${path} must contain an authority packet manifest`);
  }
  return value;
};

export interface RunPlanSelection {
  readonly packets: readonly string[];
  readonly plans: readonly string[];
}

export interface RunPlanDependencies {
  readonly compileValidator: ConformancePlanValidatorFactory;
  readonly createControlInputValidation: ControlInputValidationFactory;
  readonly findAuthorityPackets: () => Promise<readonly string[]>;
  readonly outputPath?: (planPath: string) => string;
}

const PACKET_FILE = /(?:^|\/)authority-packet\.json$/u;

/** Discover packet identities without filesystem access for an enumerable authority source. */
export const listAuthorityPackets = async (
  source: AuthoritySource
): Promise<readonly string[]> => {
  if (source.list === undefined) {
    throw new Error(
      "authority packet discovery requires a source that can list spec documents"
    );
  }
  return (await source.list("spec"))
    .filter((id) => PACKET_FILE.test(id))
    .toSorted();
};

export const readPlansFromAuthority = async (
  adapterManifest: Pick<AdapterManifest, "authorityPackets">,
  options: RunPlanSelection,
  input: CertificationAuthorityInput,
  {
    compileValidator,
    createControlInputValidation,
    findAuthorityPackets,
    outputPath,
  }: RunPlanDependencies
): Promise<CompiledConformancePlan[]> => {
  const planPaths = new Set(options.plans);
  const packetPaths =
    options.packets.length > 0
      ? options.packets
      : adapterManifest.authorityPackets;
  for (const packetPath of packetPaths) {
    const packet = await readAuthorityPacket(input.source, packetPath);
    for (const plan of packet.conformancePlans ?? []) {
      planPaths.add(plan.path);
    }
  }
  const authority = await loadCertificationAuthority(packetPaths, input);
  const planSchema = await input.source.readText(PLAN_SCHEMA_AUTHORITY_ID);
  const plans: CompiledConformancePlan[] = [];

  for (const planPath of [...planPaths].toSorted()) {
    const compiled = await loadConformancePlanFromAuthority(planPath, {
      compileValidator,
      outputPath: outputPath?.(planPath),
      planSchema,
      source: input.source,
    });
    const catalog = authority.packets.get(compiled.plan.packetId)?.catalog;
    if (catalog === undefined) {
      const enforcementAuthority = authority.packets.has(compiled.plan.packetId)
        ? authority
        : await loadCertificationAuthority(await findAuthorityPackets(), input);
      if (
        assessConformancePlan(
          compiled.plan,
          planPath,
          enforcementAuthority,
          compiled.fixtures,
          input.schemas,
          createControlInputValidation
        ).mode === "enforcing"
      ) {
        throw new Error(
          `verification: enforcing plan ${compiled.plan.planId} requires the operation catalog for packet ${compiled.plan.packetId}; load its authority packet`
        );
      }
    }
    const assessment = assessConformancePlan(
      compiled.plan,
      planPath,
      authority,
      compiled.fixtures,
      input.schemas,
      createControlInputValidation
    );
    assertCertificationEnforcement([
      assessment.profileIds.length > 0
        ? assessment
        : {
            ...assessment,
            violations: assessment.violations.filter(
              (violation) => violation.rule === "control-input"
            ),
          },
    ]);
    plans.push({ ...compiled, catalog });
  }
  return plans;
};
