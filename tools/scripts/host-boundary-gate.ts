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
 *
 * ADR-0057 host import boundary gate (KRT-BJ003).
 *
 * Enforces the normative host import contract from ADR-0057 §3, as amended by
 * ADR-0059 §3: a Tuvren host composes the runtime from the curated tier only.
 * It may import `@tuvren/core`, `@tuvren/sdk` (including the `@tuvren/sdk/advanced`
 * composition subpath added by ADR-0059), and chosen leaf packages such as
 * `@tuvren/kernel-grpc-client`. It must NEVER reach past that seam into the
 * internal engine surfaces:
 *
 *   - `@tuvren/runtime`         (demoted to internal engine by ADR-0057)
 *   - `@tuvren/kernel-protocol` (kernel transport wire types)
 *   - `@tuvren/kernel-runtime`  (kernel runtime construction internals)
 *
 * The gate walks `typescript/host/**` source and fails loudly when any file
 * imports one of those forbidden specifiers, naming the offending file, line,
 * and specifier. When no such import exists it passes with exit 0, and it runs
 * inside `bun run check` (inner-loop authority gate) and `bun run verify`.
 *
 * Resolve literal specifiers at the host's direct module boundary, without
 * chasing re-exports. Computed specifiers and documentation are out of scope.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

import {
  SyntaxKind,
  isAssertionExpression,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isImportTypeNode,
  isLiteralTypeNode,
  isMetaProperty,
  isNonNullExpression,
  isParenthesizedExpression,
  isParenthesizedTypeNode,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isStringLiteralLikeNode,
} from "typescript/ast";
import type { Node, SourceFile, StringLiteralLikeNode } from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/async";
import type { ModuleResolver, RawCompilerOptions } from "typescript/async";
import { serverFS } from "typescript/fs";

import { loadNxProjectFiles } from "./lib/nx-projects.js";

interface EngineProject {
  name: string;
  packageName: string;
}

interface FoundSpecifier {
  column: number;
  line: number;
  specifier: string;
  target: string | undefined;
}

interface HostBoundaryViolation extends FoundSpecifier {
  owner: EngineProject;
  relativePath: string;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HOST_ROOT = path.resolve(REPO_ROOT, "typescript/host");

const FORBIDDEN_SPECIFIERS: readonly string[] = [
  "@tuvren/runtime",
  "@tuvren/kernel-protocol",
  "@tuvren/kernel-runtime",
];

// Source extensions to scan. `.d.ts` is covered by the `.ts` suffix test; a
// declaration file that reached across the seam would be just as much of a
// violation as runtime source.
const SCANNABLE_EXTENSIONS: readonly string[] = [".ts", ".tsx", ".mts", ".cts"];

// Derived/vendored trees never carry the authored host boundary and would only
// add noise (or generated re-exports); skip them during the walk.
const SKIP_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "generated",
  "coverage",
]);

const forEachSequential = async <T>(
  values: Iterable<T>,
  operation: (value: T) => Promise<void>
): Promise<void> => {
  const iterator = values[Symbol.iterator]();
  const visitNext = async (): Promise<void> => {
    const next = iterator.next();
    if (next.done === true) {
      return;
    }
    await operation(next.value);
    await visitNext();
  };
  await visitNext();
};

const unwrap = (node: Node): Node => {
  if (
    isParenthesizedExpression(node) ||
    isAssertionExpression(node) ||
    isNonNullExpression(node) ||
    isSatisfiesExpression(node)
  ) {
    return unwrap(node.expression);
  }
  if (isParenthesizedTypeNode(node)) {
    return unwrap(node.type);
  }
  return isLiteralTypeNode(node) ? node.literal : node;
};

const staticSpecifier = (
  node: Node | undefined
): StringLiteralLikeNode | undefined => {
  const value = node && unwrap(node);
  return value && isStringLiteralLikeNode(value) ? value : undefined;
};

const engineInventory = () => {
  const byPackage = new Map<string, EngineProject>();
  const byRoot = new Map<string, EngineProject | undefined>();
  const directory = path.join(REPO_ROOT, "typescript");
  for (const project of loadNxProjectFiles(directory)) {
    const root = path.dirname(path.join(directory, project.path));
    byRoot.set(root, undefined);
    const manifestPath = path.join(root, "package.json");
    if (!existsSync(manifestPath)) {
      continue;
    }
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf-8"));
    if (
      manifest === null ||
      typeof manifest !== "object" ||
      !("name" in manifest) ||
      typeof manifest.name !== "string" ||
      !FORBIDDEN_SPECIFIERS.includes(manifest.name)
    ) {
      continue;
    }
    if (byPackage.has(manifest.name)) {
      throw new Error(
        `host import boundary gate: ambiguous project for ${manifest.name}`
      );
    }
    const owner = { name: project.name, packageName: manifest.name };
    byPackage.set(manifest.name, owner);
    byRoot.set(root, owner);
  }
  for (const name of FORBIDDEN_SPECIFIERS) {
    if (!byPackage.has(name)) {
      throw new Error(`host import boundary gate: no project for ${name}`);
    }
  }
  return { byPackage, byRoot };
};

const existingAncestor = (target: string): string => {
  let current = target;
  while (!existsSync(current) && current !== path.dirname(current)) {
    current = path.dirname(current);
  }
  return realpathSync(current);
};

const forbiddenOwner = (
  inventory: ReturnType<typeof engineInventory>,
  { specifier, target }: FoundSpecifier
): EngineProject | undefined => {
  if (target !== undefined) {
    let current = existingAncestor(target);
    while (current !== path.dirname(current)) {
      if (inventory.byRoot.has(current)) {
        return inventory.byRoot.get(current);
      }
      current = path.dirname(current);
    }
  }
  for (const [name, project] of inventory.byPackage) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      return project;
    }
  }
  return undefined;
};

const hostConfig = (file: string): string | undefined => {
  let directory = path.dirname(file);
  while (directory !== path.dirname(REPO_ROOT)) {
    for (const name of [
      "tsconfig.typecheck.json",
      "tsconfig.lib.json",
      "tsconfig.json",
      "tsconfig.base.json",
    ]) {
      const config = path.join(directory, name);
      if (existsSync(config)) {
        return config;
      }
    }
    directory = path.dirname(directory);
  }
  return undefined;
};

const compilerOptions = async (
  api: API,
  config: string | undefined
): Promise<RawCompilerOptions> => {
  if (config === undefined) {
    return {
      module: ModuleKind.ESNext,
      moduleResolution: ModuleResolutionKind.Bundler,
    };
  }
  const parsed = await api.parseConfigFile(config);
  if (parsed.errors.length) {
    throw new Error(
      `host import boundary gate: invalid ${config}: ${JSON.stringify(parsed.errors)}`
    );
  }
  return parsed.options;
};

const isScannable = (fileName: string): boolean =>
  SCANNABLE_EXTENSIONS.some((extension) => fileName.endsWith(extension));

const isModuleCall = (expression: Node): boolean => {
  const callee = unwrap(expression);
  if (callee.kind === SyntaxKind.ImportKeyword) {
    return true;
  }
  if (isIdentifier(callee)) {
    return callee.text === "require";
  }
  if (!(
    isPropertyAccessExpression(callee) || isElementAccessExpression(callee)
  )) {
    return false;
  }
  const method = isPropertyAccessExpression(callee)
    ? callee.name.text
    : staticSpecifier(callee.argumentExpression)?.text;
  const receiver = unwrap(callee.expression);
  if (
    isMetaProperty(receiver) &&
    receiver.keywordToken === SyntaxKind.ImportKeyword &&
    receiver.name.text === "meta"
  ) {
    return method === "require" || method === "resolve";
  }
  return (
    method === "resolve" &&
    isIdentifier(receiver) &&
    receiver.text === "require"
  );
};

const findScannableFiles = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths: string[] = [];

  await forEachSequential(entries, async (entry) => {
    const entryPath = path.resolve(directory, entry.name);

    if (entry.isDirectory()) {
      if (
        SKIP_DIRECTORY_NAMES.has(entry.name) ||
        entry.name.startsWith(".tmp")
      ) {
        return;
      }
      paths.push(...(await findScannableFiles(entryPath)));
      return;
    }

    if (entry.isFile() && isScannable(entry.name)) {
      paths.push(entryPath);
    }
  });

  return paths.toSorted();
};

const moduleSpecifiers = (sourceFile: SourceFile): Map<number, string> => {
  const specifiers = new Map<number, string>();
  const collect = (node: Node | undefined): void => {
    const literal = staticSpecifier(node);
    if (literal) {
      specifiers.set(literal.getStart(sourceFile), literal.text);
    }
  };
  for (const node of [
    ...sourceFile.imports,
    ...sourceFile.moduleAugmentations,
  ]) {
    collect(node);
  }
  const visit = (node: Node): void => {
    if (isImportTypeNode(node)) {
      collect(node.argument);
    } else if (isCallExpression(node) && isModuleCall(node.expression)) {
      collect(node.arguments[0]);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return specifiers;
};

const relativeSpecifier = /^\.\.?(?:\/|$)/u;
const isPathSpecifier = (specifier: string): boolean =>
  path.isAbsolute(specifier) || relativeSpecifier.test(specifier);

// Let TypeScript retry unresolved path aliases and package exports without requiring a build.
const outputPath = /(?:^|\/)(?:dist|generated)(?:\/|$)/u;
const outputExists = (target: string): true | typeof serverFS.useOS =>
  outputPath.test(path.relative(REPO_ROOT, target)) || serverFS.useOS;

const outputApi = (): API =>
  new API({
    fs: {
      directoryExists: outputExists,
      fileExists: outputExists,
      getAccessibleEntries: serverFS.useOS,
      readFile: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.useOS,
      removeFile: serverFS.useOS,
    },
  });

const resolveImports = async (
  api: API,
  options: RawCompilerOptions,
  resolver: ModuleResolver,
  outputResolver: ModuleResolver,
  fileName: string
): Promise<FoundSpecifier[]> => {
  await using file = await api.createSourceFileFromFile(fileName);
  const { sourceFile } = file;
  const directory = path.dirname(fileName);
  const results: FoundSpecifier[] = [];
  const add = (
    position: number,
    specifier: string,
    target: string | undefined
  ): void => {
    const { line, character } =
      sourceFile.getLineAndCharacterOfPosition(position);
    results.push({
      column: character + 1,
      line: line + 1,
      specifier,
      target:
        target ??
        (isPathSpecifier(specifier)
          ? path.resolve(directory, specifier)
          : undefined),
    });
  };
  for (const reference of sourceFile.referencedFiles) {
    add(
      reference.pos - 1,
      reference.fileName,
      path.resolve(directory, reference.fileName)
    );
  }
  if (sourceFile.typeReferenceDirectives.length) {
    await using program = await api.createProgram([fileName], options);
    await forEachSequential(
      sourceFile.typeReferenceDirectives,
      async (reference) => {
        const resolved =
          await program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(
            reference,
            fileName
          );
        add(reference.pos - 1, reference.fileName, resolved?.resolvedFileName);
      }
    );
  }
  await forEachSequential(
    moduleSpecifiers(sourceFile),
    async ([position, specifier]) => {
      const { resolvedModule } = await resolver.resolveModuleName(
        specifier,
        directory
      );
      if (resolvedModule || isPathSpecifier(specifier)) {
        add(position, specifier, resolvedModule?.resolvedFileName);
        return;
      }
      const fallback = await outputResolver.resolveModuleName(
        specifier,
        directory
      );
      add(position, specifier, fallback.resolvedModule?.resolvedFileName);
    }
  );
  return results.toSorted((a, b) => a.line - b.line || a.column - b.column);
};

const main = async (): Promise<void> => {
  if (!existsSync(HOST_ROOT)) {
    console.error(
      `host import boundary gate failed: host root not found at ${path.relative(REPO_ROOT, HOST_ROOT)}`
    );
    process.exitCode = 1;
    return;
  }

  const files = await findScannableFiles(HOST_ROOT);

  if (files.length === 0) {
    console.error(
      `host import boundary gate failed: no host source files found under ${path.relative(REPO_ROOT, HOST_ROOT)}`
    );
    process.exitCode = 1;
    return;
  }

  const inventory = engineInventory();
  await using api = new API();
  await using outputs = outputApi();
  const violations: HostBoundaryViolation[] = [];
  await forEachSequential(
    Map.groupBy(files, hostConfig),
    async ([config, sources]) => {
      const options = await compilerOptions(api, config);
      await using resolver = await api.createModuleResolver(options);
      await using outputResolver = await outputs.createModuleResolver(options);
      await forEachSequential(sources, async (filePath) => {
        const relativePath = path.relative(REPO_ROOT, filePath);
        const imports = await resolveImports(
          api,
          options,
          resolver,
          outputResolver,
          filePath
        );
        for (const found of imports) {
          const owner = forbiddenOwner(inventory, found);
          if (owner) {
            violations.push({ ...found, owner, relativePath });
          }
        }
      });
    }
  );

  if (violations.length > 0) {
    console.error(
      "host import boundary gate failed (ADR-0057 §3, ADR-0059 §3):"
    );
    for (const violation of violations) {
      console.error(
        `  [host-import-boundary] ${violation.relativePath}:${violation.line}:${violation.column} imports forbidden engine specifier "${violation.specifier}" (${violation.owner.packageName}, project ${violation.owner.name}); use @tuvren/sdk or @tuvren/sdk/advanced`
      );
    }
    console.error(
      "  hosts must compose from @tuvren/core, @tuvren/sdk (incl. @tuvren/sdk/advanced), and leaf packages only"
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `host import boundary gate passed (${files.length} host source files scanned under ${path.relative(REPO_ROOT, HOST_ROOT)})`
  );
};

await main();
