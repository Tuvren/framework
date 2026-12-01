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

import type { AuthoritySource } from "./authority-source.js";
import { normalizeAuthorityId } from "./authority-source.js";
import type { VerifierDigests } from "./certification-digests.js";
import type { CertificationAuthorityInput } from "./certification-schemas.js";
import {
  collectPacketClosureInputs,
  collectUnselectedTransitionalOwnedIds,
  digestVerifierInputEntries,
  readVerifierInputEntries,
} from "./packet-closure.js";
import { readUndetectedRegisterReferences } from "./profile.js";

/** Authority bytes and the repository-wide inventory used by certificate digests. */
export interface VerifierAuthorityInput {
  readonly source: AuthoritySource;
  readonly listAuthorityIds: () => Promise<readonly string[]>;
  readonly loadCertificationInput: () => Promise<CertificationAuthorityInput>;
  readonly digestInputs?: (ids: readonly string[]) => Promise<string>;
}

const PACKET_FILE = /(?:^|\/)authority-packet\.json$/u;

export const selectSourceVerifierInputs = async (
  packetPaths: readonly string[],
  { source, listAuthorityIds, loadCertificationInput }: VerifierAuthorityInput
) => {
  const packets = packetPaths.map(normalizeAuthorityId);
  const plans: string[] = [];
  const catalogs: string[] = [];
  const profiles: string[] = [];
  const controls: string[] = [];
  const fixtures: string[] = [];
  const registers: string[] = [];
  for (const packetPath of packets) {
    const references = await readUndetectedRegisterReferences(
      packetPath,
      await loadCertificationInput()
    );
    registers.push(...[...references.values()].map(normalizeAuthorityId));
    const closure = await collectPacketClosureInputs([packetPath], source);
    plans.push(...closure.plans);
    catalogs.push(...closure.catalogs);
    profiles.push(...closure.profiles);
    controls.push(...closure.controls);
    fixtures.push(...closure.fixtures);
  }

  const inventory = (await listAuthorityIds()).map(normalizeAuthorityId);
  const excluded = await collectUnselectedTransitionalOwnedIds(
    inventory.filter((id) => PACKET_FILE.test(id)),
    packets,
    source
  );

  return {
    authority: inventory.filter((id) => !excluded.has(id)),
    catalogs,
    controls,
    fixtures: [...new Set(fixtures)],
    packets,
    plans,
    profiles,
    registers,
  };
};

export const computeSourceVerifierDigestsFromAuthority = async (
  packetPaths: readonly string[],
  input: VerifierAuthorityInput
): Promise<Omit<VerifierDigests, "harness">> => {
  const {
    authority,
    packets,
    plans,
    catalogs,
    fixtures,
    profiles,
    controls,
    registers,
  } = await selectSourceVerifierInputs(packetPaths, input);
  const digest =
    input.digestInputs ??
    (async (ids: readonly string[]) =>
      digestVerifierInputEntries(
        await readVerifierInputEntries(input.source, ids)
      ));
  return {
    packet: await digest(packets),
    plans: await digest(plans),
    catalogs: await digest(catalogs),
    fixtures: await digest(fixtures),
    profiles: await digest(profiles),
    controls: await digest(controls),
    verifierAuthority: await digest([
      ...authority,
      ...packets,
      ...plans,
      ...catalogs,
      ...profiles,
      ...controls,
      ...fixtures,
      ...registers,
    ]),
  };
};
