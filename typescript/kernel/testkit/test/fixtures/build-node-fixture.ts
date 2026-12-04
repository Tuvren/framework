import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { build } from "bun";

export const withNodeFixture = async (
  file: string,
  use: (executable: string, entrypoint: string) => Promise<void>
): Promise<void> => {
  const cache = path.join(import.meta.dirname, "../../../../../.cache");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "backend-certification-"));
  try {
    const fixture = path.join(import.meta.dirname, `${file}.ts`);
    const buildResult = await build({
      entrypoints: [fixture],
      external: ["better-sqlite3"],
      target: "node",
      format: "esm",
      naming: "[name].mjs",
      outdir: directory,
    });
    const entrypoint = buildResult.outputs[0]?.path;
    if (!buildResult.success || entrypoint === undefined) {
      throw new Error(`failed to build Node fixture ${file}`);
    }
    if (file === "certification-node-child") {
      const backends = path.join(import.meta.dirname, "../../../backends");
      await Promise.all(
        ["sqlite", "postgres"].map(async (backend) => {
          await cp(
            path.join(backends, backend, "migrations"),
            path.join(directory, `${backend}-migrations`),
            { recursive: true }
          );
        })
      );
    }
    const node = execFileSync("node", ["-p", "process.execPath"], {
      encoding: "utf-8",
    }).trim();
    await use(node, entrypoint);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
};
