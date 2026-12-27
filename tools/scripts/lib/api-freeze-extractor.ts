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

import { createHash } from "node:crypto";
import path from "node:path";

import {
  getJSDocTags,
  getNameOfDeclaration,
  isAccessorDeclaration,
  isClassDeclaration,
  isComputedPropertyName,
  isExpressionWithTypeArguments,
  isImportTypeNode,
  isIndexedAccessTypeNode,
  isInterfaceDeclaration,
  isJSDoc,
  isMethodDeclaration,
  isParameterDeclaration,
  isPrivateIdentifier,
  isPrivateKeyword,
  isPropertyDeclaration,
  isSourceFile,
  isTypeAliasDeclaration,
  isTypeLiteralNode,
  isTypeParameterDeclaration,
  isTypeQueryNode,
  isTypeReferenceNode,
  ScriptTarget,
  SyntaxKind,
} from "typescript/ast";
import type { Node } from "typescript/ast";
import {
  API,
  EmitOnly,
  ModuleKind,
  ModuleResolutionKind,
  NodeBuilderFlags,
  SymbolFlags,
  TypeFormatFlags,
} from "typescript/async";
import type {
  Checker,
  Printer,
  Program,
  Signature,
  Symbol as CompilerSymbol,
  Type,
} from "typescript/async";
import { createFileSystemLayer } from "typescript/fs";
import { toRootedDirectoryPath } from "typescript/path";

import type {
  ApiSurface,
  EntrypointSurface,
  ExportRecord,
} from "./api-freeze-model.js";

const WHITESPACE_RUN_PATTERN = /\s+/gu;
const SIGNATURE_LAYOUT_BREAK_PATTERN = /\r?\n[\t ]*/gu;
const SIGNATURE_TERMINATOR_PATTERN = /;$/u;
const WELL_KNOWN_SYMBOL_ID_PATTERN = /^(?<name>__@[^@]+)@\d+$/u;

export interface EntrypointTarget {
  sourceFile: string;
  specifier: string;
}

const hasSymbolFlag = (symbol: CompilerSymbol, flag: SymbolFlags): boolean =>
  // biome-ignore lint/suspicious/noBitwiseOperators: SymbolFlags is a bitflag enum; masking is the API's membership test.
  (symbol.flags & flag) !== 0; // oxlint-disable-line no-bitwise -- SymbolFlags is a bitflag enum; masking is the API's membership test.

const resolveAlias = async (
  symbol: CompilerSymbol,
  checker: Checker
): Promise<CompilerSymbol> =>
  hasSymbolFlag(symbol, SymbolFlags.Alias)
    ? await checker.getAliasedSymbol(symbol)
    : symbol;

const symbolCarriesExperimentalTag = async (
  symbol: CompilerSymbol
): Promise<boolean> => {
  const declarations = await Promise.all(
    symbol.declarations.map(async (handle) => await handle.resolve())
  );
  for (const declaration of declarations) {
    let node: Node | undefined = declaration;
    while (node !== undefined && !isSourceFile(node)) {
      if (
        getJSDocTags(node).some((tag) => tag.tagName.text === "experimental")
      ) {
        return true;
      }
      node = node.parent;
    }
  }
  return false;
};

const localFile = (file: string, root: string): boolean =>
  file.startsWith(root) &&
  !file.slice(root.length).split("/").includes("node_modules");

const isPrivateMember = (node: Node): boolean => {
  if (!(
    isPropertyDeclaration(node) ||
    isMethodDeclaration(node) ||
    isAccessorDeclaration(node) ||
    isParameterDeclaration(node)
  )) {
    return false;
  }
  const name = getNameOfDeclaration(node);
  return (
    (name !== undefined && isPrivateIdentifier(name)) ||
    node.modifiers?.some(isPrivateKeyword) === true
  );
};

const normalizeMemberName = (name: string): string =>
  name.replace(WELL_KNOWN_SYMBOL_ID_PATTERN, "$<name>");

const describeSignature = async (
  signature: Signature,
  location: Node,
  checker: Checker,
  printer: Printer
): Promise<string> => {
  const declaration = await checker.signatureToSignatureDeclaration(
    signature,
    SyntaxKind.CallSignature,
    location,
    NodeBuilderFlags.NoTruncation
  );
  if (declaration === undefined) {
    throw new Error("The compiler could not print a public call signature");
  }
  const printed = await printer.printNode(declaration);
  const text = printed.trim().replace(SIGNATURE_TERMINATOR_PATTERN, "");
  return text.includes("`")
    ? text
    : text.replaceAll(SIGNATURE_LAYOUT_BREAK_PATTERN, " ");
};

const structuralTypeText = async (
  type: Type,
  location: Node,
  checker: Checker,
  printer: Printer,
  root: string
): Promise<string> => {
  const symbol = (await type.getAliasSymbol()) ?? (await type.getSymbol());
  if (
    symbol?.declarations.some((handle) => localFile(handle.path, root)) !== true
  ) {
    return await checker.typeToString(
      type,
      location,
      TypeFormatFlags.NoTruncation
    );
  }
  const calls = await type.getCallSignatures();
  const constructors = await type.getConstructSignatures();
  const parts = await Promise.all([
    ...calls.map(
      async (signature) =>
        `call ${await describeSignature(signature, location, checker, printer)}`
    ),
    ...constructors.map(
      async (signature) =>
        `new ${await describeSignature(signature, location, checker, printer)}`
    ),
  ]);
  if (type.isObjectType()) {
    const members = await checker.getPropertiesOfType(type);
    const properties = await Promise.all(
      members.map(async (property) => {
        const declaration = await property.valueDeclaration?.resolve();
        if (declaration && isPrivateMember(declaration)) {
          return [];
        }
        const propertyType = await checker.getTypeOfSymbolAtLocation(
          property,
          location
        );
        const text = await checker.typeToString(
          propertyType,
          location,
          TypeFormatFlags.NoTruncation
        );
        return [`${normalizeMemberName(property.name)}: ${text}`];
      })
    );
    parts.push(...properties.flat().toSorted());
  }
  return parts.length > 0
    ? parts.join("; ")
    : await checker.typeToString(type, location, TypeFormatFlags.NoTruncation);
};

const referenceName = (node: Node): Node | undefined => {
  if (isTypeReferenceNode(node)) {
    return node.typeName;
  }
  if (isTypeQueryNode(node)) {
    return node.exprName;
  }
  if (isImportTypeNode(node)) {
    return node.qualifier;
  }
  if (isExpressionWithTypeArguments(node) || isComputedPropertyName(node)) {
    return node.expression;
  }
  return undefined;
};

const compareNames = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

const declarationChildren = (node: Node): readonly Node[] => {
  const { parent } = node;
  if (
    node.kind === SyntaxKind.SyntaxList &&
    (isInterfaceDeclaration(parent) ||
      isClassDeclaration(parent) ||
      isTypeLiteralNode(parent)) &&
    parent.members.pos === node.pos
  ) {
    const members = parent.members.map((member) => ({
      member,
      name: getNameOfDeclaration(member)?.getText() ?? "",
    }));
    return members
      .toSorted((a, b) => compareNames(a.name, b.name))
      .map(({ member }) => member);
  }
  return node.getChildren();
};

const projectedMembers = async (
  object: Node,
  checker: Checker
): Promise<readonly CompilerSymbol[] | undefined> => {
  const { parent } = object;
  let index: Node | undefined;
  let omit = false;
  if (isIndexedAccessTypeNode(parent) && parent.objectType === object) {
    index = parent.indexType;
  } else if (
    isTypeReferenceNode(parent) &&
    parent.typeArguments?.[0] === object
  ) {
    const utility = await checker.getSymbolAtLocation(parent.typeName);
    if (
      utility?.declarations.some(({ path: file }) =>
        file.endsWith("/lib.es5.d.ts")
      ) !== true ||
      (utility.name !== "Pick" && utility.name !== "Omit")
    ) {
      return undefined;
    }
    omit = utility.name === "Omit";
    [, index] = parent.typeArguments;
  }
  if (!index) {
    return undefined;
  }
  const key = await checker.getTypeAtLocation(index);
  const constraint = omit
    ? key
    : ((await checker.getBaseConstraintOfType(key)) ?? key);
  const keys = constraint.isUnionType()
    ? await constraint.getTypes()
    : [constraint];
  const names = new Set<string>();
  for (const part of keys) {
    if (!(part.isStringLiteralType() || part.isNumberLiteralType())) {
      return undefined;
    }
    names.add(String(part.value));
  }
  const source = await checker.getTypeAtLocation(object);
  const members = await checker.getPropertiesOfType(source);
  const selected = members.filter((member) => names.has(member.name) !== omit);
  if (
    selected.some((member) => member.declarations.length === 0) ||
    (!omit && selected.length !== names.size)
  ) {
    return undefined;
  }
  return selected.toSorted((a, b) =>
    compareNames(normalizeMemberName(a.name), normalizeMemberName(b.name))
  );
};

interface DeclarationShape {
  tokens: string[];
  edges: CompilerSymbol[];
}

const describeDeclaration = async (
  declaration: Node,
  checker: Checker,
  exported: boolean,
  root: string
): Promise<DeclarationShape> => {
  const tokens: string[] = [];
  const references: { node: Node; name: Node }[] = [];
  const visit = (node: Node, follow: boolean): void => {
    if (isJSDoc(node) || isPrivateMember(node)) {
      return;
    }
    const name = referenceName(node);
    if (follow && name) {
      references.push({ node, name });
    }
    const children = declarationChildren(node);
    if (children.length === 0 && node.kind !== SyntaxKind.SyntaxList) {
      tokens.push(node.getText());
    }
    // An instantiated type reaches its parameters through their uses, not unused constraints.
    const parameter =
      !exported &&
      isTypeParameterDeclaration(node) &&
      node.parent === declaration &&
      (isInterfaceDeclaration(declaration) ||
        isTypeAliasDeclaration(declaration));
    for (const child of children) {
      visit(child, follow && !parameter);
    }
  };
  visit(declaration, true);
  const edges = await Promise.all(
    references.map(async ({ node, name }) => {
      const symbol = await checker.getSymbolAtLocation(name);
      if (!symbol) {
        return [];
      }
      const target = await resolveAlias(symbol, checker);
      if (!target.declarations.some((handle) => localFile(handle.path, root))) {
        return [target];
      }
      return (await projectedMembers(node, checker)) ?? [target];
    })
  );
  return { tokens, edges: edges.flat() };
};

const createFingerprinter = (checker: Checker, root: string) => {
  const cache = new Map<CompilerSymbol, Promise<DeclarationShape[]>>();
  const describe = async (
    symbol: CompilerSymbol,
    exported: boolean
  ): Promise<DeclarationShape[]> => {
    const handles = symbol.declarations.filter((handle) =>
      localFile(handle.path, root)
    );
    if (handles.length === 0) {
      return [{ tokens: ["external", symbol.name], edges: [] }];
    }
    const parts = await Promise.all(
      handles.map(async (handle) => {
        const declaration = await handle.resolve();
        if (!declaration) {
          throw new Error(`Missing declaration for ${symbol.name}`);
        }
        return await describeDeclaration(declaration, checker, exported, root);
      })
    );
    return hasSymbolFlag(symbol, SymbolFlags.Function)
      ? parts
      : parts.toSorted((a, b) =>
          compareNames(JSON.stringify(a.tokens), JSON.stringify(b.tokens))
        );
  };
  return async (entry: CompilerSymbol): Promise<string> => {
    const first = await resolveAlias(entry, checker);
    const queue = [first];
    const ordinals = new Map([[first, 0]]);
    const intern = (symbol: CompilerSymbol): number => {
      const existing = ordinals.get(symbol);
      if (existing !== undefined) {
        return existing;
      }
      const id = ordinals.size;
      ordinals.set(symbol, id);
      queue.push(symbol);
      return id;
    };
    const hash = createHash("sha256");
    const visitLevel = async (): Promise<void> => {
      const level = await Promise.all(
        queue.splice(0).map(async (symbol) => {
          if (symbol === first) {
            return await describe(symbol, true);
          }
          const shape = cache.get(symbol) ?? describe(symbol, false);
          cache.set(symbol, shape);
          return await shape;
        })
      );
      for (const parts of level) {
        hash.update(
          JSON.stringify(
            parts.map(({ tokens, edges }) => [tokens, edges.map(intern)])
          )
        );
      }
      if (queue.length > 0) {
        await visitLevel();
      }
    };
    await visitLevel();
    return hash.digest("hex");
  };
};

const describeExport = async (
  exportSymbol: CompilerSymbol,
  checker: Checker,
  printer: Printer,
  root: string,
  reachable: string
): Promise<ExportRecord> => {
  const resolved = await resolveAlias(exportSymbol, checker);
  const local = resolved.declarations.filter((handle) =>
    localFile(handle.path, root)
  );
  const experimental =
    (await symbolCarriesExperimentalTag(exportSymbol)) ||
    (local.length > 0 && (await symbolCarriesExperimentalTag(resolved)));
  const declarations = await Promise.all(
    local.map(async (handle) => {
      const declaration = await handle.resolve();
      if (declaration === undefined) {
        throw new Error(
          `Public export declaration could not be loaded: ${resolved.name}`
        );
      }
      return declaration;
    })
  );
  const isValue = hasSymbolFlag(resolved, SymbolFlags.Value);
  const [location] = declarations;
  let signature: string;
  if (declarations.length === 0) {
    signature = resolved.name;
  } else if (isValue) {
    const type = await checker.getTypeOfSymbolAtLocation(resolved, location);
    const parts = [
      await structuralTypeText(type, location, checker, printer, root),
    ];
    if (hasSymbolFlag(resolved, SymbolFlags.Class)) {
      parts.push(
        `instance: ${await structuralTypeText(await checker.getDeclaredTypeOfSymbol(resolved), location, checker, printer, root)}`
      );
    }
    signature = parts.join(" ");
  } else {
    const printed = await Promise.all(
      declarations.map(
        async (declaration) => await printer.printNode(declaration)
      )
    );
    signature = printed
      .map((text) => text.replaceAll(WHITESPACE_RUN_PATTERN, " ").trim())
      .toSorted()
      .join(" | ");
  }
  return {
    kind: isValue ? "value" : "type",
    reachable,
    signature,
    stability: experimental ? "experimental" : "stable",
  };
};

const sortRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.entries(record).toSorted(([a], [b]) => compareNames(a, b))
  );

const moduleExports = async (
  program: Program,
  file: string
): Promise<readonly CompilerSymbol[]> => {
  const { checker } = program.getProject();
  const symbol = await checker.getSymbolOfSourceFile(file);
  if (!symbol) {
    throw new Error(
      `[api-freeze-gate] entrypoint has no module symbol: ${file}`
    );
  }
  return await checker.getExportsOfModule(symbol);
};

export const extractSurface = async (
  targets: EntrypointTarget[],
  workspacePaths: Record<string, string[]>,
  repoRoot = path.resolve(import.meta.dirname, "../../..")
): Promise<ApiSurface> => {
  await using api = new API();
  const config = {
    compilerOptions: {
      declaration: true,
      module: ModuleKind.NodeNext,
      moduleResolution: ModuleResolutionKind.NodeNext,
      paths: workspacePaths,
      removeComments: true,
      skipLibCheck: true,
      strict: true,
      target: ScriptTarget.ES2022,
    },
    rootFiles: targets.map((target) => target.sourceFile).toSorted(),
  };
  await using snapshot = await api.createSnapshot({ createPrograms: [config] });
  const [program] = snapshot.operation.createdPrograms;
  const root = `${api.getCanonicalFileName(toRootedDirectoryPath(repoRoot, api.getCurrentDirectory()))}/`;
  const output = await program.emitToString(EmitOnly.OnlyDts);
  if (output.emitSkipped || output.diagnostics.length > 0) {
    throw new Error(
      `[api-freeze-gate] declaration emit failed: ${output.diagnostics[0]?.text}`
    );
  }
  // Overlay declarations at source paths so workspace aliases and relative imports resolve identically.
  const files = Array.from(
    output.outputFiles.values(),
    ({ sourceFileName, text }) => {
      if (!sourceFileName) {
        throw new Error("Declaration emitted without a source file");
      }
      return [sourceFileName, text] as const;
    }
  );
  await using emitted = await api.createSnapshot({
    createPrograms: [config],
    fileSystem: createFileSystemLayer(files),
  });
  const [declarations] = emitted.operation.createdPrograms;
  const fingerprint = createFingerprinter(
    declarations.getProject().checker,
    root
  );
  const surface: ApiSurface = {};
  await Promise.all(
    targets.map(async ({ sourceFile, specifier }) => {
      const exports = await moduleExports(program, sourceFile);
      const emittedExports = await moduleExports(declarations, sourceFile);
      const symbols = new Map(
        emittedExports.map((symbol) => [symbol.name, symbol])
      );
      const entrySurface: EntrypointSurface = {};
      await Promise.all(
        exports.map(async (symbol) => {
          const declaration = symbols.get(symbol.name);
          if (!declaration) {
            throw new Error(
              `Missing declaration for ${specifier}#${symbol.name}`
            );
          }
          entrySurface[symbol.name] = await describeExport(
            symbol,
            program.getProject().checker,
            api.printer,
            root,
            await fingerprint(declaration)
          );
        })
      );
      surface[specifier] = sortRecord(entrySurface);
    })
  );
  return sortRecord(surface);
};
