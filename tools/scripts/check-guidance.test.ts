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

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { markdown } from "bun";

import {
  CERTIFICATION_MANIFEST_PATH,
  type CertificationManifest,
} from "../conformance/certification/certification-manifest.js";
import { readAdapterManifest } from "../conformance/harness/run-plans.js";
import { createCheckPhases, WORKSPACE_LINT_STEP } from "./check.js";
import type { CompatibilityMatrix } from "./compatibility-report.js";
import { runCommand } from "./lib/command-runner.js";
import { FORMAT_CHECK_STEP } from "./verify.js";
import type { VerificationPhase, VerificationStep } from "./verify.js";

const WORKSPACE_CHECKS = [WORKSPACE_LINT_STEP, FORMAT_CHECK_STEP];
const UNCONDITIONAL = /\b(?:always|unconditional(?:ly)?|every run)\b/iu;
const CONDITIONAL =
  /\b(?:if|when|unless|conditional(?:ly)?|optional(?:ly)?|affected|(?<!\bread-)only)\b/iu;
const READ_ONLY = /\bread-only\b/u;

const workspaceClaims = (source: string): string[] => {
  const claims: string[] = [];
  let inSection = false;
  markdown.render(source, {
    codespan: (command) => `\`${command}\``,
    html: () => null,
    heading: (heading) => {
      inSection =
        heading.includes("`bun run check`") &&
        UNCONDITIONAL.test(heading) &&
        !CONDITIONAL.test(heading);
      return null;
    },
    listItem: (item, { depth }) => {
      if (inSection && depth === 0) {
        claims.push(item);
      }
      return null;
    },
    list: (_, { depth }) => {
      if (depth === 0) {
        inSection = false;
      }
      return null;
    },
  });
  return claims;
};

const checkPlan = async (changedFiles: readonly string[] | undefined) =>
  await createCheckPhases({ base: "master", changedFiles });

const beforeAffected = (phases: readonly VerificationPhase[]) => {
  const affected = phases.findIndex((phase) =>
    phase.steps.some(({ command }) =>
      isDeepStrictEqual(command, [
        "bun",
        "run",
        "nx",
        "affected",
        "-t",
        "typecheck,test,lint",
        "--base=master",
      ])
    )
  );
  if (affected === -1) {
    throw new Error("check plan missing affected typecheck/test/lint phase");
  }
  return phases.slice(0, affected).flatMap((phase) => phase.steps);
};

const commandFor = (step: VerificationStep) => `\`${step.command.join(" ")}\``;

const guidanceProblems = (
  file: string,
  claims: readonly string[],
  phases: readonly VerificationPhase[]
): string[] => {
  const plan = beforeAffected(phases);
  const problems: string[] = [];
  for (const step of WORKSPACE_CHECKS) {
    const claim = claims.find((item) => item.includes(commandFor(step)));
    if (
      claim !== undefined &&
      step === FORMAT_CHECK_STEP &&
      !READ_ONLY.test(claim)
    ) {
      problems.push(`${file}: ${step.id} item must say "read-only"`);
    } else if (claim === undefined || CONDITIONAL.test(claim)) {
      problems.push(
        `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`
      );
    }
    if (
      !plan.some((actual) => isDeepStrictEqual(actual.command, step.command))
    ) {
      problems.push(`${file}: check plan missing or changed ${step.id}`);
    }
  }
  return problems;
};

for (const file of ["README.md", "AGENTS.md"]) {
  const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf-8");
  const claims = workspaceClaims(text);

  test(`${file} matches the unconditional check plan`, async () => {
    const plans = await Promise.all([
      checkPlan([]),
      checkPlan(["tools/tsconfig.json"]),
      checkPlan(["rust-toolchain.toml"]),
      checkPlan(["tools/tsconfig.json", "rust-toolchain.toml"]),
      checkPlan(undefined),
    ]);
    for (const plan of plans) {
      expect(guidanceProblems(file, claims, plan)).toEqual([]);
    }
  });

  const list = claims.map((item) => `- ${item}`).join("\n");
  const section = `### \`bun run check\` always runs both workspace checks\n\n${list}`;

  test(`${file} accepts rewording and ignores earlier mentions outside the list`, async () => {
    const reworded = `For formatting alone, use \`bun run format:check\`.\n\n${section.replace(READ_ONLY, "**read-only**")}`;
    expect(
      guidanceProblems(file, workspaceClaims(reworded), await checkPlan([]))
    ).toEqual([]);
  });

  test(`${file} rejects hidden, unrelated or conditional workspace lists`, async () => {
    const plan = await checkPlan([]);
    for (const changed of [
      `<!--\n${section}\n-->`,
      `### Other commands\n\n${list}`,
      section.replace("always", "sometimes"),
    ]) {
      expect(guidanceProblems(file, workspaceClaims(changed), plan)).toEqual(
        WORKSPACE_CHECKS.map(
          (step) =>
            `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`
        )
      );
    }
  });

  test(`${file} rejects workspace lint limited to Rust changes`, async () => {
    const lint = commandFor(WORKSPACE_LINT_STEP);
    const changed = claims.map((item) =>
      item.includes(lint)
        ? `${lint} — lint the whole workspace only after Rust changes`
        : item
    );
    expect(guidanceProblems(file, changed, await checkPlan([]))).toEqual([
      `${file}: expected unconditional step: ${WORKSPACE_LINT_STEP.id} (${WORKSPACE_LINT_STEP.command.join(" ")})`,
    ]);
  });

  for (const step of WORKSPACE_CHECKS) {
    test(`${file} detects omitted or conditional ${step.id}`, async () => {
      const plan = await checkPlan([]);
      const omitted = claims.filter((item) => !item.includes(commandFor(step)));
      const conditional = claims.map((item) =>
        item.includes(commandFor(step))
          ? `${item} Only for affected projects.`
          : item
      );
      for (const changed of [omitted, conditional]) {
        expect(guidanceProblems(file, changed, plan)).toEqual([
          `${file}: expected unconditional step: ${step.id} (${step.command.join(" ")})`,
        ]);
      }
    });

    test(`${file} detects missing or replaced ${step.id} in the plan alone`, async () => {
      const plan = await checkPlan([]);
      const command =
        step === FORMAT_CHECK_STEP
          ? ["bun", "run", "format"]
          : ["bun", "run", "nx", "affected", "-t", "lint"];
      for (const replacement of [[], [{ ...step, command }]]) {
        const changed = plan.map((phase) => ({
          ...phase,
          steps: phase.steps.flatMap((actual) =>
            actual.id === step.id ? replacement : [actual]
          ),
        }));
        expect(guidanceProblems(file, claims, changed)).toEqual([
          `${file}: check plan missing or changed ${step.id}`,
        ]);
      }
      expect(guidanceProblems(file, claims, plan)).toEqual([]);
    });
  }

  test(`${file} requires the format:check command and literal read-only term`, async () => {
    const plan = await checkPlan([]);
    const format = commandFor(FORMAT_CHECK_STEP);
    const writer = workspaceClaims(section.replace(format, "`bun run format`"));
    expect(guidanceProblems(file, writer, plan)).toEqual([
      `${file}: expected unconditional step: ${FORMAT_CHECK_STEP.id} (${FORMAT_CHECK_STEP.command.join(" ")})`,
    ]);

    const withDescription = (description: string) =>
      claims.map((item) =>
        item.includes(format) ? `${format} — ${description}` : item
      );
    for (const description of [
      "apply Oxfmt fixes to files without writing backups",
      "rewrites unformatted files in place",
      "read only",
      "without rewriting",
    ]) {
      expect(
        guidanceProblems(file, withDescription(description), plan)
      ).toEqual([`${file}: ${FORMAT_CHECK_STEP.id} item must say "read-only"`]);
    }
    const valid = withDescription(
      "run Oxfmt in read-only mode; it never writes files in place"
    );
    expect(guidanceProblems(file, valid, plan)).toEqual([]);
  });
}

const SQLITE_ROW = /^\| \[typescript-kernel-sqlite\].+$/mu;
const RUST_ROW = /^\| \[rust-kernel\].+$/mu;
const POSTGRES_ROW = /^\| \[typescript-kernel-postgres\].+$/mu;
const SUPPORT_TABLE = /^\| Implementation .+(?:\n\|.+)+/mu;

test("both compatibility freshness targets hash the README", () => {
  const project: { targets: Record<string, { inputs: string[] }> } = JSON.parse(
    readFileSync(
      new URL("../../reports/compatibility/project.json", import.meta.url),
      "utf8"
    )
  );
  for (const target of ["check", "codegen"]) {
    expect(project.targets[target]?.inputs).toContain(
      "{workspaceRoot}/README.md"
    );
  }
});

test("Bun assigns distinct heading anchors across markup and punctuation", () => {
  const anchors: (string | undefined)[] = [];
  markdown.render(
    "### Kernel <em>support</em>\n\n### Kernel support!\n\n### Kernel support",
    {
      heading: (_, { id }) => {
        anchors.push(id);
        return null;
      },
    },
    { headings: { ids: true } }
  );
  expect(anchors).toEqual([
    "kernel-support",
    "kernel-support-1",
    "kernel-support-2",
  ]);
});

describe("README kernel support", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const cli = "tools/scripts/compatibility-report.ts";
  const matrixPath = "reports/compatibility/compatibility-matrix.json";
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const table = readme.match(SUPPORT_TABLE)?.[0];
  const postgresRow = readme.match(POSTGRES_ROW)?.[0];
  if (!(table && postgresRow)) {
    throw new Error("missing README support table or PostgreSQL row");
  }
  const rustAdapter = "rust/kernel-conformance-adapter/adapter.json";
  const discovery = readFileSync(
    path.join(root, CERTIFICATION_MANIFEST_PATH),
    "utf8"
  );
  const matrix = readFileSync(path.join(root, matrixPath), "utf8");
  const profile = "kernel.process-crash";
  const withoutClaimTable = table.replace(SQLITE_ROW, (line) =>
    line.replace(`, \`${profile}\``, "")
  );
  const withoutClaim = readme.replace(table, withoutClaimTable);
  let directory: string;
  const at = (file: string) => path.join(directory, file);
  let reducedMatrix: string;
  let reducedDiscovery: string;

  beforeAll(async () => {
    const cache = path.join(root, ".cache");
    await mkdir(cache, { recursive: true });
    directory = await mkdtemp(path.join(cache, "kernel-support-"));
    execFileSync("git", ["init", "--quiet"], { cwd: directory });
    const fleet: CertificationManifest = JSON.parse(discovery);
    for (const file of [
      cli,
      "tools/scripts/lib",
      "tools/conformance",
      "tools/schemas",
      "spec",
      "reports/compatibility",
      ...fleet.inventory.map((entry) => entry.adapter),
    ]) {
      await cp(path.join(root, file), at(file), { recursive: true });
    }

    const certified = fleet.certified.filter(
      (entry) =>
        !(
          entry.project === "kernel-typescript-sqlite-certification" &&
          entry.profile === profile
        )
    );
    expect(certified.length).toBe(fleet.certified.length - 1);
    reducedDiscovery = JSON.stringify({ ...fleet, certified });
    await writeFile(at(CERTIFICATION_MANIFEST_PATH), reducedDiscovery);
    const copy: CompatibilityMatrix = JSON.parse(matrix);
    copy.certificates = copy.certificates.filter(
      (row) =>
        !(
          row.implementationId === "typescript-kernel-sqlite" &&
          row.profile === profile
        )
    );
    expect(
      copy.certificates.some(
        (row) =>
          row.implementationId === "typescript-kernel-postgres" &&
          row.profile === profile
      )
    ).toBe(true);
    expect(withoutClaim).not.toBe(readme);

    // Discovery is itself a verifier-authority input for every remaining certificate.
    const provenance: typeof import("../conformance/certification/provenance.js") =
      await import(at("tools/conformance/certification/provenance.ts"));
    for (const entry of fleet.inventory) {
      const adapter = await readAdapterManifest(at(entry.adapter));
      const rows = copy.certificates.filter(
        (row) => row.implementationId === adapter.implementationId
      );
      if (rows.length > 0) {
        const { verifierAuthority } =
          await provenance.computeSourceVerifierDigests(
            adapter.authorityPackets
          );
        for (const row of rows) {
          row.digests.verifierAuthority = verifierAuthority;
        }
      }
    }
    reducedMatrix = JSON.stringify(copy);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const check = async (
    summary: string,
    inventory = discovery,
    ledger = matrix
  ) => {
    await writeFile(at(CERTIFICATION_MANIFEST_PATH), inventory);
    await writeFile(at(matrixPath), ledger);
    await writeFile(at("README.md"), summary);
    return await runCommand(["bun", cli, "--check"], {
      cwd: directory,
      captureOutput: true,
    });
  };

  const overstated = table.replace(RUST_ROW, (line) =>
    line.replace("None", "`kernel.memory`")
  );
  const begin = "<!-- BEGIN generated kernel support -->";
  const end = "<!-- END generated kernel support -->";
  const beforeFirstTurn = (addition: string) =>
    readme.replace("## First Turn", `${addition}\n\n## First Turn`);
  const spaced = overstated.replace("Raw result", "Raw  result");
  const html = markdown.html(overstated);
  for (const [name, changed] of [
    [
      "a README-only certificate overstatement",
      readme.replace(table, overstated),
    ],
    [
      "a duplicate support section before First Turn",
      beforeFirstTurn(`### Kernel support\n\n${overstated}`),
    ],
    [
      "a second unmarked table after the real one",
      `${readme}\n${overstated}\n`,
    ],
    [
      "an earlier punctuated heading taking the support anchor",
      beforeFirstTurn("### Kernel support!"),
    ],
    [
      "an earlier HTML-emphasized heading taking the support anchor",
      beforeFirstTurn("### Kernel <em>support</em>"),
    ],
    ["a second marked block", `${readme}\n${begin}\n\n${table}\n\n${end}\n`],
    [
      "an end marker moved before the Rust row",
      readme.replace(end, "").replace(RUST_ROW, `${end}\n\n$&`),
    ],
    [
      "a support table hidden in a code block",
      readme
        .replace("### Kernel support", "### Kernel support\n\n~~~markdown")
        .replace("## Guides", "~~~\n\n## Guides"),
    ],
    [
      "misdirected navigation",
      readme.replace("(#kernel-support)", "(#guides)"),
    ],
    [
      "an altered adapter link",
      readme.replace(rustAdapter, "rust/conformance-adapter/adapter.json"),
    ],
    [
      "an undiscovered implementation",
      readme.replace(
        table,
        `${table}\n| other | canonical | 1 passed | None |`
      ),
    ],
  ] as const) {
    test(`${name} fails freshness`, async () => {
      expect(changed).not.toBe(readme);
      const result = await check(changed);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("README.md kernel support is stale");
      expect(result.stderr).toContain(table);
      expect(result.stderr).not.toContain("## The certification model");
    });
  }

  for (const [name, addition, profileId] of [
    [
      "an HTML-emphasized heading with a false table",
      `### Kernel <em>support</em>\n\n${spaced}`,
      "kernel.memory",
    ],
    [
      "a false table with extra header whitespace",
      `### Results by port\n\n${spaced}`,
      "kernel.memory",
    ],
    ["a raw HTML table", html, "kernel.memory"],
    [
      "a raw HTML table in a disclosure",
      `<details>\n${html}</details>`,
      "kernel.memory",
    ],
    [
      "a code span",
      "`kernel.backend-spi.reclamation`",
      "kernel.backend-spi.reclamation",
    ],
    ["a fenced code block", "~~~\nkernel.memory\n~~~", "kernel.memory"],
    [
      "a profile from discovery alone",
      "tuvren.providers.provider-api",
      "tuvren.providers.provider-api",
    ],
  ] as const) {
    test(`${name} outside the generated block fails freshness`, async () => {
      const changed = beforeFirstTurn(addition);
      const line = changed
        .slice(0, changed.indexOf(profileId))
        .split("\n").length;
      const result = await check(changed);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`line ${line}: ${profileId}`);
      expect(result.stderr).toContain(
        "profile certificates are listed only in the generated Kernel support table"
      );
    });
  }

  test("a false sentence beside the table fails freshness", async () => {
    const changed = readme.replace(end, `${end}\n\nRust holds kernel.memory.`);
    const result = await check(changed);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("kernel.memory");
    expect(result.stderr).toContain(
      "profile certificates are listed only in the generated Kernel support table"
    );
  });

  test("an unrelated earlier heading does not capture the support anchor", async () => {
    const result = await check(beforeFirstTurn("### Results by port"));
    expect(result.code, result.stderr).toBe(0);
  });

  test("explanatory prose can change without refreshing the table", async () => {
    const changed = readme.replace(
      "### Kernel support",
      "The inventory includes uncertified implementations.\n\n### Kernel support\n\nThe counts below come from the matrix."
    );
    expect(changed).not.toBe(readme);
    const result = await check(changed);
    expect(result.code, result.stderr).toBe(0);
  });

  test("Rust cannot borrow PostgreSQL's identity, results and certificates", async () => {
    const original = await readFile(at(rustAdapter), "utf8");
    const adapter: { implementationId: string } = JSON.parse(original);
    adapter.implementationId = "typescript-kernel-postgres";
    const changed = readme.replace(
      RUST_ROW,
      postgresRow.replace(
        "typescript/kernel/conformance-adapter/adapter-postgres.json",
        rustAdapter
      )
    );
    try {
      await writeFile(at(rustAdapter), JSON.stringify(adapter));
      const result = await check(changed);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("kernel-rust-certification");
      expect(result.stderr).toContain("rust-kernel");
      expect(result.stderr).toContain("typescript-kernel-postgres");
    } finally {
      await writeFile(at(rustAdapter), original);
    }
  });

  test("PostgreSQL's certificate cannot preserve a withheld SQLite claim", async () => {
    const result = await check(readme, reducedDiscovery, reducedMatrix);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("README.md kernel support is stale");
    expect(result.stderr).toContain(withoutClaimTable);
  });

  test("withholding only SQLite process-crash leaves the raw lane and other claims unchanged", async () => {
    const result = await check(withoutClaim, reducedDiscovery, reducedMatrix);
    expect(result.code, result.stderr).toBe(0);
    expect(await readFile(at("README.md"), "utf8")).toBe(withoutClaim);
  });

  test("borrowing the PostgreSQL certificate cannot restore SQLite process-crash", async () => {
    const copy: CompatibilityMatrix = JSON.parse(matrix);
    const certificates = copy.certificates.filter(
      (row) => row.profile === profile
    );
    const sqlite = certificates.find(
      (row) => row.implementationId === "typescript-kernel-sqlite"
    );
    const postgres = certificates.find(
      (row) => row.implementationId === "typescript-kernel-postgres"
    );
    if (!(sqlite && postgres)) {
      throw new Error(
        `expected SQLite and PostgreSQL certificates for ${profile}`
      );
    }
    sqlite.digests = postgres.digests;
    const result = await check(readme, discovery, JSON.stringify(copy));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(
      `stale certificate digest adapterManifest for ${sqlite.implementationId} ${profile}`
    );
  });

  test("restoring matching discovery and evidence restores the claim", async () => {
    const result = await check(readme);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("compatibility evidence check passed");
  });
});
