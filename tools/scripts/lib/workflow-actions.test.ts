import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isNode, isScalar, parseDocument, visit } from "yaml";
import type { Document, Scalar } from "yaml";

import { createCiPhases } from "../verify-ci.js";
import { createVerificationPhases } from "../verify.js";
import type { VerificationStep } from "../verify.js";
import { changesetWorkflowCommands } from "./changeset-workflow.js";
import { CI_GROUPS } from "./ci-groups.js";
import { reviewedActions } from "./reviewed-actions.js";

const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/release.yml";
const SETUP = ".github/actions/setup-toolchain/action.yml";
const FULL_SHA = /^[a-f0-9]{40}$/u;
const UNREVIEWED_COMMITS = {
  "actions/cache": "2c8a9bd7457de244a408f35966fab2fb45fda9c8",
  "actions/checkout": "9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0",
  "actions/upload-artifact": "043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
  "DeterminateSystems/nix-installer-action":
    "c8249a3f7a40404c74628cf4686960563414c544",
};

interface ReviewedPin {
  readonly sha: string;
  readonly source: keyof typeof UNREVIEWED_COMMITS;
  readonly tag: string;
}

type Uses = Readonly<Record<string, ReviewedPin | `./${string}`>>;

const definition = (file: string): Document => {
  const doc = parseDocument(
    readFileSync(path.resolve(import.meta.dirname, "../../..", file), "utf-8")
  );
  if (doc.errors.length > 0) {
    throw new AggregateError(doc.errors, `Invalid YAML in ${file}`);
  }
  return doc;
};

const checkUses = (file: string, doc: Document, uses: Uses): void => {
  const reviewed = new Set<Scalar>();
  for (const [step, action] of Object.entries(uses)) {
    const location = `${file}: ${step}.uses`;
    const node = doc.getIn([...step.split("."), "uses"], true);
    const expected =
      typeof action === "string" ? action : `${action.source}@${action.sha}`;
    if (!isScalar(node) || node.value !== expected) {
      throw new Error(
        `${location}: expected ${expected}, found ${String(node)}`
      );
    }
    if (
      typeof action !== "string" &&
      (!FULL_SHA.test(action.sha) || node.comment?.trim() !== action.tag)
    ) {
      throw new Error(`${location}: expected full commit with # ${action.tag}`);
    }
    reviewed.add(node);
  }
  visit(doc, {
    Alias() {
      throw new Error(`${file}: aliases can hide additional action uses`);
    },
    Pair(_key, { key, value }) {
      if (
        String(key).toLowerCase() === "uses" &&
        !(isScalar(value) && reviewed.has(value))
      ) {
        throw new Error(`${file}: unreviewed uses: ${String(value)}`);
      }
    },
  });
};

for (const [file, uses] of Object.entries<Uses>(reviewedActions)) {
  test(`${file}: every action use matches its reviewed location and revision`, () => {
    expect(() => {
      checkUses(file, definition(file), uses);
    }).not.toThrow();
  });

  for (const [step, action] of Object.entries(uses)) {
    if (typeof action === "string") {
      continue;
    }
    test(`${file}: rejects an unreviewed commit at ${step}.uses`, () => {
      const doc = definition(file);
      const replacement = `${action.source}@${UNREVIEWED_COMMITS[action.source]}`;
      doc.setIn([...step.split("."), "uses"], replacement);
      expect(() => {
        checkUses(file, doc, uses);
      }).toThrow(
        `${file}: ${step}.uses: expected ${action.source}@${action.sha}, found ${replacement}`
      );
    });
  }
}

test("a pin without its release comment fails review", () => {
  const doc = definition(RELEASE);
  const checkout = doc.getIn(["jobs", "publish", "steps", 0, "uses"], true);
  if (!isScalar(checkout)) {
    throw new Error("Missing release checkout");
  }
  checkout.comment = null;
  expect(() => {
    checkUses(RELEASE, doc, reviewedActions[RELEASE]);
  }).toThrow(
    `${RELEASE}: jobs.publish.steps.0.uses: expected full commit with #`
  );
});

test("an added reusable workflow cannot bypass step review", () => {
  const doc = definition(CI);
  doc.setIn(["jobs", "extra", "uses"], "org/repo/.github/workflows/job.yml@v1");
  expect(() => {
    checkUses(CI, doc, reviewedActions[CI]);
  }).toThrow(`${CI}: unreviewed uses: org/repo/.github/workflows/job.yml@v1`);
});

const field = (doc: Document, location: string): unknown => {
  const node = doc.getIn(location.split("."), true);
  return isNode(node) ? node.toJS(doc) : undefined;
};

test("CI retains both check names, full semantic history and separate caches", () => {
  const ci = definition(CI);
  expect(field(ci, "jobs.verify.name")).toBe(
    "verify (primary semantic gate — bun run verify)"
  );
  expect(field(ci, "jobs.bazel.name")).toBe(
    "bazel (standing hermetic gate — rust/kernel build+test, TS shim build only)"
  );
  expect(field(ci, "jobs.checks.steps.0.with.fetch-depth")).toBe(0);
  expect(field(ci, "jobs.checks.steps.2.with.key")).toBe(
    `bun-\${{ runner.os }}-\${{ hashFiles('bun.lock') }}`
  );
  expect(field(ci, "jobs.checks.steps.3.with.key")).toBe(
    `cargo-\${{ runner.os }}-\${{ hashFiles('Cargo.lock', 'rust-toolchain.toml') }}`
  );
  expect(field(ci, "jobs.checks.steps.2.with.path")).toBe(
    "~/.bun/install/cache"
  );
  expect(field(ci, "jobs.checks.steps.3.with.path")).toBe(
    "~/.cargo/registry\n~/.cargo/git\ntarget\n"
  );
});

const expression = (name: string) => `\${{ ${name} }}`;

test("CI rejects missing, duplicate, unknown or filtered verification groups", () => {
  const ci = definition(CI);
  const matrix = ["jobs", "checks", "strategy", "matrix"];
  const group = field(ci, "jobs.checks.strategy.matrix.group");
  expect(group).toEqual(CI_GROUPS);
  for (const replacement of [
    ...CI_GROUPS.map((id) => ({
      group: CI_GROUPS.filter((item) => item !== id),
    })),
    { group: [...CI_GROUPS, "tools"] },
    { group: [...CI_GROUPS, "unknown"] },
    { group, include: [{ group: "tools" }] },
    { group, exclude: [{ group: "tools" }] },
  ]) {
    ci.setIn(matrix, replacement);
    expect(() => changesetWorkflowCommands(ci.toString())).toThrow(
      "verification matrix"
    );
  }
});

test("the Cargo cache follows the setup action's Rust selection", () => {
  const ci = definition(CI);
  const setup = definition(SETUP);
  expect(field(ci, "jobs.checks.steps.1.id")).toBe("toolchain");
  expect(field(ci, "jobs.checks.steps.3.if")).toBe(
    "steps.toolchain.outputs.rust == 'true'"
  );
  expect(field(setup, "outputs.rust.value")).toBe(
    expression("steps.languages.outputs.rust")
  );
  expect(field(setup, "runs.steps.2.id")).toBe("languages");
  const script = field(setup, "runs.steps.2.run");
  if (typeof script !== "string") {
    throw new TypeError("Missing toolchain selection script");
  }
  for (const [group, rust] of [
    ["tools", false],
    ["harness", true],
    ["", true],
  ] as const) {
    const cwd = mkdtempSync(path.join(tmpdir(), "ci-toolchain-"));
    try {
      const output = path.join(cwd, "output");
      execFileSync("bash", ["-eo", "pipefail", "-c", script], {
        cwd,
        env: { ...process.env, VERIFY_GROUP: group, GITHUB_OUTPUT: output },
      });
      expect(readFileSync(output, "utf-8")).toBe(`rust=${rust}\n`);
      const config = path.join(cwd, "devenv.local.nix");
      if (group === "") {
        expect(existsSync(config)).toBe(false);
      } else {
        expect(
          readFileSync(config, "utf-8").includes(
            "languages.rust.enable = lib.mkForce false;"
          )
        ).toBe(!rust);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test("the verify aggregate fails unless every CI group succeeds", () => {
  const ci = definition(CI);
  expect(field(ci, "jobs.verify.needs")).toBe("checks");
  expect(field(ci, "jobs.verify.if")).toBe("always()");
  expect(field(ci, "jobs.verify.steps.0.env.RESULT")).toBe(
    expression("needs.checks.result")
  );
  expect(field(ci, "jobs.verify.steps.0.run")).toBe('test "$RESULT" = success');
  expect(field(ci, "jobs.checks.env.VERIFY_GROUP")).toBe(
    expression("matrix.group")
  );
  expect(field(ci, "jobs.checks.steps.7.if")).toBeUndefined();
  expect(field(ci, "jobs.checks.steps.7.run")).toContain("bun run services:up");
  expect(field(ci, "jobs.checks.steps.8.run")).toContain(
    'bun tools/scripts/verify-ci.ts "$VERIFY_GROUP"'
  );
  expect(field(ci, "jobs.checks.steps.9.with.name")).toBe(
    `verification-logs-${expression("matrix.group")}`
  );
});

const work = (steps: readonly VerificationStep[]) =>
  steps.flatMap(({ command }) =>
    command[0] === "bun" && command[1] === "test"
      ? command.slice(2)
      : [JSON.stringify(command)]
  );

test("CI covers the release plan and runs the durable contract once per storage model", () => {
  const expected = work(
    createVerificationPhases().flatMap(({ steps }) => steps)
  );
  const jobs = CI_GROUPS.map((group) =>
    createCiPhases(group).flatMap(({ steps }) => steps)
  );
  const actual = work(jobs.flat());
  const conformance = ["bun", "tools/scripts/conformance.ts"];
  const partitionCommands = jobs
    .flat()
    .map(({ command }) => command)
    .filter((command) => command.includes("--ci-partition"));
  expect(
    partitionCommands.map((command) => command.join(" ")).toSorted()
  ).toEqual(
    [
      "durable-local",
      "durable-shared",
      "durable-targets",
      "memory",
      "memory-targets",
    ].map((name) => [...conformance, "--ci-partition", name].join(" "))
  );
  for (const item of expected) {
    if (item === JSON.stringify(conformance)) {
      continue;
    }
    expect(actual, item).toContain(item);
  }
  const tests = (items: string[]) =>
    items.filter((item) => item.endsWith(".test.ts")).toSorted();
  const durableSuite =
    "tools/conformance/certification/durable-bundle-contract.test.ts";
  expect(tests(actual)).toEqual(tests([...expected, durableSuite]));
  for (const job of jobs) {
    expect(job[0]?.id).toBe("kernel interop generated prerequisite");
    expect(job.length).toBeGreaterThan(1);
  }
});

test("the storage inventory runs alone and each certificate uses a local control run", () => {
  const quality = createCiPhases("quality").flatMap(({ steps }) => steps);
  expect(
    quality.some(({ command }) =>
      command.includes("tools/scripts/generated-prerequisites.test.ts")
    )
  ).toBe(true);
  const adapterPhase = createCiPhases("adapters").at(-1);
  expect(adapterPhase?.concurrency).toBe(1);
  const storage = "tools/conformance/harness/test/durable-instance.test.ts";
  expect(adapterPhase?.steps.at(-2)?.command).toEqual(["bun", "test", storage]);
  expect(adapterPhase?.steps.at(-1)?.command).not.toContain(storage);
  for (const [group, file] of [
    ["memory-certificates", "bundle-contract.test.ts"],
    ["durable-local-certificates", "durable-bundle-contract.test.ts"],
    ["durable-shared-certificates", "durable-bundle-contract.test.ts"],
  ] as const) {
    const step = createCiPhases(group).at(-1)?.steps.at(-1);
    expect(step?.shareControlReports).toBeUndefined();
    expect(step?.command).toEqual([
      "bun",
      "test",
      `tools/conformance/certification/${file}`,
    ]);
  }
});

test("release shares the composite's pinned devenv install and version check", () => {
  const bootstrap = field(definition(SETUP), "runs.steps.1.run");
  expect(bootstrap).toBe(
    'nix profile install github:NixOS/nixpkgs/478c8314389ef60a6286b825d8ab363ab62f73bd#devenv\ndevenv version | grep -F "devenv 2.4.0"\n'
  );
  expect(field(definition(RELEASE), "jobs.publish.steps.2.run")).toBe(
    bootstrap
  );
});

test("release is a serialized manual rehearsal by default with trusted publishing permissions", () => {
  const release = definition(RELEASE);
  expect(field(release, "name")).toBe("release");
  expect(field(release, "on")).toEqual({
    workflow_dispatch: {
      inputs: {
        dry_run: {
          default: true,
          description:
            "Rehearse only (npm publish --dry-run); no registry mutation",
          type: "boolean",
        },
      },
    },
  });
  expect(field(release, "permissions")).toEqual({
    contents: "read",
    "id-token": "write",
  });
  expect(release.hasIn(["jobs", "publish", "permissions"])).toBe(false);
  expect(field(release, "concurrency")).toEqual({
    "cancel-in-progress": false,
    group: "registry-publish",
  });
  expect(field(release, "jobs.publish.steps.3.run")).toContain(
    `if [ "\${{ inputs.dry_run }}" = "true" ]; then
    bun tools/scripts/publish-registry.ts --dry-run
  else
    bun tools/scripts/publish-registry.ts --publish
  fi`
  );
});
