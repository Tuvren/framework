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

// Static import-closure guard for the portable conformance core. The core
// under `harness/core` must run in a filesystemless, code-generation-free
// isolate on web-standard APIs alone (EPIC-DK, KRT-DK002), so every module in
// its closure is parsed with the real TypeScript compiler — never a line or
// regex heuristic, which cannot distinguish code from comments or strings —
// and checked for host dependencies. The guard walks the directory tree
// recursively AND follows relative import specifiers so a module cannot enter
// the closure unnoticed, and it rejects: static side-effect imports, dynamic
// imports, require calls and import-equals declarations, node:/bun specifier
// schemes, implementation-tree (@tuvren) specifiers, any other bare external
// specifier, relative imports that escape the core root, unresolvable relative
// imports, host globals (process, Buffer, Bun, Deno, and friends), and runtime
// code generation (eval, new Function). It is deliberately a guard, not a
// bundler: adversarial evasion such as aliasing `eval` through a local is out
// of scope, while accidental drift — the realistic failure mode — is not.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  SyntaxKind,
  isCallExpression,
  isEnumMember,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isMethodSignatureDeclaration,
  isNewExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isStringLiteral,
} from "typescript/ast";
import type {
  CallExpression,
  ExportDeclaration,
  Identifier,
  ImportDeclaration,
  ImportTypeNode,
  NewExpression,
  Node,
  SourceFile,
} from "typescript/ast";
import { API } from "typescript/async";

export type PortableCoreRule =
  | "bare-import"
  | "bun-import"
  | "code-generation"
  | "dynamic-import"
  | "host-global"
  | "implementation-tree-import"
  | "node-import"
  | "parent-escape"
  | "require-call"
  | "side-effect-import"
  | "unresolved-import";

export interface PortableCoreViolation {
  detail: string;
  file: string;
  line: number;
  rule: PortableCoreRule;
}

/** Node/Bun-only globals whose reference position marks non-portable code. */
const HOST_GLOBAL_RULES: Readonly<
  Record<string, { detail: string; rule: PortableCoreRule }>
> = {
  __dirname: {
    detail: "__dirname is not a web-standard API",
    rule: "host-global",
  },
  __filename: {
    detail: "__filename is not a web-standard API",
    rule: "host-global",
  },
  Bun: {
    detail: "the Bun global is not a web-standard API",
    rule: "host-global",
  },
  Buffer: {
    detail: "Buffer is not a web-standard API; use Uint8Array",
    rule: "host-global",
  },
  Deno: {
    detail: "the Deno global is not a web-standard API",
    rule: "host-global",
  },
  eval: { detail: "eval is runtime code generation", rule: "code-generation" },
  global: {
    detail: "the Node global object is not a web-standard API",
    rule: "host-global",
  },
  process: {
    detail: "the process global is host process access",
    rule: "host-global",
  },
  require: {
    detail: "require is a CommonJS host dependency",
    rule: "require-call",
  },
};

const isRelativeSpecifier = (specifier: string): boolean =>
  specifier.startsWith("./") || specifier.startsWith("../");

const listTypeScriptFiles = (directory: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTypeScriptFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(entryPath);
    }
  }
  return files.toSorted();
};

/** Resolve a relative specifier to a TypeScript file inside the closure. */
const resolveRelativeSpecifier = (
  fromFile: string,
  specifier: string
): string | undefined => {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base];
  if (base.endsWith(".js")) {
    candidates.push(`${base.slice(0, -".js".length)}.ts`);
  }
  candidates.push(`${base}.ts`, path.join(base, "index.ts"));
  return candidates
    .filter(
      (candidate, index) =>
        candidates.indexOf(candidate) === index &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
    )
    .at(0);
};

const isInside = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative.length > 0 &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
};

/** Classify a non-relative specifier into its rejection rule. */
const nonRelativeRule = (specifier: string): PortableCoreRule => {
  if (specifier.startsWith("node:")) {
    return "node-import";
  }
  if (specifier === "bun" || specifier.startsWith("bun:")) {
    return "bun-import";
  }
  if (specifier === "@tuvren" || specifier.startsWith("@tuvren/")) {
    return "implementation-tree-import";
  }
  return "bare-import";
};

/**
 * Property names are not global references: `value.process` is data, while a
 * bare `process` expression is the host global. The one exception is a
 * `globalThis` escape hatch, where the property name IS the host global.
 */
const isNonReferencePosition = (node: Identifier): boolean => {
  const { parent } = node;
  if (parent === undefined) {
    return false;
  }
  if (isPropertyAccessExpression(parent) && parent.name === node) {
    return !(
      isIdentifier(parent.expression) && parent.expression.text === "globalThis"
    );
  }
  if (isPropertyAssignment(parent) && parent.name === node) {
    return true;
  }
  if (isPropertySignatureDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (isMethodSignatureDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (isEnumMember(parent) && parent.name === node) {
    return true;
  }
  return false;
};

interface CoreScanState {
  coreRoot: string;
  queue: string[];
  visited: Set<string>;
  violations: PortableCoreViolation[];
}

const record = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: Node,
  rule: PortableCoreRule,
  detail: string
): void => {
  const { line } = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile)
  );
  state.violations.push({
    detail,
    file: path.relative(state.coreRoot, sourceFile.fileName),
    line: line + 1,
    rule,
  });
};

const staticSpecifierText = (
  node: ImportDeclaration | ExportDeclaration
): string | undefined => {
  const { moduleSpecifier } = node;
  if (moduleSpecifier === undefined || !isStringLiteral(moduleSpecifier)) {
    return undefined;
  }
  return moduleSpecifier.text;
};

const classifySpecifier = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: Node,
  specifier: string
): void => {
  if (!isRelativeSpecifier(specifier)) {
    record(
      state,
      sourceFile,
      node,
      nonRelativeRule(specifier),
      `specifier "${specifier}"`
    );
    return;
  }
  const base = path.resolve(path.dirname(sourceFile.fileName), specifier);
  if (!isInside(state.coreRoot, base)) {
    record(
      state,
      sourceFile,
      node,
      "parent-escape",
      `specifier "${specifier}" leaves the portable core root`
    );
    return;
  }
  const resolved = resolveRelativeSpecifier(sourceFile.fileName, specifier);
  if (resolved === undefined) {
    record(
      state,
      sourceFile,
      node,
      "unresolved-import",
      `specifier "${specifier}" does not resolve to a closure module`
    );
    return;
  }
  if (!state.visited.has(resolved)) {
    state.queue.push(resolved);
  }
};

const scanImportDeclaration = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: ImportDeclaration
): void => {
  if (node.importClause === undefined) {
    record(
      state,
      sourceFile,
      node,
      "side-effect-import",
      "side-effect imports hide ordering dependencies in the closure"
    );
  }
  const specifier = staticSpecifierText(node);
  if (specifier !== undefined) {
    classifySpecifier(state, sourceFile, node, specifier);
  }
};

const scanCallExpression = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: CallExpression
): void => {
  if (node.expression.kind === SyntaxKind.ImportKeyword) {
    record(
      state,
      sourceFile,
      node,
      "dynamic-import",
      "dynamic imports escape the static closure"
    );
  }
};

const scanNewExpression = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: NewExpression
): void => {
  if (isIdentifier(node.expression) && node.expression.text === "Function") {
    record(
      state,
      sourceFile,
      node,
      "code-generation",
      "new Function is runtime code generation"
    );
  }
};

const scanIdentifierReference = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: Identifier
): void => {
  const hostGlobal = HOST_GLOBAL_RULES[node.text];
  if (hostGlobal !== undefined && !isNonReferencePosition(node)) {
    record(state, sourceFile, node, hostGlobal.rule, hostGlobal.detail);
  }
};

// Type-position imports (`type X = import("node:fs").Y`) are import
// declarations in disguise: they pull the specifier into the module graph
// without ever becoming an ImportDeclaration, so the guard must classify and
// follow them exactly like static imports or a host dependency could hide
// inside a type annotation.
const scanImportTypeNode = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: ImportTypeNode
): void => {
  const { argument } = node;
  if (isLiteralTypeNode(argument) && isStringLiteral(argument.literal)) {
    classifySpecifier(state, sourceFile, node, argument.literal.text);
    return;
  }
  record(
    state,
    sourceFile,
    node,
    "unresolved-import",
    "import type has no string literal specifier"
  );
};

const scanNode = (
  state: CoreScanState,
  sourceFile: SourceFile,
  node: Node
): void => {
  if (isImportDeclaration(node)) {
    scanImportDeclaration(state, sourceFile, node);
    return;
  }
  if (isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
    const specifier = staticSpecifierText(node);
    if (specifier !== undefined) {
      classifySpecifier(state, sourceFile, node, specifier);
    }
    return;
  }
  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    record(
      state,
      sourceFile,
      node,
      "require-call",
      "import-equals declarations compile to require calls"
    );
    return;
  }
  if (isImportTypeNode(node)) {
    scanImportTypeNode(state, sourceFile, node);
    return;
  }
  if (isCallExpression(node)) {
    scanCallExpression(state, sourceFile, node);
    return;
  }
  if (isNewExpression(node)) {
    scanNewExpression(state, sourceFile, node);
    return;
  }
  if (isIdentifier(node)) {
    scanIdentifierReference(state, sourceFile, node);
  }
};

const scanModule = async (
  api: API,
  state: CoreScanState,
  filePath: string
): Promise<void> => {
  const source = readFileSync(filePath, "utf-8");
  await using file = await api.createSourceFile(filePath, source);
  const { sourceFile } = file;

  const visit = (node: Node): void => {
    scanNode(state, sourceFile, node);
    node.forEachChild(visit);
  };

  visit(sourceFile);
};

/**
 * Collect every portability violation in the import closure rooted at
 * `coreRoot`. The scan seeds from the recursive directory listing and follows
 * relative imports so the walked graph and the tree agree; violations are
 * sorted by file and line for stable assertions.
 */
export const collectPortableCoreViolations = async (
  coreRoot: string
): Promise<PortableCoreViolation[]> => {
  await using api = new API();
  const state: CoreScanState = {
    coreRoot,
    queue: [...listTypeScriptFiles(coreRoot)],
    visited: new Set<string>(),
    violations: [],
  };
  while (state.queue.length > 0) {
    const filePath = state.queue.pop();
    if (filePath === undefined || state.visited.has(filePath)) {
      continue;
    }
    state.visited.add(filePath);
    await scanModule(api, state, filePath);
  }
  return state.violations.toSorted(
    (left, right) =>
      left.file.localeCompare(right.file) || left.line - right.line
  );
};
