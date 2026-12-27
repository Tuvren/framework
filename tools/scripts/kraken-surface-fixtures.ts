import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const surfaceEntry = "packages/sample/src/index.ts";
export const surfacePackage = "@fixture/public";

export const inlineNamespace =
  "export namespace Public { export class KrakenInternal {} }";
export const splitNamespace = 'export { Public } from "./internal.js";';

const modules = {
  "internal.ts": `${inlineNamespace}
export namespace KrakenSafe {
  class KrakenPrivate {}
  namespace Hidden { export class KrakenNested {} }
  export namespace Nested { export class Clean {} }
}
export class KrakenFactory {}
export type KrakenInternal = string;
`,
  "nested.ts": `export namespace Outer {
  export namespace Nested {
    export class KrakenNested {}
  }
}`,
  "barrel.ts": 'export { Outer as Forwarded } from "./nested.js";',
  "module.ts": `export class KrakenModule {}
export { KrakenFactory as createPublic } from "./internal.js";
class KrakenPrivate {}`,
  "cycle.ts": `import * as Back from "./index.js";
export { Back };
export class KrakenCycle {}`,
};

export const allowedSurface = `
  // export * from "./internal";
  /* export type * from "./internal"; export class KrakenDemo {} */
  const demo = 'export * as KrakenAll from "./internal"';
  const text = "export const KrakenWord = 1";
  type KrakenInternal = string;
  export type { KrakenInternal /* internal */ as PublicType };
  export { type KrakenInternal as PublicAlias } from "./internal";
  export { KrakenFactory as createPublic } from "./internal";
  export { KrakenSafe as Safe } from "./internal.js";
  import { KrakenSafe as Local } from "./internal.js";
  export { Local as AlsoSafe };
  export const { KrakenKey: clean } = value;
  namespace Private { export const KrakenHidden = 1; }
  export namespace Public {
    class KrakenOpen {}
    namespace Private { export const KrakenNested = 1; }
    export namespace Nested { const KrakenLocal = 1; export class Clean {} }
  }
  export namespace Public.Deep { class KrakenDeep {} }
  namespace KrakenLocal { export class Visible {} }
  export { KrakenLocal as PublicLocal };
  export declare namespace Ambient { class Clean {} }
  export declare namespace Selective { class KrakenLocal {} export { KrakenLocal as Clean }; }
`;

const prohibitedExports = [
  { source: 'export * from "./a";', problem: "export * (wildcard)" },
  { source: 'export type * from "./b";', problem: "export type * (wildcard)" },
  {
    source: 'export /* explicit? */ * from "./c";',
    problem: "export * (wildcard)",
  },
  {
    source: 'export * as Published from "./module.js";',
    problem: "export * as Published (wildcard)",
  },
  {
    source: 'export type /* types */ * as Types from "./e";',
    problem: "export type * as Types (wildcard)",
  },
  {
    source: "export interface KrakenPublic {}",
    problem: "KrakenPublic",
    column: 20,
  },
  {
    source: "export const first = make(1, 2), laterKrakenName = 3;",
    problem: "laterKrakenName",
    column: 36,
  },
  {
    source: 'export type { Clean as KrakenAlias } from "./internal";',
    problem: "KrakenAlias",
    column: 26,
  },
  {
    source: 'export { clean as "PublicKraken" };',
    problem: "PublicKraken",
    column: 21,
  },
  {
    source: "export const { nested: [, KrakenValue] } = value;",
    problem: "KrakenValue",
    column: 29,
  },
  {
    source: "export namespace Public { export class KrakenOpen {} }",
    problem: "KrakenOpen",
    column: 42,
  },
  {
    source:
      "export namespace Public { export namespace Nested { export const KrakenNested = 1; } }",
    problem: "KrakenNested",
    column: 68,
  },
  {
    source: "export namespace Public.Deep { export class KrakenDeep {} }",
    problem: "KrakenDeep",
    column: 47,
  },
  {
    source:
      "namespace Local { export class KrakenMember {} } export { Local as Clean };",
    problem: "KrakenMember",
    column: 34,
  },
  {
    source: "export declare namespace Ambient { class KrakenImplicit {} }",
    problem: "KrakenImplicit",
    column: 44,
  },
];

export const prohibitedSurface = [
  ...prohibitedExports.map(({ source }) => `  ${source}`),
  'export { Public as Split } from "./internal.js";',
  'import { Forwarded as LocalAlias } from "./barrel.js";',
  "export { LocalAlias as Indirect };",
  'import * as All from "./cycle.js";',
  "export { All as Cycle };",
].join("\n");

export const surfaceDiagnostics = [
  ...prohibitedExports.map(
    ({ column = 3, problem }, index) =>
      `${surfacePackage} (${surfaceEntry}:${index + 1}:${column}): ${problem}; use explicit named exports with a public alias`
  ),
  ...[
    ["internal.ts:1:40", "KrakenInternal"],
    ["nested.ts:3:18", "KrakenNested"],
    ["module.ts:1:14", "KrakenModule"],
    ["cycle.ts:3:14", "KrakenCycle"],
  ].map(
    ([location, problem]) =>
      `${surfacePackage} (${surfaceEntry} -> packages/sample/src/${location}): ${problem}; use explicit named exports with a public alias`
  ),
];

const defaultExports = { ".": "./dist/index.js" };

export const writeSurface = (
  cwd: string,
  source: string,
  exportsMap: unknown = defaultExports
): void => {
  mkdirSync(path.join(cwd, path.dirname(surfaceEntry)), { recursive: true });
  writeFileSync(
    path.join(cwd, "package.json"),
    JSON.stringify({ workspaces: ["packages/*"] })
  );
  writeFileSync(
    path.join(cwd, "packages/sample/package.json"),
    JSON.stringify({ name: surfacePackage, exports: exportsMap })
  );
  writeFileSync(path.join(cwd, surfaceEntry), source);
  for (const [name, text] of Object.entries(modules)) {
    writeFileSync(path.join(cwd, path.dirname(surfaceEntry), name), text);
  }
};
