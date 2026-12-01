import type { ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type {
  AuthoritySource,
  SyncAuthoritySource,
} from "../harness/core/authority-source.js";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.js";
import type { CatalogOperation } from "./certification-rules.js";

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

/** Create control-input validation without touching the filesystem. */
export const createControlInputValidation = (
  encoding: unknown
): ControlInputValidation => {
  if (!isRecord(encoding)) {
    throw new Error("invalid observation encoding schema");
  }

  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addSchema(encoding);
  const validators = new Map<string, ValidateFunction>();

  const operationInputProblem = (
    operation: CatalogOperation | undefined,
    input: unknown,
    projected = false
  ): string | undefined => {
    if (operation?.input === undefined) {
      return undefined;
    }
    const value = projected ? unwrapLiterals(input) : input;
    const schema = projected
      ? projectedSchema(operation.input, input)
      : operation.input;
    const key = JSON.stringify(schema);
    let validate = validators.get(key);
    if (validate === undefined) {
      validate = ajv.compile(schema);
      validators.set(key, validate);
    }
    return validate(value)
      ? undefined
      : `${operation.operationId} arguments: ${ajv.errorsText(validate.errors)}`;
  };

  return {
    controlInputProblem: (operation, input, projected = false) =>
      operation?.kind === "control"
        ? operationInputProblem(operation, input, projected)
        : undefined,
    operationInputProblem,
  };
};

/** Load control-input validation through an authority port. */
export const readControlInputValidation = async (
  source: AuthoritySource
): Promise<ControlInputValidation> =>
  createControlInputValidation(
    (await source.readText(CONTROL_INPUT_ENCODING_SCHEMA_PATH)).parseJson()
  );

/** Synchronous authority read for compatibility driver composition. */
export const readControlInputValidationSync = (
  source: SyncAuthoritySource
): ControlInputValidation =>
  createControlInputValidation(
    source.readTextSync(CONTROL_INPUT_ENCODING_SCHEMA_PATH).parseJson()
  );

export const controlConsumesInstance = (
  operation: CatalogOperation | undefined
): boolean =>
  operation?.kind === "control" &&
  operation.handles?.consumes?.includes("instance") === true &&
  isRecord(operation.input) &&
  Array.isArray(operation.input.required) &&
  operation.input.required.includes("instance");

const projectedSchema = (schema: JsonSchema, value: unknown): JsonSchema => {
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

const unwrapLiterals = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(unwrapLiterals);
  }
  if (!isRecord(value)) {
    return value;
  }
  if (Object.hasOwn(value, "$literal")) {
    return value.$literal;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, unwrapLiterals(child)])
  );
};

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryValidation: ControlInputValidation | undefined;
const repositoryControlInputValidation = (): ControlInputValidation => {
  repositoryValidation ??= readControlInputValidationSync(
    repositoryAuthoritySource
  );
  return repositoryValidation;
};

/** Compatibility synchronous entry point; the pure injected form is {@link createControlInputValidation}. */
export const operationInputProblem = (
  operation: CatalogOperation | undefined,
  input: unknown,
  projected = false
): string | undefined =>
  repositoryControlInputValidation().operationInputProblem(
    operation,
    input,
    projected
  );

/** Compatibility synchronous entry point; the pure injected form is {@link createControlInputValidation}. */
export const controlInputProblem = (
  operation: CatalogOperation | undefined,
  input: unknown,
  projected = false
): string | undefined =>
  repositoryControlInputValidation().controlInputProblem(
    operation,
    input,
    projected
  );
