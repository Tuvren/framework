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

import { defineConfig } from "tsup";

import { REPL_RUNTIME_VERSION } from "./src/lib/repl-runtime-version.js";

export default defineConfig({
  clean: true,
  define: { __REPL_RUNTIME_VERSION__: JSON.stringify(REPL_RUNTIME_VERSION) },
  dts: false,
  entry: ["src/index.ts", "src/cli.ts", "src/gemini-cli.ts"],
  format: ["esm"],
  outDir: "dist",
  sourcemap: false,
  target: "esnext",
  tsconfig: "tsconfig.tsup.json",
});
