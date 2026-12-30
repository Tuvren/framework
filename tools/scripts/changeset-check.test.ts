import { afterEach, describe, expect, test } from "bun:test";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { spawn } from "bun";

import { checkChangesetCoverage } from "./changeset-check.js";
import { exercisePullRequest } from "./lib/changeset-workflow-fixture.js";

interface CommandResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

interface Fixture {
  commit: (message: string) => Promise<void>;
  movePublicSource: (destination: string) => Promise<void>;
  privateChange: (content: string) => Promise<void>;
  publicChange: (content: string) => Promise<void>;
  publicSourceTypeChange: () => Promise<void>;
  readonly root: string;
  writeChangeset: (filename: string, frontmatter: string) => Promise<void>;
  writeChangesetContents: (filename: string, contents: string) => Promise<void>;
  writePublicManifest: (
    description: string,
    isPrivate?: boolean
  ) => Promise<void>;
}

interface FixtureOptions {
  readonly dependencyReplay?: boolean;
  readonly includeSecondPublicPackage?: boolean;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../../");
const CHANGESET_CLI = path.join(
  REPO_ROOT,
  "node_modules/@changesets/cli/bin.js"
);
const fixtureRoots: string[] = [];

const publicManifest = (
  description: string,
  isPrivate = false
): Record<string, unknown> => ({
  description,
  name: "@tuvren/public-a",
  ...(isPrivate ? { private: true } : {}),
  version: "1.0.0",
});

const writeFixtureFile = async (
  root: string,
  relativePath: string,
  content: string
): Promise<void> => {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
};

const check = async (fixture: Fixture): Promise<void> => {
  await checkChangesetCoverage({
    base: "master",
    rootDirectory: fixture.root,
  });
};

const expectCheckToRejectWith = async (
  fixture: Fixture,
  expectedMessage: string
): Promise<void> => {
  try {
    await check(fixture);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : error).toContain(
      expectedMessage
    );
    return;
  }

  throw new Error(`Expected check to reject with: ${expectedMessage}`);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasChangesetReader = (
  value: unknown
): value is { readChangesets: (rootDirectory: string) => Promise<unknown> } =>
  isObject(value) && typeof value.readChangesets === "function";

const run = async (
  executable: string,
  args: readonly string[],
  cwd: string,
  env: typeof process.env = process.env
): Promise<CommandResult> => {
  const subprocess = spawn([executable, ...args], {
    cwd,
    env,
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });
  const [exitCode, stderr, stdout] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stderr).text(),
    new Response(subprocess.stdout).text(),
  ]);

  return { exitCode, stderr, stdout };
};

const generateRelease = async (fixture: Fixture): Promise<void> => {
  const version = await run(
    process.execPath,
    [CHANGESET_CLI, "version"],
    fixture.root
  );
  expect(version.exitCode).toBe(0);
  await fixture.commit("generate release");
};

const createFixture = async (
  options: FixtureOptions = {}
): Promise<Fixture> => {
  const root = await mkdtemp(path.join(tmpdir(), "tuvren-changeset-check-"));
  const commitEnv = options.dependencyReplay
    ? {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      }
    : process.env;
  fixtureRoots.push(root);
  await writeFixtureFile(
    root,
    "package.json",
    JSON.stringify(
      { name: "fixture", private: true, workspaces: ["packages/*"] },
      null,
      2
    )
  );
  // @manypkg/tools detects Bun workspaces from the repository's lockfile.
  await writeFixtureFile(root, "bun.lock", "");
  await writeFixtureFile(
    root,
    ".changeset/config.json",
    JSON.stringify(
      {
        access: "public",
        baseBranch: "master",
        changelog: "@changesets/cli/changelog",
        commit: false,
        fixed: options.dependencyReplay ? [] : [["@tuvren/*"]],
        format: false,
        ignore: [],
        linked: [],
        privatePackages: { tag: false, version: true },
        updateInternalDependencies: "patch",
      },
      null,
      2
    )
  );
  await writeFixtureFile(
    root,
    "oxfmt.config.ts",
    'import { defineConfig } from "oxfmt";\n\nexport default defineConfig({});\n'
  );
  await writeFixtureFile(root, ".changeset/README.md", "fixture metadata\n");
  await writeFixtureFile(
    root,
    "packages/public-a/package.json",
    JSON.stringify(publicManifest("initial"), null, 2)
  );
  await writeFixtureFile(
    root,
    "packages/public-a/src.ts",
    "export const initial = true;\n"
  );
  await writeFixtureFile(
    root,
    "packages/private-a/package.json",
    JSON.stringify(
      { name: "@tuvren/private-a", private: true, version: "1.0.0" },
      null,
      2
    )
  );
  await writeFixtureFile(
    root,
    "packages/private-a/src.ts",
    "export const initial = true;\n"
  );
  if (options.includeSecondPublicPackage) {
    await writeFixtureFile(
      root,
      "packages/public-b/package.json",
      JSON.stringify(
        {
          name: "@tuvren/public-b",
          ...(options.dependencyReplay
            ? { dependencies: { "@tuvren/public-a": "^1.0.0" } }
            : {}),
          version: "1.0.0",
        },
        null,
        2
      )
    );
    await writeFixtureFile(
      root,
      "packages/public-b/src.ts",
      "export const initial = true;\n"
    );
  }
  await run("git", ["init", "--initial-branch=master"], root);
  await run("git", ["config", "user.email", "fixture@example.test"], root);
  await run("git", ["config", "user.name", "Fixture"], root);
  await run("git", ["add", "."], root);
  await run("git", ["commit", "-m", "initial"], root, commitEnv);
  await run("git", ["checkout", "-b", "feature"], root);

  return {
    commit: async (message: string): Promise<void> => {
      const add = await run("git", ["add", "."], root);
      expect(add.exitCode).toBe(0);
      const commit = await run(
        "git",
        ["commit", "-m", message],
        root,
        commitEnv
      );
      expect(commit.exitCode).toBe(0);
    },
    movePublicSource: async (destination: string): Promise<void> => {
      const moved = await run(
        "git",
        ["mv", "packages/public-a/src.ts", destination],
        root
      );
      expect(moved.exitCode).toBe(0);
    },
    privateChange: async (content: string): Promise<void> => {
      await writeFixtureFile(root, "packages/private-a/src.ts", content);
    },
    publicChange: async (content: string): Promise<void> => {
      await writeFixtureFile(root, "packages/public-a/src.ts", content);
    },
    publicSourceTypeChange: async (): Promise<void> => {
      await rm(path.join(root, "packages/public-a/src.ts"));
      await symlink(
        "../private-a/src.ts",
        path.join(root, "packages/public-a/src.ts")
      );
    },
    root,
    writeChangeset: async (
      filename: string,
      frontmatter: string
    ): Promise<void> => {
      await writeFixtureFile(
        root,
        `.changeset/${filename}`,
        `---\n${frontmatter}\n---\n\nFixture release note.\n`
      );
    },
    writeChangesetContents: async (
      filename: string,
      contents: string
    ): Promise<void> => {
      await writeFixtureFile(root, `.changeset/${filename}`, contents);
    },
    writePublicManifest: async (
      description: string,
      isPrivate = false
    ): Promise<void> => {
      await writeFixtureFile(
        root,
        "packages/public-a/package.json",
        JSON.stringify(publicManifest(description, isPrivate), null, 2)
      );
    },
  };
};

const createGeneratedReleaseFixture = async (): Promise<Fixture> => {
  const fixture = await createFixture();
  await run("git", ["checkout", "master"], fixture.root);
  await fixture.writeChangeset("release.md", '"@tuvren/public-a": patch');
  await fixture.commit("record release intent");
  await run("git", ["branch", "-f", "feature", "master"], fixture.root);
  await run("git", ["checkout", "feature"], fixture.root);
  await expect(
    access(path.join(fixture.root, "node_modules"))
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(() =>
    createRequire(path.join(fixture.root, "package.json")).resolve("oxfmt")
  ).toThrow();
  await generateRelease(fixture);
  return fixture;
};

const createOrderedDependencyRelease = async (
  filenames: readonly string[]
): Promise<Fixture> => {
  const fixture = await createFixture({
    dependencyReplay: true,
    includeSecondPublicPackage: true,
  });
  await run("git", ["checkout", "master"], fixture.root);

  for (const filename of filenames) {
    let summary = "Zebra note";
    if (filename === "alpha.md") {
      summary = "Alpha note";
    } else if (filename === "middle.md") {
      summary = "Middle note";
    }
    const packageName = filename === "middle.md" ? "public-b" : "public-a";
    await fixture.writeChangesetContents(
      filename,
      `---\n"@tuvren/${packageName}": patch\n---\n\n${summary}\n`
    );
  }

  await fixture.commit("record release notes");
  await run("git", ["branch", "-f", "feature", "master"], fixture.root);
  await run("git", ["checkout", "feature"], fixture.root);
  await generateRelease(fixture);
  return fixture;
};

const readPublicReleaseBytes = async (fixture: Fixture): Promise<string[]> =>
  await Promise.all(
    [
      "packages/public-a/package.json",
      "packages/public-a/CHANGELOG.md",
      "packages/public-b/package.json",
      "packages/public-b/CHANGELOG.md",
    ].map((relativePath) =>
      readFile(path.join(fixture.root, relativePath), "utf-8")
    )
  );

const assertPublicSourceMoveRequiresIntent = async (
  destination: string
): Promise<void> => {
  const fixture = await createFixture();
  await fixture.movePublicSource(destination);

  const staged = await run(
    "git",
    ["diff", "--cached", "--name-status"],
    fixture.root
  );
  expect(staged.exitCode).toBe(0);
  expect(staged.stdout).toContain(
    `R100\tpackages/public-a/src.ts\t${destination}`
  );

  await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  await fixture.commit("move public source");

  const committed = await run(
    "git",
    ["diff", "--name-status", "master...HEAD"],
    fixture.root
  );
  expect(committed.exitCode).toBe(0);
  expect(committed.stdout).toContain(
    `R100\tpackages/public-a/src.ts\t${destination}`
  );
  await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");

  await fixture.writeChangeset("source-move.md", '"@tuvren/public-a": patch');
  await fixture.commit("record source move intent");

  await expect(check(fixture)).resolves.toBeUndefined();
};

const readNativeChangesets = async (rootDirectory: string): Promise<void> => {
  const cliRequire = createRequire(await realpath(CHANGESET_CLI));
  const readerPath = cliRequire.resolve("@changesets/read");
  const reader: unknown = await import(pathToFileURL(readerPath).href);

  if (!hasChangesetReader(reader)) {
    throw new Error("installed Changesets reader has an invalid API");
  }

  await reader.readChangesets(rootDirectory);
};

const releaseNames = (value: unknown): string[] => {
  if (!(isObject(value) && Array.isArray(value.releases))) {
    throw new Error("Changesets status did not produce a releases array");
  }

  const names: string[] = [];

  for (const release of value.releases) {
    if (!isObject(release) || typeof release.name !== "string") {
      throw new Error("Changesets status produced an invalid release entry");
    }

    names.push(release.name);
  }

  return names;
};

const releaseVersion = (
  value: unknown,
  packageName: string
): { readonly newVersion: string; readonly oldVersion: string } => {
  if (!(isObject(value) && Array.isArray(value.releases))) {
    throw new Error("Changesets status did not produce a releases array");
  }

  const releases: unknown[] = value.releases;
  const release = releases.find(
    (entry) => isObject(entry) && entry.name === packageName
  );

  if (!(
    isObject(release) &&
    typeof release.oldVersion === "string" &&
    typeof release.newVersion === "string"
  )) {
    throw new Error(
      `Changesets status did not produce versions for ${JSON.stringify(packageName)}`
    );
  }

  return { newVersion: release.newVersion, oldVersion: release.oldVersion };
};

afterEach(async () => {
  await Promise.all(
    fixtureRoots.splice(0).map(async (fixtureRoot) => {
      await rm(fixtureRoot, { force: true, recursive: true });
    })
  );
});

describe("changeset-check", () => {
  test("fails when a changed public package has no changeset", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.commit("change public package");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("passes when a changed public package has a direct changeset", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangeset("public.md", '"@tuvren/public-a": patch');
    await fixture.commit("change public package with intent");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("public command terminates with success and failure statuses", async () => {
    const command = path.join(REPO_ROOT, "tools/scripts/changeset-check.ts");
    const success = await run(
      process.execPath,
      [command, "--base=HEAD"],
      REPO_ROOT
    );

    expect(success).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "changeset-check: OK — no publishable package paths changed\n",
    });

    const failure = await run(
      process.execPath,
      [command, "--base=refs/heads/__changeset_check_missing_base__"],
      REPO_ROOT
    );

    expect(failure.exitCode).toBe(1);
    expect(failure.stdout).toBe("");
    expect(failure.stderr).toContain(
      'changeset-check: FAIL — cannot resolve base revision "refs/heads/__changeset_check_missing_base__"'
    );
  });

  test("reports current changeset errors in filename order", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangesetContents("b.md", "invalid frontmatter\n");
    await fixture.writeChangesetContents("a.md", "invalid frontmatter\n");

    await expectCheckToRejectWith(
      fixture,
      ".changeset/a.md has invalid frontmatter"
    );
  });

  test("does not let unrelated or empty changesets cover a public package", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangeset("unrelated.md", '"@tuvren/private-a": patch');
    await fixture.writeChangeset("empty.md", "{}");
    await fixture.commit("change public package with unrelated intent");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("rejects every changeset package that native status rejects", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangeset(
      "unknown-package.md",
      '"@tuvren/public-a": patch\n"@tuvren/ghost": patch'
    );
    await fixture.commit("add an unknown changeset package");

    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );

    expect(status.exitCode).toBe(1);
    expect(`${status.stdout}${status.stderr}`).toContain(
      "not in the workspace"
    );
    await expect(check(fixture)).rejects.toThrow("@tuvren/ghost");
  });

  test("rejects malformed delimiters that native status rejects", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangesetContents(
      "malformed-delimiter.md",
      '---\n"@tuvren/public-a": patch\n---garbage\n\nFixture release note.\n'
    );
    await fixture.commit("add a malformed changeset delimiter");

    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );

    expect(status.exitCode).toBe(1);
    await expect(check(fixture)).rejects.toThrow("frontmatter");
  });

  test("accepts delimiter formats supported by the installed parser", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangesetContents(
      "native-delimiter.md",
      '---\r\n"@tuvren/public-a": patch\r\n---  \r\n\r\nFixture release note.\r\n'
    );
    await fixture.commit("add a native-compatible changeset delimiter");

    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );

    expect(status.exitCode).toBe(0);
    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("does not let a native-valid none release cover a public package", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangeset("public-none.md", '"@tuvren/public-a": none');
    await fixture.commit("change public package with no release intent");

    const outputPath = path.join(fixture.root, "status.json");
    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master", "--output", outputPath],
      fixture.root
    );
    const report = JSON.parse(await readFile(outputPath, "utf-8")) as unknown;

    expect(status.exitCode).toBe(0);
    expect(releaseVersion(report, "@tuvren/public-a")).toEqual({
      newVersion: "1.0.0",
      oldVersion: "1.0.0",
    });
    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("does not let an old pending changeset cover a new public change", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("old.md", '"@tuvren/public-a": patch');
    await fixture.commit("record existing intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await fixture.commit("change public package after intent");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("accepts a changed nonempty changeset release note as an updated intent", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("old.md", '"@tuvren/public-a": patch');
    await fixture.commit("record existing intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await appendFile(
      path.join(fixture.root, ".changeset/old.md"),
      "Updated release note accompanying the public source change.\n"
    );
    await fixture.commit("change source and changeset prose");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("accepts a changed declaration for the covered public package", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("old.md", '"@tuvren/public-a": patch');
    await fixture.commit("record existing intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await fixture.writeChangeset("old.md", '"@tuvren/public-a": minor');
    await fixture.commit("change source and public declaration");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("does not let an unrelated declaration refresh an unchanged public intent", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("old.md", '"@tuvren/public-a": patch');
    await fixture.commit("record existing intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await fixture.writeChangeset(
      "old.md",
      '"@tuvren/public-a": patch\n"@tuvren/private-a": patch'
    );
    await fixture.commit("change source and add unrelated declaration");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("does not let a renamed unchanged pending intent cover a new public change", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("old.md", '"@tuvren/public-a": patch');
    await fixture.commit("record existing intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await run(
      "git",
      ["mv", ".changeset/old.md", ".changeset/renamed.md"],
      fixture.root
    );
    await fixture.commit("change source and rename unchanged intent");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("matches native Changesets metadata filtering", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const changed = true;\n");
    await fixture.writeChangeset("public.md", '"@tuvren/public-a": patch');

    await Promise.all(
      [".hidden.md", "rEaDmE.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md"].map(
        async (filename) => {
          await fixture.writeChangesetContents(filename, "not a changeset\n");
        }
      )
    );
    await fixture.commit("add changeset metadata files");

    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );

    expect(status.exitCode).toBe(0);
    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("matches native pre-directory errors while allowing an absent pre directory", async () => {
    const absentPre = await createFixture();
    await absentPre.publicChange("export const changed = true;\n");
    await absentPre.writeChangeset("public.md", '"@tuvren/public-a": patch');
    await absentPre.commit("change public package without pre directory");
    const absentStatus = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      absentPre.root
    );

    expect(absentStatus.exitCode).toBe(0);
    await expect(check(absentPre)).resolves.toBeUndefined();

    const preFile = await createFixture();
    await preFile.publicChange("export const changed = true;\n");
    await preFile.writeChangeset("public.md", '"@tuvren/public-a": patch');
    await writeFile(
      path.join(preFile.root, ".changeset/pre"),
      "not a directory\n"
    );
    await preFile.commit("change public package with invalid pre directory");
    const invalidStatus = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      preFile.root
    );

    expect(invalidStatus.exitCode).toBe(1);
    await expect(readNativeChangesets(preFile.root)).rejects.toMatchObject({
      code: "ENOTDIR",
    });
    await expect(check(preFile)).rejects.toThrow(".changeset/pre");
  });

  test("rejects an unchanged intent renamed from a native-valid quoted Unicode name", async () => {
    const fixture = await createFixture();
    const historicalFilename = 'quoted " name\n雪.md';
    await run("git", ["config", "core.quotePath", "true"], fixture.root);
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset(
      historicalFilename,
      '"@tuvren/public-a": patch'
    );
    await fixture.commit("record quoted Unicode intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await run(
      "git",
      ["mv", `.changeset/${historicalFilename}`, ".changeset/normal.md"],
      fixture.root
    );
    await fixture.commit("change source and rename quoted Unicode intent");
    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );

    expect(status.exitCode).toBe(0);
    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
  });

  test("accepts an updated intent renamed from a native-valid quoted Unicode name", async () => {
    const fixture = await createFixture();
    const historicalFilename = 'quoted " name\n雪.md';
    await run("git", ["config", "core.quotePath", "true"], fixture.root);
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset(
      historicalFilename,
      '"@tuvren/public-a": patch'
    );
    await fixture.commit("record quoted Unicode intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await fixture.publicChange("export const later = true;\n");
    await run(
      "git",
      ["mv", `.changeset/${historicalFilename}`, ".changeset/normal.md"],
      fixture.root
    );
    await appendFile(
      path.join(fixture.root, ".changeset/normal.md"),
      "Updated release note accompanying the public source change.\n"
    );
    await fixture.commit("change source and update quoted Unicode intent");
    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );

    expect(status.exitCode).toBe(0);
    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("exempts private-only and root-only changes", async () => {
    const privateFixture = await createFixture();
    await privateFixture.privateChange("export const changed = true;\n");
    await privateFixture.commit("change private package");
    await expect(check(privateFixture)).resolves.toBeUndefined();

    const rootFixture = await createFixture();
    await writeFile(path.join(rootFixture.root, "README.md"), "root only\n");
    await rootFixture.commit("change root file");
    await expect(check(rootFixture)).resolves.toBeUndefined();
  });

  test("exempts a package made private by its current manifest", async () => {
    const fixture = await createFixture();
    await fixture.writePublicManifest("now private", true);
    await fixture.commit("make package private");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("reports historical changeset errors in filename order", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangesetContents("b.md", "invalid frontmatter\n");
    await fixture.writeChangesetContents("a.md", "invalid frontmatter\n");
    await fixture.commit("record malformed historical intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await rm(path.join(fixture.root, ".changeset/a.md"));
    await rm(path.join(fixture.root, ".changeset/b.md"));
    await fixture.publicChange("export const later = true;\n");
    await fixture.writeChangeset("public.md", '"@tuvren/public-a": patch');
    await fixture.commit("remove malformed historical intent");

    await expectCheckToRejectWith(
      fixture,
      ".changeset/a.md has invalid frontmatter"
    );
  });

  test("exempts removal of a historical private-only intent", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("private.md", '"@tuvren/private-a": patch');
    await fixture.commit("record private-only intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await rm(path.join(fixture.root, "packages/private-a"), {
      force: true,
      recursive: true,
    });
    await rm(path.join(fixture.root, ".changeset/private.md"));
    await fixture.commit("remove private package and its intent");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("accepts fresh public intent after removal of a historical private-only intent", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("private.md", '"@tuvren/private-a": patch');
    await fixture.commit("record private-only intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await rm(path.join(fixture.root, "packages/private-a"), {
      force: true,
      recursive: true,
    });
    await rm(path.join(fixture.root, ".changeset/private.md"));
    await fixture.publicChange("export const later = true;\n");
    await fixture.writeChangeset("public.md", '"@tuvren/public-a": patch');
    await fixture.commit("remove private package and change public package");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("measures Changesets status private/fixed behavior without using it as coverage", async () => {
    const fixture = await createFixture();
    await fixture.privateChange("export const changed = true;\n");
    const missingStatus = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master"],
      fixture.root
    );
    expect(missingStatus.exitCode).toBe(1);
    await fixture.writeChangeset("private.md", '"@tuvren/private-a": patch');
    await fixture.commit("private changeset");

    const outputPath = path.join(fixture.root, "status.json");
    const status = await run(
      process.execPath,
      [CHANGESET_CLI, "status", "--since", "master", "--output", outputPath],
      fixture.root
    );
    const report = JSON.parse(await readFile(outputPath, "utf-8")) as unknown;

    expect(status.exitCode).toBe(0);
    expect(releaseNames(report)).toContain("@tuvren/private-a");
    expect(releaseNames(report)).toContain("@tuvren/public-a");
    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("fails clearly when the requested base cannot resolve", async () => {
    const fixture = await createFixture();

    await expect(
      checkChangesetCoverage({
        base: "missing-base",
        rootDirectory: fixture.root,
      })
    ).rejects.toThrow("cannot resolve base revision");
  });

  test("covers staged, unstaged, and untracked working-tree changes", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const staged = true;\n");
    const stage = await run(
      "git",
      ["add", "packages/public-a/src.ts"],
      fixture.root
    );
    expect(stage.exitCode).toBe(0);
    await fixture.publicChange(
      "export const staged = true;\nexport const unstaged = true;\n"
    );
    await fixture.writeChangeset(
      "working-tree.md",
      '"@tuvren/public-a": patch'
    );

    const staged = await run(
      "git",
      ["diff", "--cached", "--name-only"],
      fixture.root
    );
    const unstaged = await run("git", ["diff", "--name-only"], fixture.root);
    const untracked = await run(
      "git",
      ["ls-files", "--others", "--exclude-standard"],
      fixture.root
    );

    expect(staged.exitCode).toBe(0);
    expect(staged.stdout).toContain("packages/public-a/src.ts");
    expect(unstaged.exitCode).toBe(0);
    expect(unstaged.stdout).toContain("packages/public-a/src.ts");
    expect(untracked.exitCode).toBe(0);
    expect(untracked.stdout).toContain(".changeset/working-tree.md");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("requires intent for public source type changes in each Git state", async () => {
    const fixture = await createFixture();
    await fixture.publicSourceTypeChange();
    const workingTree = await run(
      "git",
      ["diff", "--name-status"],
      fixture.root
    );

    expect(workingTree.stdout).toContain("T\tpackages/public-a/src.ts");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");

    const stage = await run(
      "git",
      ["add", "packages/public-a/src.ts"],
      fixture.root
    );
    expect(stage.exitCode).toBe(0);
    const staged = await run(
      "git",
      ["diff", "--cached", "--name-status"],
      fixture.root
    );
    expect(staged.stdout).toContain("T\tpackages/public-a/src.ts");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
    await fixture.commit("replace public source with symlink");

    await expect(check(fixture)).rejects.toThrow("@tuvren/public-a");
    await fixture.writeChangeset("type-change.md", '"@tuvren/public-a": patch');
    await fixture.commit("record intent for public source type change");

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("requires direct intent when public source moves to a private package", async () => {
    await assertPublicSourceMoveRequiresIntent(
      "packages/private-a/removed-source.ts"
    );
  });

  test("requires direct intent when public source moves to the repository root", async () => {
    await assertPublicSourceMoveRequiresIntent("removed-public-source.ts");
  });

  test("accepts a consumed release only when installed Changesets reproduces it", async () => {
    const fixture = await createGeneratedReleaseFixture();

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("replays release output independent of changeset creation order", async () => {
    const reverseOrder = await createOrderedDependencyRelease([
      "zebra.md",
      "middle.md",
      "alpha.md",
    ]);
    const sortedOrder = await createOrderedDependencyRelease([
      "alpha.md",
      "middle.md",
      "zebra.md",
    ]);
    const reverseBytes = await readPublicReleaseBytes(reverseOrder);
    const sortedBytes = await readPublicReleaseBytes(sortedOrder);

    expect(reverseBytes).toEqual(sortedBytes);
    expect(reverseBytes[0]).toContain('"version": "1.0.1"');
    expect(reverseBytes[2]).toContain('"version": "1.0.1"');
    expect(reverseBytes[2]).toContain('"@tuvren/public-a": "^1.0.1"');
    expect(reverseBytes[3]).toContain("@tuvren/public-a@1.0.1");
    const publicAChangelog = reverseBytes[1] ?? "";
    expect(publicAChangelog).toContain("Alpha note");
    expect(publicAChangelog).toContain("Zebra note");
    expect(publicAChangelog.indexOf("Alpha note")).toBeLessThan(
      publicAChangelog.indexOf("Zebra note")
    );

    await expect(check(reverseOrder)).resolves.toBeUndefined();
    await expect(check(sortedOrder)).resolves.toBeUndefined();
    expect(await readPublicReleaseBytes(reverseOrder)).toEqual(reverseBytes);
    expect(await readPublicReleaseBytes(sortedOrder)).toEqual(sortedBytes);
  });

  test("reports a generated-output mismatch in a later public package", async () => {
    const fixture = await createFixture({ includeSecondPublicPackage: true });
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("release.md", '"@tuvren/public-a": patch');
    await fixture.commit("record release intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await generateRelease(fixture);
    await writeFixtureFile(
      fixture.root,
      "packages/public-b/CHANGELOG.md",
      "A later package has divergent generated output.\n"
    );

    await expectCheckToRejectWith(
      fixture,
      "packages/public-b/CHANGELOG.md does not match"
    );
  });

  test("replays the newest pending changeset snapshot after release-note updates", async () => {
    const fixture = await createFixture();
    await run("git", ["checkout", "master"], fixture.root);
    await fixture.writeChangeset("release.md", '"@tuvren/public-a": patch');
    await fixture.commit("record release intent");
    await run("git", ["branch", "-f", "feature", "master"], fixture.root);
    await run("git", ["checkout", "feature"], fixture.root);
    await appendFile(
      path.join(fixture.root, ".changeset/release.md"),
      "Updated release note before versioning.\n"
    );
    await fixture.commit("update release note");
    await generateRelease(fixture);

    await expect(check(fixture)).resolves.toBeUndefined();
  });

  test("rejects source changes concealed by a generated version bump", async () => {
    const fixture = await createGeneratedReleaseFixture();
    await fixture.publicChange("export const concealed = true;\n");
    await fixture.commit("conceal source change");

    await expect(check(fixture)).rejects.toThrow(
      "is not generated release output"
    );
  });

  test("rejects non-version public manifest edits concealed by a version bump", async () => {
    const fixture = await createGeneratedReleaseFixture();
    await fixture.writePublicManifest("concealed manifest edit");
    await fixture.commit("conceal manifest change");

    await expect(check(fixture)).rejects.toThrow("does not match");
  });

  test("rejects public source changes before an unrelated private intent", async () => {
    const fixture = await createFixture();
    await fixture.publicChange("export const concealed = true;\n");
    await fixture.commit("change public source before unrelated intent");
    await fixture.writeChangeset("private.md", '"@tuvren/private-a": patch');
    await fixture.commit("record unrelated private intent");
    await generateRelease(fixture);

    await expect(check(fixture)).rejects.toThrow(
      "changed before the pending-changeset snapshot"
    );
  });

  test("rejects public manifest edits before an unrelated private intent", async () => {
    const fixture = await createFixture();
    await fixture.writePublicManifest("concealed before private intent");
    await fixture.commit("change public manifest before unrelated intent");
    await fixture.writeChangeset("private.md", '"@tuvren/private-a": patch');
    await fixture.commit("record unrelated private intent");
    await generateRelease(fixture);

    await expect(check(fixture)).rejects.toThrow(
      "changed before the pending-changeset snapshot"
    );
  });

  test.each([false, true])(
    "CI tests the checker and gates services on exact PR base coverage (covered: %s)",
    async (covered) => {
      const fixture = await createFixture();
      await fixture.publicChange("export const changed = true;\n");
      if (covered) {
        await fixture.writeChangeset("public.md", '"@tuvren/public-a": patch');
      }
      await fixture.commit("change public package");
      exercisePullRequest(fixture.root, covered);
    }
  );
});
