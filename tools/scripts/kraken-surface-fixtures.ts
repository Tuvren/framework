import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const surfaceEntry = "packages/sample/src/index.ts";
export const surfacePackage = "@fixture/public";

export const allowedSurface = `
  // export * from "./internal";
  /* export type * from "./internal"; export class KrakenDemo {} */
  const demo = 'export * as KrakenAll from "./internal"';
  const text = "export const KrakenWord = 1";
  type KrakenInternal = string;
  export type { KrakenInternal /* internal */ as PublicType };
  export { type KrakenInternal as PublicAlias } from "./internal";
  export { KrakenFactory as createPublic } from "./internal";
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
    source: 'export * as Public from "./d";',
    problem: "export * as Public (wildcard)",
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

export const prohibitedSurface = prohibitedExports
  .map(({ source }) => `  ${source}`)
  .join("\n");

export const surfaceDiagnostics = prohibitedExports.map(
  ({ column = 3, problem }, index) =>
    `${surfacePackage} (${surfaceEntry}:${index + 1}:${column}): ${problem}; use explicit named exports with a public alias`
);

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
};
