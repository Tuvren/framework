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

/** Portable assertion identity semantics. */

export const assertionId = (
  checkId: string,
  index: number,
  kind: string,
  stepId?: string
): string =>
  `${checkId}${stepId === undefined ? "" : `.${stepId}`}.${index + 1}.${kind}`;

export const requiredEvidenceAssertionId = (
  checkId: string,
  path: string
): string => `${checkId}.requiredEvidence.${path}`;

export const diagnosticAssertionIds = (checkId: string) => ({
  setup: `${checkId}.setup`,
  cleanup: `${checkId}.cleanup`,
  faultActivation: `${checkId}.faultActivation`,
  faultSupport: `${checkId}.faultSupport`,
  serverClock: `${checkId}.serverClock`,
  nativeError: `${checkId}.nativeError`,
});

export const profileApplicabilityAssertionId = (checkId: string): string =>
  `${checkId}.applicability`;
