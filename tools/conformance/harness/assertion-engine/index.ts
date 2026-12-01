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

/**
 * Node driver facade: assertion evaluation semantics live in the portable
 * core. Callers outside EPIC-DK's write scope import this path and evaluate
 * schemaValid assertions without ever naming a compiler, so the facade
 * composes the driver's memoized Ajv compiler into dependencies that do not
 * carry one; the portable core itself only ever sees the injected seam.
 */

import type { ConformancePlanCheck } from "../../plan-compiler/index.js";
import type {
  AssertionContext,
  AssertionEvaluationDependencies,
} from "../core/assertion-evaluation.js";
import {
  diagnoseAssertions as diagnoseAssertionsCore,
  diagnoseAssertionsAsync as diagnoseAssertionsAsyncCore,
  evaluateAssertions as evaluateAssertionsCore,
  evaluateAssertionsAsync as evaluateAssertionsAsyncCore,
} from "../core/assertion-evaluation.js";
import { getCompiledSchemaValidator } from "./schema.js";

const withSchemaCompiler = (
  dependencies: AssertionEvaluationDependencies
): AssertionEvaluationDependencies =>
  dependencies.schemaCompiler === undefined
    ? { ...dependencies, schemaCompiler: getCompiledSchemaValidator }
    : dependencies;

export const diagnoseAssertions = (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): ReturnType<typeof diagnoseAssertionsCore> =>
  diagnoseAssertionsCore(check, context, withSchemaCompiler(dependencies));

export const diagnoseAssertionsAsync = async (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): Promise<ReturnType<typeof diagnoseAssertionsAsyncCore>> =>
  await diagnoseAssertionsAsyncCore(
    check,
    context,
    withSchemaCompiler(dependencies)
  );

export const evaluateAssertions = (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): ReturnType<typeof evaluateAssertionsCore> =>
  evaluateAssertionsCore(check, context, withSchemaCompiler(dependencies));

export const evaluateAssertionsAsync = async (
  check: ConformancePlanCheck,
  context: AssertionContext,
  dependencies: AssertionEvaluationDependencies = {}
): Promise<ReturnType<typeof evaluateAssertionsAsyncCore>> =>
  await evaluateAssertionsAsyncCore(
    check,
    context,
    withSchemaCompiler(dependencies)
  );

// biome-ignore lint/performance/noBarrelFile: compatibility facade re-exporting portable-core semantics at the stable legacy import path
export {
  diagnoseRequiredEvidence,
  evaluateRequiredEvidence,
} from "../core/assertion-evaluation.js";
export type {
  AssertionContext,
  AssertionDiagnosis,
  AssertionEvaluation,
  AssertionEvaluationDependencies,
  AssertionOperand,
} from "../core/assertion-evaluation.js";
export type { CompiledConformancePlanCheck } from "../../plan-compiler/index.js";
