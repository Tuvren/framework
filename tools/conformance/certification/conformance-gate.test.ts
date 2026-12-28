import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createKernelVerificationPhases } from "../../scripts/verify-kernel.ts";
import {
  createVerificationPhases,
  runVerificationPhases,
} from "../../scripts/verify.ts";
import {
  exchangeControlReports,
  startControlInvocation,
} from "../meta-conformance/control-invocation.ts";
import { NEGATIVE_CONTROL_PORTS } from "../meta-conformance/negative-control-config.ts";
import { selectControlConfigs } from "../meta-conformance/negative-controls.ts";
import { controlReportCommand } from "./control-command.ts";

const fixture = path.join(import.meta.dirname, "fixtures/control-trace.ts");
const conformance = path.resolve(
  import.meta.dirname,
  "../../scripts/conformance.ts"
);

interface Trace {
  selected: string[];
  executed: string[];
}

const readTrace = async (file: string): Promise<Trace[]> =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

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
        expect(shared.flatMap(({ executed }) => executed).toSorted()).toEqual(
          all.toSorted()
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("control reuse invalidates changed inputs and isolates destructive examples", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "control-matrix-"));
  try {
    const file = path.join(directory, "trace");
    const results = await runVerificationPhases(
      [
        {
          id: "matrix",
          steps: [
            {
              id: "inputs",
              command: [process.execPath, fixture, file, "matrix"],
              shareControlReports: true,
            },
          ],
        },
      ],
      { compact: true, logDirectory: directory }
    );
    expect(results[0].code).toBe(0);
    const traces = await readTrace(file);
    expect(traces.map(({ executed }) => executed.length)).toEqual([
      4, 4, 4, 4, 4, 4, 4, 4, 0, 4, 4, 0,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a closed invocation cannot seed its successor or overwrite published bytes", async () => {
  const first = startControlInvocation();
  try {
    await exchangeControlReports(first.address, "group", "original");
    await expect(
      exchangeControlReports(first.address, "group", "altered")
    ).rejects.toThrow("409");
    expect(await exchangeControlReports(first.address, "group")).toBe(
      "original"
    );
  } finally {
    await first.close();
  }
  const second = startControlInvocation();
  try {
    await expect(
      exchangeControlReports(first.address, "group")
    ).rejects.toThrow();
    expect(
      await exchangeControlReports(second.address, "group")
    ).toBeUndefined();
  } finally {
    await second.close();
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
  tools/conformance/harness/run.ts) exit 27 ;;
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
    expect(result.status).toBe(27);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
