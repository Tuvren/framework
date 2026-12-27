/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { spawnSync, which } from "bun";

const roots: string[] = [];
const ready = "services:up: PostgreSQL is accepting connections.";
const started = "services:up: devenv-managed services started.";
const repeated =
  "services:up: devenv-managed services already running (no-op).";

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const fixture = (
  scenario: "normal" | "missing-probe" | "startup-error" = "normal"
) => {
  const root = mkdtempSync(path.join(tmpdir(), "services-up-"));
  roots.push(root);
  const trace = path.join(root, "calls");
  const stub = (name: string, body: string): void => {
    writeFileSync(path.join(root, name), `#!/bin/sh\nset -eu\n${body}\n`, {
      mode: 0o755,
    });
  };
  for (const tool of ["bash", "sh", "grep", "seq"]) {
    const executable = which(tool);
    if (executable === null) {
      throw new Error(`Missing fixture prerequisite: ${tool}`);
    }
    symlinkSync(executable, path.join(root, tool));
  }
  stub(
    "devenv",
    `
    echo "devenv $*" >> "$TRACE"
    if [ "$FAIL" = 1 ]; then
      echo 'daemon configuration error' >&2
      exit 17
    fi
    if [ -f "$TRACE.started" ]; then
      echo 'Processes already running' >&2
      exit 1
    fi
    echo 'daemon launched'
    : > "$TRACE.started"`
  );
  stub("sleep", 'echo "sleep $*" >> "$TRACE"');
  if (scenario !== "missing-probe") {
    stub(
      "pg_isready",
      `
      read -r remaining < "$TRACE.remaining"
      if [ "$remaining" -eq 0 ]; then
        echo ready >> "$TRACE"
        exit 0
      fi
      echo waiting >> "$TRACE"
      echo $((remaining - 1)) > "$TRACE.remaining"
      exit 1`
    );
  }

  const run = (args: string[], failures = 0) => {
    writeFileSync(trace, "");
    writeFileSync(`${trace}.remaining`, `${failures}\n`);
    const result = spawnSync([process.execPath, ...args], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env: {
        FAIL: scenario === "startup-error" ? "1" : "0",
        PATH: root,
        TMPDIR: root,
        TRACE: trace,
      },
      timeout: 4000,
    });
    return {
      calls: readFileSync(trace, "utf-8"),
      code: result.exitCode,
      stderr: result.stderr.toString(),
      stdout: result.stdout.toString(),
    };
  };
  return {
    run,
    start: (failures = 0) => run(["run", "services:up"], failures),
    stub,
  };
};

for (const failures of [0, 2]) {
  test(`clean and repeated startup wait for confirmation after ${failures} failed probes`, () => {
    const { start } = fixture();
    for (const message of [`daemon launched\n${started}`, repeated]) {
      const result = start(failures);
      expect(result.code, result.stderr).toBe(0);
      expect(result.calls).toBe(
        `devenv up -d\n${"waiting\nsleep 1\n".repeat(failures)}ready\n`
      );
      expect(result.stdout).toBe(`${message}\n${ready}\n`);
      expect(result.stderr).not.toContain("services:up:");
    }
  });
}

test("persistent unavailability exhausts the bounded wait even on retry", () => {
  const { start } = fixture();
  for (const message of [started, repeated]) {
    const result = start(31);
    expect(result.code).toBe(1);
    expect(result.calls).toBe(
      `devenv up -d\n${"waiting\nsleep 1\n".repeat(30)}`
    );
    expect(result.stdout).toContain(message);
    expect(result.stdout + result.stderr).not.toContain(ready);
    expect(result.stderr).toContain(
      "PostgreSQL did not become ready within 30s; check 'devenv processes' logs."
    );
  }
});

test("missing pg_isready warns without claiming readiness", () => {
  const { start } = fixture("missing-probe");
  for (const message of [started, repeated]) {
    const result = start();
    expect(result.code).toBe(0);
    expect(result.calls).toBe("devenv up -d\n");
    expect(result.stdout).toContain(message);
    expect(result.stdout + result.stderr).not.toContain(ready);
    expect(result.stderr).toContain(
      "'pg_isready' not found on PATH; skipping the readiness wait."
    );
  }
});

test("an unrelated daemon failure preserves the diagnostic and suggests manual recovery", () => {
  const result = fixture("startup-error").start();
  expect(result.code).toBe(1);
  expect(result.calls).toBe("devenv up -d\n");
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("daemon configuration error");
  expect(result.stderr).toContain("'devenv up -d' failed");
  expect(result.stderr).toContain("run 'bun run services:down' and retry");
});

test("verification dispatches every plan without calling the startup helper or daemon", () => {
  const { run, stub } = fixture();
  stub("git", "exit 0");
  stub("bun", 'echo "bun $*" >> "$TRACE"');
  const result = run([
    "-e",
    `
    import { createCheckPhases } from './tools/scripts/check.ts';
    import { createCodegenPhases } from './tools/scripts/codegen.ts';
    import { createKernelVerificationPhases } from './tools/scripts/verify-kernel.ts';
    import { createVerificationPhases, runVerificationPhases } from './tools/scripts/verify.ts';
    const phases = [
      ...await createCheckPhases({ base: 'HEAD', changedFiles: undefined }),
      ...createCodegenPhases(),
      ...createKernelVerificationPhases({ fresh: false }),
      ...createKernelVerificationPhases({ fresh: true }),
      ...createVerificationPhases(),
    ];
    const results = await runVerificationPhases(phases, {
      executeStep: ({ command }) => {
        process.stdout.write(command.join(' ') + '\\n');
        return 0;
      },
    });
    if (results.length !== phases.flatMap(phase => phase.steps).length || results.some(result => result.code !== 0)) {
      throw new Error('Incomplete verification plan dispatch');
    }
  `,
  ]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("bun run proving-host:scenario-postgres");
  expect(result.stdout).not.toContain("services:up");
  expect(result.stdout).not.toContain("services-up.sh");
  expect(result.stdout).not.toContain("devenv up");
  expect(result.calls).toBe("");
});
