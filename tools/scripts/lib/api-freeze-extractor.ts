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

import path from "node:path";

import {
  getJSDocTags,
  getNameOfDeclaration,
  isAccessorDeclaration,
  isClassDeclaration,
  isComputedPropertyName,
  isExportDeclaration,
  isExpressionWithTypeArguments,
  isImportClause,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportSpecifier,
  isImportTypeNode,
  isIndexedAccessTypeNode,
  isInterfaceDeclaration,
  isJSDoc,
  isLiteralTypeNode,
  isMethodDeclaration,
  isModuleBlock,
  isModuleDeclaration,
  isParameterDeclaration,
  isPrivateIdentifier,
  isPrivateKeyword,
  isPropertyDeclaration,
  isProtectedKeyword,
  isSourceFile,
  isStaticKeyword,
  isTypeAliasDeclaration,
  isTypeLiteralNode,
  isTypeParameterDeclaration,
  isTypePredicateNode,
  isTypeQueryNode,
  isTypeReferenceNode,
  ScriptTarget,
  SyntaxKind,
} from "typescript/ast";
import type { ClassDeclaration, Node } from "typescript/ast";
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

import {
  compareNames,
  createReachableDigest,
  mergeReferences,
  normalizeDeclarations,
  normalizeMemberName,
  normalizeSignature,
  shape,
  sortRecord,
} from "./api-freeze-model.js";
import type {
  ApiSurface,
  DeclarationShape as Shape,
  EntrypointSurface,
  ExportRecord,
} from "./api-freeze-model.js";

const EXTERNAL_MODULE_PATH = /^".*\/node_modules\//u;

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

const externalName = ({ name }: CompilerSymbol): string =>
  name.replace(EXTERNAL_MODULE_PATH, '"');

const isNamedMember = (node: Node) =>
  isPropertyDeclaration(node) ||
  isMethodDeclaration(node) ||
  isAccessorDeclaration(node);

const isPrivateMember = (node: Node): boolean =>
  (isNamedMember(node) || isParameterDeclaration(node)) &&
  (isPrivateIdentifier(node.name) ||
    node.modifiers?.some(isPrivateKeyword) === true);

const classPath = (node: Node): string => {
  if (isSourceFile(node)) {
    return "";
  }
  const name =
    isModuleDeclaration(node) || isClassDeclaration(node)
      ? node.name?.getText()
      : "";
  return `${classPath(node.parent)}/${name}`;
};

const classBrands = async (
  declaration: Node,
  program: Program
): Promise<string[]> => {
  if (!isClassDeclaration(declaration)) {
    return [];
  }
  const brands = new Set<string>();
  const collect = (owner: ClassDeclaration): void => {
    for (const member of owner.members.filter(isNamedMember)) {
      const side =
        member.modifiers?.some(isStaticKeyword) === true
          ? "static"
          : "instance";
      if (isPrivateIdentifier(member.name)) {
        brands.add(`${side}:#private`);
      } else if (owner === declaration) {
        const access = member.modifiers?.find(
          (token) => isPrivateKeyword(token) || isProtectedKeyword(token)
        );
        if (access) {
          brands.add(
            `${side}:${access.getText()}:${member.name.getText()}:${member.postfixToken?.getText() ?? ""}`
          );
        }
      }
    }
  };
  collect(declaration);
  // Declaration emit collapses both sides' #names into a single instance #private.
  if (brands.has("instance:#private")) {
    const key = classPath(declaration);
    const visit = (node: Node): void => {
      if (isClassDeclaration(node) && classPath(node) === key) {
        brands.delete("instance:#private");
        collect(node);
      } else if (isModuleDeclaration(node) || isModuleBlock(node)) {
        node.forEachChild(visit);
      }
    };
    const source = await program.getSourceFile(
      declaration.getSourceFile().fileName
    );
    source?.forEachChild(visit);
  }
  return [...brands].toSorted();
};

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
  return normalizeSignature(await printer.printNode(declaration));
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
    return (
      node.qualifier ??
      (isLiteralTypeNode(node.argument) ? node.argument.literal : undefined)
    );
  }
  if (isExpressionWithTypeArguments(node) || isComputedPropertyName(node)) {
    return node.expression;
  }
  return undefined;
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

type DeclarationShape = Shape<CompilerSymbol>;

const isProjection = (symbol: CompilerSymbol): boolean =>
  (symbol.name === "Pick" || symbol.name === "Omit") &&
  symbol.declarations.some((handle) => handle.path.endsWith("/lib.es5.d.ts"));

const projectionKeys = async (
  object: Node,
  checker: Checker
): Promise<{ names: Set<string>; finite: boolean } | undefined> => {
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
    if (!(utility && isProjection(utility))) {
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
  return {
    names,
    finite: isIndexedAccessTypeNode(parent) || constraint !== key,
  };
};

const isLocalSource = async (
  node: Node,
  symbol: CompilerSymbol,
  checker: Checker,
  root: string
): Promise<boolean> => {
  if (symbol.declarations.some((handle) => localFile(handle.path, root))) {
    return true;
  }
  if (!(
    isTypeReferenceNode(node) &&
    symbol.declarations.some((handle) => handle.path.endsWith("/lib.es5.d.ts"))
  )) {
    return false;
  }
  const inner = node.typeArguments?.[0];
  if (!(inner && isTypeReferenceNode(inner))) {
    return false;
  }
  const target = await checker.getSymbolAtLocation(inner.typeName);
  return (
    target !== undefined &&
    (await isLocalSource(
      inner,
      await resolveAlias(target, checker),
      checker,
      root
    ))
  );
};

const projectedMembers = async (
  object: Node,
  target: CompilerSymbol,
  checker: Checker,
  root: string,
  bindings: ReadonlyMap<CompilerSymbol, string>
): Promise<DeclarationShape | undefined> => {
  const keys = await projectionKeys(object, checker);
  if (!(keys && (await isLocalSource(object, target, checker, root)))) {
    return undefined;
  }
  const { names, finite } = keys;
  const source = await checker.getTypeAtLocation(object);
  const constraint = source.isMappedType()
    ? await source.getConstraintType()
    : undefined;
  if (source.isTypeParameter() || constraint?.isIndexType() === true) {
    return undefined;
  }
  const projected = finite
    ? source
    : await checker.getTypeAtLocation(object.parent);
  const members = await projected.getProperties();
  if (
    finite &&
    ![...names].every((name) => members.some((member) => member.name === name))
  ) {
    return undefined;
  }
  return await effectiveShape(
    projected,
    source,
    checker,
    bindings,
    finite ? names : undefined
  );
};

const referenceShape = async (
  type: Type,
  checker: Checker,
  child: (value: Type) => Promise<DeclarationShape>
): Promise<DeclarationShape | undefined> => {
  const alias = await type.getAliasSymbol();
  if (alias) {
    const args = await type.getAliasTypeArguments();
    return shape(`alias:${alias.name}`, await Promise.all(args.map(child)), [
      alias,
    ]);
  }
  if (
    type.isUnionType() ||
    type.isIntersectionType() ||
    type.isTemplateLiteralType()
  ) {
    const types = await type.getTypes();
    const kind = type.isUnionType() ? "union" : "intersection";
    const label = type.isTemplateLiteralType()
      ? JSON.stringify(type.texts)
      : kind;
    return shape(label, await Promise.all(types.map(child)));
  }
  const symbol = await type.getSymbol();
  if (type.isTypeReference()) {
    const args = await checker.getTypeArguments(type);
    const parts = await Promise.all(args.map(child));
    if (type.isTupleType()) {
      const tuple = await type.getTarget();
      return shape(
        `tuple:${tuple.readonly}:${tuple.elementFlags.join(",")}`,
        parts
      );
    }
    if (symbol) {
      return shape(`reference:${symbol.name}`, parts, [symbol]);
    }
  }
  if (
    symbol &&
    [SymbolFlags.Function, SymbolFlags.Class, SymbolFlags.Interface].some(
      (flag) => hasSymbolFlag(symbol, flag)
    )
  ) {
    return shape(`named:${symbol.name}`, [], [symbol]);
  }
  return undefined;
};

const effectiveShape = async (
  projection: Type,
  source: Type,
  checker: Checker,
  bindings: ReadonlyMap<CompilerSymbol, string>,
  selected?: ReadonlySet<string>
): Promise<DeclarationShape> => {
  const describe = async (
    type: Type,
    ancestors: readonly Type[]
  ): Promise<DeclarationShape> => {
    if (ancestors.includes(type)) {
      return shape(`cycle:${ancestors.indexOf(type)}`);
    }
    const next = [...ancestors, type];
    const child = async (value: Type) => await describe(value, next);
    const reference = await referenceShape(type, checker, child);
    if (reference) {
      return reference;
    }
    const symbol = await type.getSymbol();
    if (symbol && type.isTypeParameter()) {
      return shape(bindings.get(symbol) ?? "bound");
    }
    if (type.isObjectType()) {
      const signatures = [
        ...(await type.getCallSignatures()),
        ...(await type.getConstructSignatures()),
      ];
      return shape(
        "object",
        await Promise.all([
          members(type, next),
          ...signatures.map(async (signature) => {
            const receiver = await signature.getThisParameter();
            const parameters = await signature.getParameters();
            const args = receiver ? [receiver, ...parameters] : parameters;
            const predicate =
              await checker.getTypePredicateOfSignature(signature);
            const types = await checker.getTypeOfSymbol(args);
            const generics = await signature.getTypeParameters();
            const bounds = await Promise.all(
              generics.flatMap((parameter) => [
                parameter.getConstraint(),
                parameter.getDefault(),
              ])
            );
            types.push(
              ...bounds.filter((bound) => bound !== undefined),
              await signature.getReturnType()
            );
            if (predicate?.type) {
              types.push(predicate.type);
            }
            return shape("signature", await Promise.all(types.map(child)));
          }),
        ]),
        symbol ? [symbol] : []
      );
    }
    const text = await checker.typeToString(
      type,
      undefined,
      TypeFormatFlags.NoTruncation
    );
    return shape(text, [], symbol ? [symbol] : []);
  };

  const members = async (
    type: Type,
    ancestors: readonly Type[],
    names?: ReadonlySet<string>
  ): Promise<DeclarationShape> => {
    const child = async (value: Type) => await describe(value, ancestors);
    const all = await type.getProperties();
    const properties = all
      .filter((member) => !names || names.has(member.name))
      .toSorted((a, b) =>
        compareNames(normalizeMemberName(a.name), normalizeMemberName(b.name))
      );
    const indexes = names ? [] : await type.getIndexInfos();
    const originals =
      type === projection && indexes.length > 0
        ? await source.getIndexInfos()
        : indexes;
    return shape(
      "object",
      await Promise.all([
        ...properties.map(async (member) => {
          const flags = [
            normalizeMemberName(member.name),
            hasSymbolFlag(member, SymbolFlags.Optional),
            await checker.isReadonlySymbol(member),
          ];
          const declaration = await member.declarations[0]?.resolve();
          const original =
            declaration && (await checker.getSymbolOfDeclaration(declaration));
          const declared =
            original && (await checker.getNonMissingTypeOfSymbol(original));
          const value = await checker.getNonMissingTypeOfSymbol(member);
          return shape(
            JSON.stringify(flags),
            value === declared ? [] : [await child(value)],
            declaration ? [member] : []
          );
        }),
        ...indexes.map(async (info) => {
          const index = originals.find(
            ({ keyType }) => keyType === info.keyType
          );
          const declaration = await index?.declaration?.resolve();
          return shape(
            `index:${info.isReadonly}`,
            await Promise.all([child(info.keyType), child(info.valueType)]),
            declaration
              ? [await checker.getSymbolOfDeclaration(declaration)]
              : []
          );
        }),
      ])
    );
  };
  return await members(projection, [], selected);
};

const isBindingIdentifier = (node: Node): boolean =>
  node.kind === SyntaxKind.Identifier &&
  (isTypeParameterDeclaration(node.parent) ||
    isTypeReferenceNode(node.parent) ||
    isTypePredicateNode(node.parent) ||
    isTypeQueryNode(node.parent) ||
    (isParameterDeclaration(node.parent) &&
      node.parent.name === node &&
      node.getText() !== "this"));

const describeDeclaration = async (
  declaration: Node,
  checker: Checker,
  exported: boolean,
  root: string,
  program: Program
): Promise<DeclarationShape> => {
  const tokens = await classBrands(declaration, program);
  const references: {
    node: Node;
    name: Node;
    parameter?: Node;
    end: number;
  }[] = [];
  const identifiers: { name: Node; position: number }[] = [];
  const instantiated =
    !exported &&
    (isInterfaceDeclaration(declaration) ||
      isTypeAliasDeclaration(declaration));
  const visit = (node: Node, owner?: Node): void => {
    if (
      isJSDoc(node) ||
      isPrivateMember(node) ||
      (!exported && node.kind === SyntaxKind.ExportKeyword)
    ) {
      return;
    }
    const name = referenceName(node);
    const reference = references.length;
    if (name) {
      references.push({ node, name, parameter: owner, end: reference });
    }
    const children = declarationChildren(node);
    if (children.length === 0 && node.kind !== SyntaxKind.SyntaxList) {
      if (!exported && isBindingIdentifier(node)) {
        identifiers.push({ name: node, position: tokens.length });
      }
      tokens.push(node.getText());
    }
    // An instantiated type reaches its parameters through their uses, not unused constraints.
    const parameter =
      instantiated &&
      isTypeParameterDeclaration(node) &&
      node.parent === declaration;
    const nestedOwner = parameter ? node.name : owner;
    for (const child of children) {
      visit(child, nestedOwner);
    }
    if (name) {
      references[reference].end = references.length;
    }
  };
  visit(declaration);
  const bindings = new Map<CompilerSymbol, string>();
  const symbols = await checker.getSymbolAtLocation(
    identifiers.map(({ name }) => name)
  );
  for (const [index, { name }] of identifiers.entries()) {
    const symbol = symbols[index];
    if (
      symbol &&
      !bindings.has(symbol) &&
      (hasSymbolFlag(symbol, SymbolFlags.TypeParameter) ||
        isParameterDeclaration(name.parent))
    ) {
      bindings.set(symbol, `#${bindings.size}`);
    }
  }
  const used = new Set<CompilerSymbol>();
  for (const [index, { position, name }] of identifiers.entries()) {
    const symbol = symbols[index];
    if (symbol) {
      tokens[position] = bindings.get(symbol) ?? tokens[position];
      if (isTypeReferenceNode(name.parent)) {
        used.add(symbol);
      }
    }
  }
  const parts = await Promise.all(
    references.map(
      async ({
        node,
        name,
        parameter,
      }): Promise<DeclarationShape | undefined> => {
        const symbol = await checker.getSymbolAtLocation(name);
        if (!symbol || bindings.has(symbol)) {
          return undefined;
        }
        if (parameter) {
          const owner = await checker.getSymbolAtLocation(parameter);
          if (owner && !used.has(owner)) {
            return undefined;
          }
        }
        const target = await resolveAlias(symbol, checker);
        return (
          (await projectedMembers(node, target, checker, root, bindings)) ?? {
            tokens: [],
            edges: [target],
          }
        );
      }
    )
  );
  return mergeReferences(tokens, references, parts);
};

const moduleValues = async (checker: Checker, owner: CompilerSymbol) => {
  // The module value type filters named alias chains, but flattens type-only stars.
  const visited = new Set<CompilerSymbol>();
  const visible = new Set<CompilerSymbol>();
  const visit = async (current: CompilerSymbol): Promise<void> => {
    if (visited.has(current)) {
      return;
    }
    visited.add(current);
    const exports = await current.getExports();
    for (const item of exports.values()) {
      visible.add(item);
    }
    const stars = [...exports.values()].find((item) =>
      hasSymbolFlag(item, SymbolFlags.ExportStar)
    );
    const nodes = await Promise.all(
      (stars?.declarations ?? []).map(async (handle) => await handle.resolve())
    );
    const paths = nodes.flatMap((node) =>
      node &&
      isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier
        ? [node.moduleSpecifier]
        : []
    );
    const sources = await checker.getSymbolAtLocation(paths);
    await Promise.all(
      sources.filter((source) => source !== undefined).map(visit)
    );
  };
  await visit(owner);
  const type = await checker.getTypeOfSymbol(owner);
  const properties = await type.getProperties();
  return new Set(properties.filter((symbol) => visible.has(symbol)));
};

const assignmentIsValue = async (
  checker: Checker,
  symbol: CompilerSymbol
): Promise<boolean> => {
  if (!hasSymbolFlag(symbol, SymbolFlags.Alias)) {
    return hasSymbolFlag(symbol, SymbolFlags.Value);
  }
  const binding = await checker.getImmediateAliasedSymbol(symbol);
  let node: Node | undefined = await binding?.declarations[0]?.resolve();
  const namespace = node?.kind === SyntaxKind.NamespaceImport;
  const imported =
    node && isImportSpecifier(node)
      ? (node.propertyName ?? node.name).text
      : "default";
  while (node && !isSourceFile(node) && !isImportDeclaration(node)) {
    if (
      ((isImportSpecifier(node) || isImportEqualsDeclaration(node)) &&
        node.isTypeOnly) ||
      (isImportClause(node) && node.phaseModifier === SyntaxKind.TypeKeyword)
    ) {
      return false;
    }
    node = node.parent;
  }
  if (!namespace && node && isImportDeclaration(node)) {
    const source = await checker.getSymbolAtLocation(node.moduleSpecifier);
    if (source) {
      const values = await moduleValues(checker, source);
      return [...values].some((item) => item.name === imported);
    }
  }
  return hasSymbolFlag(await resolveAlias(symbol, checker), SymbolFlags.Value);
};

const moduleExports = async (checker: Checker, owner: CompilerSymbol) => {
  const own = await owner.getExports();
  const assignment = [...own.values()].find((item) => item.name === "export=");
  if (assignment) {
    const isValue = await assignmentIsValue(checker, assignment);
    return [{ symbol: assignment, isValue }];
  }
  const values = await moduleValues(checker, owner);
  const exports = await checker.getExportsOfModule(owner);
  return exports.map((symbol) => ({ symbol, isValue: values.has(symbol) }));
};

const localDeclarations = async (symbol: CompilerSymbol, root: string) =>
  await Promise.all(
    symbol.declarations
      .filter((handle) => localFile(handle.path, root))
      .map(async (handle) => {
        const declaration = await handle.resolve();
        if (!declaration) {
          throw new Error(`Missing declaration for ${symbol.name}`);
        }
        return declaration;
      })
  );

const createFingerprinter = (
  checker: Checker,
  root: string,
  program: Program
) => {
  const digest = createReachableDigest<CompilerSymbol>(
    async (symbol, exported) => {
      const target = await resolveAlias(symbol, checker);
      const declarations = await localDeclarations(target, root);
      if (!declarations.length) {
        return [{ tokens: ["external", externalName(target)], edges: [] }];
      }
      if (declarations.some(isSourceFile)) {
        const members = await moduleExports(checker, target);
        return members
          .filter(({ isValue }) => exported || symbol !== target || isValue)
          .toSorted((a, b) => compareNames(a.symbol.name, b.symbol.name))
          .map(({ symbol: member, isValue }) => ({
            tokens: [member.name, isValue ? "value" : "type"],
            edges: [member],
          }));
      }
      return await Promise.all(
        declarations.map(
          async (node) =>
            await describeDeclaration(node, checker, exported, root, program)
        )
      );
    }
  );
  return async (entry: CompilerSymbol) =>
    await digest(await resolveAlias(entry, checker));
};

const describeExport = async (
  exportSymbol: CompilerSymbol,
  isValue: boolean,
  checker: Checker,
  printer: Printer,
  root: string,
  reachable: string
): Promise<ExportRecord> => {
  const resolved = await resolveAlias(exportSymbol, checker);
  const declarations = await localDeclarations(resolved, root);
  const experimental =
    (await symbolCarriesExperimentalTag(exportSymbol)) ||
    (declarations.length > 0 && (await symbolCarriesExperimentalTag(resolved)));
  const [location] = declarations;
  let signature: string;
  if (declarations.length === 0) {
    signature = externalName(resolved);
  } else if (hasSymbolFlag(resolved, SymbolFlags.Value)) {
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
    signature = normalizeDeclarations(printed);
  }
  return {
    kind: isValue ? "value" : "type",
    reachable,
    signature,
    stability: experimental ? "experimental" : "stable",
  };
};

const entrypointExports = async (program: Program, file: string) => {
  const { checker } = program.getProject();
  const symbol = await checker.getSymbolOfSourceFile(file);
  if (!symbol) {
    throw new Error(
      `[api-freeze-gate] entrypoint has no module symbol: ${file}`
    );
  }
  return await moduleExports(checker, symbol);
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
  const compilerOptions = {
    ...config.compilerOptions,
    exactOptionalPropertyTypes: true,
  };
  await using emitted = await api.createSnapshot({
    createPrograms: [{ ...config, compilerOptions }],
    fileSystem: createFileSystemLayer(files),
  });
  const [declarations] = emitted.operation.createdPrograms;
  const { checker } = declarations.getProject();
  const fingerprint = createFingerprinter(checker, root, program);
  const surface: ApiSurface = {};
  await Promise.all(
    targets.map(async ({ sourceFile, specifier }) => {
      const exports = await entrypointExports(program, sourceFile);
      const emittedExports = await entrypointExports(declarations, sourceFile);
      const symbols = new Map(
        emittedExports.map(({ symbol }) => [symbol.name, symbol])
      );
      const entrySurface: EntrypointSurface = {};
      await Promise.all(
        exports.map(async ({ symbol, isValue }) => {
          const declaration = symbols.get(symbol.name);
          if (!declaration) {
            throw new Error(
              `Missing declaration for ${specifier}#${symbol.name}`
            );
          }
          entrySurface[symbol.name] = await describeExport(
            symbol,
            isValue,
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
