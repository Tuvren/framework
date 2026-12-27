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

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  isClassDeclaration,
  isEnumDeclaration,
  isExportAssignment,
  isExportDeclaration,
  isFunctionDeclaration,
  isIdentifier,
  isImportEqualsDeclaration,
  isInterfaceDeclaration,
  isModuleDeclaration,
  isNamedExports,
  isNamespaceExportDeclaration,
  isTypeAliasDeclaration,
  isVariableStatement,
  SyntaxKind,
} from "typescript/ast";
import type {
  BindingName,
  ModuleExportName,
  Node,
  SourceFile,
  Statement,
} from "typescript/ast";
import { API } from "typescript/async";

interface Entry {
  file: string;
  packageName: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJsonObject = (filePath: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
  if (!isRecord(value)) {
    throw new Error(`kraken-surface-gate: ${filePath} must contain an object`);
  }
  return value;
};

const resolveWorkspaceDirs = (): string[] => {
  const { workspaces } = readJsonObject("package.json");
  if (!(
    Array.isArray(workspaces) &&
    workspaces.every((workspace) => typeof workspace === "string")
  )) {
    throw new Error(
      "kraken-surface-gate: package.json must declare a string workspaces array"
    );
  }
  const dirs: string[] = [];
  for (const glob of workspaces) {
    if (!glob.endsWith("/*")) {
      throw new Error(
        `kraken-surface-gate: unsupported workspace glob "${glob}" — extend the resolver`
      );
    }

    const parent = glob.slice(0, -2);
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        existsSync(path.join(parent, entry.name, "package.json"))
      ) {
        dirs.push(path.join(parent, entry.name));
      }
    }
  }
  return dirs;
};

const collectEntries = (packageDir: string): Entry[] => {
  const { name: packageName, exports: exportsValue } = readJsonObject(
    path.join(packageDir, "package.json")
  );
  if (typeof packageName !== "string") {
    throw new TypeError(
      `kraken-surface-gate: ${packageDir}/package.json must declare a string name`
    );
  }
  if (exportsValue === undefined) {
    const file = path.join(packageDir, "src/index.ts");
    return existsSync(file) ? [{ file, packageName }] : [];
  }
  if (!(
    isRecord(exportsValue) &&
    Object.keys(exportsValue).some((key) => key.startsWith("."))
  )) {
    throw new Error(
      `kraken-surface-gate: ${packageName} (${packageDir}) declares an "exports" form with no "." subpaths — use dot-subpath exports`
    );
  }
  return Object.entries(exportsValue).map(([subpath, target]) => {
    if (
      subpath !== "." &&
      (!subpath.startsWith("./") ||
        subpath.includes("*") ||
        subpath.split("/").includes(".."))
    ) {
      throw new Error(
        `kraken-surface-gate: ${packageName} (${packageDir}) unsupported exports subpath "${subpath}"`
      );
    }
    const relative = subpath === "." ? "index" : subpath.slice(2);
    const candidates = [relative, `${relative}/index`];
    const available = candidates.filter((base) =>
      existsSync(path.join(packageDir, `src/${base}.ts`))
    );
    if (available.length === 0) {
      throw new Error(
        `kraken-surface-gate: ${packageName} (${packageDir}) exports subpath "${subpath}" but no source entry exists at the conventional locations (${candidates.map((base) => `src/${base}.ts`).join(", ")})`
      );
    }
    const targets = isRecord(target) ? Object.values(target) : [target];
    const entry = available.find((base) => {
      const supported = new Set([
        `./src/${base}.ts`,
        `./dist/${base}.js`,
        `./dist/${base}.d.ts`,
        `./dist/${packageDir}/src/${base}.d.ts`,
      ]);
      return (
        targets.length > 0 &&
        targets.every(
          (value) => typeof value === "string" && supported.has(value)
        )
      );
    });
    if (entry === undefined) {
      throw new Error(
        `kraken-surface-gate: ${packageName} (${packageDir}) unsupported exports target for "${subpath}": ${JSON.stringify(target)} — point each condition at the same conventional source entry`
      );
    }
    return { file: path.join(packageDir, `src/${entry}.ts`), packageName };
  });
};

const bindingNames = (binding: BindingName): ModuleExportName[] => {
  if (isIdentifier(binding)) {
    return [binding];
  }
  return binding.elements.flatMap(({ name }) =>
    name ? bindingNames(name) : []
  );
};

const exportedLocals = (statements: readonly Statement[]): Set<string> => {
  const locals = new Set<string>();
  for (const statement of statements) {
    if (isExportAssignment(statement) && isIdentifier(statement.expression)) {
      locals.add(statement.expression.text);
    }
    if (
      isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      isNamedExports(statement.exportClause)
    ) {
      for (const { propertyName, name } of statement.exportClause.elements) {
        locals.add((propertyName ?? name).text);
      }
    }
  }
  return locals;
};

const declaredNames = (
  statement: Statement,
  implicit: boolean
): ModuleExportName[] => {
  if (isNamespaceExportDeclaration(statement)) {
    return [statement.name];
  }
  if (!(
    isVariableStatement(statement) ||
    isClassDeclaration(statement) ||
    isFunctionDeclaration(statement) ||
    isEnumDeclaration(statement) ||
    isInterfaceDeclaration(statement) ||
    isTypeAliasDeclaration(statement) ||
    isModuleDeclaration(statement) ||
    isImportEqualsDeclaration(statement)
  )) {
    return [];
  }
  const modifiers = statement.modifiers ?? [];
  if (
    (!implicit &&
      !modifiers.some(({ kind }) => kind === SyntaxKind.ExportKeyword)) ||
    modifiers.some(({ kind }) => kind === SyntaxKind.DefaultKeyword)
  ) {
    return [];
  }
  if (isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) =>
      bindingNames(name)
    );
  }
  return statement.name ? [statement.name] : [];
};

const checkEntry = (entry: Entry, source: SourceFile): string[] => {
  const violations: string[] = [];
  const report = (node: Node, problem: string): void => {
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source)
    );
    violations.push(
      `- ${entry.packageName} (${entry.file}:${line + 1}:${character + 1}): ${problem}; use explicit named exports with a public alias, e.g. export { KrakenInternal as PublicName }`
    );
  };
  const publicNames = (
    statement: Statement,
    implicit: boolean
  ): ModuleExportName[] => {
    if (!isExportDeclaration(statement)) {
      return declaredNames(statement, implicit);
    }
    const { exportClause, isTypeOnly } = statement;
    if (exportClause && isNamedExports(exportClause)) {
      return exportClause.elements.map(({ name }) => name);
    }
    const namespace = exportClause ? ` as ${exportClause.name.text}` : "";
    report(
      statement,
      `export ${isTypeOnly ? "type " : ""}*${namespace} (wildcard)`
    );
    return [];
  };
  const visit = (statements: readonly Statement[], ambient: boolean): void => {
    const locals = exportedLocals(statements);
    const implicit = ambient && !statements.some(isExportDeclaration);
    for (const statement of statements) {
      const names = publicNames(statement, implicit);
      for (const name of names) {
        if (name.text.includes("Kraken")) {
          report(name, name.text);
        }
      }
      if (
        !isModuleDeclaration(statement) ||
        !statement.body ||
        !(names.length || locals.has(statement.name.text))
      ) {
        continue;
      }
      const { body } = statement;
      visit(
        isModuleDeclaration(body) ? [body] : body.statements,
        ambient ||
          (statement.modifiers ?? []).some(
            ({ kind }) => kind === SyntaxKind.DeclareKeyword
          )
      );
    }
  };
  visit(source.statements, false);
  return violations;
};

const entries = resolveWorkspaceDirs().flatMap(collectEntries);
if (entries.length === 0) {
  throw new Error("kraken-surface-gate: no public entrypoints found");
}

await using api = new API();
const results = await Promise.all(
  entries.map(async (entry) => {
    await using file = await api.createSourceFileFromFile(
      path.resolve(entry.file)
    );
    return checkEntry(entry, file.sourceFile);
  })
);
const violations = results.flat();
if (violations.length > 0) {
  console.error(
    "kraken-surface-gate: wildcard or Kraken-named public exports:"
  );
  for (const violation of violations) {
    console.error(violation);
  }
  process.exitCode = 1;
} else {
  console.log(
    `kraken-surface-gate: ${entries.length} public entrypoints clean — no Kraken*-named exports`
  );
}
