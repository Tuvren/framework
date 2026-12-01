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

import nodePath from "node:path";

import type { CertificationAuthorityInput } from "../certification/schema-validation.js";
import { loadCertificationAuthorityInput } from "../certification/schema-validation.js";
import {
  assessConformancePlan,
  assertCertificationEnforcement,
  loadCertificationAuthority,
} from "../plan-compiler/certification-assessment.js";
import {
  loadConformancePlanFromAuthority,
  PLAN_SCHEMA_AUTHORITY_ID,
} from "../plan-compiler/index.js";
import type { CompiledConformancePlan } from "../plan-compiler/index.js";
import type { AdapterManifest } from "./adapter-client.js";
import type { AuthoritySource } from "./core/authority-source.js";
import {
  adapterManifestValidator as precompiledAdapterManifestValidator,
  precompiledSchemaKeys,
} from "./generated/validators/index.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";
import {
  assertPrecompiledAuthoritySchema,
  precompiledTypeValidator,
} from "./precompiled-validators.js";
import type { TypePredicatePrecompiledValidator } from "./precompiled-validators.js";

interface AuthorityPacketManifest {
  conformancePlans?: {
    path: string;
    planId: string;
    planVersion: string;
  }[];
  operationCatalog?: string;
  packetId: string;
}

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const ADAPTER_MANIFEST_SCHEMA_AUTHORITY_ID =
  "tools/conformance/adapter-protocol/adapter-manifest.schema.json";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJsonSchema = (
  value: unknown,
  label: string
): boolean | Record<string, unknown> => {
  if (typeof value === "boolean" || isRecord(value)) {
    return value;
  }

  throw new Error(`${label} must contain a JSON Schema object or boolean`);
};

const adapterManifestValidators = new Map<
  string,
  TypePredicatePrecompiledValidator<AdapterManifest>
>();

const createAdapterManifestValidator = (
  schemaValue: unknown,
  label: string
): TypePredicatePrecompiledValidator<AdapterManifest> => {
  const schema = readJsonSchema(schemaValue, label);
  assertPrecompiledAuthoritySchema(
    schema,
    precompiledSchemaKeys.adapterManifest,
    label
  );
  return precompiledTypeValidator<AdapterManifest>(
    precompiledAdapterManifestValidator
  );
};

const adapterManifestValidator = async (
  source: AuthoritySource
): Promise<TypePredicatePrecompiledValidator<AdapterManifest>> => {
  const document = await source.readText(ADAPTER_MANIFEST_SCHEMA_AUTHORITY_ID);
  const cached = adapterManifestValidators.get(document.text);
  if (cached !== undefined) {
    return cached;
  }
  const created = createAdapterManifestValidator(
    document.parseJson(),
    document.id
  );
  adapterManifestValidators.set(document.text, created);
  return created;
};

const repositoryAuthoritySource = createRepositoryAuthoritySource();

export const readAdapterManifest = async (
  path: string,
  source: AuthoritySource = repositoryAuthoritySource
): Promise<AdapterManifest> => {
  const value = (await source.readText(path)).parseJson();
  const validate = await adapterManifestValidator(source);

  if (!validate(value)) {
    throw new Error(
      `${path} failed adapter manifest validation: ${validate.errors
        ?.map((error) => `${error.instancePath || "/"} ${error.message ?? ""}`)
        .join("; ")}`
    );
  }

  return value;
};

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

export const readPlans = async (
  adapterManifest: AdapterManifest,
  options: { packets: readonly string[]; plans: readonly string[] },
  authorityInput?: CertificationAuthorityInput
): Promise<CompiledConformancePlan[]> => {
  const input =
    authorityInput ??
    (await loadCertificationAuthorityInput(repositoryAuthoritySource));
  const planPaths = new Set(options.plans);
  const packetPaths =
    options.packets.length > 0
      ? options.packets
      : adapterManifest.authorityPackets;

  const visitPacket = async (index: number): Promise<void> => {
    const packetPath = packetPaths[index];
    if (packetPath === undefined) {
      return;
    }
    const packet = await readAuthorityPacket(input.source, packetPath);

    for (const plan of packet.conformancePlans ?? []) {
      planPaths.add(plan.path);
    }
    await visitPacket(index + 1);
  };
  await visitPacket(0);
  const authority = await loadCertificationAuthority(packetPaths, input);
  const planSchema = await input.source.readText(PLAN_SCHEMA_AUTHORITY_ID);

  const plans: CompiledConformancePlan[] = [];

  const sortedPaths = [...planPaths].toSorted();
  const visitPlan = async (index: number): Promise<void> => {
    const planPath = sortedPaths[index];
    if (planPath === undefined) {
      return;
    }
    const compiled = await loadConformancePlanFromAuthority(planPath, {
      outputPath: nodePath.resolve(REPO_ROOT, planPath),
      planSchema,
      source: input.source,
    });
    const catalog = authority.packets.get(compiled.plan.packetId)?.catalog;
    if (catalog === undefined) {
      const enforcementAuthority = authority.packets.has(compiled.plan.packetId)
        ? authority
        : await loadCertificationAuthority(undefined, input);
      if (
        assessConformancePlan(
          compiled.plan,
          planPath,
          enforcementAuthority,
          compiled.fixtures,
          input.schemas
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
      input.schemas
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
    await visitPlan(index + 1);
  };
  await visitPlan(0);

  return plans;
};
