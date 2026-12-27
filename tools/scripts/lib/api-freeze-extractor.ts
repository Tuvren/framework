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
  isInterfaceDeclaration,
  isMethodDeclaration,
  isParameterDeclaration,
  isPrivateIdentifier,
  isPrivateKeyword,
  isPropertyDeclaration,
  isProtectedKeyword,
  isSourceFile,
  isTypeAliasDeclaration,
  ScriptTarget,
  SyntaxKind,
} from "typescript/ast";
import type { Node } from "typescript/ast";
import {
  API,
  ModuleKind,
  ModuleResolutionKind,
  NodeBuilderFlags,
  SymbolFlags,
  TypeFlags,
  TypeFormatFlags,
} from "typescript/async";
import type {
  Checker,
  Printer,
  Signature,
  Symbol as CompilerSymbol,
  Type,
} from "typescript/async";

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

/**
 * Read the `@experimental` TSDoc release tag wherever it is placed: on the
 * declaration itself, or on the enclosing statement (the barrel re-export
 * placement KRT-BJ006 landed — an `@experimental` doc comment ahead of an
 * `export type { X } from ...` statement attaches to the ExportDeclaration,
 * while the symbol's declaration node is the inner ExportSpecifier).
 */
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

const hasTypeFlag = (type: Type, flag: TypeFlags): boolean =>
  // biome-ignore lint/suspicious/noBitwiseOperators: TypeFlags is a bitflag enum; masking is the API's membership test.
  (type.flags & flag) !== 0; // oxlint-disable-line no-bitwise -- TypeFlags is a bitflag enum; masking is the API's membership test.

const symbolIsInRepo = (symbol: CompilerSymbol, repoRoot: string): boolean =>
  symbol.declarations.some(
    ({ path: fileName }) =>
      fileName.startsWith(repoRoot + path.sep) &&
      !fileName.split(path.sep).includes("node_modules")
  );

/**
 * True when the type is an object type whose symbol has a declaration inside
 * this repository (not lib.d.ts / node_modules). Non-object types (primitives,
 * unique symbols) always print via `typeToString`, never member expansion —
 * their apparent members are lib.d.ts surface, not ours.
 */
const typeIsDeclaredInRepo = async (
  type: Type,
  repoRoot: string
): Promise<boolean> => {
  if (!hasTypeFlag(type, TypeFlags.Object)) {
    return false;
  }

  const symbol = (await type.getSymbol()) ?? (await type.getAliasSymbol());
  return symbol !== undefined && symbolIsInRepo(symbol, repoRoot);
};

/**
 * Strip the TS-internal symbol-ID counter from escaped well-known-symbol
 * member names (`__@toStringTag@715` → `__@toStringTag`); the counter is a
 * checker allocation order, not API surface.
 */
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
  // Template literal types can contain meaningful line breaks.
  return text.includes("`")
    ? text
    : text.replaceAll(SIGNATURE_LAYOUT_BREAK_PATTERN, " ");
};

/**
 * Deterministic structural text for a value export's type: every call and
 * construct signature, plus — ONLY for types declared inside this repo — each
 * property with its checker-resolved type text. Types declared outside the
 * repo (primitives, lib.d.ts shapes like RegExp/Uint8Array) print via
 * `typeToString` instead of member expansion: expanding lib members embeds
 * TS-internal symbol-ID counters in well-known-symbol names (`__@iterator@49`)
 * that shift on unrelated source edits, corrupting the snapshot with false
 * blocked findings (M2 review P1). Residual well-known-symbol names from
 * in-repo types are ID-normalized for the same reason.
 */
const structuralTypeText = async (
  type: Type,
  location: Node,
  checker: Checker,
  printer: Printer,
  repoRoot: string
): Promise<string> => {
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

  if (await typeIsDeclaredInRepo(type, repoRoot)) {
    const members = await checker.getPropertiesOfType(type);
    const properties = await Promise.all(
      members.map(async (property) => {
        const propertyType = await checker.getTypeOfSymbolAtLocation(
          property,
          location
        );
        const text = await checker.typeToString(
          propertyType,
          location,
          TypeFormatFlags.NoTruncation
        );
        return `${normalizeMemberName(property.name)}: ${text}`;
      })
    );

    parts.push(...properties.toSorted());
  }

  return parts.length > 0
    ? parts.join("; ")
    : await checker.typeToString(type, location, TypeFormatFlags.NoTruncation);
};

interface TypeShape {
  label: string;
  children: readonly Type[];
}

const signatureShape = async (
  signature: Signature,
  checker: Checker
): Promise<TypeShape> => {
  const [parameters, generics, receiver, result, predicate] = await Promise.all(
    [
      signature.getParameters(),
      signature.getTypeParameters(),
      signature.getThisParameter(),
      signature.getReturnType(),
      checker.getTypePredicateOfSignature(signature),
    ]
  );
  const inputs = receiver ? [receiver, ...parameters] : parameters;
  const inputLabels = await Promise.all(
    inputs.map(async (parameter) => {
      const node = await parameter.valueDeclaration?.resolve();
      const optional =
        node && isParameterDeclaration(node)
          ? node.questionToken !== undefined || node.initializer !== undefined
          : hasSymbolFlag(parameter, SymbolFlags.Optional);
      return [parameter.name, optional];
    })
  );
  return {
    label: JSON.stringify([
      signature.isConstruct,
      signature.isAbstract,
      signature.hasRestParameter,
      generics.length,
      inputLabels,
      predicate?.kind,
      predicate?.parameterIndex,
      predicate?.type !== undefined,
    ]),
    children: [
      ...generics,
      ...(await checker.getTypeOfSymbol(inputs)),
      result,
      ...(predicate?.type ? [predicate.type] : []),
    ],
  };
};

const propertyShape = async (
  property: CompilerSymbol,
  checker: Checker
): Promise<TypeShape | undefined> => {
  const declaration = await property.valueDeclaration?.resolve();
  let protectedMember = false;
  if (
    declaration &&
    (isPropertyDeclaration(declaration) ||
      isMethodDeclaration(declaration) ||
      isAccessorDeclaration(declaration) ||
      isParameterDeclaration(declaration))
  ) {
    const name = getNameOfDeclaration(declaration);
    protectedMember = declaration.modifiers?.some(isProtectedKeyword) ?? false;
    if (
      (name && isPrivateIdentifier(name)) ||
      declaration.modifiers?.some(isPrivateKeyword) === true
    ) {
      return undefined;
    }
  }
  return {
    label: JSON.stringify([
      normalizeMemberName(property.name),
      hasSymbolFlag(property, SymbolFlags.Optional),
      await checker.isReadonlySymbol(property),
      hasSymbolFlag(property, SymbolFlags.Method),
      protectedMember,
    ]),
    children: [await checker.getTypeOfSymbol(property)],
  };
};

const objectShape = async (
  type: Type,
  checker: Checker
): Promise<TypeShape> => {
  const [members, calls, constructors, indexes] = await Promise.all([
    type.getProperties(),
    type.getCallSignatures(),
    type.getConstructSignatures(),
    type.getIndexInfos(),
  ]);
  const [properties, signatures] = await Promise.all([
    Promise.all(
      members.map(async (member) => await propertyShape(member, checker))
    ),
    Promise.all(
      [...calls, ...constructors].map(
        async (signature) => await signatureShape(signature, checker)
      )
    ),
  ]);
  const fields = properties
    .filter((p) => p !== undefined)
    .toSorted((a, b) => (a.label < b.label ? -1 : 1));
  return {
    label: JSON.stringify([
      "object",
      fields.map((p) => p.label),
      signatures.map((s) => s.label),
      indexes.map((index) => index.isReadonly),
    ]),
    children: [
      ...fields.flatMap((field) => field.children),
      ...signatures.flatMap((signature) => signature.children),
      ...indexes.flatMap((index) => [index.keyType, index.valueType]),
    ],
  };
};

const describeType = async (
  type: Type,
  checker: Checker,
  repoRoot: string
): Promise<TypeShape> => {
  if (type.isTupleType()) {
    const target = await type.getTarget();
    return {
      label: JSON.stringify(["tuple", target.readonly, target.elementFlags]),
      children: await checker.getTypeArguments(type),
    };
  }
  if (type.isIntersectionType()) {
    return { label: "intersection", children: await type.getTypes() };
  }
  if (type.isUnionType()) {
    const members = await type.getTypes();
    const keyed = await Promise.all(
      members.map(async (member) => ({
        member,
        key: await checker.typeToString(
          member,
          undefined,
          TypeFormatFlags.NoTruncation
        ),
      }))
    );
    return {
      label: "union",
      children: keyed
        .toSorted((a, b) => (a.key < b.key ? -1 : 1))
        .map(({ member }) => member),
    };
  }
  if (type.isTypeParameter()) {
    const constraint = await type.getConstraint();
    const fallback = await type.getDefault();
    const symbol = await type.getSymbol();
    return {
      label: JSON.stringify(["parameter", symbol?.name, Boolean(constraint)]),
      children: [constraint, fallback].filter((child) => child !== undefined),
    };
  }
  if (type.isConditionalType()) {
    return {
      label: "conditional",
      children: await Promise.all([
        type.getCheckType(),
        type.getExtendsType(),
        type.getTrueType(),
        type.getFalseType(),
      ]),
    };
  }
  if (type.isIndexedAccessType()) {
    return {
      label: "access",
      children: [await type.getObjectType(), await type.getIndexType()],
    };
  }
  if (type.isIndexType() || type.isStringMappingType()) {
    const symbol = await type.getSymbol();
    return {
      label: type.isIndexType() ? "keyof" : (symbol?.name ?? "mapping"),
      children: [await type.getTarget()],
    };
  }
  if (type.isTemplateLiteralType()) {
    return {
      label: JSON.stringify(type.texts),
      children: await type.getTypes(),
    };
  }
  if (type.isMappedType() || (await typeIsDeclaredInRepo(type, repoRoot))) {
    return await objectShape(type, checker);
  }
  if (type.isTypeReference()) {
    const symbol = await type.getSymbol();
    return {
      label: `external:${symbol?.name}`,
      children: await checker.getTypeArguments(type),
    };
  }
  return {
    label: await checker.typeToString(
      type,
      undefined,
      TypeFormatFlags.NoTruncation
    ),
    children: [],
  };
};

interface Instantiation {
  target: Type;
  arguments: readonly Type[];
}

const genericInstance = async (
  type: Type,
  checker: Checker,
  repoRoot: string
): Promise<Instantiation | undefined> => {
  const args = await type.getAliasTypeArguments();
  if (args.length > 0) {
    const alias = await type.getAliasSymbol();
    if (alias && symbolIsInRepo(alias, repoRoot)) {
      return {
        target: await checker.getDeclaredTypeOfSymbol(alias),
        arguments: args,
      };
    }
  }
  if (
    type.isTypeReference() &&
    !type.isTupleType() &&
    (await typeIsDeclaredInRepo(type, repoRoot))
  ) {
    const target = await type.getTarget();
    if (target.id !== type.id) {
      return { target, arguments: await checker.getTypeArguments(type) };
    }
  }
  return undefined;
};

interface GraphNode extends TypeShape {
  instance: Instantiation | undefined;
}

const createFingerprinter = (checker: Checker, repoRoot: string) => {
  const cache = new Map<number, Promise<GraphNode>>();
  const shape = async (type: Type): Promise<GraphNode> => {
    const cached = cache.get(type.id);
    if (cached) {
      return await cached;
    }
    const result = Promise.all([
      describeType(type, checker, repoRoot),
      genericInstance(type, checker, repoRoot),
    ]).then(([node, instance]) => ({ ...node, instance }));
    cache.set(type.id, result);
    return await result;
  };
  return async (root: Type, parameters: readonly Type[]): Promise<string> => {
    const ordinals = new Map<number, number>();
    const queue: { type: Type; ancestors: readonly number[] }[] = [];
    const intern = (type: Type, ancestors: readonly number[]): number => {
      const existing = ordinals.get(type.id);
      if (existing !== undefined) {
        return existing;
      }
      const ordinal = ordinals.size;
      ordinals.set(type.id, ordinal);
      queue.push({ type, ancestors });
      return ordinal;
    };
    intern(root, []);
    const hash = createHash("sha256");
    if (parameters.length > 0) {
      hash.update(
        JSON.stringify(parameters.map((parameter) => intern(parameter, [])))
      );
    }
    const visitLevel = async (): Promise<void> => {
      const level = await Promise.all(
        queue.splice(0).map(async ({ type, ancestors }) => {
          const node = await shape(type);
          const { instance } = node;
          if (!instance) {
            return { ...node, ancestors };
          }
          // A recursion like Tree<T[]> grows fresh compiler types forever. Close it over the generic definition and argument edges.
          if (
            instance.target.id !== type.id &&
            ancestors.includes(instance.target.id)
          ) {
            return {
              label: "recursive instance",
              children: [instance.target, ...instance.arguments],
              ancestors,
            };
          }
          return { ...node, ancestors: [...ancestors, instance.target.id] };
        })
      );
      for (const { label, children, ancestors } of level) {
        hash.update(
          JSON.stringify([
            label,
            children.map((child) => intern(child, ancestors)),
          ])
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
  repoRoot: string,
  fingerprint: ReturnType<typeof createFingerprinter>
): Promise<ExportRecord> => {
  const resolved = hasSymbolFlag(exportSymbol, SymbolFlags.Alias)
    ? await checker.getAliasedSymbol(exportSymbol)
    : exportSymbol;

  const experimental =
    (await symbolCarriesExperimentalTag(exportSymbol)) ||
    (await symbolCarriesExperimentalTag(resolved));

  const declarations = await Promise.all(
    resolved.declarations.map(async (handle) => {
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

  const root =
    isValue && location !== undefined
      ? await checker.getTypeOfSymbolAtLocation(resolved, location)
      : await checker.getDeclaredTypeOfSymbol(resolved);
  let signature: string;

  if (isValue && location !== undefined) {
    // Value exports (functions, consts, classes): derive the signature from
    // the CHECKER, not the printed source declaration — printing source nodes
    // would embed function/class bodies, so an internal body edit would
    // falsely trip the freeze. The checker text captures call/construct
    // signatures and typed members with inferred types resolved.
    const parts = [
      await structuralTypeText(root, location, checker, printer, repoRoot),
    ];

    if (hasSymbolFlag(resolved, SymbolFlags.Class)) {
      parts.push(
        `instance: ${await structuralTypeText(
          await checker.getDeclaredTypeOfSymbol(resolved),
          location,
          checker,
          printer,
          repoRoot
        )}`
      );
    }

    signature = parts.join(" ");
  } else {
    // Type exports (interfaces, type aliases): printed declaration text is
    // body-free and captures the full structural shape, including generics
    // and heritage clauses that a type-reference string would elide.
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

  const parameters = declarations.flatMap((declaration) =>
    isTypeAliasDeclaration(declaration) || isInterfaceDeclaration(declaration)
      ? (declaration.typeParameters ?? [])
      : []
  );
  const typeParameters =
    parameters.length > 0 ? await checker.getTypeAtLocation(parameters) : [];
  return {
    kind: isValue ? "value" : "type",
    reachable: await fingerprint(root, typeParameters),
    signature,
    stability: experimental ? "experimental" : "stable",
  };
};

const sortRecord = <T>(record: Record<string, T>): Record<string, T> =>
  // Codepoint order, not localeCompare: the canonical snapshot order must not
  // depend on the regenerating machine's system locale.
  Object.fromEntries(
    Object.entries(record).toSorted(([a], [b]) => (a < b ? -1 : 1))
  );

export const extractSurface = async (
  targets: EntrypointTarget[],
  workspacePaths: Record<string, string[]>,
  repoRoot = path.resolve(import.meta.dirname, "../../..")
): Promise<ApiSurface> => {
  await using api = new API();
  await using snapshot = await api.createSnapshot({
    createPrograms: [
      {
        compilerOptions: {
          module: ModuleKind.NodeNext,
          moduleResolution: ModuleResolutionKind.NodeNext,
          paths: workspacePaths,
          removeComments: true,
          skipLibCheck: true,
          strict: true,
          target: ScriptTarget.ES2022,
        },
        rootFiles: targets.map((target) => target.sourceFile),
      },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  const { checker } = program.getProject();
  const { printer } = api;
  const fingerprint = createFingerprinter(checker, repoRoot);
  const surface: ApiSurface = {};

  await Promise.all(
    targets.map(async (target) => {
      const sourceFile = await program.getSourceFile(target.sourceFile);

      if (sourceFile === undefined) {
        throw new Error(
          `[api-freeze-gate] entrypoint source missing: ${target.sourceFile}`
        );
      }

      const moduleSymbol = await checker.getSymbolOfSourceFile(
        sourceFile.fileName
      );

      if (moduleSymbol === undefined) {
        throw new Error(
          `[api-freeze-gate] entrypoint has no module symbol (no exports?): ${target.sourceFile}`
        );
      }

      const entrySurface: EntrypointSurface = {};

      const exports = await checker.getExportsOfModule(moduleSymbol);
      await Promise.all(
        exports.map(async (exportSymbol) => {
          entrySurface[exportSymbol.name] = await describeExport(
            exportSymbol,
            checker,
            printer,
            repoRoot,
            fingerprint
          );
        })
      );

      surface[target.specifier] = sortRecord(entrySurface);
    })
  );

  return sortRecord(surface);
};
