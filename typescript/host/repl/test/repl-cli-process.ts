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

import childProcess from "node:child_process";
import { once } from "node:events";
import nodePath from "node:path";

const readCliProcessEnv = (
  envOverrides?: Record<string, string | undefined>
): Record<string, string | undefined> => ({
  CI: process.env.CI,
  FORCE_COLOR: undefined,
  HOME: process.env.HOME,
  LANG: process.env.LANG,
  LC_ALL: process.env.LC_ALL,
  NODE_OPTIONS: process.env.NODE_OPTIONS,
  NO_COLOR: undefined,
  PATH: process.env.PATH,
  TEMP: process.env.TEMP,
  TERM: process.env.TERM,
  TMP: process.env.TMP,
  TMPDIR: process.env.TMPDIR,
  TZ: process.env.TZ,
  USER: process.env.USER,
  ...envOverrides,
});

export const runCliProcess = async (input: {
  argv?: readonly string[];
  envOverrides?: Record<string, string | undefined>;
  stdin?: string;
}): Promise<{ exitCode: number | null; stderr: string; stdout: string }> => {
  const cli = childProcess.spawn(
    "node",
    [
      nodePath.join(process.cwd(), "dist/cli.js"),
      ...(input.argv ?? ["--backend", "memory", "--provider", "fixture"]),
    ],
    {
      cwd: process.cwd(),
      env: readCliProcessEnv(input.envOverrides),
      stdio: "pipe",
    }
  );
  let stdout = "";
  let stderr = "";

  cli.stdout.on("data", (chunk: Buffer | string) => {
    stdout += String(chunk);
  });
  cli.stderr.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  cli.stdin.end(input.stdin ?? "");

  const closeArgs: unknown[] = await once(cli, "close");
  const [exitCode] = closeArgs;
  if (exitCode !== null && typeof exitCode !== "number") {
    throw new TypeError("expected CLI process exit code");
  }
  return { exitCode, stderr, stdout };
};
