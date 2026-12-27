import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { isNode, isScalar, parseDocument, visit } from "yaml";
import type { Document, Scalar } from "yaml";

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
  "nix-community/cache-nix-action": "106bba72ed8e29c8357661199511ef07790175e9",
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

test("CI retains both required checks, full semantic history and separate caches", () => {
  const ci = definition(CI);
  expect(field(ci, "jobs.verify.name")).toBe(
    "verify (primary semantic gate — bun run verify)"
  );
  expect(field(ci, "jobs.bazel.name")).toBe(
    "bazel (standing hermetic gate — rust/kernel build+test, TS shim build only)"
  );
  expect(field(ci, "jobs.verify.steps.0.with.fetch-depth")).toBe(0);
  expect(field(ci, "jobs.verify.steps.2.with.key")).toBe(
    `bun-\${{ runner.os }}-\${{ hashFiles('bun.lock') }}`
  );
  expect(field(ci, "jobs.verify.steps.3.with.key")).toBe(
    `cargo-\${{ runner.os }}-\${{ hashFiles('Cargo.lock', 'rust-toolchain.toml') }}`
  );
  expect(field(definition(SETUP), "runs.steps.1.with.primary-key")).toBe(
    `nix-\${{ runner.os }}-\${{ hashFiles('devenv.lock', 'devenv.nix', 'devenv.yaml', '.github/actions/setup-toolchain/action.yml') }}`
  );
});

test("release shares the composite's pinned devenv install and version check", () => {
  const bootstrap = field(definition(SETUP), "runs.steps.2.run");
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
