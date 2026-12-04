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

/** Portable adapter manifest shape and command resolution semantics. */

import type { CertificateProcessBoundary } from "./certificate.js";

export interface AdapterManifest {
  adapterId: string;
  authorityPackets: string[];
  boundary: string;
  capabilities: string[];
  command: string[];
  executable?: string;
  implementationId: string;
  language: string;
  profiles?: string[];
  processBoundary?: CertificateProcessBoundary;
  storage?: "none" | "postgres-database" | "sqlite-directory" | "host";
  protocol: {
    name: "tuvren.conformance-adapter";
    transport: "json-rpc-2.0-stdio" | "in-process" | "host";
    version: string;
  };
  suiteId: string;
  suiteVersion: string;
}

export const adapterCommand = (
  manifest: Pick<AdapterManifest, "command" | "executable">
): string[] =>
  manifest.executable === undefined
    ? manifest.command
    : [manifest.executable, ...manifest.command.slice(1)];
