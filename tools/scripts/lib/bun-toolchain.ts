import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { version } from "bun";

import manifest from "../../../package.json" with { type: "json" };

const installedVersion = (file: string): unknown => {
  const pkg: unknown = JSON.parse(readFileSync(new URL(file), "utf8"));
  return pkg && typeof pkg === "object" && "version" in pkg
    ? pkg.version
    : undefined;
};

export const assertBunToolchain = (): void => {
  const types = import.meta.resolve("@types/bun/package.json");
  const declarations = import.meta.resolve("bun-types/package.json", types);
  const pins = {
    packageManager: manifest.packageManager,
    "Bun on PATH": execFileSync("bun", ["--version"], {
      encoding: "utf8",
    }).trim(),
    "@types/bun": manifest.devDependencies["@types/bun"],
    "installed @types/bun": installedVersion(types),
    "installed bun-types": installedVersion(declarations),
  };
  for (const [name, actual] of Object.entries(pins)) {
    const expected = name === "packageManager" ? `bun@${version}` : version;
    if (actual !== expected) {
      throw new Error(
        `${name} is ${String(actual)}, expected ${expected}. Align devenv.nix, packageManager and @types/bun, then reinstall with the pinned Bun.`
      );
    }
  }
};

if (import.meta.main) {
  assertBunToolchain();
}
