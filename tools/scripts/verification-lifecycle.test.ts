/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  setInterval as ticks,
  setTimeout as sleep,
} from "node:timers/promises";

import { runCommand } from "./lib/command-runner.js";

const verificationModule = new URL("verify.ts", import.meta.url).href;
const scratch: string[] = [];
const createRoot = async (): Promise<string> => {
  const root = await mkdtemp(
    path.join(tmpdir(), "verification-lifecycle-test-")
  );
  scratch.push(root);
  return root;
};

afterEach(async () => {
  await Promise.all(
    scratch.splice(0).map(async (root) => {
      await rm(root, { force: true, recursive: true });
    })
  );
});

const runFixture = async (
  source: string,
  root: string,
  mode: "parallel" | "inherit-serial" | "inherit" = "inherit"
): Promise<Awaited<ReturnType<typeof runCommand>>> => {
  const fixture = path.join(root, "scenario.ts");
  await writeFile(
    fixture,
    `import { runVerificationPhases, hasVerificationFailure } from ${JSON.stringify(verificationModule)};\n${source}`
  );
  const options = { captureOutput: true, timeoutMs: 5000 };
  if (mode === "inherit-serial") {
    const parent = `
      import { runCommand } from ${JSON.stringify(new URL("lib/command-runner.ts", import.meta.url).href)};
      const child = await runCommand([process.execPath, ${JSON.stringify(fixture)}]);
      process.exitCode = child.code;
    `;
    return await runCommand([process.execPath, "-e", parent], {
      ...options,
      env: { VERIFY_SERIAL: "1" },
    });
  }
  return await runCommand([process.execPath, fixture], {
    ...options,
    env: mode === "parallel" ? { VERIFY_SERIAL: "0" } : undefined,
  });
};

test("parallel steps replay complete disk logs in plan order and remove successful logs", async () => {
  const root = await createRoot();
  const logs = path.join(root, "logs");
  const steps = [
    {
      id: "first-step",
      command: [
        process.execPath,
        "-e",
        "setTimeout(() => process.stdout.write('FIRST-' + 'OUTPUT'), 80)",
      ],
    },
    {
      id: "second-step",
      command: [
        process.execPath,
        "-e",
        "process.stderr.write('SECOND-' + 'OUTPUT')",
      ],
    },
  ];
  const result = await runFixture(
    `
    const results = await runVerificationPhases([{id: 'parallel', mutatesWorktree: true, steps: ${JSON.stringify(steps)}}], { logDirectory: ${JSON.stringify(logs)} });
    console.log(JSON.stringify(results));
    if (hasVerificationFailure(results)) process.exitCode ??= 1;
  `,
    root,
    "parallel"
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(/FIRST-OUTPUT.*SECOND-OUTPUT/su);
  expect(await readdir(logs)).toEqual([]);
});

const unexpectedCommand = (root: string): string[] => [
  process.execPath,
  "-e",
  `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(path.join(root, "unexpected"))}, 'started'); process.stdout.write('UN' + 'EXPECTED')`,
];

test.each([
  ["inherit", 1],
  ["inherit-serial", 2],
] as const)(
  "%s with concurrency %i retains the failure log and stops after the first result",
  async (mode, concurrency) => {
    const root = await createRoot();
    const logs = path.join(root, "logs");
    const result = await runFixture(
      `
      const results = await runVerificationPhases([{ id: 'serial', concurrency: ${concurrency}, mutatesWorktree: true, steps: [
        { id: 'failure', command: [process.execPath, '-e', "process.stderr.write('FAILURE-' + 'DETAIL'); process.exitCode = 7"] },
        { id: 'never-started', command: ${JSON.stringify(unexpectedCommand(root))} }
      ] }], { logDirectory: ${JSON.stringify(logs)} });
      console.log("STEP-CODES " + JSON.stringify(results.map((r) => [r.id, r.code])));
      if (hasVerificationFailure(results)) process.exitCode ??= 1;
    `,
      root,
      mode
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('STEP-CODES [["failure",7]]');
    expect(result.stdout).not.toContain("UNEXPECTED");
    expect(existsSync(path.join(root, "unexpected"))).toBe(false);
    const [run] = await readdir(logs);
    if (run === undefined) {
      throw new Error("missing failure log directory");
    }
    expect(await readFile(path.join(logs, run, "0.log"), "utf-8")).toContain(
      "FAILURE-DETAIL"
    );
    expect(result.stderr).toContain(path.join(logs, run));
  }
);

test.each(["parallel", "inherit-serial"] as const)(
  "%s SIGTERM stops live descendants, preserves status and suppresses queued work",
  async (mode) => {
    const root = await createRoot();
    const logs = path.join(root, "logs");
    const ids = ["running", "running-too"];
    const running = mode === "parallel" ? ids : ["running"];
    const pidFile = (id: string): string => path.join(root, `${id}.pid`);
    const steps = [
      ...ids.map((id) => ({
        id,
        command: [
          "sh",
          "-c",
          'sleep 6 & echo "$!" > "$1"; wait',
          id,
          pidFile(id),
        ],
      })),
      { id: "queued", command: unexpectedCommand(root) },
    ];
    const result = await runFixture(
      `
      import { spawnSync } from 'node:child_process';
      import { existsSync, readFileSync } from 'node:fs';
      const files = ${JSON.stringify(running.map(pidFile))};
      const deadline = performance.now() + 2000;
      let readinessError = 'no PID evidence for ' + files.join(', ');
      const timer = setInterval(() => {
        const pids = [];
        const issues = [];
        for (const file of files) {
          if (!existsSync(file)) {
            issues.push('missing PID file ' + file);
            continue;
          }
          const pid = Number(readFileSync(file, 'utf-8'));
          if (!Number.isSafeInteger(pid) || pid <= 0 || pids.includes(pid)) {
            issues.push('invalid or duplicate PID in ' + file);
            continue;
          }
          pids.push(pid);
        }
        if (issues.length && performance.now() < deadline) return;
        clearInterval(timer);
        if (!issues.length) {
          const state = spawnSync('ps', ['-o', 'stat=', '-p', pids.join(',')], { encoding: 'utf-8', timeout: 500 });
          const states = state.stdout?.trim().split(/\\s+/) ?? [];
          if (state.status === 0 && states.length === pids.length && states.every((s) => s && !s.startsWith('Z'))) {
            console.log('LIVE-PIDS ' + JSON.stringify(pids));
          } else {
            issues.push('expected live PIDs ' + pids + ' for ' + files + '; ps: ' + (state.error ?? state.stdout + state.stderr));
          }
        }
        readinessError = issues.join('; ');
        process.kill(process.pid, 'SIGTERM');
      }, 10);
      const results = await runVerificationPhases([{ id: 'cancel', concurrency: 2, mutatesWorktree: true, steps: ${JSON.stringify(steps)} }], { logDirectory: ${JSON.stringify(logs)} });
      clearInterval(timer);
      if (readinessError) console.error('Descendant readiness failed: ' + readinessError);
      console.log("STEP-CODES " + JSON.stringify(results.map((r) => [r.id, r.code])));
      if (hasVerificationFailure(results)) process.exitCode ??= 1;
    `,
      root,
      mode
    );
    if (result.stderr.includes("Descendant readiness failed:")) {
      throw new Error(`Fixture exited ${result.code}: ${result.stderr}`);
    }
    expect(result.code).toBe(143);
    expect(result.stdout).not.toContain("UNEXPECTED");
    expect(existsSync(path.join(root, "unexpected"))).toBe(false);
    expect(ids.filter((id) => existsSync(pidFile(id)))).toEqual(running);
    expect(result.stdout).toContain("command cancelled");
    expect(result.stdout).toContain(
      mode === "parallel"
        ? 'STEP-CODES [["running",143],["running-too",143],["queued",143]]'
        : 'STEP-CODES [["running",143]]'
    );
    const pids = await Promise.all(
      running.map(async (id) => Number(await readFile(pidFile(id), "utf-8")))
    );
    expect(new Set(pids).size).toBe(running.length);
    expect(result.stdout).toContain(`LIVE-PIDS ${JSON.stringify(pids)}`);
    const states = await Promise.all(
      pids.map(
        async (pid) =>
          await runCommand(["ps", "-o", "stat=", "-p", String(pid)], {
            captureOutput: true,
          })
      )
    );
    for (const [index, state] of states.entries()) {
      expect(state.stderr).toBe("");
      if (state.code === 0) {
        expect(
          state.stdout.trim(),
          `live descendant after cancellation: ${running[index]} (PID ${pids[index]})`
        ).toMatch(/^Z/u);
      } else {
        expect(state.code).toBe(1);
        expect(state.stdout.trim()).toBe("");
      }
    }
    const runs = await readdir(logs);
    expect(runs).toHaveLength(1);
    const [run] = runs;
    if (run === undefined) {
      throw new Error("missing cancellation logs");
    }
    const directory = path.join(logs, run);
    expect(result.stderr).toContain(`Verification logs retained: ${directory}`);
    const files = await readdir(directory);
    const logFiles = files.filter((file) => file.endsWith(".log")).toSorted();
    expect(logFiles).toHaveLength(running.length);
    const contents = await Promise.all(
      logFiles.map(
        async (file) => await readFile(path.join(directory, file), "utf-8")
      )
    );
    for (const [index, log] of contents.entries()) {
      expect(log).toContain(`==> ${running[index]}\n`);
      expect(log).toContain("command cancelled");
    }
  }
);

test("a repeated signal abandons a stalled replay and keeps the signal status and log location", async () => {
  const root = await createRoot();
  const pidFile = path.join(root, "pid");
  const logs = path.join(root, "logs");
  const childSource = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdout.write('STEP-OUTPUT'); setInterval(()=>{},1000);`;
  const result = await runFixture(
    `
    import {existsSync} from 'node:fs';
    // A consumer that never drains: replay can only end by abortion.
    process.stdout.write = () => true;
    const timer = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(timer); process.kill(process.pid, 'SIGTERM'); setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300); } }, 10);
    const results = await runVerificationPhases([{ id: 'cancel', concurrency: 1, mutatesWorktree: true, steps: [
      { id: 'running', command: [process.execPath, '-e', ${JSON.stringify(childSource)}] }
    ] }], { logDirectory: ${JSON.stringify(logs)} });
    clearInterval(timer);
    if (hasVerificationFailure(results)) process.exitCode ??= 1;
  `,
    root
  );
  expect(result.code).toBe(143);
  expect(result.stderr).toContain("Verification logs retained");
  expect(await readdir(logs)).toHaveLength(1);
});

interface PipeScenario {
  code: number | null;
  elapsedMs: number;
  stderr: string;
  stdoutBytes: number;
}

/**
 * Runs a verification scenario in a child whose stdout is a real OS pipe and
 * delivers `signals` once the step has started. `consume` decides how the
 * parent treats the read end of that pipe.
 */
const runPipeScenario = async (
  root: string,
  steps: readonly object[],
  signals: readonly [NodeJS.Signals, NodeJS.Signals?],
  consume: "never-read" | "close"
): Promise<PipeScenario> => {
  const logs = path.join(root, "logs");
  const pidFile = path.join(root, "pid");
  const fixture = path.join(root, "pipe-scenario.ts");
  await writeFile(
    fixture,
    `import { runVerificationMain } from ${JSON.stringify(verificationModule)};\nawait runVerificationMain([{ id: 'cancel', concurrency: 1, mutatesWorktree: true, steps: ${JSON.stringify(steps)} }], { logDirectory: ${JSON.stringify(logs)} });\n`
  );
  const child = spawn(process.execPath, [fixture], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });
  let stdoutBytes = 0;
  if (consume === "never-read") {
    child.stdout.pause();
  } else {
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
    });
  }
  const started = Date.now();
  const { promise: exited, resolve } = Promise.withResolvers<number | null>();
  child.once("close", resolve);
  try {
    for await (const _ of ticks(10)) {
      if (existsSync(pidFile)) {
        break;
      }
      if (child.exitCode !== null || Date.now() - started >= 10_000) {
        throw new Error(`step did not start; stderr: ${stderr}`);
      }
    }
    if (consume === "close") {
      child.stdout.destroy();
    }
    const [first, second] = signals;
    child.kill(first);
    if (second !== undefined) {
      await sleep(300);
      child.kill(second);
    }
    const code = await Promise.race([
      exited,
      sleep(15_000).then(() => "timeout" as const),
    ]);
    if (code === "timeout") {
      throw new Error(`child did not exit promptly; stderr: ${stderr}`);
    }
    return { code, elapsedMs: Date.now() - started, stderr, stdoutBytes };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
};

const bulkStep = (root: string): object => ({
  id: "bulk",
  command: [
    process.execPath,
    "-e",
    `import {writeFileSync} from 'node:fs'; writeFileSync(1, 'x'.repeat(8 * 1024 * 1024)); writeFileSync(${JSON.stringify(path.join(root, "pid"))}, String(process.pid)); setInterval(()=>{},1000);`,
  ],
});

test("a repeated signal exits promptly despite pending writes to an unread stdout pipe", async () => {
  const root = await createRoot();
  const result = await runPipeScenario(
    root,
    [bulkStep(root)],
    ["SIGTERM", "SIGTERM"],
    "never-read"
  );
  expect(result.code).toBe(143);
  expect(result.stderr).toContain("Verification logs retained");
  const [run] = await readdir(path.join(root, "logs"));
  if (run === undefined) {
    throw new Error("missing retained log directory");
  }
  const owner: unknown = JSON.parse(
    await readFile(path.join(root, "logs", run, "owner.json"), "utf-8")
  );
  if (typeof owner !== "object" || owner === null || !("finishedAt" in owner)) {
    throw new Error("missing log completion timestamp");
  }
  expect(typeof owner.finishedAt).toBe("number");
});

test.each([
  ["SIGHUP", 129],
  ["SIGTERM", 143],
] as const)(
  "%s keeps its status when the stdout consumer has gone away",
  async (signal, status) => {
    const root = await createRoot();
    const result = await runPipeScenario(
      root,
      [bulkStep(root)],
      [signal],
      "close"
    );
    expect(result.code).toBe(status);
    expect(result.stderr).not.toContain("EPIPE");
    expect(result.stderr).toContain("Verification logs retained");
    expect(await readdir(path.join(root, "logs"))).toHaveLength(1);
  }
);
