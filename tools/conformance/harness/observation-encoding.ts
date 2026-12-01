import type { ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

import type { CatalogOperation } from "../plan-compiler/certification-rules.js";
import type {
  AuthoritySource,
  SyncAuthoritySource,
} from "./core/authority-source.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";

export class ObservationEncodingError extends Error {
  override name = "ObservationEncodingError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type ObservationDomain = "events" | "result" | "state";
interface ObservationInput {
  readonly events?: readonly unknown[];
  readonly result?: unknown;
  readonly state?: unknown;
}

export const OBSERVATION_ENCODING_SCHEMA_PATH =
  "tools/schemas/conformance-observation-encoding.schema.json";

/** Observation validation compiled from explicit encoding schema authority. */
export interface ObservationEncodingValidation {
  validateObservation(
    operation: CatalogOperation | undefined,
    observation: {
      events?: readonly unknown[];
      result?: unknown;
      state?: unknown;
    },
    requireResult?: boolean
  ): void;
}

/** Create observation validation without host I/O. */
export const createObservationEncodingValidation = (
  encoding: unknown
): ObservationEncodingValidation => {
  if (!isRecord(encoding)) {
    throw new Error("invalid observation encoding schema");
  }
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addSchema(encoding);
  const encodingId =
    typeof encoding.$id === "string"
      ? encoding.$id
      : "https://tuvren.dev/schemas/conformance-observation-encoding.schema.json";
  const validateRecord = ajv.compile({ $ref: `${encodingId}#/$defs/record` });
  const validators = new Map<string, ValidateFunction>();

  const assertSchema = (
    validate: ValidateFunction,
    value: unknown,
    label: string
  ): void => {
    if (!validate(value)) {
      throw new ObservationEncodingError(
        `${label}: ${ajv.errorsText(validate.errors)}`
      );
    }
  };

  const validateMapKeys = (entries: unknown, label: string): void => {
    if (Array.isArray(entries)) {
      const keys = new Set<string>();
      for (const entry of entries) {
        if (
          !Array.isArray(entry) ||
          typeof entry[0] !== "string" ||
          keys.has(entry[0])
        ) {
          throw new ObservationEncodingError(
            `${label}: map keys must be unique strings`
          );
        }
        keys.add(entry[0]);
      }
    }
  };

  const validateEncoding = (value: unknown, label: string): void => {
    if (
      typeof value === "number" &&
      (!Number.isSafeInteger(value) || Object.is(value, -0))
    ) {
      throw new ObservationEncodingError(
        `${label}: expected a safe integer without negative zero`
      );
    }
    if (Array.isArray(value)) {
      for (const [index, entry] of value.entries()) {
        validateEncoding(entry, `${label}.${index}`);
      }
      return;
    }
    if (isRecord(value)) {
      if (Object.hasOwn(value, "$bytes") || Object.hasOwn(value, "$map")) {
        assertSchema(validateRecord, value, label);
      }
      validateMapKeys(value.$map, label);
      for (const [key, entry] of Object.entries(value)) {
        validateEncoding(entry, `${label}.${key}`);
      }
      return;
    }
    assertSchema(validateRecord, value, label);
  };

  const toleratedUndeclaredObservation = (
    domain: ObservationDomain,
    value: unknown
  ): boolean =>
    (domain === "events" && Array.isArray(value) && value.length === 0) ||
    (domain === "state" && value === null);

  const validatorFor = (
    schema: NonNullable<CatalogOperation["observation"][ObservationDomain]>
  ): ValidateFunction => {
    const key = JSON.stringify(schema);
    const cached = validators.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const compiled = ajv.compile(schema);
    validators.set(key, compiled);
    return compiled;
  };

  const validateDomain = (
    operation: CatalogOperation,
    observation: ObservationInput,
    domain: ObservationDomain,
    requireResult: boolean
  ): void => {
    const value = observation[domain];
    if (value === undefined && !(requireResult && domain === "result")) {
      return;
    }
    const schema = operation.observation[domain];
    if (schema === undefined) {
      if (toleratedUndeclaredObservation(domain, value)) {
        return;
      }
      throw new ObservationEncodingError(
        `${operation.operationId} does not declare ${domain}`
      );
    }
    const label = `${operation.operationId}.${domain}`;
    validateEncoding(value, label);
    assertSchema(validatorFor(schema), value, label);
  };

  return {
    validateObservation: (operation, observation, requireResult = false) => {
      if (operation === undefined) {
        return;
      }
      for (const domain of ["result", "events", "state"] as const) {
        validateDomain(operation, observation, domain, requireResult);
      }
    },
  };
};

/** Load observation validation through an authority input port. */
export const readObservationEncodingValidation = async (
  source: AuthoritySource
): Promise<ObservationEncodingValidation> =>
  createObservationEncodingValidation(
    (await source.readText(OBSERVATION_ENCODING_SCHEMA_PATH)).parseJson()
  );

/** Synchronous authority read for compatibility driver composition. */
export const readObservationEncodingValidationSync = (
  source: SyncAuthoritySource
): ObservationEncodingValidation =>
  createObservationEncodingValidation(
    source.readTextSync(OBSERVATION_ENCODING_SCHEMA_PATH).parseJson()
  );

const repositoryAuthoritySource = createRepositoryAuthoritySource();
let repositoryValidation: ObservationEncodingValidation | undefined;
const repositoryObservationValidation = (): ObservationEncodingValidation => {
  repositoryValidation ??= readObservationEncodingValidationSync(
    repositoryAuthoritySource
  );
  return repositoryValidation;
};

/** Compatibility entry point; the explicit form is {@link createObservationEncodingValidation}. */
export const validateObservation = (
  operation: CatalogOperation | undefined,
  observation: {
    events?: readonly unknown[];
    result?: unknown;
    state?: unknown;
  },
  requireResult = false,
  validation: ObservationEncodingValidation = repositoryObservationValidation()
): void =>
  validation.validateObservation(operation, observation, requireResult);

const TOKEN =
  /"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]|true|false|null/gu;
const NONZERO_DIGIT = /[1-9]/u;
const NUMBER =
  /^-?(?<whole>\d+)(?:\.(?<fraction>\d+))?(?:[eE](?<exponent>[+-]?\d+))?$/u;

const assertIntegerToken = (token: string): void => {
  const number = Number(token);
  const groups = NUMBER.exec(token)?.groups;
  if (
    groups === undefined ||
    !Number.isSafeInteger(number) ||
    Object.is(number, -0)
  ) {
    throw new ObservationEncodingError(
      `noncanonical integer in adapter frame: ${token}`
    );
  }
  const fraction = groups.fraction ?? "";
  const digits = `${groups.whole}${fraction}`;
  const places = fraction.length - Number(groups.exponent ?? "0");
  if (places > 0 && NONZERO_DIGIT.test(digits.slice(-places))) {
    throw new ObservationEncodingError(
      `fractional integer in adapter frame: ${token}`
    );
  }
};

const recordObjectKey = (
  keys: Set<string> | null | undefined,
  token: string
): void => {
  if (keys === undefined || keys === null) {
    return;
  }
  const key: unknown = JSON.parse(token);
  if (typeof key !== "string") {
    throw new ObservationEncodingError("invalid object key");
  }
  if (keys.has(key)) {
    throw new ObservationEncodingError(
      `duplicate object key in adapter frame: ${key}`
    );
  }
  keys.add(key);
};

/** Inspect tokens before JSON.parse discards repeated keys or rounds numbers. */
export const assertLosslessFrame = (text: string): void => {
  const stack: (Set<string> | null)[] = [];
  let previous = "";
  for (const match of text.matchAll(TOKEN)) {
    const [token] = match;
    if (token === "{") {
      stack.push(new Set());
    } else if (token === "[") {
      stack.push(null);
    } else if (token === "}" || token === "]") {
      stack.pop();
    } else if (
      token.startsWith('"') &&
      (previous === "{" || previous === ",")
    ) {
      recordObjectKey(stack.at(-1), token);
    } else if (NUMBER.test(token)) {
      assertIntegerToken(token);
    }
    previous = token;
  }
};
