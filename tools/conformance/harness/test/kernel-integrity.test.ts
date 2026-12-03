import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ConformancePlanAssertion } from "../../plan-compiler/index.ts";
import {
  diagnoseAssertionsAsync,
  evaluateAssertionsAsync,
} from "../assertion-engine/index.ts";
import { createKernelIdentity } from "../kernel-integrity.ts";
import { collectPortableCoreViolations } from "./portable-core-closure.ts";
import type { PortableCoreRule } from "./portable-core-closure.ts";

const fixtureRoot = path.resolve(
  import.meta.dirname,
  "../../../../spec/conformance/kernel/fixtures"
);
const kernelIdentity = createKernelIdentity(
  JSON.parse(
    readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../spec/conformance/kernel/identity-recipes.json"
      ),
      "utf-8"
    )
  )
);
const dependencies = { kernelIdentity };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const object = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error("expected object");
  }
  return value;
};
const check = (assertion: ConformancePlanAssertion) => ({
  assertions: [assertion],
  checkId: "integrity",
  operation: "kernel.node.get",
});
const status = async (
  assertion: ConformancePlanAssertion,
  result: unknown
): Promise<"fail" | "pass" | undefined> =>
  (await evaluateAssertionsAsync(check(assertion), { result }, dependencies))[0]
    ?.status;
const expectedIntegrityStatus = (
  assertion: ConformancePlanAssertion,
  value: unknown,
  hash: string
): "pass" | "fail" =>
  assertion.kind === "referenceWalk" &&
  isRecord(value) &&
  typeof value.hash === "string" &&
  value.hash !== hash
    ? "fail"
    : "pass";
const bytes = (hex: string) => ({ $bytes: hex });
const flip = (hex: string): string =>
  `${hex.startsWith("00") ? "01" : "00"}${hex.slice(2)}`;
const families: Record<string, string> = {
  rawOpaqueBytes: "opaque-object",
  turnNodeIdentityRecord: "turn-node",
  turnTreeIdentityRecord: "turn-tree",
  turnTreeSchemaRecord: "schema",
};

test("TurnTree encoder reproduces the committed vector independently of manifest insertion order", () => {
  const fixture = object(
    JSON.parse(
      readFileSync(
        path.join(fixtureRoot, "kernel-protocol-turn-tree.json"),
        "utf-8"
      )
    )
  );
  const value = object(fixture.turnTreeIdentityRecord);
  const expected = fixture.turnTreeIdentityRecordCborHex;
  if (typeof expected !== "string") {
    throw new TypeError("expected TurnTree CBOR hex string");
  }
  expect(
    Buffer.from(kernelIdentity.encodeIdentity("turn-tree", value)).toString(
      "hex"
    )
  ).toBe(expected);
  expect(
    Buffer.from(
      kernelIdentity.encodeIdentity("turn-tree", {
        ...value,
        manifest: Object.fromEntries(
          Object.entries(object(value.manifest)).toReversed()
        ),
      })
    ).toString("hex")
  ).toBe(expected);
});

const fixtureFiles = readdirSync(fixtureRoot).filter(
  (name) => name.endsWith(".json") && !name.endsWith(".bytes.json")
);
test("pins all committed identity vectors and their lossless copies", () => {
  expect(fixtureFiles).toHaveLength(27);
  let identities = 0;
  for (const file of fixtureFiles) {
    const fixture = object(
      JSON.parse(readFileSync(path.join(fixtureRoot, file), "utf-8"))
    );
    const copy = object(
      JSON.parse(
        readFileSync(
          path.join(fixtureRoot, file.replace(".json", ".bytes.json")),
          "utf-8"
        )
      )
    );
    const keys = Object.keys(fixture).filter((key) =>
      key.endsWith("Sha256Hex")
    );
    expect(
      Object.keys(object(copy.expected)).filter((key) =>
        key.endsWith("Sha256Hex")
      )
    ).toEqual(keys);
    for (const [field, recordType] of Object.entries(families)) {
      if (recordType !== "opaque-object" && fixture[field] !== undefined) {
        expect(
          Buffer.from(
            kernelIdentity.encodeIdentity(recordType, fixture[field])
          ).toString("hex")
        ).toBe(
          Buffer.from(
            kernelIdentity.encodeIdentity(recordType, object(copy.input)[field])
          ).toString("hex")
        );
      }
    }
    identities += keys.length;
  }
  expect(identities).toBe(60);
});

for (const file of fixtureFiles) {
  const fixture = object(
    JSON.parse(readFileSync(path.join(fixtureRoot, file), "utf-8"))
  );
  for (const [field, recordType] of Object.entries(families)) {
    const expected = fixture[`${field}Sha256Hex`];
    if (typeof expected !== "string") {
      continue;
    }
    test(`${file}: integrity assertions recompute the committed ${recordType} vector and reject corruption`, async () => {
      const copy = object(
        JSON.parse(
          readFileSync(
            path.join(fixtureRoot, file.replace(".json", ".bytes.json")),
            "utf-8"
          )
        )
      );
      const value = object(copy.input)[field];
      const encoded =
        recordType === "opaque-object"
          ? value
          : object(copy.expected)[`${field}CborBytes`];
      const result = {
        encoded,
        hash: expected,
        links: {
          hash: expected,
          heads: [["main", expected]],
          manifest: { $map: [["objects", [expected, expected]]] },
          parents: [{ previousTurnNodeHash: expected }],
          staged: [{ objectHash: expected }],
        },
        records: [{ hash: expected, value }],
        singleton: value,
        value,
      };
      const assertions: [
        ConformancePlanAssertion,
        ConformancePlanAssertion,
        ConformancePlanAssertion,
        ConformancePlanAssertion,
      ] = [
        {
          equalsPath: "$.result.hash",
          kind: "digest",
          path: "$.result.encoded",
        },
        {
          equalsPath: "$.result.encoded",
          kind: "canonicalCbor",
          path: "$.result.value",
          recordType,
        },
        {
          equalsPath: "$.result.hash",
          kind: "identity",
          path: "$.result.value",
          recordType,
        },
        {
          kind: "referenceWalk",
          path: "$.result.links",
          references: [
            {
              path: "$.hash",
              recordType,
              targetPath: "$.result.records",
              valuePath: "$.value",
            },
            { path: "$.hash", recordType, targetPath: "$.result.singleton" },
            ...[
              "$.parents.*.previousTurnNodeHash",
              "$.heads.*.1",
              "$.staged.*.objectHash",
              "$.manifest.$map.*.1",
            ].map((referencePath) => ({
              length: referencePath.includes("manifest") ? 2 : 1,
              path: referencePath,
              recordType,
              targetPath: "$.result.records",
              valuePath: "$.value",
            })),
          ],
        },
      ];
      for (const assertion of assertions) {
        expect(await status(assertion, result)).toBe(
          expectedIntegrityStatus(assertion, value, expected)
        );
      }
      const encodedHex = object(encoded).$bytes;
      if (typeof encodedHex !== "string") {
        throw new TypeError("expected bytes");
      }
      expect(
        await status(assertions[0], {
          ...result,
          encoded: bytes(flip(encodedHex)),
        })
      ).toBe("fail");
      expect(
        await status(assertions[1], {
          ...result,
          encoded: bytes(flip(encodedHex)),
        })
      ).toBe("fail");
      expect(
        await status(assertions[2], {
          ...result,
          hash: flip(expected),
        })
      ).toBe("fail");
      expect(
        await status(assertions[3], {
          ...result,
          links: { ...result.links, hash: flip(expected) },
        })
      ).toBe("fail");
      const changed = structuredClone(value);
      if (recordType === "opaque-object") {
        object(changed).$bytes = flip(String(object(changed).$bytes));
      } else if (recordType === "turn-node") {
        object(changed).turnTreeHash = flip(
          String(object(changed).turnTreeHash)
        );
      } else {
        object(changed).schemaId =
          `${String(object(changed).schemaId)}-altered`;
      }
      const corrupted = {
        ...result,
        encoded: bytes(
          Buffer.from(
            kernelIdentity.encodeIdentity(recordType, changed)
          ).toString("hex")
        ),
        records: [{ hash: expected, value: changed }],
        singleton: changed,
        value: changed,
      };
      for (const assertion of assertions) {
        expect(
          await status(
            assertion,
            assertion.kind === "canonicalCbor"
              ? { ...corrupted, encoded: result.encoded }
              : corrupted
          )
        ).toBe("fail");
      }
      if (recordType === "turn-node" || recordType === "schema") {
        const withoutOptional = structuredClone(value);
        const optionalRecords =
          recordType === "turn-node"
            ? object(withoutOptional).consumedStagedResults
            : object(withoutOptional).paths;
        if (!Array.isArray(optionalRecords)) {
          throw new TypeError("missing vector records");
        }
        const optionalField =
          recordType === "turn-node" ? "interruptPayload" : "metadata";
        const optional: unknown = optionalRecords.find((entry: unknown) =>
          Object.hasOwn(object(entry), optionalField)
        );
        if (optional !== undefined) {
          const index = optionalRecords.indexOf(optional);
          optionalRecords[index] = Object.fromEntries(
            Object.entries(object(optional)).filter(
              ([field]) => field !== optionalField
            )
          );
          const dropped = {
            ...result,
            encoded: bytes(
              Buffer.from(
                kernelIdentity.encodeIdentity(recordType, withoutOptional)
              ).toString("hex")
            ),
            records: [{ hash: expected, value: withoutOptional }],
            singleton: withoutOptional,
            value: withoutOptional,
          };
          for (const assertion of assertions) {
            expect(
              await status(
                assertion,
                assertion.kind === "canonicalCbor"
                  ? { ...dropped, encoded: result.encoded }
                  : dropped
              )
            ).toBe("fail");
          }
        }
      }
      for (const assertion of assertions) {
        const [diagnosis] = await diagnoseAssertionsAsync(
          check(assertion),
          {},
          dependencies
        );
        expect(diagnosis?.evaluation.status).toBe("fail");
        expect(diagnosis?.unresolved).toBe(true);
      }
    });
  }
}

test("noncanonical map byte order is rejected while JSON insertion order is immaterial", async () => {
  const value = { manifest: { a: null, z: null }, schemaId: "s" };
  const canonical = bytes(
    "a2686d616e6966657374a26161f6617af668736368656d6149646173"
  );
  const reordered = bytes(
    "a268736368656d6149646173686d616e6966657374a2617af66161f6"
  );
  const assertion: ConformancePlanAssertion = {
    equalsPath: "$.result.encoded",
    kind: "canonicalCbor",
    path: "$.result.value",
    recordType: "turn-tree",
  };
  expect(await status(assertion, { encoded: canonical, value })).toBe("pass");
  expect(await status(assertion, { encoded: reordered, value })).toBe("fail");
  expect(
    await status(assertion, {
      encoded: canonical,
      value: { manifest: { a: null, z: null }, schemaId: "s" },
    })
  ).toBe("pass");
});

test("optional-field removal and altered references invalidate content integrity", async () => {
  const fixture = object(
    JSON.parse(
      readFileSync(
        path.join(
          fixtureRoot,
          "kernel-protocol-staged-result-interrupted.bytes.json"
        ),
        "utf-8"
      )
    )
  );
  const value = object(
    structuredClone(object(fixture.input).turnNodeIdentityRecord)
  );
  const staged = value.consumedStagedResults;
  if (!Array.isArray(staged)) {
    throw new TypeError("expected staged results");
  }
  staged[0] = Object.fromEntries(
    Object.entries(object(staged[0])).filter(
      ([field]) => field !== "interruptPayload"
    )
  );
  const expected = object(fixture.expected);
  for (const assertion of [
    {
      equalsPath: "$.result.encoded",
      kind: "canonicalCbor",
      path: "$.result.value",
      recordType: "turn-node",
    },
    {
      equalsPath: "$.result.hash",
      kind: "identity",
      path: "$.result.value",
      recordType: "turn-node",
    },
    {
      kind: "referenceWalk",
      path: "$.result.links",
      references: [
        {
          path: "$.hash",
          recordType: "turn-node",
          targetPath: "$.result.records",
          valuePath: "$.value",
        },
      ],
    },
  ] satisfies ConformancePlanAssertion[]) {
    expect(
      await status(assertion, {
        encoded: expected.turnNodeIdentityRecordCborBytes,
        hash: expected.turnNodeIdentityRecordSha256Hex,
        links: { hash: expected.turnNodeIdentityRecordSha256Hex },
        records: [{ hash: expected.turnNodeIdentityRecordSha256Hex, value }],
        value,
      })
    ).toBe("fail");
  }
});

test("reference walks require resolved targets and explicit collection cardinality", async () => {
  const reference = {
    path: "$.hashes",
    recordType: "opaque-object",
    targetPath: "$.result.records",
    valuePath: "$.bytes",
  };
  const assertion: ConformancePlanAssertion = {
    kind: "referenceWalk",
    path: "$.result.links",
    references: [reference],
  };
  expect(await status(assertion, { links: { hashes: [] }, records: [] })).toBe(
    "fail"
  );
  expect(
    await status(
      { ...assertion, references: [{ ...reference, length: 0 }] },
      { links: { hashes: [] }, records: [] }
    )
  ).toBe("fail");
  expect(
    await status(
      {
        ...assertion,
        references: [{ ...reference, length: 0, path: "$.missing" }],
      },
      { links: {}, records: [] }
    )
  ).toBe("fail");
  expect(
    (
      await diagnoseAssertionsAsync(
        check(assertion),
        { result: { links: { hashes: [] } } },
        dependencies
      )
    )[0]?.unresolved
  ).toBe(true);
});

test("tagged maps preserve text keys that resemble transport tags", async () => {
  const assertion: ConformancePlanAssertion = {
    equalsPath: "$.result.encoded",
    kind: "canonicalCbor",
    path: "$.result.value",
    recordType: "turn-tree",
  };
  const prefix = "a2686d616e6966657374";
  const suffix = "68736368656d6149646173";
  expect(
    await status(assertion, {
      encoded: bytes(`${prefix}a166246279746573820001${suffix}`),
      value: { manifest: { $map: [["$bytes", [0, 1]]] }, schemaId: "s" },
    })
  ).toBe("pass");
  expect(
    await status(assertion, {
      encoded: bytes(`${prefix}a2616101616102${suffix}`),
      value: {
        manifest: {
          $map: [
            ["a", 1],
            ["a", 2],
          ],
        },
        schemaId: "s",
      },
    })
  ).toBe("fail");
});

test("reference walks reject null edges unless nullable and still require a verified edge", async () => {
  const hash =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const reference = {
    path: "$.hashes",
    length: 2,
    targetPath: "$.result.records",
    valuePath: "$.bytes",
    recordType: "opaque-object",
  };
  const assertion: ConformancePlanAssertion = {
    kind: "referenceWalk",
    path: "$.result.links",
    references: [reference],
  };
  const records = [{ hash, bytes: bytes("") }];
  expect(
    await status(assertion, { links: { hashes: [null, hash] }, records })
  ).toBe("fail");
  expect(
    await status(
      { ...assertion, references: [{ ...reference, nullable: true }] },
      { links: { hashes: [null, hash] }, records }
    )
  ).toBe("pass");
  for (const nullable of [false, true]) {
    expect(
      await status(
        {
          ...assertion,
          references: [{ ...reference, path: "$.hash", length: 1, nullable }],
        },
        { links: { hash: null }, records }
      )
    ).toBe("fail");
  }
});

test("portable core import closure excludes host and implementation dependencies", async () => {
  const coreRoot = path.resolve(import.meta.dirname, "../core");
  const coreFiles = readdirSync(coreRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name);
  for (const module of [
    "adapter-host-frame.ts",
    "adapter-protocol.ts",
    "in-process-adapter-transport.ts",
    "json-rpc-error.ts",
    "json-rpc-session.ts",
    "lossless-frame.ts",
  ]) {
    expect(coreFiles).toContain(module);
  }
  expect(await collectPortableCoreViolations(coreRoot)).toEqual([]);
});

// The closure guard is only worth its weight if it actually rejects each
// forbidden dependency class, so the guard itself is exercised against
// synthetic trees: a clean tree — including comment and string lookalikes and
// a parent-relative import that stays inside the root — must scan clean, and
// every rejection class must be detected in the file that carries it.
test("portable core closure guard detects every rejected dependency class", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "tuvren-core-closure-"));
  try {
    mkdirSync(path.join(root, "nested"), { recursive: true });
    writeFileSync(
      path.join(root, "entry.ts"),
      'import { a } from "./nested/ok.js";\nexport const x = a;\n'
    );
    writeFileSync(path.join(root, "other.ts"), "export const other = 1;\n");
    writeFileSync(
      path.join(root, "nested", "ok.ts"),
      [
        'import { other } from "../other.js";',
        "export const a = other;",
        "// process.env.HOME inside a comment is not a host dependency",
        "/* Buffer.concat inside a block comment is not one either */",
        'const text = "eval( inside a string literal is not evaluated";',
        "export const property = { process: 1, require: 2 };",
        "",
      ].join("\n")
    );
    expect(await collectPortableCoreViolations(root)).toEqual([]);

    const cases: [string, string, PortableCoreRule][] = [
      [
        "bad-node.ts",
        'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n',
        "node-import",
      ],
      [
        "bad-node-export.ts",
        'export { readFileSync } from "node:fs";\n',
        "node-import",
      ],
      [
        "bad-import-type-node.ts",
        'export type X = import("node:fs").ReadStream;\n',
        "node-import",
      ],
      [
        "bad-import-type-bare.ts",
        'export type X = import("some-package").Y;\n',
        "bare-import",
      ],
      [
        "bad-import-type-escape.ts",
        'export type X = import("../outside.js").Y;\n',
        "parent-escape",
      ],
      [
        "bad-bun.ts",
        'import { version } from "bun";\nexport const x = version;\n',
        "bun-import",
      ],
      [
        "bad-bun-scheme.ts",
        'import { test } from "bun:test";\nexport const x = test;\n',
        "bun-import",
      ],
      [
        "bad-implementation.ts",
        'import { x } from "@tuvren/core/security";\nexport const y = x;\n',
        "implementation-tree-import",
      ],
      [
        "bad-bare.ts",
        'import { x } from "some-package";\nexport const y = x;\n',
        "bare-import",
      ],
      [
        "bad-escape.ts",
        'import { x } from "../outside.js";\nexport const y = x;\n',
        "parent-escape",
      ],
      [
        "bad-unresolved.ts",
        'import { x } from "./does-not-exist.js";\nexport const y = x;\n',
        "unresolved-import",
      ],
      [
        "bad-side-effect.ts",
        'import "./nested/ok.js";\nexport const y = 1;\n',
        "side-effect-import",
      ],
      [
        "bad-dynamic.ts",
        'export const load = async () => await import("./nested/ok.js");\n',
        "dynamic-import",
      ],
      [
        "bad-require.ts",
        'const fs = require("fs");\nexport const x = fs;\n',
        "require-call",
      ],
      [
        "bad-import-equals.ts",
        'import fs = require("fs");\nexport const x = fs;\n',
        "require-call",
      ],
      [
        "bad-eval.ts",
        "export const run = (code: string) => eval(code);\n",
        "code-generation",
      ],
      [
        "bad-function.ts",
        "export const run = (code: string) => new Function(code);\n",
        "code-generation",
      ],
      [
        "bad-process.ts",
        "export const env = process.env.HOME;\n",
        "host-global",
      ],
      [
        "bad-buffer.ts",
        'export const bytes = Buffer.from("x");\n',
        "host-global",
      ],
      [
        "bad-globalthis.ts",
        "export const env = globalThis.process.env;\n",
        "host-global",
      ],
    ];
    for (const [file, content, rule] of cases) {
      writeFileSync(path.join(root, file), content);
      const violations = await collectPortableCoreViolations(root);
      expect(
        violations.some(
          (violation) => violation.file === file && violation.rule === rule
        ),
        `${rule} must be detected in ${file}: ${JSON.stringify(violations)}`
      ).toBe(true);
      expect(
        violations.filter(
          (violation) =>
            violation.file === "entry.ts" ||
            violation.file === "other.ts" ||
            violation.file === path.join("nested", "ok.ts")
        ),
        `clean modules must not be flagged while scanning ${file}`
      ).toEqual([]);
      rmSync(path.join(root, file));
    }
    expect(await collectPortableCoreViolations(root)).toEqual([]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

const typecheckProbeRepoRoot = path.resolve(import.meta.dirname, "../../../..");
const typecheckFileDiagnosticPattern = /^(.+?)\(\d+,\d+\): error TS\d+:/;
const typecheckGlobalDiagnosticPattern = /^error TS\d+:/;
const typecheckDiagnosticContinuationPattern = /^\s/;
const typecheckLeadingDotSlashPattern = /^\.\//;
const typecheckLineSplitPattern = /\r?\n/;

interface TypecheckFileDiagnostic {
  readonly line: string;
  readonly path: string;
}

const normalizeTypecheckDiagnosticPath = (
  fileName: string,
  repoRoot: string
): string => {
  const rootRelative = path.isAbsolute(fileName)
    ? path.relative(repoRoot, fileName)
    : fileName;
  return rootRelative
    .replaceAll("\\", "/")
    .replace(typecheckLeadingDotSlashPattern, "");
};

const collectTypecheckProbeFailures = (
  status: number | null,
  output: string,
  repoRoot: string
): string[] => {
  const fileDiagnostics: TypecheckFileDiagnostic[] = [];
  let hasGlobalDiagnostics = false;
  let hasConfigDiagnostics = false;
  let hasUnrecognizedOutput = false;
  let inDiagnostic = false;
  for (const line of output.split(typecheckLineSplitPattern)) {
    if (line.trim() === "") {
      inDiagnostic = false;
      continue;
    }
    const filePath = typecheckFileDiagnosticPattern.exec(line)?.[1];
    if (filePath !== undefined) {
      const diagnosticPath = normalizeTypecheckDiagnosticPath(
        filePath,
        repoRoot
      );
      fileDiagnostics.push({ line, path: diagnosticPath });
      hasConfigDiagnostics =
        hasConfigDiagnostics ||
        diagnosticPath === "tools/tsconfig.json" ||
        diagnosticPath === "tsconfig.base.json";
      inDiagnostic = true;
      continue;
    }
    if (typecheckGlobalDiagnosticPattern.test(line)) {
      hasGlobalDiagnostics = true;
      inDiagnostic = true;
      continue;
    }
    if (inDiagnostic && typecheckDiagnosticContinuationPattern.test(line)) {
      continue;
    }
    inDiagnostic = false;
    hasUnrecognizedOutput = true;
  }
  const ownedDiagnostics = fileDiagnostics
    .filter((diagnostic) => diagnostic.path.startsWith("tools/conformance/"))
    .map((diagnostic) => diagnostic.line);
  if (ownedDiagnostics.length > 0) {
    return ownedDiagnostics;
  }
  if (status === 0 && !hasGlobalDiagnostics && !hasConfigDiagnostics) {
    return [];
  }
  const exclusivelySiblingFileDiagnostics =
    (status === 1 || status === 2) &&
    fileDiagnostics.length > 0 &&
    !hasGlobalDiagnostics &&
    !hasConfigDiagnostics &&
    !hasUnrecognizedOutput;
  if (exclusivelySiblingFileDiagnostics) {
    return [];
  }
  return [
    `tsc did not complete a trustworthy project typecheck (status ${
      status ?? "signal"
    }):\n${output.trim()}`,
  ];
};

// The conformance harness has no Nx project, so no project typecheck target
// covers it — a missing function argument in `multi-trace.ts` survived review
// once for exactly that reason. `tools/tsconfig.json` already includes the
// conformance tree, so this probe reruns it and fails on any diagnostic inside
// owned conformance sources. Diagnostics outside that tree — most commonly in
// sibling `tools/scripts` modules — are filtered out deliberately: they are
// outside this lane's ownership and must not couple this guard to another
// lane's breakage. A nonzero result is tolerated only when every output line
// belongs to file-scoped diagnostics outside that tree; project-config,
// unscoped, unrecognized, missing, or abnormal output means the compiler never
// completed the proof this guard relies on.
test("typecheck probe classification distinguishes fatal output from file diagnostics", () => {
  const sibling =
    "tools/scripts/broken.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.";
  const siblingContinuation =
    "  The expected type comes from property 'value'.";
  const owned =
    "tools/conformance/harness/broken.ts(2,3): error TS2322: Type 'string' is not assignable to type 'number'.";
  const fatal = "error TS5058: The specified path does not exist: 'missing'.";
  const config =
    "tools/tsconfig.json(3,5): error TS5023: Unknown compiler option 'definitelyUnknownOption'.";
  expect(collectTypecheckProbeFailures(0, "", typecheckProbeRepoRoot)).toEqual(
    []
  );
  expect(
    collectTypecheckProbeFailures(1, fatal, typecheckProbeRepoRoot)
  ).toHaveLength(1);
  expect(
    collectTypecheckProbeFailures(1, "", typecheckProbeRepoRoot)
  ).toHaveLength(1);
  expect(
    collectTypecheckProbeFailures(2, config, typecheckProbeRepoRoot)
  ).toHaveLength(1);
  expect(
    collectTypecheckProbeFailures(
      2,
      `${sibling}\n${siblingContinuation}`,
      typecheckProbeRepoRoot
    )
  ).toEqual([]);
  expect(
    collectTypecheckProbeFailures(1, owned, typecheckProbeRepoRoot)
  ).toEqual([owned]);
  const absoluteOwned = `${typecheckProbeRepoRoot}/${owned}`;
  expect(
    collectTypecheckProbeFailures(1, absoluteOwned, typecheckProbeRepoRoot)
  ).toEqual([absoluteOwned]);
  expect(
    collectTypecheckProbeFailures(
      1,
      `${owned}\n${sibling}`,
      typecheckProbeRepoRoot
    )
  ).toEqual([owned]);
  expect(
    collectTypecheckProbeFailures(
      1,
      `${sibling}\n${fatal}`,
      typecheckProbeRepoRoot
    )
  ).toHaveLength(1);
  expect(
    collectTypecheckProbeFailures(null, sibling, typecheckProbeRepoRoot)
  ).toHaveLength(1);
  expect(
    collectTypecheckProbeFailures(127, sibling, typecheckProbeRepoRoot)
  ).toHaveLength(1);
});

test("conformance harness sources typecheck under the tools project config", () => {
  const probe = spawnSync(
    process.execPath,
    [
      "x",
      "--bun",
      "tsc",
      "--project",
      path.join(typecheckProbeRepoRoot, "tools/tsconfig.json"),
      "--noEmit",
      "--pretty",
      "false",
    ],
    { cwd: typecheckProbeRepoRoot, encoding: "utf-8", timeout: 240_000 }
  );
  if (probe.error !== undefined) {
    throw probe.error;
  }
  const output = `${probe.stdout}${probe.stderr}`;
  const probeFailures = collectTypecheckProbeFailures(
    probe.status,
    output,
    typecheckProbeRepoRoot
  );
  expect(probeFailures, probeFailures.join("\n")).toEqual([]);
}, 240_000);

const NON_RELATIVE_IMPORT_PATTERN = /^(?!\.\.?\/)/u;
const NODE_REQUIRE_PATTERN = /require\(["']node:/u;
const NODE_IMPORT_PATTERN = /from\s+["']node:/u;
const BUN_IMPORT_PATTERN = /from\s+["']bun/u;
const BUN_REQUIRE_PATTERN = /require\(["']bun/u;

test("portable core entry point bundles for a platform-neutral target without host externals", async () => {
  // P1-2 bundling proof: the portable core entry point must bundle for a
  // platform-neutral target. Do not rely on bare `target: "browser"` here:
  // Bun may substitute host stubs for node/bun specifiers, which would make
  // the proof false-pass. This resolver rejects every non-relative specifier
  // before Bun's target-specific substitution can run.
  // biome-ignore lint/correctness/noUndeclaredVariables: Bun.build is the runtime bundler global under test
  const result = await Bun.build({
    entrypoints: ["./tools/conformance/harness/core/index.ts"],
    plugins: [
      {
        name: "strict-portable-core-imports",
        setup(build) {
          build.onResolve({ filter: NON_RELATIVE_IMPORT_PATTERN }, (args) => {
            throw new Error(
              `non-relative portable-core import ${args.path} forbidden in bundle proof`
            );
          });
        },
      },
    ],
    target: "browser",
  });
  const messages = result.logs.map((log) => `${log.level}: ${log.message}`);
  expect(messages, messages.join("\n")).toEqual([]);
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBeGreaterThan(0);
  for (const output of result.outputs) {
    const bundled = await output.text();
    // The emitted bundle must not defer to host builtins at runtime either:
    // no externalized node:/bun: specifier may survive in the output.
    expect(bundled).not.toMatch(NODE_REQUIRE_PATTERN);
    expect(bundled).not.toMatch(NODE_IMPORT_PATTERN);
    expect(bundled).not.toMatch(BUN_IMPORT_PATTERN);
    expect(bundled).not.toMatch(BUN_REQUIRE_PATTERN);
  }
}, 120_000);

test("module-backed authority lane bundles for a platform-neutral target without host externals", async () => {
  // KRT-DK004 portability proof: the generated byte-exact authority modules
  // and the module-backed authority source are portable strict ESM — they
  // must bundle for a platform-neutral target with the same non-relative
  // import rejection and no surviving host builtin specifiers.
  // biome-ignore lint/correctness/noUndeclaredVariables: Bun.build is the runtime bundler global under test
  const result = await Bun.build({
    entrypoints: ["./tools/conformance/harness/module-authority-source.ts"],
    plugins: [
      {
        name: "strict-portable-module-authority-imports",
        setup(build) {
          build.onResolve({ filter: NON_RELATIVE_IMPORT_PATTERN }, (args) => {
            throw new Error(
              `non-relative module-authority import ${args.path} forbidden in bundle proof`
            );
          });
        },
      },
    ],
    target: "browser",
  });
  const messages = result.logs.map((log) => `${log.level}: ${log.message}`);
  expect(messages, messages.join("\n")).toEqual([]);
  expect(result.success).toBe(true);
  for (const output of result.outputs) {
    const bundled = await output.text();
    expect(bundled).not.toMatch(NODE_REQUIRE_PATTERN);
    expect(bundled).not.toMatch(NODE_IMPORT_PATTERN);
    expect(bundled).not.toMatch(BUN_IMPORT_PATTERN);
    expect(bundled).not.toMatch(BUN_REQUIRE_PATTERN);
  }
}, 120_000);
