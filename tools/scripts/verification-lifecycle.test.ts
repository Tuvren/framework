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
import type { VerificationStep } from "./verify.js";

const views = ["default", "compact"] as const;
type View = (typeof views)[number];
const argsFor = (view: View): string[] =>
  view === "compact" ? ["--compact"] : [];

const verificationModule = new URL("verify.ts", import.meta.url).href;
const orderedOutput = /FIRST-OUTPUT.*SECOND-OUTPUT/su;
const zombie = /^Z/u;
const resultLine =
  /^- (?<status>.+?: (?:pass|fail \(\d+\)|cancelled \(\d+\))) in \d+ms/gmu;
const statuses = (stdout: string): string[] =>
  Array.from(stdout.matchAll(resultLine), (match) => match[1]);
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
  view: View,
  mode: "parallel" | "inherit-serial" | "inherit" = "inherit"
): Promise<Awaited<ReturnType<typeof runCommand>>> => {
  const fixture = path.join(root, "scenario.ts");
  await writeFile(
    fixture,
    `import { runVerificationCli } from ${JSON.stringify(verificationModule)};\n${source}`
  );
  const options = { captureOutput: true, timeoutMs: 5000 };
  const command = [process.execPath, fixture, ...argsFor(view)];
  const env = { VERIFY_LOG_DIR: path.join(root, "logs") };
  if (mode === "inherit-serial") {
    const parent = `
      import { runCommand } from ${JSON.stringify(new URL("lib/command-runner.ts", import.meta.url).href)};
      const child = await runCommand(${JSON.stringify(command)});
      process.exitCode = child.code;
    `;
    return await runCommand([process.execPath, "-e", parent], {
      ...options,
      env: { ...env, VERIFY_SERIAL: "1" },
    });
  }
  return await runCommand(command, {
    ...options,
    env: mode === "parallel" ? { ...env, VERIFY_SERIAL: "0" } : env,
  });
};

test.each(views)(
  "%s: parallel steps present results in plan order and remove successful logs",
  async (view) => {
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
    await runVerificationCli([{id: 'parallel', mutatesWorktree: true, steps: ${JSON.stringify(steps)}}]);
  `,
      root,
      view,
      "parallel"
    );
    expect(result.code).toBe(0);
    expect(statuses(result.stdout)).toEqual([
      "first-step: pass",
      "second-step: pass",
    ]);
    if (view === "default") {
      expect(result.stdout).toMatch(orderedOutput);
    } else {
      expect(result.stdout).not.toContain("FIRST-OUTPUT");
      expect(result.stdout).not.toContain("SECOND-OUTPUT");
    }
    expect(await readdir(logs)).toEqual([]);
  }
);

const unexpectedCommand = (root: string): string[] => [
  process.execPath,
  "-e",
  `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(path.join(root, "unexpected"))}, 'started'); process.stdout.write('UN' + 'EXPECTED')`,
];

test.each([
  ["default", "inherit", 1],
  ["compact", "inherit", 1],
  ["default", "inherit-serial", 2],
  ["compact", "inherit-serial", 2],
] as const)(
  "%s: %s with concurrency %i retains the failure log and stops after the first result",
  async (view, mode, concurrency) => {
    const root = await createRoot();
    const logs = path.join(root, "logs");
    const result = await runFixture(
      `
      const results = await runVerificationCli([{ id: 'serial', concurrency: ${concurrency}, mutatesWorktree: true, steps: [
        { id: 'failure', command: [process.execPath, '-e', "process.stderr.write('FAILURE-' + 'DETAIL'); process.exitCode = 7"] },
        { id: 'never-started', command: ${JSON.stringify(unexpectedCommand(root))} }
      ] }]);
      console.log("STEP-CODES " + JSON.stringify(results.map((r) => [r.id, r.code])));
    `,
      root,
      view,
      mode
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('STEP-CODES [["failure",7]]');
    expect(result.stdout).toContain("FAILURE-DETAIL");
    if (view === "compact") {
      expect(result.stdout).toContain("- never-started: not run");
    }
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

test.each([
  ["default", "parallel"],
  ["compact", "parallel"],
  ["default", "inherit-serial"],
  ["compact", "inherit-serial"],
] as const)(
  "%s: %s SIGTERM stops live descendants, preserves status and suppresses queued work",
  async (view, mode) => {
    const root = await createRoot();
    const logs = path.join(root, "logs");
    const ids = ["running", "running-too"];
    const running = mode === "parallel" ? ids : ["running"];
    const pidFile = (id: string): string => path.join(root, `${id}.pid`);
    const steps = [
      { id: "passed", command: ["sh", "-c", "printf 'COMPLETED-'%s SIBLING"] },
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
      const results = await runVerificationCli([{ id: 'cancel', concurrency: 2, mutatesWorktree: true, steps: ${JSON.stringify(steps)} }]);
      clearInterval(timer);
      if (readinessError) console.error('Descendant readiness failed: ' + readinessError);
      console.log("STEP-CODES " + JSON.stringify(results.map((r) => [r.id, r.code])));
    `,
      root,
      view,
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
    expect(result.stdout.includes("COMPLETED-SIBLING")).toBe(
      view === "default"
    );
    if (view === "compact") {
      expect(result.stdout).toContain("- running: cancelled (143) in ");
      expect(result.stdout).toContain("- queued: not run");
      expect(result.stdout).toContain(
        mode === "parallel"
          ? "- running-too: cancelled (143)"
          : "- running-too: not run"
      );
    }
    expect(result.stdout).toContain(
      mode === "parallel"
        ? 'STEP-CODES [["passed",0],["running",143],["running-too",143],["queued",143]]'
        : 'STEP-CODES [["passed",0],["running",143]]'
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
        ).toMatch(zombie);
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
    expect(logFiles).toHaveLength(running.length + 1);
    const [completed, ...contents] = await Promise.all(
      logFiles.map(
        async (file) => await readFile(path.join(directory, file), "utf-8")
      )
    );
    expect(completed).toContain("==> passed\n");
    expect(completed?.endsWith("COMPLETED-SIBLING")).toBe(true);
    for (const [index, log] of contents.entries()) {
      expect(log).toContain(`==> ${running[index]}\n`);
      expect(log).toContain("command cancelled");
    }
  }
);

test.each(views)(
  "%s: a repeated signal abandons a stalled replay and keeps the signal status and log location",
  async (view) => {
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
    await runVerificationCli([{ id: 'cancel', concurrency: 1, mutatesWorktree: true, steps: [
      { id: 'running', command: [process.execPath, '-e', ${JSON.stringify(childSource)}] }
    ] }]);
    clearInterval(timer);
  `,
      root,
      view
    );
    expect(result.code).toBe(143);
    expect(result.stderr).toContain("Verification logs retained");
    expect(await readdir(logs)).toHaveLength(1);
  }
);

interface PipeScenario {
  code: number | null;
  diagnosticMs?: number;
  stderr: string;
  stdout: string;
}

interface PipeOptions {
  consume: "read" | "never-read" | "close";
  mode: "serial" | "parallel";
  signals?: readonly [NodeJS.Signals, NodeJS.Signals?];
  view: View;
}

const reportMeasurement = (
  options: PipeOptions,
  result: PipeScenario,
  delivered: number
): void => {
  const { mode, view, signals, consume } = options;
  const event =
    signals === undefined ? `exit ${result.code}` : signals.join("+");
  const latency =
    result.diagnosticMs === undefined
      ? "n/a"
      : `${result.diagnosticMs.toFixed(1)}ms`;
  process.stdout.write(
    `${mode} ${view} ${event} ${consume}: ${delivered} bytes, diagnostic ${latency}\n`
  );
};

/**
 * Runs a verification scenario in a child whose stdout is a real OS pipe and
 * delivers `signals` once the step has started. `consume` decides how the
 * parent treats the read end of that pipe.
 */
const runPipeScenario = async (
  root: string,
  steps: readonly VerificationStep[],
  options: PipeOptions
): Promise<PipeScenario> => {
  const { consume, mode, signals, view } = options;
  const logs = path.join(root, "logs");
  const pidFile = path.join(root, "pid");
  const fixture = path.join(root, "pipe-scenario.ts");
  const phases = [
    { id: mode, concurrency: 2, mutatesWorktree: true, steps },
    {
      id: "later",
      mutatesWorktree: true,
      steps: [{ id: "later-step", command: ["true"] }],
    },
  ];
  await writeFile(
    fixture,
    `import { runVerificationCli } from ${JSON.stringify(verificationModule)};
    ${consume === "never-read" ? "process.stdout.write('x'.repeat(8 * 1024 * 1024));" : ""}
    await runVerificationCli(${JSON.stringify(phases)});`
  );
  const started = performance.now();
  const child = spawn(process.execPath, [fixture, ...argsFor(view)], {
    env: {
      ...process.env,
      VERIFY_LOG_DIR: logs,
      VERIFY_SERIAL: mode === "serial" ? "1" : "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let delivered = 0;
  let diagnosticMs: number | undefined;
  const marker = signals === undefined ? "FAILURE-DETAIL" : "command cancelled";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    delivered += chunk.length;
    stderr += chunk.toString("utf-8");
    if (
      (consume !== "read" || signals?.[0] === "SIGHUP") &&
      stderr.includes("Verification logs retained: ")
    ) {
      diagnosticMs ??= performance.now() - started;
    }
  });
  let stdout = "";
  let suffix = "";
  if (consume === "never-read") {
    child.stdout.pause();
  } else {
    child.stdout.on("data", (chunk: Buffer) => {
      delivered += chunk.length;
      const text = chunk.toString("utf-8");
      if (diagnosticMs === undefined && (suffix + text).includes(marker)) {
        diagnosticMs = performance.now() - started;
      }
      suffix = (suffix + text).slice(-marker.length);
      stdout += text;
    });
  }
  const { promise: exited, resolve } = Promise.withResolvers<number | null>();
  child.once("close", resolve);
  try {
    if (signals !== undefined || consume === "close") {
      const ready = (): boolean =>
        existsSync(pidFile) &&
        (consume === "never-read" || stdout.includes("0.log\n"));
      for await (const _ of ticks(10)) {
        if (ready()) {
          break;
        }
        if (child.exitCode !== null || performance.now() - started >= 10_000) {
          throw new Error(`step did not start; stderr: ${stderr}`);
        }
      }
      if (consume === "close") {
        child.stdout.destroy();
      }
    }
    if (signals === undefined && consume === "close") {
      await writeFile(path.join(root, "closed"), "ready");
    }
    if (signals !== undefined) {
      const [first, second] = signals;
      child.kill(first);
      if (second !== undefined) {
        await sleep(300);
        if (!child.kill(second)) {
          throw new Error("child exited before repeated cancellation");
        }
      }
    }
    const code = await Promise.race([
      exited,
      sleep(15_000).then(() => "timeout" as const),
    ]);
    if (code === "timeout") {
      throw new Error(`child did not exit promptly; stderr: ${stderr}`);
    }
    const result = { code, diagnosticMs, stderr, stdout };
    reportMeasurement(options, result, delivered);
    return result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
};

const bulkStep = (root: string): VerificationStep => ({
  id: "bulk",
  command: [
    process.execPath,
    "-e",
    `import {writeFileSync} from 'node:fs'; writeFileSync(1, 'x'.repeat(8 * 1024 * 1024)); writeFileSync(${JSON.stringify(path.join(root, "pid"))}, String(process.pid)); setInterval(()=>{},1000);`,
  ],
});

const retainedDirectory = async (root: string): Promise<string> => {
  const logs = path.join(root, "logs");
  const [run, extra] = await readdir(logs);
  if (run === undefined || extra !== undefined) {
    throw new Error("expected exactly one retained run");
  }
  return path.join(logs, run);
};

test.each(views)(
  "%s: losing stdout without a signal stops serial work and retains the completed log",
  async (view) => {
    const root = await createRoot();
    const first = {
      id: "first",
      command: [
        process.execPath,
        "-e",
        `import {existsSync,writeFileSync} from 'node:fs';
        writeFileSync(${JSON.stringify(path.join(root, "pid"))}, String(process.pid));
        const deadline = performance.now() + 3000;
        while (!existsSync(${JSON.stringify(path.join(root, "closed"))})) {
          if (performance.now() >= deadline) throw new Error('pipe remained open');
          await Bun.sleep(10);
        }
        writeFileSync(1, 'FINISHED-' + 'FIRST');`,
      ],
    };
    const result = await runPipeScenario(
      root,
      [first, { id: "second", command: unexpectedCommand(root) }],
      { consume: "close", mode: "serial", view }
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("EPIPE");
    expect(existsSync(path.join(root, "unexpected"))).toBe(false);
    const directory = await retainedDirectory(root);
    expect(result.stdout).toContain(`Log: ${path.join(directory, "0.log")}`);
    expect(result.stderr).toContain(`Verification logs retained: ${directory}`);
    const files = await readdir(directory);
    expect(files.toSorted()).toEqual(["0.log", "owner.json"]);
    expect(await readFile(path.join(directory, "0.log"), "utf-8")).toBe(
      `\n==> first\n$ ${first.command.join(" ")}\nFINISHED-FIRST`
    );
    expect(
      await readFile(path.join(directory, "owner.json"), "utf-8")
    ).toContain('"finishedAt":');
  }
);

const stepLines = /^- .+$/gmu;
const duration = / in \d+ms/gu;

test.each(["serial", "parallel"] as const)(
  "compact: %s log creation failure distinguishes completed, failed launch and untouched steps",
  async (mode) => {
    const root = await createRoot();
    const one = {
      id: "one",
      command: [
        process.execPath,
        "-e",
        `import {readdirSync,writeFileSync} from 'node:fs';
        const logs = process.env.VERIFY_LOG_DIR;
        const [run] = readdirSync(logs);
        writeFileSync(logs + '/' + run + '/1.log', 'occupied');
        process.stdout.write('FIRST-' + 'DONE');`,
      ],
    };
    const two = { id: "two", command: unexpectedCommand(root) };
    const three = {
      id: "three",
      command:
        mode === "serial" ? unexpectedCommand(root) : ["echo", "SIBLING"],
    };
    const phases = [
      ...(mode === "parallel"
        ? [{ id: "setup", mutatesWorktree: true, steps: [one] }]
        : []),
      {
        id: "sink",
        mutatesWorktree: true,
        concurrency: mode === "serial" ? 1 : 2,
        steps: mode === "serial" ? [one, two, three] : [two, three],
      },
      {
        id: "later",
        mutatesWorktree: true,
        steps: [{ id: "four", command: unexpectedCommand(root) }],
      },
    ];
    const result = await runFixture(
      `await runVerificationCli(${JSON.stringify(phases)});`,
      root,
      "compact",
      "parallel"
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("EEXIST");
    expect(result.stdout.replaceAll(duration, "").match(stepLines)).toEqual([
      "- one: pass",
      "- two: failed to launch",
      mode === "serial" ? "- three: not run" : "- three: pass",
      "- four: not run",
    ]);
    expect(existsSync(path.join(root, "unexpected"))).toBe(false);
    const directory = await retainedDirectory(root);
    expect(result.stderr).toContain(`Verification logs retained: ${directory}`);
    expect(await readFile(path.join(directory, "1.log"), "utf-8")).toBe(
      "occupied"
    );
    expect(await readFile(path.join(directory, "0.log"), "utf-8")).toContain(
      "FIRST-DONE"
    );
    if (mode === "parallel") {
      expect(await readFile(path.join(directory, "2.log"), "utf-8")).toContain(
        "\nSIBLING\n"
      );
    }
  }
);

for (const mode of ["serial", "parallel"] as const) {
  for (const view of views) {
    test.each([
      ["read", ["SIGTERM"], 143],
      ["read", ["SIGHUP"], 129],
      ["never-read", ["SIGTERM", "SIGTERM"], 143],
      ["close", ["SIGHUP"], 129],
      ["close", ["SIGTERM"], 143],
    ] as const)(
      `${mode} ${view}: %s consumer with %j keeps status %i and complete interrupted logs`,
      async (consume, signals, status) => {
        const root = await createRoot();
        const result = await runPipeScenario(root, [bulkStep(root)], {
          consume,
          signals,
          mode,
          view,
        });
        expect(result.code).toBe(status);
        expect(result.stderr).not.toContain("EPIPE");
        const directory = await retainedDirectory(root);
        expect(result.stderr).toContain(
          `Verification logs retained: ${directory}`
        );
        expect(result.diagnosticMs).toBeDefined();
        const owner: unknown = JSON.parse(
          await readFile(path.join(directory, "owner.json"), "utf-8")
        );
        if (
          typeof owner !== "object" ||
          owner === null ||
          !("finishedAt" in owner)
        ) {
          throw new Error("missing log completion timestamp");
        }
        expect(typeof owner.finishedAt).toBe("number");
        const log = await readFile(path.join(directory, "0.log"), "utf-8");
        expect(
          log.endsWith(`${"x".repeat(8 * 1024 * 1024)}\ncommand cancelled\n`)
        ).toBe(true);
        if (consume !== "never-read") {
          expect(result.stdout).toContain(
            `Log: ${path.join(directory, "0.log")}`
          );
        }
        if (signals[0] === "SIGHUP") {
          expect(result.stdout).not.toContain("command cancelled");
          expect(result.stdout).not.toContain(
            "Transition verification summary"
          );
          expect(result.stdout.length).toBeLessThan(1000);
        } else if (consume === "read") {
          expect(result.stdout).toContain("command cancelled");
          if (view === "compact") {
            expect(result.stdout).toContain("- bulk: cancelled (143)");
            expect(result.stdout).toContain("- later-step: not run");
            expect(result.stdout.length).toBeLessThan(10_000);
          } else {
            expect(result.stdout.includes(log)).toBe(true);
          }
        }
      }
    );

    test.each([0, 7])(
      `${mode} ${view}: matched views with a verbose pass and sibling exit %i`,
      async (exit) => {
        const steps = [
          {
            id: "verbose",
            command: [
              process.execPath,
              "-e",
              "setTimeout(() => process.stdout.write('PASS-' + 'BODY' + 'a'.repeat(256 * 1024)), 80)",
            ],
          },
          {
            id: "sibling",
            command: [
              process.execPath,
              "-e",
              exit === 0
                ? "process.stderr.write('SECOND-' + 'BODY')"
                : "process.stderr.write('FAILURE-' + 'DETAIL\\n' + 'b'.repeat(256 * 1024) + 'END-' + 'BODY'); process.exitCode = 7",
            ],
          },
          {
            id: "silent",
            command: [
              process.execPath,
              "-e",
              `process.exitCode = ${exit === 0 ? 0 : 143}`,
            ],
          },
        ];
        const passing = `PASS-BODY${"a".repeat(256 * 1024)}`;
        const sibling =
          exit === 0
            ? "SECOND-BODY"
            : `FAILURE-DETAIL\n${"b".repeat(256 * 1024)}END-BODY`;
        const root = await createRoot();
        const result = await runPipeScenario(root, steps, {
          consume: "read",
          mode,
          view,
        });
        expect(result.code).toBe(exit === 0 ? 0 : 1);
        const { stdout } = result;
        const expected =
          exit === 0
            ? [
                "verbose: pass",
                "sibling: pass",
                "silent: pass",
                "later-step: pass",
              ]
            : ["verbose: pass", "sibling: fail (7)"];
        if (exit !== 0 && mode === "parallel") {
          expected.push("silent: fail (143)");
        }
        expect(statuses(stdout)).toEqual(expected);
        if (view === "default") {
          expect(stdout).toContain("Transition verification summary");
          expect(stdout.includes(passing)).toBe(true);
          expect(stdout.indexOf(sibling)).toBeGreaterThan(
            stdout.indexOf(passing)
          );
        } else {
          expect(stdout).not.toContain("PASS-BODY");
          expect(stdout.length).toBeLessThan(11_000);
        }
        if (exit === 0) {
          expect(await readdir(path.join(root, "logs"))).toEqual([]);
          expect(result.stderr).toBe("");
          return;
        }
        expect(result.diagnosticMs).toBeDefined();
        const directory = await retainedDirectory(root);
        expect(result.stderr).toContain(
          `Verification logs retained: ${directory}`
        );
        const started = steps.slice(0, mode === "serial" ? 2 : 3);
        const files = await readdir(directory);
        expect(files.toSorted()).toEqual([
          ...started.map((_, index) => `${index}.log`),
          "owner.json",
        ]);
        const logs = await Promise.all(
          started.map(
            async (_, index) =>
              await readFile(path.join(directory, `${index}.log`), "utf-8")
          )
        );
        for (const [index, step] of started.entries()) {
          const file = path.join(directory, `${index}.log`);
          expect(stdout).toContain(`Log: ${file}`);
          const log = logs[index];
          expect(
            log ===
              `\n==> ${step.id}\n$ ${step.command.join(" ")}\n${[passing, sibling, ""][index]}`
          ).toBe(true);
        }
        if (view === "compact") {
          expect(stdout).toContain(
            `; Log: ${path.join(directory, "1.log")}\nFAILURE-DETAIL`
          );
          expect(stdout).toContain("bytes omitted; see full log");
          expect(stdout).toContain("END-BODY");
          expect(stdout).toContain("- later-step: not run");
          if (mode === "parallel") {
            expect(stdout).toContain(
              `; Log: ${path.join(directory, "2.log")}\n[no command output]`
            );
          } else {
            expect(stdout).toContain("- silent: not run");
          }
        }
      }
    );
  }
}
