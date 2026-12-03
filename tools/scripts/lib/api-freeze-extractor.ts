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
  isSourceFile,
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

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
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
  (symbol.flags & flag) !== 0;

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
    symbol.declarations.map((handle) => handle.resolve())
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
  (type.flags & flag) !== 0;

/**
 * True when the type is an object type whose symbol has a declaration inside
 * this repository (not lib.d.ts / node_modules). Non-object types (primitives,
 * unique symbols) always print via `typeToString`, never member expansion —
 * their apparent members are lib.d.ts surface, not ours.
 */
const typeIsDeclaredInRepo = async (type: Type): Promise<boolean> => {
  if (!hasTypeFlag(type, TypeFlags.Object)) {
    return false;
  }

  const symbol = (await type.getSymbol()) ?? (await type.getAliasSymbol());
  return (symbol?.declarations ?? []).some(
    ({ path: fileName }) =>
      fileName.startsWith(REPO_ROOT) && !fileName.includes("node_modules")
  );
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
  const text = (await printer.printNode(declaration))
    .trim()
    .replace(SIGNATURE_TERMINATOR_PATTERN, "");
  // Template literal types can contain meaningful line breaks.
  return text.includes("`")
    ? text
    : text.replace(SIGNATURE_LAYOUT_BREAK_PATTERN, " ");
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
 * in-repo types are ID-normalized for the same reason. Referenced named types
 * print by name; their own shape changes are caught at their own snapshot
 * entries (see the known limitation in the module header).
 */
const structuralTypeText = async (
  type: Type,
  location: Node,
  checker: Checker,
  printer: Printer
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

  if (await typeIsDeclaredInRepo(type)) {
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
    : checker.typeToString(type, location, TypeFormatFlags.NoTruncation);
};

const describeExport = async (
  exportSymbol: CompilerSymbol,
  checker: Checker,
  printer: Printer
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

  let signature: string;

  if (isValue && location !== undefined) {
    // Value exports (functions, consts, classes): derive the signature from
    // the CHECKER, not the printed source declaration — printing source nodes
    // would embed function/class bodies, so an internal body edit would
    // falsely trip the freeze. The checker text captures call/construct
    // signatures and typed members with inferred types resolved.
    const parts = [
      await structuralTypeText(
        await checker.getTypeOfSymbolAtLocation(resolved, location),
        location,
        checker,
        printer
      ),
    ];

    if (hasSymbolFlag(resolved, SymbolFlags.Class)) {
      parts.push(
        `instance: ${await structuralTypeText(
          await checker.getDeclaredTypeOfSymbol(resolved),
          location,
          checker,
          printer
        )}`
      );
    }

    signature = parts.join(" ");
  } else {
    // Type exports (interfaces, type aliases): printed declaration text is
    // body-free and captures the full structural shape, including generics
    // and heritage clauses that a type-reference string would elide.
    const printed = await Promise.all(
      declarations.map((declaration) => printer.printNode(declaration))
    );
    signature = printed
      .map((text) => text.replace(WHITESPACE_RUN_PATTERN, " ").trim())
      .toSorted()
      .join(" | ");
  }

  return {
    kind: isValue ? "value" : "type",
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
  workspacePaths: Record<string, string[]>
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
            printer
          );
        })
      );

      surface[target.specifier] = sortRecord(entrySurface);
    })
  );

  return sortRecord(surface);
};
