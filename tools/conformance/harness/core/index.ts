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
 * Portable conformance semantic core entry point.
 *
 * Every certification semantic decision — plan compilation and validation,
 * check assertion and control semantics, certification rules, evidence
 * derivation, profile and control matching, certificate decision inputs,
 * negative-control classification, and claim coverage — is re-exported here
 * from dependency-free portable modules. This module and its transitive
 * closure contain no `node:`/`bun` imports, no filesystem access, no runtime
 * code generation, and no host singletons; schema compilation, repository
 * probing, subprocess orchestration, and persistence live in the Node driver
 * layer that injects them.
 */

// biome-ignore lint/performance/noBarrelFile: deliberate portable-core entry surface: the core entry point is a curated re-export barrel by design
export * from "./adapter-manifest.js";
export * from "./assertion-evaluation.js";
export * from "./assertion-integrity.js";
export * from "./assertion-operand-error.js";
export * from "./assertion-path.js";
export * from "./assertion-schema.js";
export * from "./assertion-value-comparison.js";
export * from "./barrier-steps.js";
export * from "./certificate.js";
export * from "./certification-assessment.js";
export * from "./certification-manifest.js";
export * from "./check-cleanup.js";
export * from "./check-selection.js";
export * from "./collect-steps.js";
export * from "./fault-activation.js";
export * from "./observation-comparison.js";
export * from "./operation-steps.js";
export * from "./profile.js";
export * from "./profile-bundles.js";
export * from "./run-plans.js";
export * from "./step-arguments.js";
export * from "./step-execution.js";
export * from "./adapter-host-frame.js";
export * from "./adapter-protocol.js";
export * from "./assertion-id.js";
export * from "./authority-source.js";
export * from "./bytes.js";
export * from "./certification-digests.js";
export * from "./certification-rules.js";
export * from "./certification-schemas.js";
export * from "./claim-coverage.js";
export * from "./control-input.js";
export * from "./control-link.js";
export * from "./digest.js";
export * from "./evidence.js";
export * from "./in-process-adapter-transport.js";
export * from "./json-rpc-error.js";
export * from "./json-rpc-session.js";
export * from "./kernel-integrity.js";
export * from "./lossless-frame.js";
export * from "./negative-controls.js";
export * from "./observation-encoding.js";
export * from "./packet-closure.js";
export * from "./plan.js";
export * from "./plan-barrier-rules.js";
export * from "./plan-handle-rules.js";
export * from "./plan-oracle-shape.js";
export * from "./secret-absence.js";
export * from "./semver.js";
export * from "./structural-equality.js";
export * from "./text.js";
export { ObservationEncodingError } from "./lossless-frame.js";
export * from "./verifier-authority.js";
