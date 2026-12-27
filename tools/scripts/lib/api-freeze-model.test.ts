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

// KRT-BL002: unit coverage for the ADR-0056 diff table beyond the four
// acceptance fixtures the gate self-tests on every run.

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ScriptTarget } from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/async";

import { extractSurface } from "./api-freeze-extractor.js";
import type { EntrypointTarget } from "./api-freeze-extractor.js";
import {
  classifySurfaceDiff,
  runDiffTableSelfTest,
} from "./api-freeze-model.js";
import type { ApiSurface, ExportRecord } from "./api-freeze-model.js";

const ENTRY = "@tuvren/fixture";

const options = "interface Shape { max: number; id: string } type H = Shape;";
const forwarded = 'Omit<H, "id">';
const extension = "extension-";
const index = `[name: \`${extension}\${string}\`]: Detail`;
const indexed = `interface Detail { x: number } interface H { id: string; ${index} }`;
const tuple = "type H<T> = [T, ...T[]]";
const hidden = "interface H { x: number; y: string }";
const opaque = 'import type { Alias } from "opaque";';
const emptyClass = "class H {}";
const branded = "class H { private hidden = 1 }";

type Pair = readonly [
  name: string,
  source: string,
  from: string,
  to: string,
  exposed: string,
  consumer?: string,
  diagnostic?: number,
];
const pairs: readonly Pair[] = [
  ["tuple", tuple, "[T,", "[T,T,", "H<number>", "v = [1]", 2322],
  ["export", tuple, "type", "export type", "H<number>"],
  ["rename", tuple, tuple, "type H<Item> = [Item, ...Item[]]", "H<number>"],
  [
    "shadow",
    "type H<T> = { T: T; run<T>(a: T): T }",
    "{ T: T; run<T>(a: T): T }",
    "{ T: T; run<U>(a: U): U }",
    "H<number>",
  ],
  [
    "binding",
    "type H<A,B> = [A,B]",
    "[A,B]",
    "[B,A]",
    "H<number,string>",
    'v = [1,"a"]',
    2322,
  ],
  [
    "forward",
    options,
    "max: number",
    "max: string",
    forwarded,
    "v.max = 2",
    2322,
  ],
  ["omit", options, "id: string", "id: number", forwarded],
  [
    "readonly",
    options,
    "= Shape",
    "= Readonly<Shape>",
    forwarded,
    "v.max = 2",
    2540,
  ],
  [
    "optional",
    options,
    "= Shape",
    "= Partial<Shape>",
    forwarded,
    "const n: number = v.max",
    2322,
  ],
  [
    "required",
    options.replace("max:", "max?:"),
    "= Shape",
    "= Required<Shape>",
    forwarded,
    "v = {}",
    2741,
  ],
  [
    "variance",
    "interface H { warn?(x: string): void }",
    "warn?(x: string): void",
    "warn?: (x: string) => void",
    forwarded,
    'v = { warn: (x: "one") => {} }',
    2322,
  ],
  [
    "exactOptional",
    "interface H { max?: number | undefined }",
    "number | undefined",
    "number",
    forwarded,
    "v = {max: undefined}",
    2375,
  ],
  [
    "mappedExact",
    "interface Shape { max: number } type H = { [K in keyof Shape]?: number | undefined }",
    "number | undefined",
    "number",
    forwarded,
    "v = {max: undefined}",
    2375,
  ],
  [
    "overloads",
    "interface H { fn(x: string): 1; fn(x: string): 2 }",
    "1; fn(x: string): 2",
    "2; fn(x: string): 1",
    forwarded,
    'const n: 1 = v.fn("")',
    2322,
  ],
  [
    "receiver",
    "interface H { fn(this: void): void }",
    "this: void",
    "this: { id: number }",
    'H["fn"]',
    "v()",
    2684,
  ],
  [
    "thisParameter",
    "interface H { fn(this: object): void }",
    "this:",
    "arg:",
    forwarded,
    "v.fn()",
    2554,
  ],
  [
    "predicate",
    "interface H { check(x: unknown): x is string }",
    "x is string",
    "boolean",
    forwarded,
    "let x: unknown; if (v.check(x)) x.toUpperCase()",
    18_046,
  ],
  [
    "assertion",
    "interface H { check(x: unknown): asserts x is string }",
    "asserts x is string",
    "void",
    forwarded,
    "let x: unknown; v.check(x); x.toUpperCase()",
    18_046,
  ],
  [
    "accessors",
    "declare class H { get flag(): boolean; set flag(x: boolean) }",
    "; set flag(x: boolean)",
    "",
    forwarded,
    "v.flag = true",
    2540,
  ],
  [
    "symbolKey",
    "declare const token: unique symbol; interface H { [token]: number }",
    "[token]: number",
    "[token]: string",
    forwarded,
    "declare const key: keyof typeof v; v[key] = 1",
    2322,
  ],
  [
    "abstractConstructor",
    "interface H { make: new () => object }",
    "new ()",
    "abstract new ()",
    forwarded,
    "new v.make()",
    2511,
  ],
  [
    "defaultedParameter",
    "class H { fn(x = 1) {} }",
    "x = 1",
    "x: number | undefined",
    forwarded,
    "v.fn()",
    2554,
  ],
  [
    "argumentRename",
    "interface H { fn?: (arg: string) => void }",
    "arg:",
    "name:",
    forwarded,
  ],
  [
    "predicateRename",
    "interface H { check(x: unknown): x is string }",
    "x: unknown): x",
    "y: unknown): y",
    forwarded,
  ],
  [
    "inheritedRename",
    "interface Base<T> { fn(): T } interface H extends Base<number> {}",
    "<T> { fn(): T",
    "<U> { fn(): U",
    forwarded,
  ],
  [
    "mappedRewrite",
    "interface Shape { max: number; id: string } type H = { [K in keyof Shape]: number }",
    "]: number",
    "]: string",
    forwarded,
    "v.max = 1",
    2322,
  ],
  [
    "inherited",
    "interface Base<T> { max: T } interface H extends Base<number> {}",
    "Base<number>",
    "Base<string>",
    forwarded,
    "v.max = 2",
    2322,
  ],
  [
    "mappedValue",
    'type H = { [K in "a"]: number }',
    "number",
    "string",
    forwarded,
    "v.a = 1",
    2322,
  ],
  [
    "renamedKey",
    'type H = { [K in "a" as "x"]: number }',
    '"x"',
    '"y"',
    forwarded,
    "v.x = 1",
    2339,
  ],
  [
    "extension",
    options,
    "id: string",
    `id: string; [k: \`${extension}\${string}\`]: string | undefined`,
    forwarded,
    'const o = {max:1,"extension-key":5}; v = o',
    2322,
  ],
  [
    "indexValue",
    indexed,
    "x: number",
    "x: string",
    forwarded,
    'v["extension-a"].x = 1',
    2322,
  ],
  [
    "indexKey",
    indexed,
    "extension-",
    "plugin-",
    forwarded,
    'v["extension-a"].x = 1',
    7053,
  ],
  [
    "indexReadonly",
    indexed,
    index,
    `readonly ${index}`,
    forwarded,
    'v["extension-a"] = {x:1}',
    2542,
  ],
  [
    "call",
    "interface Detail { x: number } interface H { fn: (arg: Detail) => void }",
    "x: number",
    "x: string",
    'H["fn"]',
    "v({x:1})",
    2322,
  ],
  [
    "instantiatedConstraint",
    "interface Base<T> { fn<K extends T>(x: K): void } interface H extends Base<number> {}",
    "Base<number>",
    "Base<string>",
    forwarded,
    "v.fn(1)",
    2345,
  ],
  [
    "instantiatedDefault",
    "interface Base<T> { fn<K = T>(): K } interface H extends Base<number> {}",
    "Base<number>",
    "Base<string>",
    forwarded,
    "const x = v.fn(); const n: number = x",
    2322,
  ],
  [
    "instantiatedCall",
    "interface Base<T> { fn(): T } interface H extends Base<number> {}",
    "Base<number>",
    "Base<string>",
    'H["fn"]',
    "const n: number = v()",
    2322,
  ],
  [
    "callback",
    "interface Detail { x: number } interface H { fn: () => Detail }",
    "x: number",
    "x: string",
    forwarded,
    "v.fn().x = 1",
    2322,
  ],
  [
    "genericMapped",
    "type M<T> = {[K in keyof T]: string}; interface H<T> { p: M<T> }",
    ": string",
    ": number",
    "H<{x:1}>",
    'v.p.x = ""',
    2322,
  ],
  [
    "genericPick",
    `${hidden} interface P<K extends keyof H> { p: Pick<H,K> }`,
    "x: number",
    "x: string",
    'P<"x">',
    "v.p.x = 2",
    2322,
  ],
  [
    "genericOmit",
    `${hidden} interface P<K extends keyof H> { p: Omit<H,K> }`,
    "x: number",
    "x: string",
    'P<"y">',
    "v.p.x = 2",
    2322,
  ],
  [
    "finite",
    `${hidden} interface P<K extends "y"> { p: H[K] }`,
    "x: number",
    "x: string",
    'P<"y">',
  ],
  [
    "constructor",
    "declare class H { constructor() }",
    "constructor",
    "protected constructor",
    "typeof H",
    "new v()",
    2674,
  ],
  [
    "setter",
    "declare class H { get flag(): boolean; set flag(x: boolean | string) }",
    "string",
    "number",
    "H",
    'v.flag = ""',
    2322,
  ],
  [
    "argument",
    `${opaque}${hidden}`,
    "x: number",
    "x: string",
    "Alias<H>",
    "v.t.x = 1",
    2322,
  ],
  [
    "external",
    `${opaque}import type { M, U } from "opaque";`,
    "Alias",
    "Alias",
    "Alias<M | U>",
  ],
  [
    "private",
    `${hidden} type Internal = number`,
    "Internal = number",
    "Internal = string",
    "H",
  ],
  [
    "privateInstance",
    emptyClass,
    "{}",
    "{ private check() {} }",
    "H",
    "v = {}",
    2741,
  ],
  [
    "privateStatic",
    emptyClass,
    "{}",
    "{ private static hidden = 1 }",
    "typeof H",
    "v = class {}",
    2741,
  ],
  [
    "protectedInstance",
    emptyClass,
    "{}",
    "{ protected hidden = 1 }",
    "H",
    "v = {}",
    2741,
  ],
  [
    "protectedStatic",
    emptyClass,
    "{}",
    "{ protected static hidden = 1 }",
    "typeof H",
    "v = class {}",
    2741,
  ],
  [
    "privateName",
    branded,
    "hidden",
    "other",
    "typeof H",
    "class Sub extends v { other = 1 }",
    2415,
  ],
  [
    "privateKind",
    branded,
    "private hidden",
    "#hidden",
    "H",
    'type Field = typeof v["hidden"]',
    2339,
  ],
  ["privateType", branded, "1", '"one"', "typeof H", "class Sub extends v {}"],
  [
    "hashSide",
    "class H { static #hidden = 1 }",
    "static ",
    "",
    "H",
    "v = {}",
    2741,
  ],
  [
    "hashName",
    "class H { #hidden = 1 }",
    "#hidden",
    "#other",
    "typeof H",
    "class Sub extends v { #other = 1 }",
  ],
  ["layout", hidden, "x:", "/** moved */ x :\n", "H"],
  [
    "mappedCall",
    "interface H { fn<T>(): {[K in keyof T]: number} }",
    "number",
    "string",
    forwarded,
    "v.fn<{a:1}>().a = 1",
    2322,
  ],
  [
    "conditionalCall",
    `${hidden} interface A { fn<T>(): T extends string ? H : never }`,
    "x: number",
    "x: string",
    'A["fn"]',
    "v<string>().x = 1",
    2322,
  ],
  [
    "default",
    `${hidden} type Wrap<T = H> = { item: T }`,
    "x: number",
    "x: string",
    "Wrap",
    "v.item.x = 1",
    2322,
  ],
  [
    "conditional",
    `${hidden} type Wrap<T> = T extends string ? H : never`,
    "x: number",
    "x: string",
    "Wrap<string>",
    "v.x = 1",
    2322,
  ],
  [
    "mappedRename",
    "type H<T> = { [K in keyof T]: T[K] }",
    "[K in keyof T]: T[K]",
    "[P in keyof T]: T[P]",
    "H<{x:1}>",
  ],
  [
    "genericCall",
    "interface H { fn<T>(a:T): T }",
    "<T>(a:T): T",
    "<U>(a:U): U",
    forwarded,
  ],
  [
    "nestedOmit",
    options,
    "id: string",
    "id: number",
    'Omit<Readonly<H>, "id">',
  ],
  [
    "excludedArgument",
    `${hidden} interface Wrapper<T> { x: number; id: T }`,
    "x: number",
    "x: string",
    'Omit<Wrapper<H>, "id">',
  ],
  [
    "localArgument",
    `${opaque}${hidden} interface Wrapper { x: Alias<H> }`,
    "x: number",
    "x: string",
    'Pick<Wrapper, "x">',
    "v.x.t.x = 1",
    2322,
  ],
  [
    "pickedCall",
    `${hidden} interface Base<T> { fn(): T } interface Wrapper extends Base<H> {}`,
    "x: number",
    "x: string",
    'Pick<Wrapper, "fn">',
    "v.fn().x = 1",
    2322,
  ],
  [
    "body",
    "function run(): number {return 1}",
    "return 1",
    "return 2",
    "typeof run",
  ],
  [
    "recursive",
    "interface H<T> { next?: H<T[]>; item: T }",
    "next?: H<T[]>; item: T",
    "item: T; next?: H<T[]>",
    "H<number>",
  ],
];

const call = (source: string, consumer = "Pub(1)") =>
  [source, consumer, 2345] as const;
const construct = (source: string, code = 1362, consumer = "new Pub()") =>
  [source, consumer, code] as const;
const imported = (source: string) => construct(source, 1361);
const instance = "declare const p: Pub; p.run(1)";
const edges = Object.entries({
  identifier: call('import {run} from "./leaf.js"; export const Pub = run'),
  qualified: call('import * as L from "./leaf.js"; export const Pub = L.run'),
  importMember: call('export let Pub: typeof import("./leaf.js").run'),
  query: call(
    'export interface Pub {load(): Promise<typeof import("./bridge.js")>}',
    "declare const p: Pub; p.load().then(m => m.run(1))"
  ),
  lazy: call(
    'export const Pub = () => import("./bridge.js")',
    "Pub().then(m => m.run(1))"
  ),
  namespace: call('export * as Pub from "./bridge.js"', "Pub.run(1)"),
  star: call('export * from "./bridge.js"'),
  assignment: call('import {run} from "./leaf.js"; export = run'),
  assignmentType: imported('import TYPE{Box} from "./leaf.js"; export = Box'),
  merged: call(
    'export interface Pub {} export interface Pub {run: typeof import("./leaf.js").run}',
    instance
  ),
  augmented: call(
    'import "./patch.js"; export {Base as Pub} from "./leaf.js"',
    instance
  ),
  clause: construct('export TYPE{Box as Pub} from "./leaf.js"'),
  specifier: construct('export {TYPEBox as Pub} from "./leaf.js"'),
  typeStar: construct('export TYPE* from "./box.js"'),
  typeNS: construct(
    'export TYPE* as Pub from "./box.js"',
    1362,
    "new Pub.Pub()"
  ),
  chain: construct('export {Alias as Pub} from "./middle.js"'),
  throughStar: construct('export {Pub} from "./typeStar.js"'),
  stars: construct('export * from "./typeStar.js"'),
  importClause: imported('import TYPE{Pub} from "./box.js"; export {Pub}'),
  importSpec: imported('import {TYPEPub} from "./box.js"; export {Pub}'),
});

test("reachable digests distinguish compiler-rejected consumers and preserve compiler-identical types", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "freeze-MixedCase-"));
  try {
    const rootFiles: string[] = [];
    const targets: EntrypointTarget[] = [];
    const failures = new Map<string, number>();
    for (const side of ["before", "after"]) {
      const dir = path.join(root, side);
      mkdirSync(path.join(dir, "node_modules/opaque"), { recursive: true });
      const put = (file: string, body: string): string => {
        const location = path.join(dir, file);
        writeFileSync(location, body);
        return location;
      };
      put("node_modules/opaque/package.json", '{"types":"./index.d.ts"}');
      const aliases =
        side === "before"
          ? 'type M = {[K in "a"]: number}; export type U = 1 | 2'
          : 'type M = {[P in "a"]: number}; export type U = 2 | 1';
      put(
        "node_modules/opaque/index.d.ts",
        `export type Alias<T> = {t:T}; export ${aliases}`
      );
      const arg = side === "before" ? "number" : "string";
      const modifier = side === "before" ? "" : "type ";
      put("package.json", '{"type":"module"}');
      put(
        "leaf.ts",
        `export declare function run(x: ${arg}): void; export class Box {} export interface Base {}`
      );
      put(
        "patch.ts",
        `import "./leaf.js"; declare module "./leaf.js" {interface Base {run(x: ${arg}): void}}`
      );
      put(
        "bridge.ts",
        'export {run, run as Pub} from "./leaf.js"; export declare const self: typeof import("./bridge.js")'
      );
      put("box.ts", "export class Pub {}");
      put("middle.ts", `export ${modifier}{Pub as Alias} from "./box.js"`);
      for (const [name, [source, consumer, code]] of edges) {
        const assignment = name.startsWith("assignment");
        const sourceFile = put(
          `${name}.${assignment ? "cts" : "ts"}`,
          source.replace("TYPE", modifier)
        );
        targets.push({ sourceFile, specifier: `${side}/${name}` });
        const binding = assignment
          ? `import Pub = require("./${name}.cjs")`
          : `import {Pub} from "./${name}.js"`;
        const probe = put(`${name}.consumer.ts`, `${binding}; ${consumer}`);
        rootFiles.push(probe);
        if (side === "after") {
          failures.set(probe, code);
        }
      }
      for (const [name, source, from, to, exposed, consumer, code] of pairs) {
        const body = side === "before" ? source : source.replace(from, to);
        const sourceFile = put(
          `${name}.ts`,
          `${body}\nexport interface Pub { value: ${exposed} }`
        );
        targets.push({ sourceFile, specifier: `${side}/${name}` });
        const type = `import("./${name}.js").Pub["value"]`;
        const identity = `type A = ${type}; type B = import("../before/${name}.js").Pub["value"];
          type Test<X> = <T>() => T extends X ? 1 : 2;
          const identical: [Test<A>,Test<B>] extends [Test<B>,Test<A>] ? true : false = true;`;
        const probe = put(
          `${name}.consumer.ts`,
          `export {}; ${consumer === undefined ? identity : `declare let v: ${type}; ${consumer}`}`
        );
        rootFiles.push(probe);
        if (code !== undefined && side === "after") {
          failures.set(probe, code);
        }
      }
    }
    await using api = new API();
    await using snapshot = await api.createSnapshot({
      createPrograms: [
        {
          rootFiles,
          compilerOptions: {
            module: ModuleKind.NodeNext,
            moduleResolution: ModuleResolutionKind.NodeNext,
            target: ScriptTarget.ES2022,
            strict: true,
            exactOptionalPropertyTypes: true,
            types: [],
          },
        },
      ],
    });
    const [program] = snapshot.operation.createdPrograms;
    expect(await program.getSyntacticDiagnostics()).toEqual([]);
    const diagnostics = await program.getSemanticDiagnostics();
    const rejected = new Set<string>();
    for (const { fileName, code, text } of diagnostics) {
      const file = path.normalize(fileName ?? "");
      expect(failures.get(file), `${file}: TS${code} ${text}`).toBe(code);
      rejected.add(path.basename(file, ".consumer.ts"));
    }
    expect(rejected.size).toBe(failures.size);
    const live = await extractSurface(targets, {}, root);
    const changed = pairs
      .filter(
        ([name]) =>
          live[`before/${name}`].Pub.reachable !==
          live[`after/${name}`].Pub.reachable
      )
      .map(([name]) => name);
    for (const [name, edge] of edges) {
      const key = name.startsWith("assignment") ? "export=" : "Pub";
      const before = live[`before/${name}`];
      const after = live[`after/${name}`];
      if (edge[2] === 2345) {
        expect(before[key].reachable, name).not.toBe(after[key].reachable);
      } else {
        expect([before[key].kind, after[key].kind], name).toEqual([
          "value",
          "type",
        ]);
      }
      const diff = classifySurfaceDiff({ api: before }, { api: after }, []);
      const finding = diff.blocked.find((item) => item.exportName === key);
      expect(finding?.class, name).toBe("stable-signature-changed");
      changed.push(name);
    }
    expect(changed.toSorted()).toEqual([...rejected].toSorted());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const surface = (
  records: Record<string, Partial<ExportRecord>>
): ApiSurface => ({
  [ENTRY]: Object.fromEntries(
    Object.entries(records).map(([name, record]) => [
      name,
      {
        kind: "type",
        reachable: "before",
        signature: `interface ${name} {}`,
        stability: "stable",
        ...record,
      } satisfies ExportRecord,
    ])
  ),
});

describe("classifySurfaceDiff (ADR-0056 diff table)", () => {
  test("identical surfaces produce no drift", () => {
    const diff = classifySurfaceDiff(
      surface({ A: {} }),
      surface({ A: {} }),
      []
    );
    expect(diff.hasDrift).toBe(false);
    expect(diff.impliedBump).toBe("none");
  });

  test("losing @experimental graduates the export as semver-minor", () => {
    const diff = classifySurfaceDiff(
      surface({ A: { stability: "experimental" } }),
      surface({ A: {} }),
      []
    );
    expect(diff.blocked).toHaveLength(0);
    expect(diff.allowed[0]?.class).toBe("experimental-tag-removed");
    expect(diff.impliedBump).toBe("minor");
  });

  test("graduation with a simultaneous signature change stays allowed", () => {
    const diff = classifySurfaceDiff(
      surface({ A: { stability: "experimental" } }),
      surface({ A: { signature: "interface A { widened: true }" } }),
      []
    );
    expect(diff.blocked).toHaveLength(0);
    expect(diff.allowed[0]?.class).toBe("experimental-tag-removed");
  });

  test("gaining @experimental on a stable export blocks", () => {
    const diff = classifySurfaceDiff(
      surface({ A: {} }),
      surface({ A: { stability: "experimental" } }),
      []
    );
    expect(diff.blocked[0]?.class).toBe("experimental-tag-gained");
    expect(diff.impliedBump).toBe("major");
  });

  test("stable signature change blocks; experimental does not", () => {
    const stable = classifySurfaceDiff(
      surface({ A: {} }),
      surface({ A: { signature: "interface A { broken: true }" } }),
      []
    );
    expect(stable.blocked[0]?.class).toBe("stable-signature-changed");

    const experimental = classifySurfaceDiff(
      surface({ A: { stability: "experimental" } }),
      surface({
        A: {
          signature: "interface A { churn: true }",
          stability: "experimental",
        },
      }),
      []
    );
    expect(experimental.blocked).toHaveLength(0);
    expect(experimental.allowed[0]?.class).toBe(
      "experimental-signature-changed"
    );
    expect(experimental.impliedBump).toBe("experimental-only");
  });

  test("reachable changes use the export's existing release class", () => {
    const before = surface({
      Stable: {},
      Probe: { stability: "experimental" },
    });
    const after = surface({
      Stable: { reachable: "after" },
      Probe: { stability: "experimental", reachable: "after" },
    });
    const diff = classifySurfaceDiff(before, after, []);
    expect(diff.blocked[0]?.class).toBe("stable-signature-changed");
    expect(diff.allowed[0]?.class).toBe("experimental-signature-changed");
  });

  test("kind flip (type-only to value) counts as a signature change", () => {
    const diff = classifySurfaceDiff(
      surface({ A: { kind: "type" } }),
      surface({ A: { kind: "value" } }),
      []
    );
    expect(diff.blocked[0]?.class).toBe("stable-signature-changed");
  });

  test("removing a stable export blocks; removing an experimental one is recorded", () => {
    const stableRemoval = classifySurfaceDiff(
      surface({ A: {} }),
      { [ENTRY]: {} },
      []
    );
    expect(stableRemoval.blocked[0]?.class).toBe("stable-export-removed");

    const experimentalRemoval = classifySurfaceDiff(
      surface({ A: { stability: "experimental" } }),
      { [ENTRY]: {} },
      []
    );
    expect(experimentalRemoval.blocked).toHaveLength(0);
    expect(experimentalRemoval.allowed[0]?.class).toBe(
      "experimental-export-removed"
    );
    expect(experimentalRemoval.impliedBump).toBe("minor");
  });

  test("adding an export is additive semver-minor", () => {
    const diff = classifySurfaceDiff({ [ENTRY]: {} }, surface({ A: {} }), []);
    expect(diff.blocked).toHaveLength(0);
    expect(diff.allowed[0]?.class).toBe("export-added");
    expect(diff.impliedBump).toBe("minor");
  });

  test("consistency floor flags untagged exports under a wholly-experimental subpath", () => {
    const live = surface({
      Tagged: { stability: "experimental" },
      Untagged: {},
    });
    const diff = classifySurfaceDiff(live, live, [ENTRY]);
    expect(diff.floorViolations).toEqual([
      { entrypoint: ENTRY, exportName: "Untagged" },
    ]);
  });

  test("floor is evaluated on the live surface even with zero drift", () => {
    const live = surface({ Untagged: {} });
    const diff = classifySurfaceDiff(live, live, [ENTRY]);
    expect(diff.hasDrift).toBe(false);
    expect(diff.floorViolations).toHaveLength(1);
  });

  test("a new entrypoint's exports are all additive", () => {
    const diff = classifySurfaceDiff({}, surface({ A: {}, B: {} }), []);
    expect(diff.blocked).toHaveLength(0);
    expect(diff.allowed).toHaveLength(2);
  });

  test("orders findings and floor violations deterministically across entrypoints", () => {
    const stable: ExportRecord = {
      kind: "type",
      reachable: "before",
      signature: "interface Widget {}",
      stability: "stable",
    };
    const snapshot: ApiSurface = {};
    const live: ApiSurface = {};

    for (const entrypoint of ["z", "a"]) {
      snapshot[entrypoint] = Object.fromEntries(
        ["Z", "A"].map((name) => [name, stable])
      );
      live[entrypoint] = Object.fromEntries(
        ["Y", "B"].map((name) => [name, stable])
      );
    }

    const diff = classifySurfaceDiff(snapshot, live, ["z", "a"]);

    expect(
      diff.blocked.map(({ entrypoint, exportName }) => [entrypoint, exportName])
    ).toEqual([
      ["a", "A"],
      ["a", "Z"],
      ["z", "A"],
      ["z", "Z"],
    ]);
    expect(
      diff.allowed.map(({ entrypoint, exportName }) => [entrypoint, exportName])
    ).toEqual([
      ["a", "B"],
      ["a", "Y"],
      ["z", "B"],
      ["z", "Y"],
    ]);
    expect(diff.floorViolations).toEqual([
      { entrypoint: "z", exportName: "B" },
      { entrypoint: "z", exportName: "Y" },
      { entrypoint: "a", exportName: "B" },
      { entrypoint: "a", exportName: "Y" },
    ]);
    expect(diff.impliedBump).toBe("major");
  });
});

describe("runDiffTableSelfTest", () => {
  test("the built-in acceptance fixtures pass", () => {
    expect(runDiffTableSelfTest()).toEqual([]);
  });
});
