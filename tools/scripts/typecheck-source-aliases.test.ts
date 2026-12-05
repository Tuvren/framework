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

// KRT-BP005 source-only typecheck contracts. The three testkit typecheck
// configs grew `smoke/**/*.ts` membership in M9; those smoke files import their
// own package by name (`@tuvren/framework-testkit`, …). TypeScript's package
// self-reference resolves that import through package.json `exports` to
// `dist/index.d.ts`, which does not exist on a fresh checkout — so the configs
// must carry a source `paths` alias for their own package. This suite proves
// resolution lands on `src/index.ts` when `dist/` is hidden. Removing the
// alias also checks the compiler's fallback for each package export layout.
//
// The hiding host is read-only: it reports the three `dist/` trees as absent to
// the compiler without touching them.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import { isImportDeclaration, isStringLiteralLikeNode } from "typescript/ast";
import { API } from "typescript/async";
import type { CompilerOptions, Program } from "typescript/async";
import { createFileSystemLayer } from "typescript/fs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

interface TestkitCase {
  config: string;
  packageName: string;
  mapsOutputToSource?: true;
  smokeFile: string;
}

const TESTKITS: readonly TestkitCase[] = [
  {
    config: "typescript/testkit/tsconfig.typecheck.json",
    packageName: "@tuvren/framework-testkit",
    smokeFile: "typescript/testkit/smoke/package-exports.ts",
  },
  {
    config: "typescript/kernel/testkit/tsconfig.typecheck.json",
    packageName: "@tuvren/backend-testkit",
    mapsOutputToSource: true,
    smokeFile: "typescript/kernel/testkit/smoke/package-exports.ts",
  },
  {
    config: "typescript/providers/testkit/tsconfig.typecheck.json",
    packageName: "@tuvren/provider-testkit",
    smokeFile: "typescript/providers/testkit/smoke/package-exports.ts",
  },
];

const HIDDEN_DIST_DIRECTORIES = [
  "typescript/testkit/dist",
  "typescript/kernel/testkit/dist",
  "typescript/providers/testkit/dist",
].map((relative) => path.join(REPO_ROOT, relative));

const UNRESOLVED_MODULE_CODE = 2307;

const withoutSelfAlias = (
  options: CompilerOptions,
  packageName: string
): CompilerOptions => {
  const paths = Object.fromEntries(
    Object.entries(options.paths ?? {}).filter(([name]) => name !== packageName)
  );
  return { ...options, paths };
};

const sourceFor = (testkit: TestkitCase): string =>
  path.join(path.dirname(path.join(REPO_ROOT, testkit.config)), "src");

const resolveSelfImport = async (
  program: Program,
  smokeFile: string,
  packageName: string
) => {
  const source = await program.getSourceFile(smokeFile);
  for (const statement of source?.statements ?? []) {
    if (
      isImportDeclaration(statement) &&
      isStringLiteralLikeNode(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === packageName
    ) {
      return program.getResolvedModuleFromModuleSpecifier(
        statement.moduleSpecifier
      );
    }
  }
  throw new Error(`Self import of ${packageName} missing from ${smokeFile}`);
};

describe("testkit source-only self aliases", () => {
  for (const testkit of TESTKITS) {
    const { config, packageName, smokeFile } = testkit;
    const selfSourceIndex = path.join(sourceFor(testkit), "index.ts");
    const smokeAbsolute = path.join(REPO_ROOT, smokeFile);

    test(`${packageName} resolves to source with build output hidden`, async () => {
      await using api = new API();
      const parsed = await api.parseConfigFile(path.join(REPO_ROOT, config));
      expect(parsed.errors).toEqual([]);
      expect(parsed.options.paths?.[packageName]).toBeDefined();
      await using snapshot = await api.createSnapshot({
        fileSystem: createFileSystemLayer([], {
          removedPaths: HIDDEN_DIST_DIRECTORIES,
        }),
        createPrograms: [
          { compilerOptions: parsed.options, rootFiles: parsed.fileNames },
          {
            compilerOptions: withoutSelfAlias(parsed.options, packageName),
            rootFiles: parsed.fileNames,
          },
        ],
      });
      const [program, withoutAlias] = snapshot.operation.createdPrograms;
      const resolved = await resolveSelfImport(
        program,
        smokeAbsolute,
        packageName
      );

      expect(existsSync(selfSourceIndex)).toBe(true);
      expect(resolved?.resolvedFileName).toBe(selfSourceIndex);
      expect(resolved?.extension).toBe(".ts");
      expect(resolved?.isExternalLibraryImport ?? false).toBe(false);
      expect(
        (await program.getSemanticDiagnostics()).filter(
          ({ code }) => code === UNRESOLVED_MODULE_CODE
        )
      ).toEqual([]);

      const resolvedWithoutAlias = await resolveSelfImport(
        withoutAlias,
        smokeAbsolute,
        packageName
      );
      const unresolved = (await withoutAlias.getSemanticDiagnostics()).filter(
        ({ code }) => code === UNRESOLVED_MODULE_CODE
      );
      if (testkit.mapsOutputToSource === true) {
        // The backend testkit's declaration export mirrors the source path
        // under its compiler rootDir, allowing TypeScript's self-reference remap.
        expect(resolvedWithoutAlias?.resolvedFileName).toBe(selfSourceIndex);
        expect(
          unresolved.some(({ fileName }) => fileName === smokeAbsolute)
        ).toBe(false);
        expect(
          unresolved.some(({ fileName }) => fileName !== smokeAbsolute)
        ).toBe(true);
      } else {
        expect(resolvedWithoutAlias).toBeUndefined();
        expect(unresolved).toHaveLength(1);
      }
    });
  }
});
