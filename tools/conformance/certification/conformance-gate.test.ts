import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { createKernelVerificationPhases } from "../../scripts/verify-kernel.ts";
import {
  createVerificationPhases,
  runVerificationPhases,
} from "../../scripts/verify.ts";
import { runControlBatches } from "../meta-conformance/control-batches.ts";
import {
  CONTROL_INVOCATION,
  exchangeControlReports,
  startControlInvocation,
} from "../meta-conformance/control-invocation.ts";
import {
  LIVE_CONTROL_PARTITIONS,
  NEGATIVE_CONTROL_PORTS,
} from "../meta-conformance/negative-control-config.ts";
import {
  digestControlRuntime,
  selectControlConfigs,
  selectControlInvocation,
} from "../meta-conformance/negative-controls.ts";
import { controlReportCommand, testPartition } from "./control-command.ts";
import { listRepositoryVerifierAuthorityIds } from "./repository-authority-files.ts";

const fixture = path.join(import.meta.dirname, "fixtures/control-trace.ts");
const TRACE_SEPARATOR = /[\n,]/u;
const conformance = path.resolve(
  import.meta.dirname,
  "../../scripts/conformance.ts"
);

interface Trace {
  gateFailures?: string[];
  selected: string[];
  executed: string[];
}

const readTrace = async (file: string): Promise<Trace[]> =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("the longest control queues start first without reordering reports", async () => {
  const profiles = ["short", "medium", "long", "small", "longest"];
  const started: string[] = [];
  const reports = await runControlBatches(
    profiles.map((profile) => ({ profile, controlAdapter: "adapter" })),
    ({ profile }) => {
      started.push(profile);
      return Promise.resolve(profile);
    },
    new Map([
      ["longest", 12],
      ["long", 8],
      ["medium", 5],
      ["small", 2],
      ["short", 1],
    ])
  );
  expect(started).toEqual(["longest", "long", "medium", "small", "short"]);
  expect(reports).toEqual(profiles);
});

test("CI covers every control configuration once per consumer without splitting a backend", async () => {
  const identity = (config: (typeof NEGATIVE_CONTROL_PORTS)[number]) =>
    `${config.profile}:${config.controlAdapter}`;
  const actual: string[] = [];
  const contracts: string[] = [];
  const owners = new Map<string, string>();
  for (const partition of LIVE_CONTROL_PARTITIONS) {
    const selected = await selectControlInvocation(
      controlReportCommand("conformance", "unused", partition).slice(1)
    );
    if (partition === "durable-shared") {
      expect(selected.options.concurrency).toBe(2);
    }
    for (const config of selected.configs) {
      expect(owners.get(config.controlAdapter) ?? partition).toBe(partition);
      owners.set(config.controlAdapter, partition);
      actual.push(identity(config));
    }
  }
  for (const partition of LIVE_CONTROL_PARTITIONS) {
    const consumer = partition === "memory" ? "bundle" : "durable";
    const job = `${partition}-certificates`;
    const selected = testPartition(consumer, job);
    expect(selected).toBe(partition);
    expect(testPartition("conformance", job)).toBeUndefined();
    const contract = await selectControlInvocation(
      controlReportCommand(consumer, "unused", selected).slice(1)
    );
    if (partition === "durable-shared") {
      expect(contract.options.concurrency).toBe(2);
    }
    for (const config of contract.configs) {
      expect(owners.get(config.controlAdapter)).toBe(partition);
      contracts.push(identity(config));
    }
  }
  expect(contracts.toSorted()).toEqual(actual.toSorted());
  expect(actual.toSorted()).toEqual(
    NEGATIVE_CONTROL_PORTS.map(identity).toSorted()
  );
  await expect(
    selectControlInvocation(["--ci-partition", "unknown"])
  ).rejects.toThrow("partition");
});

test("each durable control job exercises the complementary conditional branch", async () => {
  const core = async (partition: string) => {
    const { configs } = await selectControlInvocation([
      "--ci-partition",
      partition,
      "--profile",
      "kernel.memory",
    ]);
    expect(configs).toHaveLength(1);
    return configs[0];
  };
  const local = await core("durable-local");
  const shared = await core("durable-shared");
  expect(local.controlAdapter).not.toBe(shared.controlAdapter);
  expect(local.branchAdapters).toContain(shared.controlAdapter);
  expect(shared.branchAdapters).toContain(local.controlAdapter);
});

for (const lane of ["kernel", "full"]) {
  test(`${lane} shares each complete control group only within its verification invocation`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "control-trace-"));
    try {
      const trace = path.join(directory, "trace");
      const manifest = path.join(directory, "tools/conformance/certification");
      await mkdir(manifest, { recursive: true });
      await writeFile(
        path.join(manifest, "certified-projects.json"),
        JSON.stringify({ projects: ["fixture"] })
      );
      await writeFile(
        path.join(directory, "bun"),
        `#!/bin/sh
case "$1" in
  tools/conformance/meta-conformance/negative-controls.ts) exec "${process.execPath}" "${fixture}" "${trace}" "$@" ;;
  tools/conformance/certification/validate-certification-discovery.ts|./tools/run-nx.mjs) exit 0 ;;
  *) exit 91 ;;
esac
`,
        { mode: 0o755 }
      );
      const plan =
        lane === "full"
          ? createVerificationPhases()
          : createKernelVerificationPhases({ fresh: false });
      const phase = plan.find(({ steps }) =>
        steps.some(({ shareControlReports }) => shareControlReports)
      );
      if (phase?.concurrency !== 1) {
        throw new Error("expected serial control consumers");
      }
      const consumers = phase.steps.filter((step) => step.shareControlReports);
      expect(consumers.map(({ id }) => id)).toEqual(
        lane === "full"
          ? [
              "built-adapter tooling acceptance suites",
              "boundary-owned conformance suites",
            ]
          : ["kernel certificate and negative-control contracts"]
      );
      const run = async (reuse: boolean) => {
        const steps = consumers.map((step) => ({
          ...step,
          shareControlReports: reuse ? step.shareControlReports : undefined,
          command:
            step.command[1] === "test"
              ? [process.execPath, fixture, trace, ...step.command.slice(1)]
              : [
                  process.execPath,
                  "-e",
                  `process.chdir(${JSON.stringify(directory)}); process.env.PATH = process.cwd() + ':' + process.env.PATH; await import(${JSON.stringify(conformance)})`,
                ],
        }));
        await writeFile(trace, "");
        const results = await runVerificationPhases([{ ...phase, steps }], {
          compact: true,
          logDirectory: directory,
        });
        expect(results.map(({ code }) => code)).toEqual(steps.map(() => 0));
        return await readTrace(trace);
      };
      const independent = await run(false);
      const all = NEGATIVE_CONTROL_PORTS.map(
        (config) => `${config.profile}:${config.controlAdapter}`
      );
      const core = selectControlConfigs(
        controlReportCommand("bundle", "unused").slice(1)
      ).configs;
      expect(new Set(core.map((config) => config.profile))).toEqual(
        new Set([
          "kernel.memory",
          "kernel.backend-spi",
          "kernel.backend-spi.transaction-clock",
          "kernel.backend-spi.scope-removal",
          "kernel.backend-spi.reclamation",
          "kernel.backend-spi.thread-enumeration",
        ])
      );
      const selections = [
        core.map((config) => `${config.profile}:${config.controlAdapter}`),
        all,
      ];
      if (lane === "full") {
        selections.push(all);
      }
      expect(independent).toEqual(
        selections.map((selected) => ({ selected, executed: selected }))
      );
      for (const shared of [await run(true), await run(true)]) {
        expect(shared.map(({ selected }) => selected)).toEqual(selections);
        expect(shared.map(({ executed }) => executed.length)).toEqual(
          lane === "full" ? [19, 7, 0] : [19, 7]
        );
        expect(shared.flatMap(({ executed }) => executed).toSorted()).toEqual(
          all.toSorted()
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

const runControlTrace = async (scenario: string) => {
  const directory = await mkdtemp(path.join(tmpdir(), "control-matrix-"));
  try {
    const file = path.join(directory, "trace");
    const results = await runVerificationPhases(
      [
        {
          id: scenario,
          steps: [
            {
              id: "inputs",
              command: [process.execPath, fixture, file, scenario],
              shareControlReports: true,
            },
          ],
        },
      ],
      { compact: true, logDirectory: directory }
    );
    expect(results[0].code).toBe(0);
    return await readTrace(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("control reuse invalidates changed inputs and isolates destructive examples", async () => {
  const traces = await runControlTrace("matrix");
  expect(traces.map(({ executed }) => executed.length)).toEqual([
    4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 0, 4, 4, 0,
  ]);
});

test("runtime drift passes the gate but withholds only the affected control group", async () => {
  const traces = await runControlTrace("runtime-drift");
  const { selected } = traces[0];
  const memory = selected.filter((name) => name.startsWith("kernel.memory:"));
  expect(memory).toHaveLength(4);
  expect(traces.map(({ executed }) => executed)).toEqual([
    selected,
    memory,
    [],
    selected,
  ]);
  expect(traces[0].gateFailures).toEqual([]);
});

test("verifier input drift during execution still fails the control gate", async () => {
  const [trace] = await runControlTrace("source-drift");
  expect(trace.gateFailures).toEqual([
    "kernel.memory: verifier or implementation inputs changed during the control run",
  ]);
});

const runtimeInjection = [
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
];

const isolateRuntime = (directory: string) => {
  const original = { ...process.env };
  for (const name of runtimeInjection) {
    delete process.env[name];
  }
  process.env.PATH = directory;
  return () => {
    for (const name of [
      ...runtimeInjection,
      "PATH",
      "VERIFY_LOG_DIR",
      "CBOR_NATIVE_ACCELERATION_DISABLED",
    ]) {
      if (original[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = original[name];
      }
    }
  };
};

test("the runtime snapshot follows the adapter shebang, psql and child configuration", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "control-runtime-"));
  const adapter = path.join(directory, "host.mjs");
  const node = path.join(directory, "node");
  const psql = path.join(directory, "psql");
  const snapshot = () => digestControlRuntime(new Set([adapter, "psql"]));
  const restore = isolateRuntime(directory);
  try {
    await writeFile(adapter, "#!/usr/bin/env node\n", { mode: 0o755 });
    await writeFile(psql, "database client", { mode: 0o755 });
    expect(await snapshot()).toBeUndefined();
    await writeFile(node, "runtime", { mode: 0o755 });
    const first = await snapshot();
    expect(first).toBeDefined();
    process.env.VERIFY_LOG_DIR = directory;
    expect(await snapshot()).toBe(first);
    await writeFile(node, "changed runtime");
    const second = await snapshot();
    expect(second).not.toBe(first);
    await writeFile(psql, "changed client");
    const third = await snapshot();
    expect(third).not.toBe(second);
    process.env.CBOR_NATIVE_ACCELERATION_DISABLED = "changed";
    expect(await snapshot()).not.toBe(third);
    await chmod(node, 0o644);
    expect(await snapshot()).toBeUndefined();
    await writeFile(adapter, "#!/bin/sh\n");
    expect(await snapshot()).toBeUndefined();
  } finally {
    restore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the runtime snapshot tracks every PATH entry, even an unknown name", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "control-path-"));
  const bin = path.join(directory, "bin");
  const file = path.join(bin, "unknown");
  const restore = isolateRuntime(bin);
  const snapshot = () => digestControlRuntime(new Set());
  try {
    const absent = await snapshot();
    await mkdir(bin);
    const empty = await snapshot();
    await writeFile(file, "one", { mode: 0o755 });
    const added = await snapshot();
    expect(await snapshot()).toBe(added);
    const replacement = path.join(directory, "replacement");
    await writeFile(replacement, "two", { mode: 0o755 });
    await rename(replacement, file);
    const replaced = await snapshot();
    await chmod(file, 0o644);
    const disabled = await snapshot();
    await rm(file);
    expect(await snapshot()).toBe(empty);
    expect(
      new Set([absent, empty, added, replaced, disabled, undefined]).size
    ).toBe(6);
  } finally {
    restore();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(runtimeInjection)(
  "%s prevents lookup and publication even when unchanged",
  async (variable) => {
    const original = process.env[variable];
    try {
      process.env[variable] = "external-module";
      expect(await digestControlRuntime(new Set())).toBeUndefined();
    } finally {
      if (original === undefined) {
        delete process.env[variable];
      } else {
        process.env[variable] = original;
      }
    }
  }
);

test("the authority inventory does not disclose the invocation to Git", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "control-git-"));
  const original = { ...process.env };
  try {
    await writeFile(
      path.join(directory, "git"),
      `#!/bin/sh
if test -n "$${CONTROL_INVOCATION}"; then printf visible; else printf hidden; fi
`,
      { mode: 0o755 }
    );
    process.env.PATH = directory;
    process.env[CONTROL_INVOCATION] = "marker";
    expect(await listRepositoryVerifierAuthorityIds(directory)).toEqual([
      "hidden",
    ]);
  } finally {
    process.env.PATH = original.PATH;
    if (original[CONTROL_INVOCATION] === undefined) {
      delete process.env[CONTROL_INVOCATION];
    } else {
      process.env[CONTROL_INVOCATION] = original[CONTROL_INVOCATION];
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["SIGTERM", "SIGKILL"])(
  "a marked child's %s matches the unmarked status",
  async (signal) => {
    const directory = await mkdtemp(path.join(tmpdir(), "control-signal-"));
    try {
      const codes: number[] = [];
      for (const marked of [false, true]) {
        const [result] = await runVerificationPhases(
          [
            {
              id: "signal",
              steps: [
                {
                  id: "self-signal",
                  command: [
                    process.execPath,
                    "-e",
                    `process.kill(process.pid, '${signal}')`,
                  ],
                  shareControlReports: marked ? true : undefined,
                },
              ],
            },
          ],
          { compact: true, logDirectory: directory }
        );
        codes.push(result.code);
      }
      expect(codes).toEqual([1, 1]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

const shortExchange = { maxBytes: 256, idleMs: 100, deadlineMs: 400 };
const loopback = "127.0.0.1";

test.each(["oversized", "stalled"])(
  "the %s request is closed without publishing",
  async (kind) => {
    const invocation = await startControlInvocation(shortExchange);
    const [port, token] = invocation.address.split(":");
    const socket = connect(Number(port), loopback);
    try {
      const closed = once(socket, "close", {
        signal: AbortSignal.timeout(1500),
      });
      const request = JSON.stringify([
        token,
        "group",
        "é".repeat(kind === "oversized" ? 150 : 5),
      ]);
      socket.resume();
      socket.write(kind === "oversized" ? `${request}\n` : request);
      await closed;
      expect(
        await exchangeControlReports(invocation.address, "group")
      ).toBeUndefined();
    } finally {
      socket.destroy();
      invocation.close();
    }
  }
);

test.each(["stalled", "trickling", "oversized"])(
  "the %s response declines the exchange without returning partial bytes",
  async (kind) => {
    let forcedClose = false;
    const server = createServer((socket) => {
      socket.resume();
      socket.on("error", () => socket.destroy());
      const watchdog = setTimeout(() => {
        forcedClose = true;
        socket.destroy();
      }, 1500);
      socket.once("close", () => clearTimeout(watchdog));
      socket.write('"partial');
      if (kind === "trickling") {
        const timer = setInterval(() => socket.write("a"), 20);
        socket.once("close", () => clearInterval(timer));
      } else if (kind === "oversized") {
        socket.end(`${"é".repeat(150)}"\n`);
      }
    });
    server.listen(0, loopback);
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("missing port");
      }
      expect(
        await exchangeControlReports(
          `${address.port}:abc`,
          "group",
          undefined,
          shortExchange
        )
      ).toBeNull();
      expect(forcedClose).toBe(false);
    } finally {
      server.close();
    }
  }
);

test("a closed invocation cannot seed its successor or overwrite published bytes", async () => {
  const first = await startControlInvocation();
  try {
    await exchangeControlReports(first.address, "group", "original");
    await exchangeControlReports(first.address, "group", "altered");
    expect(await exchangeControlReports(first.address, "group")).toBe(
      "original"
    );
  } finally {
    first.close();
  }
  const second = await startControlInvocation();
  try {
    await expect(
      exchangeControlReports(first.address, "group")
    ).rejects.toThrow();
    expect(
      await exchangeControlReports(second.address, "group")
    ).toBeUndefined();
  } finally {
    second.close();
  }
});

test("concurrent publishers both finish without replacing the winner", async () => {
  const invocation = await startControlInvocation();
  try {
    const publish = (text: string) =>
      exchangeControlReports(invocation.address, "group", text);
    await Promise.all([publish("first"), publish("second")]);
    const winner = await exchangeControlReports(invocation.address, "group");
    expect(winner === "first" || winner === "second").toBe(true);
  } finally {
    invocation.close();
  }
});

const credential = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/iu;
for (const bypass of [false, true]) {
  test(`control publication and lookup stay local with proxy bypass ${bypass}`, () => {
    const proxy = "http://127.0.0.1:1";
    const module = new URL(
      "../meta-conformance/control-invocation.ts",
      import.meta.url
    );
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `
      import { exchangeControlReports, startControlInvocation } from ${JSON.stringify(module.href)};
      const invocation = await startControlInvocation();
      try {
        const exchange = (text) => exchangeControlReports(invocation.address, "group", text);
        if (await exchange() !== undefined) throw Error("expected miss");
        await exchange("published");
        if (await exchange() !== "published") throw Error("expected hit");
      } finally { await invocation.close(); }
    `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          BUN_CONFIG_VERBOSE_FETCH: "curl",
          HTTP_PROXY: proxy,
          http_proxy: proxy,
          HTTPS_PROXY: proxy,
          ALL_PROXY: proxy,
          NO_PROXY: bypass ? "127.0.0.1" : undefined,
          no_proxy: undefined,
        },
      }
    );
    expect(child.status).toBe(0);
    expect(credential.test(child.stdout + child.stderr)).toBe(false);
  });
}

test("a marked multi-suite step hides the exchange from unrelated tests and their children", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "control-suites-"));
  try {
    const command = path.join(import.meta.dirname, "control-command.ts");
    const consumer = path.join(directory, "consumer.test.ts");
    await writeFile(
      consumer,
      `import { test } from "bun:test";
      import { controlReportEnvironment } from ${JSON.stringify(command)};
      test("consumer", () => {
        const child = Bun.spawnSync([process.execPath, "-e", "if (!process.env.${CONTROL_INVOCATION}) process.exit(1)"], {env: controlReportEnvironment()});
        if (child.exitCode !== 0) throw Error("control child missed the exchange");
      });`
    );
    const file = path.join(directory, "unrelated.test.ts");
    await writeFile(
      file,
      `import { test } from "bun:test";
      test("unrelated", () => {
        if (process.env.${CONTROL_INVOCATION}) throw Error("visible to test");
        const child = Bun.spawnSync([process.execPath, "-e", "if (process.env.${CONTROL_INVOCATION}) process.exit(1)"]);
        if (child.exitCode !== 0) throw Error("visible to child");
      });`
    );
    const [result] = await runVerificationPhases(
      [
        {
          id: "suite",
          steps: [
            {
              id: "unrelated",
              shareControlReports: true,
              command: [process.execPath, "test", consumer, file],
            },
          ],
        },
      ],
      { compact: true, logDirectory: directory }
    );
    expect(result.code).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CI dispatches the same projects and required certificates as local conformance", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conformance-routing-"));
  try {
    // Observe dispatch only. The real runs still have to pass in their jobs.
    await writeFile(
      path.join(directory, "bun"),
      `#!/bin/sh
case "$1" in
  tools/conformance/certification/validate-certification-discovery.ts) exit 0 ;;
  ./tools/run-nx.mjs) echo "$6" ;;
  tools/conformance/meta-conformance/negative-controls.ts) exit 0 ;;
  tools/conformance/harness/run.ts) echo "$3" ;;
  *) exit 91 ;;
esac
`,
      { mode: 0o755 }
    );
    const trace = (...args: string[]) => {
      const result = spawnSync(process.execPath, [conformance, ...args], {
        cwd: path.resolve(import.meta.dirname, "../../.."),
        env: { ...process.env, PATH: `${directory}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim().split(TRACE_SEPARATOR);
    };
    const local = trace();
    const groups = [
      "memory-targets",
      "durable-targets",
      ...LIVE_CONTROL_PARTITIONS,
    ];
    const ci = groups.flatMap((name) => trace("--ci-partition", name));
    expect(ci.toSorted()).toEqual(local.toSorted());
    expect(new Set(ci).size).toBe(ci.length);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("the conformance lane fails when the negative-control gate fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "tuvren-gate-exit-"));
  try {
    const manifestDir = path.join(directory, "tools/conformance/certification");
    await mkdir(manifestDir, { recursive: true });
    await writeFile(
      path.join(manifestDir, "certified-projects.json"),
      JSON.stringify({ projects: ["fixture"] })
    );
    const fakeBun = path.join(directory, "bun");
    await writeFile(
      fakeBun,
      `#!/bin/sh
case "$1" in
  tools/conformance/meta-conformance/negative-controls.ts) exit 23 ;;
  *) exit 0 ;;
esac
`
    );
    await chmod(fakeBun, 0o755);
    const result = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../../scripts/conformance.ts")],
      {
        cwd: directory,
        env: { ...process.env, PATH: `${directory}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      }
    );
    expect(result.status).toBe(23);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the conformance lane propagates a required profile harness failure", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "tuvren-certificate-exit-")
  );
  try {
    const manifestDir = path.join(directory, "tools/conformance/certification");
    await mkdir(manifestDir, { recursive: true });
    await writeFile(
      path.join(manifestDir, "certified-projects.json"),
      JSON.stringify({
        projects: ["fixture"],
        inventory: [
          {
            project: "fixture",
            adapter: "fixture/adapter.json",
            state: "pass",
          },
        ],
        certified: [{ project: "fixture", profile: "fixture.memory" }],
      })
    );
    const fixtureDirectory = path.join(directory, "fixture");
    await mkdir(fixtureDirectory);
    const packetPath = path.join(fixtureDirectory, "packet.json");
    const profilesPath = path.join(fixtureDirectory, "profiles.json");
    await writeFile(
      profilesPath,
      JSON.stringify({
        profiles: [
          {
            profileId: "fixture.memory",
            requiredCapabilities: ["fixture.store"],
            claimIds: ["fixture.claim"],
            faultPoints: [],
            negativeControls: [],
            requiredEvidence: [],
          },
        ],
      })
    );
    await writeFile(
      packetPath,
      JSON.stringify({ certificationProfiles: profilesPath })
    );
    await writeFile(
      path.join(fixtureDirectory, "adapter.json"),
      JSON.stringify({
        adapterId: "fixture",
        implementationId: "fixture",
        language: "typescript",
        boundary: "kernel",
        protocol: {
          name: "tuvren.conformance-adapter",
          version: "0.2.0",
          transport: "json-rpc-2.0-stdio",
        },
        command: ["bun"],
        capabilities: ["fixture.store"],
        authorityPackets: [packetPath],
        profiles: ["fixture.memory"],
        suiteId: "fixture.suite",
        suiteVersion: "0.1.0",
      })
    );
    const fakeBun = path.join(directory, "bun");
    await writeFile(
      fakeBun,
      `#!/bin/sh
case "$1" in
  tools/conformance/meta-conformance/negative-controls.ts) test -n "$${CONTROL_INVOCATION}" || exit 92 ;;
  tools/conformance/harness/run.ts) test -z "$${CONTROL_INVOCATION}" || exit 93; exit 27 ;;
  *) test -z "$${CONTROL_INVOCATION}" || exit 94 ;;
esac
`
    );
    await chmod(fakeBun, 0o755);
    const [result] = await runVerificationPhases(
      [
        {
          id: "conformance",
          steps: [
            {
              id: "certificate",
              shareControlReports: true,
              command: [
                process.execPath,
                "-e",
                `process.chdir(${JSON.stringify(directory)}); process.env.PATH = process.cwd() + ':' + process.env.PATH; await import(${JSON.stringify(conformance)})`,
              ],
            },
          ],
        },
      ],
      { compact: true, logDirectory: directory }
    );
    expect(result.code).toBe(27);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
