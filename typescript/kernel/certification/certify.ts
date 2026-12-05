import process from "node:process";

import { memoryCertificationConfig } from "./memory.ts";
import { runCertification } from "./runner.ts";

const profiles = process.argv.slice(2);
await runCertification(
  memoryCertificationConfig(
    process.versions.bun === undefined
      ? process.version
      : `Bun ${process.versions.bun}`
  ),
  profiles.length === 0 ? undefined : profiles
);
