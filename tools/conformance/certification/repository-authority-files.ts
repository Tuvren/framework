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

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { CONTROL_INVOCATION } from "../meta-conformance/control-invocation.js";

const run = promisify(execFile);

/** The existing certificate's repository-wide source authority inventory. */
export const listRepositoryVerifierAuthorityIds = async (
  root: string
): Promise<readonly string[]> => {
  const { stdout } = await run(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "spec",
      "tools/schemas",
      "tools/conformance/adapter-protocol/*.schema.json",
      "tools/conformance/certification/certified-projects.json",
    ],
    {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, [CONTROL_INVOCATION]: undefined },
    }
  );
  return stdout.split("\0").filter(Boolean);
};
