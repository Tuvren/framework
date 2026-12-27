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

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  isClassDeclaration,
  isEnumDeclaration,
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isFunctionDeclaration,
  isIdentifier,
  isImportEqualsDeclaration,
  isInterfaceDeclaration,
  isModuleDeclaration,
  isNamedExports,
  isNamespaceExportDeclaration,
  isSourceFile,
  isTypeAliasDeclaration,
  isVariableStatement,
  SyntaxKind,
} from "typescript/ast";
import type {
  BindingName,
  ModuleDeclaration,
  ModuleExportName,
  Node,
  SourceFile,
  Statement,
} from "typescript/ast";
import {
  API,
  ModuleKind,
  ModuleResolutionKind,
  SymbolFlags,
} from "typescript/async";
import type { Program, Symbol as CompilerSymbol } from "typescript/async";
import { serverFS } from "typescript/fs";
import type { FileSystemCallbacks } from "typescript/fs";

interface Entry {
  file: string;
  packageName: string;
  specifier: string;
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
    return existsSync(file)
      ? [{ file, packageName, specifier: packageName }]
      : [];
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
    return {
      file: path.join(packageDir, `src/${entry}.ts`),
      packageName,
      specifier: subpath === "." ? packageName : `${packageName}/${relative}`,
    };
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
  const exported =
    implicit || modifiers.some(({ kind }) => kind === SyntaxKind.ExportKeyword);
  if (
    !exported ||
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

const isAmbientNamespace = (node: Node): boolean => {
  if (isSourceFile(node)) {
    return node.isDeclarationFile;
  }
  if (
    isModuleDeclaration(node) &&
    node.modifiers?.some(({ kind }) => kind === SyntaxKind.DeclareKeyword) ===
      true
  ) {
    return true;
  }
  return isAmbientNamespace(node.parent);
};

const workspaceFiles = (dirs: string[]): FileSystemCallbacks => {
  const roots = dirs.map((dir) => `${path.resolve(dir)}${path.sep}`);
  const inside = (file: string): boolean =>
    !file.split(path.sep).includes("node_modules") &&
    roots.some((root) => `${file}${path.sep}`.startsWith(root));
  const local = (file: string): boolean =>
    inside(file) && existsSync(file) && inside(realpathSync(file));
  return {
    directoryExists: (dir) => (local(dir) ? serverFS.useOS : false),
    fileExists: (file) => (local(file) ? serverFS.useOS : false),
    readFile: (file) => (local(file) ? serverFS.useOS : undefined),
    getAccessibleEntries: () => ({
      files: [],
      directories: [],
      symlinks: undefined,
    }),
    realpath: serverFS.identity,
    stat: serverFS.fakeStat,
    writeFile: serverFS.error,
    removeFile: serverFS.error,
  };
};

const checkEntry = async (
  entry: Entry,
  program: Program
): Promise<string[]> => {
  const { checker } = program.getProject();
  const visited = new Set<SourceFile | ModuleDeclaration | CompilerSymbol>();
  const violations: string[] = [];
  const report = (node: Node, problem: string): void => {
    const source = node.getSourceFile();
    const file = path.relative(process.cwd(), source.fileName);
    const location = file === entry.file ? file : `${entry.file} -> ${file}`;
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source)
    );
    violations.push(
      `- ${entry.packageName} (${location}:${line + 1}:${character + 1}): ${problem}; use explicit named exports with a public alias, e.g. export { KrakenInternal as PublicName }`
    );
  };
  const publicBindings = (statement: Statement, implicit: boolean) => {
    if (isExportAssignment(statement) && isIdentifier(statement.expression)) {
      return { names: [], aliases: [statement.expression] };
    }
    if (!isExportDeclaration(statement)) {
      const names = declaredNames(statement, implicit);
      return {
        names,
        aliases: isImportEqualsDeclaration(statement) ? names : [],
      };
    }
    const { exportClause, isTypeOnly, moduleSpecifier } = statement;
    if (exportClause && isNamedExports(exportClause)) {
      const names = exportClause.elements.map(({ name }) => name);
      return { names, aliases: names };
    }
    const namespace = exportClause ? ` as ${exportClause.name.text}` : "";
    report(
      statement,
      `export ${isTypeOnly ? "type " : ""}*${namespace} (wildcard)`
    );
    return {
      names: [],
      aliases: exportClause && moduleSpecifier ? [moduleSpecifier] : [],
    };
  };
  const checkStatements = (
    statements: readonly Statement[],
    implicit: boolean
  ) => {
    const aliases: Node[] = [];
    const namespaces: ModuleDeclaration[] = [];
    for (const statement of statements) {
      const { names, aliases: targets } = publicBindings(statement, implicit);
      aliases.push(...targets);
      for (const name of names) {
        if (name.text.includes("Kraken")) {
          report(name, name.text);
        }
      }
      if (isModuleDeclaration(statement) && names.length) {
        namespaces.push(statement);
      }
    }
    return { aliases, namespaces };
  };
  const visitSymbol = async (
    symbol: CompilerSymbol | undefined
  ): Promise<void> => {
    if (!symbol || visited.has(symbol)) {
      return;
    }
    visited.add(symbol);
    if (
      symbol.flags === SymbolFlags.Alias ||
      symbol.declarations.some(isExportSpecifier.Handle)
    ) {
      await visitSymbol(await checker.getImmediateAliasedSymbol(symbol));
    }
    await Promise.all(
      symbol.declarations.map(async (declaration) => {
        if (!(
          isModuleDeclaration.Handle(declaration) ||
          isSourceFile.Handle(declaration)
        )) {
          return;
        }
        const container = await declaration.resolve();
        if (!container) {
          throw new Error(
            `kraken-surface-gate: cannot resolve ${symbol.name} published by ${entry.file}`
          );
        }
        await visit(container);
      })
    );
  };
  const visit = async (
    container: SourceFile | ModuleDeclaration
  ): Promise<void> => {
    if (visited.has(container)) {
      return;
    }
    visited.add(container);
    const body = isSourceFile(container) ? container : container.body;
    if (!body) {
      return;
    }
    const statements = isModuleDeclaration(body) ? [body] : body.statements;
    const implicit =
      isModuleDeclaration(body) ||
      (isModuleDeclaration(container) &&
        isAmbientNamespace(container) &&
        !statements.some(isExportDeclaration));
    const { aliases, namespaces } = checkStatements(statements, implicit);
    const symbols = await checker.getSymbolAtLocation(aliases);
    await Promise.all([...namespaces.map(visit), ...symbols.map(visitSymbol)]);
  };
  const source = await program.getSourceFile(path.resolve(entry.file));
  if (!source) {
    throw new Error(
      `kraken-surface-gate: cannot read ${entry.file} in workspace`
    );
  }
  await visit(source);
  return violations;
};

const dirs = resolveWorkspaceDirs();
const entries = dirs.flatMap(collectEntries);
if (entries.length === 0) {
  throw new Error("kraken-surface-gate: no public entrypoints found");
}

await using api = new API({ fs: workspaceFiles(dirs) });
await using snapshot = await api.createSnapshot({
  createPrograms: [
    {
      rootFiles: entries.map(({ file }) => path.resolve(file)),
      compilerOptions: {
        module: ModuleKind.ESNext,
        moduleResolution: ModuleResolutionKind.Bundler,
        paths: Object.fromEntries(
          entries.map(({ file, specifier }) => [
            specifier,
            [path.resolve(file)],
          ])
        ),
        noLib: true,
        types: [],
      },
    },
  ],
});
const [program] = snapshot.operation.createdPrograms;
const results = await Promise.all(
  entries.map(async (entry) => await checkEntry(entry, program))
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
