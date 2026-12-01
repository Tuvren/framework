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

import { readdir } from "node:fs/promises";
import nodePath from "node:path";

import type { AuthorityTextDocument } from "../harness/core/authority-source.js";
import type {
  CompiledConformancePlan,
  ConformancePlanSchemaValidator,
  LoadConformancePlanFromAuthorityOptions,
} from "../harness/core/plan.js";
import {
  PLAN_SCHEMA_AUTHORITY_ID,
  loadConformancePlanFromAuthority as loadConformancePlanFromAuthorityCore,
} from "../harness/core/plan.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import {
  conformancePlanValidatorForAuthority,
  createConformancePlanValidator as createPrecompiledPlanValidator,
} from "../harness/precompiled-plan.js";

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../..");
const SPEC_ROOT = nodePath.resolve(REPO_ROOT, "spec");
const PLAN_SCHEMA_PATH = nodePath.resolve(REPO_ROOT, PLAN_SCHEMA_AUTHORITY_ID);

/** Preserve the filesystem label for callers of the legacy validator facade. */
export const createConformancePlanValidator = (
  schemaValue: unknown,
  label = PLAN_SCHEMA_PATH
): ConformancePlanSchemaValidator =>
  createPrecompiledPlanValidator(schemaValue, label);

// biome-ignore lint/performance/noBarrelFile: compatibility facade preserves the existing import path
export { conformancePlanValidatorForAuthority } from "../harness/precompiled-plan.js";

/** Load one plan, its schema, and its fixture/scenario references through an authority port. */
export const loadConformancePlanFromAuthority = async (
  planPath: string,
  options: Omit<LoadConformancePlanFromAuthorityOptions, "compileValidator">
): Promise<CompiledConformancePlan> =>
  loadConformancePlanFromAuthorityCore(planPath, {
    ...options,
    compileValidator: conformancePlanValidatorForAuthority,
  });

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryPlanSchemaPromise: Promise<AuthorityTextDocument> | undefined;
const repositoryPlanSchema = (): Promise<AuthorityTextDocument> => {
  repositoryPlanSchemaPromise ??= repositoryAuthoritySource.readText(
    PLAN_SCHEMA_AUTHORITY_ID
  );
  return repositoryPlanSchemaPromise;
};

/**
 * Node filesystem driver compatibility entry point. New portable callers should
 * use {@link loadConformancePlanFromAuthority} with explicit authority input.
 */
export const loadConformancePlan = async (
  planPath: string
): Promise<CompiledConformancePlan> =>
  loadConformancePlanFromAuthority(planPath, {
    outputPath: nodePath.resolve(REPO_ROOT, planPath),
    planSchema: await repositoryPlanSchema(),
    source: repositoryAuthoritySource,
  });

// Tolerates a port segment between "conformance" and "plans" (e.g.
// spec/conformance/kernel/plans/x.json) — only the immediate parent
// directory name and a "conformance" ancestor segment are required.
const isConformancePlansPath = (entryPath: string): boolean => {
  const segments = entryPath.split("/");
  const plansIndex = segments.lastIndexOf("plans");
  return (
    plansIndex === segments.length - 2 &&
    segments.slice(0, plansIndex).includes("conformance")
  );
};

const findPlanFiles = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const plans: string[] = [];

  const visit = async (index: number): Promise<void> => {
    const entry = entries[index];
    if (entry === undefined) {
      return;
    }
    const entryPath = nodePath.resolve(directory, entry.name);

    if (entry.isDirectory()) {
      plans.push(...(await findPlanFiles(entryPath)));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".json") &&
      isConformancePlansPath(entryPath)
    ) {
      plans.push(entryPath);
    }
    await visit(index + 1);
  };
  await visit(0);

  return plans;
};

export const findConformancePlans = async (): Promise<string[]> => {
  // No existsSync guard on the root: a missing spec/ (sparse checkout,
  // wrong cwd) must fail loudly, never yield an empty plan set that lets
  // downstream validation pass vacuously.
  const paths = await findPlanFiles(SPEC_ROOT);
  if (paths.length === 0) {
    throw new Error(
      `found zero conformance plans under ${SPEC_ROOT} — refusing to report a vacuous pass`
    );
  }
  return paths.map((path) => nodePath.relative(REPO_ROOT, path)).toSorted();
};

export {
  compileConformancePlan,
  PLAN_SCHEMA_AUTHORITY_ID,
} from "../harness/core/plan.js";
export type {
  AssertionKind,
  CompiledConformancePlan,
  CompiledConformancePlanCheck,
  CompileConformancePlanInput,
  ConformancePlan,
  ConformancePlanArgumentLiteral,
  ConformancePlanArgumentReference,
  ConformancePlanAssertion,
  ConformancePlanCapture,
  ConformancePlanCheck,
  ConformancePlanElementAssertion,
  ConformancePlanNumericOperand,
  ConformancePlanReference,
  ConformancePlanStep,
  ConformancePlanStepAction,
  ConformancePlanValueOperators,
  ConformancePlanWhen,
} from "../harness/core/plan.js";
export type { LoadConformancePlanFromAuthorityOptions } from "../harness/core/plan.js";
