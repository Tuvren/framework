import { expect, test } from "bun:test";

import {
  controlOutcomes,
  controlRunId,
  matchesControlRun,
} from "./control-link.ts";
import type { VerifierDigests } from "./provenance.ts";

const verifierDigests: VerifierDigests = {
  harness: "h",
  packet: "p",
  plans: "pl",
  catalogs: "c",
  fixtures: "f",
  profiles: "pr",
  controls: "co",
  verifierAuthority: "v",
};
const typescript = {
  adapter: "typescript",
  adapterManifest: "ts-manifest",
  implementation: "ts-identity",
};
const rust = {
  adapter: "rust",
  adapterManifest: "rust-manifest",
  implementation: "rust-identity",
};
const profile = "kernel.memory";
const expected = {
  ...typescript,
  profile,
  verifierDigests,
  negativeControls: ["a", "b"],
  scopedControls: ["a", "b"],
  semanticAssertions: ["detector"],
  conditionalAssertions: ["worker"],
};

const report = (
  adapter: string,
  outcomes: string[] = ["killed", "killed"],
  branch = "worker"
) => ({
  control: {
    adapter,
    status: "pass",
    conditionalAssertions: [
      { assertionId: branch, status: "pass", when: "applied" },
    ],
    postBaseline: {
      status: "pass",
      conditionalAssertions: [
        { assertionId: branch, status: "pass", when: "applied" },
      ],
    },
  },
  counted: true,
  findings: [],
  mode: "enforcing",
  notRun: [],
  profile,
  mutants: outcomes.map((outcome, index) => ({
    mutantId: index === 0 ? "a" : "b",
    kind: "implementation",
    outcome,
    activated: outcome === "killed",
    designatedFailures: outcome === "killed" ? ["detector"] : [],
    designatedAssertionsEvaluated: ["detector"],
    ...(outcome === "unsupported" ? { reason: "not implemented" } : {}),
  })),
});

const document = async (reports: ReturnType<typeof report>[]) => {
  const identity = {
    profile,
    status: "pass" as const,
    verifierDigests,
    adapters: [typescript, rust],
    outcomes: controlOutcomes(reports),
  };
  return {
    reports,
    controlRun: { ...identity, id: await controlRunId(identity) },
  };
};

test("only the matching implementation's report and kills satisfy its link", async () => {
  for (const outcome of ["invalid", "unsupported", "survived"]) {
    const data = await document([
      report(typescript.adapter),
      report(rust.adapter, ["killed", outcome]),
    ]);
    expect(await matchesControlRun(data, expected)).toBe(data.controlRun.id);
    expect(
      await matchesControlRun(data, { ...expected, ...rust })
    ).toBeUndefined();
  }
  const borrowed = await document([
    report(typescript.adapter, ["killed", "survived"]),
    report(rust.adapter),
  ]);
  expect(await matchesControlRun(borrowed, expected)).toBeUndefined();
  const missing = await document([report(rust.adapter)]);
  expect(await matchesControlRun(missing, expected)).toBeUndefined();
  const duplicate = await document([
    report(typescript.adapter),
    report(typescript.adapter),
  ]);
  expect(await matchesControlRun(duplicate, expected)).toBeUndefined();
});

test("a report with an evaluated designated assertion that did not fail links only when the profile does not require every designated failure", async () => {
  const partial = report(typescript.adapter);
  for (const mutant of partial.mutants) {
    mutant.designatedAssertionsEvaluated = ["detector", "second"];
  }
  const data = await document([partial, report(rust.adapter)]);
  expect(await matchesControlRun(data, expected)).toBe(data.controlRun.id);
  expect(
    await matchesControlRun(data, {
      ...expected,
      everyDesignatedMustFail: true,
    })
  ).toBeUndefined();
  const full = report(typescript.adapter);
  for (const mutant of full.mutants) {
    mutant.designatedAssertionsEvaluated = ["detector", "second"];
    mutant.designatedFailures = ["detector", "second"];
  }
  const complete = await document([full, report(rust.adapter)]);
  expect(
    await matchesControlRun(complete, {
      ...expected,
      everyDesignatedMustFail: true,
    })
  ).toBe(complete.controlRun.id);
});

test("per-implementation control runs select only their own report", async () => {
  const tsReport = report(typescript.adapter);
  const rustReport = report(rust.adapter, ["killed", "unsupported"]);
  const tsIdentity = {
    profile,
    status: "pass" as const,
    verifierDigests,
    adapters: [typescript],
    outcomes: controlOutcomes([tsReport]),
  };
  const rustIdentity = {
    profile,
    status: "fail" as const,
    verifierDigests,
    adapters: [rust],
    outcomes: controlOutcomes([rustReport]),
  };
  const data = {
    reports: [tsReport, rustReport],
    controlRuns: [
      { ...tsIdentity, id: await controlRunId(tsIdentity) },
      { ...rustIdentity, id: await controlRunId(rustIdentity) },
    ],
  };
  expect(await matchesControlRun(data, expected)).toBe(
    await controlRunId(tsIdentity)
  );
  expect(
    await matchesControlRun(data, { ...expected, ...rust })
  ).toBeUndefined();
  expect(
    await matchesControlRun(
      { ...data, controlRuns: [...data.controlRuns, data.controlRuns[0]] },
      expected
    )
  ).toBeUndefined();
});

test("links are bound to identity, manifest, profile, authority and both baselines", async () => {
  const data = await document([
    report(typescript.adapter),
    report(rust.adapter),
  ]);
  expect(await matchesControlRun(data, expected)).toBe(data.controlRun.id);
  for (const changed of [
    { ...expected, adapter: "other" },
    { ...expected, implementation: "memory-substitution" },
    { ...expected, adapterManifest: "other" },
    { ...expected, profile: "kernel.process-crash" },
    ...Object.keys(verifierDigests).map((key) => ({
      ...expected,
      verifierDigests: { ...verifierDigests, [key]: "changed" },
    })),
  ]) {
    expect(await matchesControlRun(data, changed)).toBeUndefined();
  }
  const noPost = report(typescript.adapter);
  Reflect.deleteProperty(noPost.control, "postBaseline");
  expect(
    await matchesControlRun(await document([noPost]), expected)
  ).toBeUndefined();
  const failedPost = report(typescript.adapter);
  failedPost.control.postBaseline.status = "fail";
  expect(
    await matchesControlRun(await document([failedPost]), expected)
  ).toBeUndefined();
  const tampered = await document([report(typescript.adapter)]);
  tampered.reports[0]?.mutants.pop();
  expect(await matchesControlRun(tampered, expected)).toBeUndefined();
});

test("the observed selected branch must pass on both baselines; the other branch is unnecessary", async () => {
  for (const branch of ["worker", "shared"]) {
    const data = await document([
      report(typescript.adapter, ["killed", "killed"], branch),
    ]);
    expect(
      await matchesControlRun(data, {
        ...expected,
        conditionalAssertions: [branch],
      })
    ).toBe(data.controlRun.id);
    expect(
      await matchesControlRun(data, {
        ...expected,
        conditionalAssertions: [branch === "worker" ? "shared" : "worker"],
      })
    ).toBeUndefined();
  }
});

test("only published testkit links require an in-process control statement", async () => {
  const own = report(typescript.adapter);
  const data = await document([own]);
  expect(await matchesControlRun(data, expected)).toBe(data.controlRun.id);
  expect(
    await matchesControlRun(data, { ...expected, publishedTestkit: true })
  ).toBeUndefined();
  const inProcess = {
    ...own,
    control: { ...own.control, execution: "in-process" },
  };
  const disclosed = await document([inProcess]);
  expect(
    await matchesControlRun(disclosed, { ...expected, publishedTestkit: true })
  ).toBe(disclosed.controlRun.id);
});

test("published linkage rejects killed reports without activation or required controls", async () => {
  const own = report(typescript.adapter);
  const control = { ...own.control, execution: "in-process" };
  const unactivated = {
    ...own,
    control,
    mutants: own.mutants.map((mutant) => ({ ...mutant, activated: false })),
  };
  const missing = { ...own, control, mutants: own.mutants.slice(0, 1) };
  const published = { ...expected, publishedTestkit: true };
  expect(
    await matchesControlRun(await document([unactivated]), published)
  ).toBeUndefined();
  expect(
    await matchesControlRun(await document([missing]), published)
  ).toBeUndefined();
});
