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

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import nodePath from "node:path";

import { spawn } from "bun";

import { checkGeneratedValidatorsFresh } from "../../conformance/harness/generate-validators.js";
import { parseRegenerateCommandArgv } from "../lib/regenerate-command-argv.js";
import { REPO_ROOT, forEachSequential } from "./inputs.js";
import type { AuthorityPacketManifest, GuardrailFailure } from "./inputs.js";

const { relative, resolve } = nodePath;

interface FileSnapshot {
  content: string;
  relativePath: string;
}

interface FreshnessCheckEntry {
  artifact: string;
  artifactPath: string;
}

const groupFreshnessChecksByCommand = (
  manifest: AuthorityPacketManifest
): Map<string, FreshnessCheckEntry[]> => {
  // One regenerate command may produce multiple artifacts. Group freshness
  // checks by command so we snapshot every relevant artifact before running
  // the command once, then compare each artifact's after-state. Running the
  // command separately per artifact would mask drift on every artifact past
  // the first because the command itself updates them all in lockstep.
  const checksByCommand = new Map<string, FreshnessCheckEntry[]>();

  for (const check of manifest.freshnessChecks ?? []) {
    const artifactPath = resolve(REPO_ROOT, check.artifact);

    if (!existsSync(artifactPath)) {
      continue;
    }

    const entry: FreshnessCheckEntry = {
      artifact: check.artifact,
      artifactPath,
    };
    const existing = checksByCommand.get(check.regenerateCommand);

    if (existing === undefined) {
      checksByCommand.set(check.regenerateCommand, [entry]);
    } else {
      existing.push(entry);
    }
  }

  return checksByCommand;
};

const collectSnapshotEntries = async (
  rootPath: string,
  currentPath: string
): Promise<FileSnapshot[]> => {
  const entries = await readdir(currentPath, { withFileTypes: true });
  const snapshots: FileSnapshot[] = [];

  await forEachSequential(entries, async (entry) => {
    const entryPath = resolve(currentPath, entry.name);

    if (entry.isDirectory()) {
      snapshots.push(...(await collectSnapshotEntries(rootPath, entryPath)));
      return;
    }

    if (entry.isFile()) {
      snapshots.push({
        content: await readFile(entryPath, "utf-8"),
        relativePath: relative(rootPath, entryPath),
      });
    }
  });

  return snapshots;
};

const snapshotPath = async (path: string): Promise<FileSnapshot[]> => {
  const stats = await stat(path);

  if (stats.isFile()) {
    return [
      {
        content: await readFile(path, "utf-8"),
        relativePath: relative(path, path),
      },
    ];
  }

  const entries = await collectSnapshotEntries(path, path);
  return entries.toSorted((left, right) =>
    left.relativePath.localeCompare(right.relativePath)
  );
};

const runRegenerateCommand = async (
  command: string
): Promise<{ message: string; ok: boolean }> => {
  // A manifest-owned regenerateCommand is untrusted input (any pull request
  // can edit a checked-in authority-packet.json), so it is parsed into an
  // argv array and rejected loud rather than handed to a shell. See
  // ../lib/regenerate-command-argv.ts for the metacharacter denylist and
  // command-prefix allowlist this enforces.
  let argv: string[];

  try {
    argv = parseRegenerateCommandArgv(command);
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      ok: false,
    };
  }

  const [executable, ...args] = argv;

  if (executable === undefined) {
    return {
      message: `regenerateCommand "${command}" produced an empty argv`,
      ok: false,
    };
  }

  // Freshness checks intentionally execute the manifest-owned command instead
  // of duplicating generator knowledge in this guardrail.
  try {
    const subprocess = spawn([executable, ...args], {
      cwd: REPO_ROOT,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    });
    // Concurrent readers retain stdout/stderr chunk arrival order.
    const outputChunks: string[] = [];
    const collectOutput = async (
      stream: ReadableStream<Uint8Array> | null | undefined
    ): Promise<void> => {
      if (stream === null || stream === undefined) {
        return;
      }

      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        outputChunks.push(decoder.decode(chunk, { stream: true }));
      }
      outputChunks.push(decoder.decode());
    };
    const [exitCode] = await Promise.all([
      subprocess.exited,
      collectOutput(subprocess.stdout),
      collectOutput(subprocess.stderr),
    ]);
    return {
      message: outputChunks.join("").trim().slice(-1000),
      ok: exitCode === 0,
    };
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      ok: false,
    };
  }
};

const snapshotsAreEqual = (
  left: readonly FileSnapshot[],
  right: readonly FileSnapshot[]
): boolean => {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.relativePath === other.relativePath &&
      entry.content === other.content
    );
  });
};

const checkFreshnessForCommand = async (
  packetId: string,
  command: string,
  checks: readonly FreshnessCheckEntry[]
): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];
  const beforeSnapshots = new Map<string, FileSnapshot[]>();

  await forEachSequential(checks, async (check) => {
    beforeSnapshots.set(check.artifact, await snapshotPath(check.artifactPath));
  });

  const result = await runRegenerateCommand(command);

  if (!result.ok) {
    for (const check of checks) {
      failures.push({
        check: "freshness-check",
        message: `${packetId} regenerate command failed for ${check.artifact}: ${result.message}`,
      });
    }
    return failures;
  }

  await forEachSequential(checks, async (check) => {
    const after = await snapshotPath(check.artifactPath);
    const before = beforeSnapshots.get(check.artifact) ?? [];

    if (!snapshotsAreEqual(before, after)) {
      failures.push({
        check: "freshness-check",
        message: `${packetId} generated artifact drifted after ${command}: ${check.artifact}`,
      });
    }
  });

  return failures;
};

export const checkFreshnessDrift = async (
  manifests: readonly AuthorityPacketManifest[]
): Promise<GuardrailFailure[]> => {
  const failures: GuardrailFailure[] = [];

  await forEachSequential(manifests, async (manifest) => {
    const checksByCommand = groupFreshnessChecksByCommand(manifest);

    await forEachSequential(
      checksByCommand.entries(),
      async ([command, checks]) => {
        failures.push(
          ...(await checkFreshnessForCommand(
            manifest.packetId,
            command,
            checks
          ))
        );
      }
    );
  });

  failures.push(...(await checkGeneratedValidatorFreshness()));
  return failures;
};

/**
 * The precompiled conformance validators are checked-in generated artifacts,
 * but no authority packet manifest can declare them: the packet authority in
 * spec/ must not depend on harness tooling internals, so the manifest-driven
 * freshness mechanism cannot reach them. The guardrail therefore runs the
 * generator's read-only freshness proof directly — regenerate everything in
 * memory and byte-compare checked-in output — so a drift in any source schema,
 * catalog, or plan fails this gate instead of silently desynchronizing the
 * validators the harness compiles nothing against at runtime.
 */
const checkGeneratedValidatorFreshness = async (): Promise<
  GuardrailFailure[]
> => {
  const mismatches = await checkGeneratedValidatorsFresh(REPO_ROOT);
  return mismatches.map((message) => ({
    check: "generated-validator-freshness",
    message,
  }));
};
