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

import { MACHINE_AUTHORITY_GUARDRAILS_STEP } from "../verify.js";
import type { VerificationStep } from "../verify.js";

export const READ_ONLY_AUTHORITY_GUARDRAILS_STEP: VerificationStep = {
  command: [...MACHINE_AUTHORITY_GUARDRAILS_STEP.command, "--read-only"],
  id: "read-only machine authority guardrails",
};
