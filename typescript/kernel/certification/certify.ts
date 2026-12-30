import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";

import { validateAdapterIdentity } from "./adapter-identity.ts";
import { memoryCertificationConfig } from "./memory.ts";
import { runCertification } from "./runner.ts";

const config = memoryCertificationConfig(
  process.versions.bun === undefined
    ? process.version
    : `Bun ${process.versions.bun}`,
  new AsyncLocalStorage()
);
const { profiles, checkOnly } = await validateAdapterIdentity(
  config,
  process.argv.slice(2)
);
if (!checkOnly) {
  await runCertification(config, profiles.length === 0 ? undefined : profiles);
}
