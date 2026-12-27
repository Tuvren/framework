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

interface DeclarationShape {
  tokens: string[];
  edges: CompilerSymbol[];
}

const shape = (
  label: string,
  parts: DeclarationShape[] = [],
  edges: CompilerSymbol[] = []
): DeclarationShape => ({
  tokens: [
    label,
    String(parts.length),
    ...parts.flatMap((part) => part.tokens),
  ],
  edges: [...edges, ...parts.flatMap((part) => part.edges)],
});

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
  const edges: CompilerSymbol[] = [];
  let next = 0;
  for (const [index, part] of parts.entries()) {
    if (!part || index < next) {
      continue;
    }
    if (part.tokens.length > 0) {
      next = references[index].end;
      tokens.push(JSON.stringify([index, ...part.tokens]));
    }
    edges.push(...part.edges);
  }
  return { tokens, edges };
};

const createFingerprinter = (
  checker: Checker,
  root: string,
  program: Program
) => {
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
    return await Promise.all(
      handles.map(async (handle) => {
        const declaration = await handle.resolve();
        if (!declaration) {
          throw new Error(`Missing declaration for ${symbol.name}`);
        }
        return await describeDeclaration(
          declaration,
          checker,
          exported,
          root,
          program
        );
      })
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
          const pending = cache.get(symbol) ?? describe(symbol, false);
          cache.set(symbol, pending);
          return await pending;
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
    createPrograms: [
      {
        ...config,
        compilerOptions: {
          ...config.compilerOptions,
          exactOptionalPropertyTypes: true,
        },
      },
    ],
    fileSystem: createFileSystemLayer(files),
  });
  const [declarations] = emitted.operation.createdPrograms;
  const fingerprint = createFingerprinter(
    declarations.getProject().checker,
    root,
    program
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
