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
 * Scoping (ADR-0059-aware):
 *  - `@tuvren/kernel-grpc-client` is an allowed leaf: it is neither
 *    `@tuvren/kernel-runtime` nor a subpath of it, so the prefix rule below
 *    passes it through by construction.
 *  - `@tuvren/sdk/advanced` is an allowed curated subpath: it is not in the
 *    forbidden set, so it passes through as well.
 *
 * Detection: specifiers are extracted from a real TypeScript parse (the compiler
 * AST), not a line/regex heuristic. Only genuine module-specifier positions are
 * inspected — static `import`/`export ... from`, side-effect `import "x"`,
 * `import x = require("x")`, import types, and `import("x")`/`require("x")` calls —
 * so a package name that merely appears inside a string literal (e.g. a
 * `runtimeVersion: "@tuvren/runtime@0.0.0"` transcript payload or an
 * `import ... from "@tuvren/runtime"` example rendered as demo text) or inside a
 * comment is never mistaken for an import, and a real import can never be hidden
 * from the gate by an adjacent string/comment or by line-wrapping. Both
 * quoted-string and no-substitution-template (`` `@tuvren/kernel-runtime` ``)
 * specifiers are covered. The gate is deliberately narrowed to
 * `typescript/host/**`; documentation code examples are out of scope for this
 * epic (KRT-BJ003 STOP condition), with the known drift in
 * `spec/host/client-endpoint-integration.md` recorded as a follow-up in the epic
 * file rather than enforced here.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  SyntaxKind,
  isAssertionExpression,
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNonNullExpression,
  isParenthesizedExpression,
  isParenthesizedTypeNode,
  isSatisfiesExpression,
  isStringLiteralLikeNode,
} from "typescript/ast";
import type { Node, StringLiteralLikeNode } from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/async";
import type { ModuleResolver } from "typescript/async";

import { loadNxProjectFiles } from "./lib/nx-projects.js";

interface EngineProject {
  name: string;
  packageName: string;
}

interface FoundSpecifier {
  column: number;
  line: number;
  specifier: string;
}

interface HostBoundaryViolation extends FoundSpecifier {
  owner: EngineProject;
  relativePath: string;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HOST_ROOT = path.resolve(REPO_ROOT, "typescript/host");

// Engine-tier specifiers a host must never import directly (ADR-0057 §3,
// ADR-0059 §3). A specifier violates the boundary when it equals one of these
// exactly or is a subpath of it (`<pkg>/...`). The prefix form is what keeps
// the allowed `@tuvren/kernel-grpc-client` leaf from colliding with the
// forbidden `@tuvren/kernel-runtime` engine package.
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

const forbiddenOwner = async (
  inventory: ReturnType<typeof engineInventory>,
  resolver: ModuleResolver,
  file: string,
  specifier: string
): Promise<EngineProject | undefined> => {
  for (const [name, project] of inventory.byPackage) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      return project;
    }
  }
  if (!(
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    path.isAbsolute(specifier)
  )) {
    return undefined;
  }
  const directory = path.dirname(file);
  const { resolvedModule } = await resolver.resolveModuleName(
    specifier,
    directory
  );
  const target =
    resolvedModule?.resolvedFileName ?? path.resolve(directory, specifier);
  let current = existsSync(target) ? realpathSync(target) : target;
  while (current !== path.dirname(current)) {
    if (inventory.byRoot.has(current)) {
      return inventory.byRoot.get(current);
    }
    current = path.dirname(current);
  }
  return undefined;
};

const isScannable = (fileName: string): boolean =>
  SCANNABLE_EXTENSIONS.some((extension) => fileName.endsWith(extension));

// Resolve the module specifier a node imports, or `undefined` if the node is
// not an import position (or its specifier is not statically known — e.g. a
// `${...}` template, which cannot be a compile-time module specifier).
const moduleSpecifierOf = (node: Node): StringLiteralLikeNode | undefined => {
  if (isImportTypeNode(node)) {
    return staticSpecifier(node.argument);
  }
  // Static `import ... from "x"`, `export ... from "x"`, and side-effect
  // `import "x"`. `export { x }` with no `from` has no moduleSpecifier.
  if (isImportDeclaration(node) || isExportDeclaration(node)) {
    return staticSpecifier(node.moduleSpecifier);
  }
  // `import x = require("x")`
  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    return staticSpecifier(node.moduleReference.expression);
  }
  // Dynamic `import("x")` and `require("x")`.
  if (isCallExpression(node)) {
    const callee = unwrap(node.expression);
    const isImportCall = callee.kind === SyntaxKind.ImportKeyword;
    const isRequireCall = isIdentifier(callee) && callee.text === "require";
    if (isImportCall || isRequireCall) {
      return staticSpecifier(node.arguments[0]);
    }
  }
  return undefined;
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

const extractImports = async (
  api: API,
  content: string,
  fileName: string
): Promise<FoundSpecifier[]> => {
  await using file = await api.createSourceFile(fileName, content);
  const { sourceFile } = file;
  const results: FoundSpecifier[] = [];

  const visit = (node: Node): void => {
    const specifier = moduleSpecifierOf(node);
    if (specifier !== undefined) {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(
        specifier.getStart(sourceFile)
      );
      results.push({
        column: character + 1,
        line: line + 1,
        specifier: specifier.text,
      });
    }
    node.forEachChild(visit);
  };

  visit(sourceFile);
  return results;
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
  await using resolver = await api.createModuleResolver({
    module: ModuleKind.ESNext,
    moduleResolution: ModuleResolutionKind.Bundler,
  });
  const violations: HostBoundaryViolation[] = [];

  await forEachSequential(files, async (filePath) => {
    const content = await readFile(filePath, "utf-8");
    const relativePath = path.relative(REPO_ROOT, filePath);

    const imports = await extractImports(api, content, filePath);
    await forEachSequential(imports, async (found) => {
      const owner = await forbiddenOwner(
        inventory,
        resolver,
        filePath,
        found.specifier
      );
      if (owner) {
        violations.push({ ...found, owner, relativePath });
      }
    });
  });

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
