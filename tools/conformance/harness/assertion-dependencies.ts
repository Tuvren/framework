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

import { SECRET_VALUE_PATTERNS } from "@tuvren/core/security";

import type { AssertionEvaluationDependencies } from "./assertion-engine/index.js";
import type { AuthoritySource } from "./core/authority-source.js";
import { collectPacketIdentityRecipes } from "./core/packet-closure.js";
import { createKernelIdentity } from "./kernel-integrity.js";
import { createRepositoryAuthoritySource } from "./node-authority-source.js";

/**
 * Node driver composition for authority the portable assertion core cannot
 * load itself. The recipe document is read through the explicit authority
 * source port. The secret pattern list remains imported here, outside the
 * portable core, so the core neither duplicates nor statically depends on
 * the implementation tree.
 */
const repositoryAuthoritySource = createRepositoryAuthoritySource();

export const loadAssertionDependencies = async (
  identityRecipesPath: string,
  source: AuthoritySource = repositoryAuthoritySource
): Promise<AssertionEvaluationDependencies> => {
  const recipes = (await source.readText(identityRecipesPath)).parseJson();

  return {
    kernelIdentity: createKernelIdentity(recipes),
    secretPatterns: SECRET_VALUE_PATTERNS,
  };
};

/**
 * Packet-resolved assertion dependencies: the identity-recipes document is
 * resolved from the selected packets' own `identityRecipes` references
 * through the portable closure semantics rather than assumed to be the
 * canonical kernel file. A selection declaring exactly one recipes document
 * resolves it; a selection declaring none — today every non-kernel lane —
 * evaluates without kernel identity, so integrity assertions in such a
 * selection fail loudly instead of silently applying kernel recipes; a
 * selection declaring conflicting recipes is a configuration error.
 */
export const loadPacketAssertionDependencies = async (
  packetPaths: readonly string[],
  source: AuthoritySource = repositoryAuthoritySource
): Promise<AssertionEvaluationDependencies> => {
  const recipes = [
    ...(await collectPacketIdentityRecipes(packetPaths, source)),
  ].toSorted();
  if (recipes.length > 1) {
    throw new Error(
      `authority packet selection declares conflicting identity recipes: ${recipes.join(", ")}`
    );
  }
  const [identityRecipesPath] = recipes;
  if (identityRecipesPath === undefined) {
    return { secretPatterns: SECRET_VALUE_PATTERNS };
  }
  return await loadAssertionDependencies(identityRecipesPath, source);
};
