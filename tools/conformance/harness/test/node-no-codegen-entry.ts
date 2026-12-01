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

/** Narrow portable-core validation lane bundled to plain ESM for Node. */

import { META_CONFORMANCE_SCHEMA_VALID_SCHEMA } from "../../meta-conformance/schema-valid-fixture.js";
import { evaluateAssertions } from "../core/assertion-evaluation.js";
import { precompiledSchemaValidValidator } from "../precompiled-validators.js";

const schema = META_CONFORMANCE_SCHEMA_VALID_SCHEMA;

const check = {
  assertions: [{ kind: "schemaValid" as const, schema: "$.fixture.schema" }],
  checkId: "node.no-codegen",
  operation: "node.probe",
};
const dependencies = { schemaCompiler: precompiledSchemaValidValidator };
const passing = evaluateAssertions(
  check,
  { fixture: { schema }, result: { answer: "ready" } },
  dependencies
);
const failing = evaluateAssertions(
  check,
  { fixture: { schema }, result: null },
  dependencies
);
if (passing[0]?.status !== "pass" || failing[0]?.status !== "fail") {
  throw new Error(
    `representative portable validation failed: ${passing[0]?.status}/${failing[0]?.status}`
  );
}
console.log("node no-codegen portable validation passed");
