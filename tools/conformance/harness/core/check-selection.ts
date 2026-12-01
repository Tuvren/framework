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

/** Portable check-selection semantics: capability/required selection and server-clock detection. */

import { requiresHandleProtocolUpgrade } from "./operation-steps.js";

interface SelectionInput {
  adapter: ReadonlySet<string>;
  checkId: string;
  protocolVersion: string;
  requested: ReadonlySet<string>;
  required: readonly string[];
  steps:
    | readonly { action?: string; arguments?: Record<string, unknown> }[]
    | undefined;
}

export const needsServerClock = (steps: SelectionInput["steps"]): boolean =>
  (steps ?? []).some((step) => {
    if (step.action !== "setClock") {
      return false;
    }
    const source = step.arguments?.source;
    return (
      source === "server" ||
      (typeof source === "object" &&
        source !== null &&
        (("$literal" in source && source.$literal === "server") ||
          "$ref" in source))
    );
  });

export const selectCheck = ({
  adapter,
  checkId,
  protocolVersion,
  requested,
  required: declared,
  steps,
}: SelectionInput): { checkId: string; selected: boolean; reason?: string } => {
  const required = needsServerClock(steps)
    ? [...new Set([...declared, "clock.backend-server"])]
    : declared;
  const missing = required.filter((capability) => !adapter.has(capability));
  const matches =
    requested.size === 0 ||
    required.some((capability) => requested.has(capability));
  const reasons: string[] = [];
  if (missing.length > 0) {
    reasons.push(`missing capabilities: ${missing.join(", ")}`);
  }
  if (!matches) {
    reasons.push(
      `outside requested capabilities: ${[...requested].join(", ")}`
    );
  }
  if (requiresHandleProtocolUpgrade(steps, protocolVersion)) {
    reasons.push(
      "requires adapter protocol >= 0.2.0 for operation handle steps"
    );
  }
  return {
    checkId,
    selected: reasons.length === 0,
    ...(reasons.length === 0 ? {} : { reason: reasons.join("; ") }),
  };
};
