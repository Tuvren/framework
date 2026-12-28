import { deepStrictEqual, equal } from "node:assert/strict";
import { appendFile } from "node:fs/promises";

import type { NegativeControlPortConfig } from "../../meta-conformance/negative-control-config.ts";
import {
  runControlSelection,
  selectControlConfigs,
} from "../../meta-conformance/negative-controls.ts";
import {
  controlReportCommand,
  controlReportEnvironment,
} from "../control-command.ts";

Object.assign(process.env, controlReportEnvironment());

const [trace, ...command] = process.argv.slice(2);

const exercise = async (args: string[], change = "") => {
  const selection = structuredClone(selectControlConfigs(args.slice(1)));
  if (change === "configuration") {
    selection.configs[0].capabilities = ["changed"];
  }
  const executed: string[] = [];
  const identity = (config: NegativeControlPortConfig) =>
    `${config.profile}:${config.controlAdapter}`;
  const { reports, checkInputs, publish } = await runControlSelection(
    selection,
    (config) => {
      executed.push(identity(config));
      return Promise.resolve({
        control: {
          adapter: config.controlAdapter,
          status: "pass",
          postBaseline: { status: "pass" },
        },
        counted: true,
        findings: [],
        manifest: "fixture",
        mode: "enforcing",
        mutantAdapter: config.mutantAdapter,
        mutants: [],
        notRun: [],
        packet: config.packet,
        port: config.port,
        profile: config.profile,
        totals: {
          activated: 0,
          killed: 0,
          unsupported: 0,
          survived: 0,
          invalid: 0,
          equivalent: 0,
        },
      });
    },
    (configs) => {
      const duringRun =
        executed.length > 0 && configs[0].profile === "kernel.memory";
      const runtime = change === "unresolved" ? undefined : "fixture";
      const runtimeChanged =
        change === "other-runtime" || (change === "runtime-drift" && duringRun);
      return Promise.resolve({
        adapters: configs.map(({ controlAdapter }) => ({
          adapter: controlAdapter,
          adapterManifest: change === "adapter" ? change : controlAdapter,
          implementation: change === "implementation" ? change : controlAdapter,
        })),
        mutantManifests: configs.map(({ controlAdapter, mutantAdapter }) => ({
          adapter: controlAdapter,
          digest: change === "mutant" ? change : mutantAdapter,
        })),
        runtime: runtimeChanged ? "other" : runtime,
        rustSources: change === "rust" ? change : undefined,
        verifierDigests: {
          catalogs: "",
          controls: "",
          fixtures: "",
          packet: "",
          plans: "",
          profiles: "",
          harness:
            change === "source" || (change === "source-drift" && duringRun)
              ? change
              : "",
          verifierAuthority: change === "authority" ? change : "",
        },
      });
    }
  );
  const gateFailures: string[] = [];
  for (const group of selection.groups) {
    await checkInputs(group, gateFailures);
  }
  const selected = selection.configs.map(identity);
  deepStrictEqual(
    reports.map((report) => `${report.profile}:${report.control.adapter}`),
    selected
  );
  for (const report of reports) {
    equal(report.control.postBaseline?.status, "pass");
    report.control.postBaseline.status = "fail";
  }
  if (gateFailures.length === 0) {
    await publish();
  }
  const result = { selected, executed };
  if (change.endsWith("-drift")) {
    await appendFile(trace, `${JSON.stringify({ ...result, gateFailures })}\n`);
  } else {
    deepStrictEqual(gateFailures, []);
    await appendFile(trace, `${JSON.stringify(result)}\n`);
  }
};

if (command[0] === "runtime-drift") {
  const args = controlReportCommand("bundle", "unused");
  await exercise(args, "runtime-drift");
  await exercise(args);
  await exercise(args);
  await exercise(args, "other-runtime");
} else if (command[0] === "source-drift") {
  await exercise(controlReportCommand("bundle", "unused"), "source-drift");
} else if (command[0] === "matrix") {
  const args = [
    "controls",
    "--profile",
    "kernel.memory",
    "--report-out",
    "unused",
  ];
  for (const change of [
    "",
    "implementation",
    "configuration",
    "adapter",
    "mutant",
    "source",
    "rust",
    "authority",
    "unresolved",
    "unresolved",
    "",
  ]) {
    await exercise(args, change);
  }
  await exercise([...args, "--concurrency", "2"]);
  await exercise([
    ...args,
    "--mutant",
    "kernel.rewind-completed-step-on-recovery",
  ]);
  await exercise(args);
} else if (command[0] === "test") {
  for (const file of command.slice(1)) {
    if (file.endsWith("/bundle-contract.test.ts")) {
      await exercise(controlReportCommand("bundle", "bundle.json"));
    } else if (file.endsWith("/durable-bundle-contract.test.ts")) {
      await exercise(controlReportCommand("durable", "durable.json"));
    }
  }
} else {
  await exercise(command);
}
