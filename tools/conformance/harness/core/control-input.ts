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

/** Portable operation input validation: schema projection and literal unwrapping. */

import type { CatalogOperation } from "./certification-rules.js";
import { isOperationHandleStep } from "./operation-steps.js";
import { barrierControlArguments } from "./plan-barrier-rules.js";
import type { ConformancePlanStep } from "./plan.js";

type JsonSchema = boolean | Record<string, unknown>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const CONTROL_INPUT_ENCODING_SCHEMA_PATH =
  "tools/schemas/conformance-observation-encoding.schema.json";

/** Synchronous control-input validation compiled from explicitly supplied encoding schema authority. */
export interface ControlInputValidation {
  controlInputProblem(
    operation: CatalogOperation | undefined,
    input: unknown,
    projected?: boolean
  ): string | undefined;
  operationInputProblem(
    operation: CatalogOperation | undefined,
    input: unknown,
    projected?: boolean
  ): string | undefined;
}

/** Control-input validation factory shape injected into certification rule wiring. */
export type ControlInputValidationFactory = (
  encoding: unknown
) => ControlInputValidation;

/** Compiled schema validator shape required by control-input validation. */
export interface ControlInputSchemaValidator {
  (value: unknown): boolean;
  errors?: readonly unknown[] | null;
}

/** Schema compiler injected by the host driver; the portable core never compiles schemas itself. */
export interface ControlInputSchemaCompiler {
  compile(schema: unknown): ControlInputSchemaValidator;
  errorsText(errors: readonly unknown[] | null | undefined): string;
}

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "boolean" || isRecord(value);

interface ProjectionGroup {
  keyword: "allOf" | "anyOf" | "oneOf";
  branches: JsonSchema[];
}

const projectionGroups = (
  schema: Record<string, unknown>,
  encoding: Record<string, unknown>
): ProjectionGroup[] => {
  const groups: ProjectionGroup[] = [];
  if (typeof schema.$ref === "string") {
    const [base, name] = schema.$ref.split("#/$defs/");
    const target =
      name !== undefined &&
      (base === "" || base === encoding.$id) &&
      isRecord(encoding.$defs)
        ? encoding.$defs[name]
        : undefined;
    if (!isSchema(target)) {
      throw new Error(`unknown projected input schema ${schema.$ref}`);
    }
    groups.push({ keyword: "allOf", branches: [target] });
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches)) {
      groups.push({ keyword, branches: branches.filter(isSchema) });
    }
  }
  return groups;
};

/** A fixed validator per container, independent of which children are references. */
export const projectionNode = (
  schema: JsonSchema,
  encoding: Record<string, unknown>
) => {
  if (!isRecord(schema)) {
    return { shape: schema, groups: [] };
  }
  const { $ref, allOf, anyOf, oneOf, ...shape } = schema;
  const groups = projectionGroups({ $ref, allOf, anyOf, oneOf }, encoding);
  const properties = new Map<string, JsonSchema>();
  if (isRecord(schema.properties)) {
    for (const [name, field] of Object.entries(schema.properties)) {
      if (isSchema(field)) {
        properties.set(name, field);
      }
    }
    shape.properties = Object.fromEntries(
      [...properties.keys()].map((key) => [key, true])
    );
  }
  const prefix = Array.isArray(schema.prefixItems)
    ? schema.prefixItems.filter(isSchema)
    : [];
  if (prefix.length > 0) {
    shape.prefixItems = prefix.map(() => true);
  }
  const items = isRecord(schema.items) ? schema.items : undefined;
  if (items !== undefined) {
    shape.items = true;
  }
  return {
    shape: Object.keys(shape).length === 0 ? true : shape,
    groups,
    properties,
    prefix,
    items,
  };
};

const containsReference = (
  value: unknown,
  references: ReadonlySet<unknown>
): boolean =>
  references.has(value) ||
  (typeof value === "object" &&
    value !== null &&
    Object.values(value).some((child) => containsReference(child, references)));

const isCanonicalSyscall = (
  operation: CatalogOperation | undefined
): operation is CatalogOperation & { kind: "syscall" } =>
  operation?.kind === "syscall" && operation.deprecated !== true;

export const syscallProjectionProblem = (
  operation: CatalogOperation | undefined,
  step?: ConformancePlanStep
): string | undefined => {
  if (!isCanonicalSyscall(operation)) {
    return undefined;
  }
  if (step?.arguments === undefined) {
    return `${operation.operationId} requires a step with explicit arguments`;
  }
  if (
    step.action !== undefined &&
    step.action !== "dispatch" &&
    !isOperationHandleStep(step)
  ) {
    return `${operation.operationId} cannot use action ${step.action}`;
  }
  return undefined;
};

export const usesOperationInput = (
  step: ConformancePlanStep,
  operation: CatalogOperation | undefined
): boolean =>
  step.action === "start" ||
  (isCanonicalSyscall(operation) && !isOperationHandleStep(step));

/** Create control-input validation from explicit schema input and an injected compiler. */
export const createControlInputValidationWithCompiler = (
  encoding: unknown,
  compiler: ControlInputSchemaCompiler
): ControlInputValidation => {
  if (!isRecord(encoding)) {
    throw new Error("invalid observation encoding schema");
  }

  const validators = new Map<string, ControlInputSchemaValidator>();

  const validatorFor = (schema: JsonSchema): ControlInputSchemaValidator => {
    const key = JSON.stringify(schema);
    let validate = validators.get(key);
    if (validate === undefined) {
      validate = compiler.compile(schema);
      validators.set(key, validate);
    }
    return validate;
  };

  const validateValue = (
    schema: JsonSchema,
    value: unknown,
    path = ""
  ): string | undefined => {
    const validate = validatorFor(schema);
    if (validate(value)) {
      return undefined;
    }
    const additional = (validate.errors ?? []).flatMap((error) =>
      isRecord(error) &&
      error.keyword === "additionalProperties" &&
      isRecord(error.params) &&
      typeof error.params.additionalProperty === "string"
        ? [JSON.stringify(error.params.additionalProperty)]
        : []
    );
    const parameters = additional.length ? ` (${additional.join(", ")})` : "";
    const errors =
      path === ""
        ? validate.errors
        : validate.errors?.map((error) =>
            isRecord(error)
              ? { ...error, instancePath: `${path}${error.instancePath ?? ""}` }
              : error
          );
    return `${compiler.errorsText(errors)}${parameters}`;
  };

  const validateProjection = (
    schema: JsonSchema,
    value: unknown,
    references: ReadonlySet<unknown>,
    path = ""
  ): string | undefined => {
    if (references.has(value)) {
      return undefined;
    }
    const node = projectionNode(schema, encoding);
    for (const group of node.groups) {
      const issue = validateGroup(group, value, references, path);
      if (issue !== undefined) {
        return issue;
      }
    }
    if (node.shape === true) {
      return undefined;
    }
    const problem = validateValue(node.shape, value, path);
    if (problem !== undefined || typeof value !== "object" || value === null) {
      return problem;
    }
    return validateChildren(node, value, references, path);
  };

  const validateChildren = (
    node: ReturnType<typeof projectionNode>,
    value: object,
    references: ReadonlySet<unknown>,
    path: string
  ): string | undefined => {
    for (const [key, child] of Object.entries(value)) {
      const field = Array.isArray(value)
        ? (node.prefix?.[Number(key)] ?? node.items)
        : node.properties?.get(key);
      if (field !== undefined) {
        const issue = validateProjection(
          field,
          child,
          references,
          `${path}/${key}`
        );
        if (issue !== undefined) {
          return issue;
        }
      }
    }
    return undefined;
  };

  const validateGroup = (
    { keyword, branches }: ProjectionGroup,
    value: unknown,
    references: ReadonlySet<unknown>,
    path: string
  ): string | undefined => {
    const problems: string[] = [];
    for (const branch of branches) {
      const problem = validateProjection(branch, value, references, path);
      if (problem !== undefined) {
        problems.push(problem);
      } else if (keyword === "anyOf") {
        return undefined;
      }
    }
    if (keyword === "allOf") {
      return problems[0];
    }
    const matches = branches.length - problems.length;
    if (matches === 0) {
      return problems.join(", ");
    }
    // Only a reference inside this value can still disambiguate oneOf.
    if (matches > 1 && !containsReference(value, references)) {
      return `data${path} must match exactly one schema in oneOf`;
    }
    return undefined;
  };

  const operationInputProblem = (
    operation: CatalogOperation | undefined,
    input: unknown,
    projected = false
  ): string | undefined => {
    if (operation?.input === undefined) {
      return undefined;
    }
    let problem: string | undefined;
    if (!projected) {
      problem = validateValue(operation.input, input);
    } else if (isCanonicalSyscall(operation)) {
      const references = new Set<unknown>();
      const value = unwrapLiterals(input, references);
      if (references.size === 0) {
        problem = validateValue(operation.input, value);
      } else {
        validatorFor(operation.input);
        problem = validateProjection(operation.input, value, references);
      }
    } else {
      problem = validateValue(
        projectedSchema(operation.input, input),
        unwrapLiterals(input)
      );
    }
    return problem === undefined
      ? undefined
      : `${operation.operationId} arguments: ${problem}`;
  };

  return {
    controlInputProblem: (operation, input, projected = false) =>
      operation?.kind === "control"
        ? operationInputProblem(operation, input, projected)
        : undefined,
    operationInputProblem,
  };
};

export const controlConsumesInstance = (
  operation: CatalogOperation | undefined
): boolean =>
  operation?.kind === "control" &&
  operation.handles?.consumes?.includes("instance") === true &&
  isRecord(operation.input) &&
  Array.isArray(operation.input.required) &&
  operation.input.required.includes("instance");

/** Synthetic instance handle compile-time validation binds for instance-consuming controls. */
export const COMPILE_TIME_CONTROL_INSTANCE = "runner-instance";

/**
 * The exact input compile-time certification rules validate for a control
 * step: barrier and release actions synthesize their control arguments from
 * step fields rather than `step.arguments`, and instance-consuming controls
 * receive the synthetic runner instance handle — overwriting any plan-authored
 * `instance` entry exactly as the compile-time call site does. Both the
 * certification rules and the validator inventory projection must derive
 * control-step inputs through this one function: projecting raw step arguments
 * instead would compile validators for schemas the compiler never uses and
 * miss the schemas it does.
 */
export const compileTimeControlStepInput = (
  operation: CatalogOperation | undefined,
  step: ConformancePlanStep
): unknown => {
  const argumentsValue = barrierControlArguments(step);
  return controlConsumesInstance(operation)
    ? { ...argumentsValue, instance: COMPILE_TIME_CONTROL_INSTANCE }
    : argumentsValue;
};

export const projectedSchema = (
  schema: JsonSchema,
  value: unknown
): JsonSchema => {
  if (isRecord(value) && typeof value.$ref === "string") {
    return true;
  }
  if (!(isRecord(schema) && isRecord(value) && isRecord(schema.properties))) {
    return schema;
  }
  const properties = { ...schema.properties };
  for (const [key, child] of Object.entries(value)) {
    const field = properties[key];
    if (typeof field === "boolean" || isRecord(field)) {
      properties[key] = projectedSchema(field, child);
    }
  }
  return { ...schema, properties };
};

export const unwrapLiterals = (
  value: unknown,
  references?: Set<unknown>
): unknown => {
  if (Array.isArray(value)) {
    return value.map((child) => unwrapLiterals(child, references));
  }
  if (!isRecord(value)) {
    return value;
  }
  if (Object.hasOwn(value, "$literal")) {
    return value.$literal;
  }
  if (typeof value.$ref === "string") {
    references?.add(value);
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      unwrapLiterals(child, references),
    ])
  );
};
