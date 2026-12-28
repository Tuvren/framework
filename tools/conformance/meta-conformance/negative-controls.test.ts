/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import type {
  ConformanceCheckResult,
  ConformanceFailureClassification,
} from "../../scripts/lib/conformance-contract.ts";
import { CERTIFICATION_MANIFEST_PATH } from "../certification/certification-manifest.ts";
import {
  CERTIFICATION_SCHEMA_PATHS,
  loadCertificationAuthorityInput,
} from "../certification/schema-validation.ts";
import { createMemoryAuthoritySource } from "../harness/core/authority-source.ts";
import { requiresEveryDesignatedFailure } from "../harness/core/negative-controls.ts";
import { createRepositoryAuthoritySource } from "../harness/node-authority-source.ts";
import { runControlBatches } from "./control-batches.ts";
import type { NegativeControlPortConfig } from "./negative-control-config.ts";
import {
  baselinesCoverKills,
  checkFleetGate,
  classifyMutantRun,
  readNegativeControlManifestFromAuthority,
  runBranchControl,
  runNegativeControls,
} from "./negative-controls.ts";
import type {
  HarnessRun,
  MutantReport,
  NegativeControlReport,
} from "./negative-controls.ts";

const FIXTURE_ADAPTER = nodePath.resolve(
  import.meta.dirname,
  "fixtures/synthetic-mutant-adapter.ts"
);
const MUTANT_ENV = "SYNTHETIC_NEGATIVE_CONTROL_MUTANT";
const ADAPTER_REPLAY = /--adapter (\S+) /u;
const CHECK_ID_SUFFIX = /\.\d+\.[A-Za-z]+$/u;
const ALPHA = "synthetic.alpha_check.1.resultField";
const BETA = "synthetic.beta_check.1.resultField";
const GAMMA = "synthetic.gamma_check.1.resultField";

let directory = "";
let logDirectory = "";

const fieldCheck = (field: string, equals: number, capability?: string) => ({
  assertions: [{ equals, field: `$.${field}`, kind: "resultField" }],
  ...(capability === undefined ? {} : { capabilities: [capability] }),
  checkId: `synthetic.${field}_check`,
  evidence: [field],
  operation: `synthetic.${field}`,
});

const implementation = (mutantId: string, designated: string[]) => ({
  activation: { precondition: "synthetic", signal: `${mutantId}.entered` },
  claimIds: ["synthetic.claim"],
  designatedAssertions: designated,
  kind: "implementation",
  mutantId,
  profiles: ["synthetic.profile"],
  rule: "synthetic",
});

const adapterManifest = (adapterId: string, extra: string[]) => ({
  adapterId,
  authorityPackets: [nodePath.join(directory, "packet.json")],
  boundary: "shared",
  capabilities: ["synthetic.core"],
  command: ["bun", FIXTURE_ADAPTER, "--adapter-id", adapterId, ...extra],
  implementationId: adapterId,
  language: "typescript",
  protocol: {
    name: "tuvren.conformance-adapter",
    transport: "json-rpc-2.0-stdio",
    version: "0.1.0",
  },
  suiteId: "tuvren.synthetic",
  suiteVersion: "0.1.0",
});

let report: NegativeControlReport;
let brokenReport: NegativeControlReport;

test("branch controls execute and grade only selected conditional checks", async () => {
  const alpha = fieldCheck("alpha", 1);
  const plan = await writeJson("branch-plan.json", {
    applicability: { capabilities: ["synthetic.core"] },
    checks: [
      {
        ...alpha,
        assertions: [
          ...alpha.assertions,
          {
            kind: "resultField",
            field: "$.alpha",
            equals: 1,
            when: { path: "$.result.alpha", equals: 1 },
          },
        ],
      },
      fieldCheck("beta", 2),
    ],
    packetId: "tuvren.synthetic",
    planId: "tuvren.branch",
    planVersion: "0.1.0",
  });
  const packet = await writeJson("branch-packet.json", {
    conformancePlans: [
      { path: plan, planId: "tuvren.branch", planVersion: "0.1.0" },
    ],
    packetId: "tuvren.synthetic",
  });
  const adapter = await writeJson(
    "branch-adapter.json",
    adapterManifest("branch", ["--broken-field", "beta"])
  );
  const branchConfig = {
    ...config(nodePath.join(directory, "adapter.json")),
    packet,
  };
  const result = await runBranchControl(
    branchConfig,
    adapter,
    ["synthetic.alpha_check"],
    nodePath.join(directory, "selected"),
    {}
  );
  expect(result.status).toBe("pass");
  expect(result.conditionalAssertions).toHaveLength(1);
  expect(result.conditionalAssertions[0]).toMatchObject({
    status: "pass",
    when: "applied",
  });
  const all = await runBranchControl(
    branchConfig,
    adapter,
    ["synthetic.alpha_check", "synthetic.beta_check"],
    nodePath.join(directory, "both"),
    {}
  );
  expect(all.status).toBe("fail");
}, 30_000);

const writeJson = async (name: string, value: unknown): Promise<string> => {
  const file = nodePath.join(directory, name);
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
};

const config = (controlAdapter: string): NegativeControlPortConfig => ({
  activationOperation: "synthetic.mutant.activation",
  controlAdapter,
  mutantAdapter: nodePath.join(directory, "adapter-mutant.json"),
  mutantEnv: MUTANT_ENV,
  packet: nodePath.join(directory, "packet.json"),
  port: "synthetic",
  profile: "synthetic.profile",
});

const mutant = (mutantId: string): MutantReport => {
  const entry = report.mutants.find((item) => item.mutantId === mutantId);
  if (entry === undefined) {
    throw new Error(`report omits ${mutantId}`);
  }
  return entry;
};

beforeAll(async () => {
  directory = await mkdtemp(nodePath.join(tmpdir(), "tuvren-negative-"));
  const plan = await writeJson("plan.json", {
    applicability: { capabilities: ["synthetic.core"] },
    checks: [
      fieldCheck("alpha", 1),
      fieldCheck("beta", 2),
      fieldCheck("gamma", 3, "synthetic.missing"),
    ],
    packetId: "tuvren.synthetic",
    planId: "tuvren.synthetic.plan",
    planVersion: "0.1.0",
  });
  const manifest = await writeJson("negative-controls.json", {
    controls: [
      implementation("synthetic.crash-at-startup", [ALPHA]),
      implementation("synthetic.wrong-alpha", [ALPHA]),
      implementation("synthetic.dormant", [ALPHA]),
      implementation("synthetic.beta-only", [ALPHA]),
      implementation("synthetic.alpha-and-beta", [ALPHA]),
      implementation("synthetic.gamma-gated", [GAMMA]),
      {
        activation: {
          precondition: "synthetic",
          signal: "synthetic.instrumentation.entered",
        },
        claimIds: ["synthetic.claim"],
        expectedRejection: "missing_fault_activation",
        kind: "instrumentation",
        mutantId: "synthetic.instrumentation",
        profiles: ["synthetic.profile"],
        rule: "synthetic",
      },
      {
        ...implementation("synthetic.other-profile", [ALPHA]),
        profiles: ["synthetic.other"],
      },
    ],
  });
  await writeJson("packet.json", {
    conformancePlans: [
      { path: plan, planId: "tuvren.synthetic.plan", planVersion: "0.1.0" },
    ],
    negativeControlManifest: manifest,
    packetId: "tuvren.synthetic",
  });
  const control = await writeJson(
    "adapter.json",
    adapterManifest("synthetic", [])
  );
  const broken = await writeJson(
    "adapter-broken.json",
    adapterManifest("synthetic", ["--broken"])
  );
  await writeJson(
    "adapter-mutant.json",
    adapterManifest("synthetic-mutant", ["--mutant-env", MUTANT_ENV])
  );
  const brokenMutant = await writeJson(
    "adapter-mutant-broken.json",
    adapterManifest("synthetic-mutant", [
      "--broken",
      "--mutant-env",
      MUTANT_ENV,
    ])
  );
  logDirectory = nodePath.join(directory, "verification-logs");
  report = await runNegativeControls(config(control), { logDirectory });
  brokenReport = await runNegativeControls(
    { ...config(broken), mutantAdapter: brokenMutant },
    { logDirectory }
  );
}, 120_000);

afterAll(async () => {
  if (directory.length > 0) {
    await rm(directory, { force: true, recursive: true });
  }
});

describe("negative-control runner", () => {
  test("in-memory negative-control selection authority matches the Node driver", async () => {
    const packetPath = nodePath.join(directory, "packet.json");
    const manifestPath = nodePath.join(directory, "negative-controls.json");
    const paths = [
      ...Object.values(CERTIFICATION_SCHEMA_PATHS),
      packetPath,
      manifestPath,
    ];
    const memory = createMemoryAuthoritySource(
      Object.fromEntries(
        await Promise.all(
          paths.map(async (path) => [path, await readFile(path, "utf-8")])
        )
      )
    );
    const memoryInput = await loadCertificationAuthorityInput(memory);
    const nodeInput = await loadCertificationAuthorityInput(
      createRepositoryAuthoritySource()
    );

    await expect(
      readNegativeControlManifestFromAuthority(packetPath, memoryInput)
    ).resolves.toEqual(
      await readNegativeControlManifestFromAuthority(packetPath, nodeInput)
    );
  });

  test("the fleet gate reads the certification manifest only through injected authority", async () => {
    const schemaEntries = await Promise.all(
      Object.values(CERTIFICATION_SCHEMA_PATHS).map(
        async (schemaPath) =>
          [schemaPath, await readFile(schemaPath, "utf-8")] as const
      )
    );
    const memoryInput = async (manifest: unknown) =>
      await loadCertificationAuthorityInput(
        createMemoryAuthoritySource({
          ...Object.fromEntries(schemaEntries),
          [CERTIFICATION_MANIFEST_PATH]: `${JSON.stringify(manifest)}\n`,
        })
      );

    // The memory manifest diverges from the valid checked-in repository
    // manifest: a certified project whose inventory state is not pass is
    // invalid. If the gate reread repository authority mid-flow, this would
    // resolve instead of rejecting.
    await expect(
      checkFleetGate(
        [],
        [],
        await memoryInput({
          certified: [
            { profile: "memory.only", project: "memory-only-project" },
          ],
          inventory: [
            {
              adapter: "memory/adapter.json",
              project: "memory-only-project",
              state: "fail",
            },
          ],
          projects: ["memory-only-project"],
        })
      )
    ).rejects.toThrow("certified project memory-only-project");

    // When memory authority omits the manifest entirely, the gate must
    // surface the memory miss rather than falling back to the repository.
    const schemasOnly = await loadCertificationAuthorityInput(
      createMemoryAuthoritySource(Object.fromEntries(schemaEntries))
    );
    await expect(checkFleetGate([], [], schemasOnly)).rejects.toThrow(
      CERTIFICATION_MANIFEST_PATH
    );

    // A valid divergent memory manifest is consumed cleanly.
    await expect(
      checkFleetGate(
        [],
        [],
        await memoryInput({ certified: [], inventory: [], projects: [] })
      )
    ).resolves.toEqual([]);
  });

  test("requires configured reasons for unsupported mutants", async () => {
    for (const reason of [
      undefined,
      "synthetic port has no reproduction; not run",
    ]) {
      const limited = await runNegativeControls(
        {
          ...config(nodePath.join(directory, "adapter.json")),
          mutants: [],
          ...(reason === undefined
            ? {}
            : { unsupportedReasons: { "synthetic.wrong-alpha": reason } }),
        },
        { logDirectory, mutants: ["synthetic.wrong-alpha"] }
      );
      expect(limited.mutants[0]).toMatchObject({
        outcome: reason === undefined ? "invalid" : "unsupported",
        reason:
          reason ??
          "mutant is not supported and has no recorded per-port reason",
      });
    }
  });

  test("rejects a changed mutant configuration before running controls", async () => {
    const mismatch = await writeJson(
      "adapter-mutant-mismatch.json",
      adapterManifest("synthetic-mutant", [
        "--broken",
        "--mutant-env",
        MUTANT_ENV,
      ])
    );
    const result = await runNegativeControls(
      {
        ...config(nodePath.join(directory, "adapter.json")),
        mutantAdapter: mismatch,
      },
      { logDirectory }
    );
    expect(result.counted).toBe(false);
    expect(result.findings.join(" ")).toContain("differ in configuration");
    expect(result.mutants).toEqual([]);
  });

  test("rejects a profile that omits a tagged manifest control", async () => {
    const profiles = await writeJson("profiles-omitting-control.json", {
      profiles: [
        {
          profileId: "synthetic.profile",
          requiredCapabilities: ["synthetic.core"],
          claimIds: [],
          faultPoints: [],
          negativeControls: [
            "synthetic.crash-at-startup",
            "synthetic.dormant",
            "synthetic.beta-only",
            "synthetic.alpha-and-beta",
            "synthetic.gamma-gated",
            "synthetic.instrumentation",
          ],
          requiredEvidence: [],
        },
      ],
    });
    const originalPacket: unknown = JSON.parse(
      await readFile(nodePath.join(directory, "packet.json"), "utf8")
    );
    if (
      typeof originalPacket !== "object" ||
      originalPacket === null ||
      Array.isArray(originalPacket)
    ) {
      throw new TypeError("expected a synthetic packet");
    }
    const packet = await writeJson("packet-omitting-control.json", {
      ...originalPacket,
      certificationProfiles: profiles,
      undetectedRegisters: {
        "synthetic.profile":
          "spec/conformance/kernel/kernel-persistent-reopen-undetected.json",
      },
    });
    await expect(
      runNegativeControls(
        { ...config(nodePath.join(directory, "adapter.json")), packet },
        { logDirectory, mutants: ["synthetic.wrong-alpha"] }
      )
    ).rejects.toThrow(
      "synthetic.profile negative-control inventory mismatch: synthetic.wrong-alpha"
    );
  });

  test("counts mutants only after both unmutated baselines pass", () => {
    expect(report.control.status).toBe("pass");
    expect(report.control.postBaseline?.status).toBe("pass");
    expect(report.counted).toBe(true);
    expect(report.findings).toEqual([]);
  });

  test("both baselines must pass each actual detector and rejection check", () => {
    const check = {
      checkId: "synthetic.alpha_check",
      status: "pass" as const,
      assertionResults: [{ assertionId: ALPHA, status: "pass" as const }],
    };
    const evidence = {
      boundary: "shared",
      checkResults: [check],
      implementationId: "synthetic",
      language: "typescript",
      status: "pass" as const,
      suiteId: "tuvren.synthetic",
      suiteVersion: "0.1.0",
      summary: { failedChecks: 0, passedChecks: 1, totalChecks: 1 },
    };
    const kill = mutant("synthetic.wrong-alpha");
    expect(baselinesCoverKills(evidence, evidence, [kill])).toBe(true);
    expect(
      baselinesCoverKills(evidence, evidence, [
        { ...kill, designatedAssertionsEvaluated: [ALPHA, BETA] },
      ])
    ).toBe(false);
    expect(
      baselinesCoverKills(evidence, { ...evidence, checkResults: [] }, [kill])
    ).toBe(false);
    expect(
      baselinesCoverKills({ ...evidence, checkResults: [] }, evidence, [kill])
    ).toBe(false);
    expect(
      baselinesCoverKills(
        evidence,
        {
          ...evidence,
          checkResults: [
            {
              ...check,
              assertionResults: [
                { ...check.assertionResults[0], when: "not_applied" as const },
              ],
            },
          ],
        },
        [kill]
      )
    ).toBe(false);
    const rejection = {
      ...kill,
      designatedFailures: [],
      detectionChecks: [check.checkId],
    };
    expect(baselinesCoverKills(evidence, evidence, [rejection])).toBe(true);
    expect(
      baselinesCoverKills(evidence, { ...evidence, checkResults: [] }, [
        rejection,
      ])
    ).toBe(false);
  });

  test("classifies a mutant that crashes at startup as invalid", () => {
    expect(mutant("synthetic.crash-at-startup")).toMatchObject({
      activated: false,
      outcome: "invalid",
    });
  });

  test("kills an activated mutant whose designated assertion fails", () => {
    expect(mutant("synthetic.wrong-alpha")).toMatchObject({
      activated: true,
      collateral: { assertions: [], count: 0 },
      designatedFailures: [ALPHA],
      outcome: "killed",
    });
  });

  test("does not count a mutant that never activated", () => {
    const dormant = mutant("synthetic.dormant");

    expect(dormant.activated).toBe(false);
    expect(dormant.outcome).not.toBe("killed");
    expect(dormant.outcome).not.toBe("survived");
  });

  test("lists failures outside the designated set as collateral, never as kills", () => {
    expect(mutant("synthetic.beta-only")).toMatchObject({
      activated: true,
      collateral: { count: 1 },
      designatedFailures: [],
      outcome: "survived",
    });
    expect(
      mutant("synthetic.beta-only").collateral.assertions.map(
        ({ assertionId }) => assertionId
      )
    ).toEqual([BETA]);
    expect(mutant("synthetic.alpha-and-beta")).toMatchObject({
      collateral: { count: 1 },
      designatedFailures: [ALPHA],
      outcome: "killed",
    });
  });

  test("classifies a capability gap on every designated check as invalid", () => {
    expect(mutant("synthetic.gamma-gated").outcome).toBe("invalid");
  });

  test("never counts an instrumentation control as killed without the expected runner rejection", () => {
    const instrumentation = mutant("synthetic.instrumentation");

    expect(instrumentation.activated).toBe(true);
    expect(instrumentation.outcome).not.toBe("killed");
    expect(instrumentation.reason).toContain("missing_fault_activation");
  });

  test("does not run a control outside the configured profile", () => {
    expect(mutant("synthetic.other-profile")).toMatchObject({
      activated: false,
      outcome: "unsupported",
    });
  });

  test("totals each outcome once per mutant", () => {
    expect(report.totals).toEqual({
      activated: 4,
      equivalent: 0,
      invalid: 3,
      killed: 2,
      survived: 2,
      unsupported: 1,
    });
  });

  test("retains failure artifacts whose replays outlive the work directory", async () => {
    const killed = mutant("synthetic.wrong-alpha");
    const mutantAdapter = nodePath.join(directory, "adapter-mutant.json");
    const artifacts = killed.artifacts ?? [];

    expect(artifacts.length).toBeGreaterThan(0);
    expect(
      nodePath.resolve(killed.replay?.match(ADAPTER_REPLAY)?.[1] ?? "")
    ).toBe(mutantAdapter);

    for (const file of artifacts) {
      expect(file.startsWith(logDirectory)).toBe(true);
      const retained = JSON.parse(await readFile(file, "utf-8")) as {
        checkResults: { failure?: { replay: string } }[];
      };
      const replays = retained.checkResults.flatMap(({ failure }) =>
        failure === undefined ? [] : [failure.replay]
      );

      expect(replays.length).toBeGreaterThan(0);
      for (const replay of replays) {
        expect(replay).toStartWith(
          `${MUTANT_ENV}=synthetic.wrong-alpha bun tools/conformance/harness/run.ts --adapter `
        );
        expect(nodePath.resolve(replay.match(ADAPTER_REPLAY)?.[1] ?? "")).toBe(
          mutantAdapter
        );
        expect(replay).not.toContain("tuvren-negative-controls-");
      }
    }

    const controlArtifacts = brokenReport.control.artifacts ?? [];
    expect(controlArtifacts.length).toBeGreaterThan(0);
    await Promise.all(controlArtifacts.map(async (file) => await access(file)));
  });

  test("records a failing unmutated control as a finding and counts no mutant", () => {
    expect(brokenReport.control.status).toBe("fail");
    expect(brokenReport.counted).toBe(false);
    expect(brokenReport.findings.length).toBeGreaterThan(0);
    expect(brokenReport.mutants).toEqual([]);
    expect(brokenReport.totals.killed).toBe(0);
  });
});

describe("mutant run classification", () => {
  const MUTANT = "synthetic.mixed";

  const failedCheck = (
    check: string,
    classification: ConformanceFailureClassification
  ): ConformanceCheckResult => ({
    assertionResults: [
      { assertionId: `synthetic.${check}_check.1.resultField`, status: "fail" },
    ],
    checkId: `synthetic.${check}_check`,
    failure: { classification, replay: "replay" },
    status: "fail",
  });

  const activatedRun = (
    checkResults: ConformanceCheckResult[]
  ): HarnessRun => ({
    activations: [
      {
        activated: true,
        activationCount: 1,
        mutantId: MUTANT,
        signal: `${MUTANT}.entered`,
      },
    ],
    evidence: {
      boundary: "shared",
      checkResults,
      implementationId: "synthetic-mutant",
      language: "typescript",
      status: "fail",
      suiteId: "tuvren.synthetic",
      suiteVersion: "0.1.0",
      summary: {
        failedChecks: checkResults.length,
        passedChecks: 0,
        totalChecks: checkResults.length,
      },
    },
    unanswered: [],
  });

  const control = {
    activation: { signal: `${MUTANT}.entered` },
    claimIds: ["synthetic.claim"],
    designatedAssertions: [ALPHA],
    kind: "implementation",
    mutantId: MUTANT,
    profiles: ["synthetic.profile"],
  };

  test("a designated failure outside the claiming profile does not kill its mutant", () => {
    const run = activatedRun([
      failedCheck("alpha", "implementation"),
      {
        checkId: "synthetic.beta_check",
        status: "pass",
        assertionResults: [{ assertionId: BETA, status: "pass" }],
      },
    ]);
    const designated = { ...control, designatedAssertions: [ALPHA, BETA] };
    expect(
      classifyMutantRun(
        designated,
        run,
        undefined,
        [ALPHA],
        ["synthetic.claim"]
      ).outcome
    ).toBe("killed");
    expect(
      classifyMutantRun(designated, run, undefined, [BETA], ["synthetic.claim"])
        .outcome
    ).toBe("survived");
  });

  test("a designated assertion that passes under its control survives only where every designated assertion must fail", () => {
    const run = activatedRun([
      failedCheck("alpha", "implementation"),
      {
        checkId: "synthetic.beta_check",
        status: "pass",
        assertionResults: [{ assertionId: BETA, status: "pass" }],
      },
    ]);
    const designated = { ...control, designatedAssertions: [ALPHA, BETA] };
    expect(classifyMutantRun(designated, run).outcome).toBe("killed");
    expect(
      classifyMutantRun(designated, run, undefined, undefined, undefined, false)
        .outcome
    ).toBe("killed");
    const strict = classifyMutantRun(
      designated,
      run,
      undefined,
      undefined,
      undefined,
      true
    );
    expect(strict.outcome).toBe("survived");
    expect(strict.reason).toContain(BETA);
  });

  test("a control whose every designated assertion fails is killed under the strict rule", () => {
    const run = activatedRun([
      failedCheck("alpha", "implementation"),
      failedCheck("beta", "implementation"),
    ]);
    const designated = { ...control, designatedAssertions: [ALPHA, BETA] };
    expect(
      classifyMutantRun(designated, run, undefined, undefined, undefined, true)
        .outcome
    ).toBe("killed");
  });

  test("only profiles that require the backend SPI capability use the strict rule", () => {
    expect(
      requiresEveryDesignatedFailure({
        requiredCapabilities: ["kernel.backend-spi", "kernel.reclamation"],
      })
    ).toBe(true);
    expect(
      requiresEveryDesignatedFailure({
        requiredCapabilities: ["kernel.syscall", "kernel.protocol"],
      })
    ).toBe(false);
  });

  test("a mutant without a profile claim keeps its designated semantic kill", () => {
    const classified = classifyMutantRun(
      control,
      activatedRun([failedCheck("alpha", "implementation")]),
      undefined,
      [BETA],
      ["another.claim"]
    );
    expect(classified.outcome).toBe("killed");
    expect(classified.designatedFailures).toEqual([ALPHA]);
  });

  test.each(["adapter_protocol", "environment", "verification"] as const)(
    "invalidates a designated kill when another check failed with %s",
    (classification) => {
      const classified = classifyMutantRun(
        control,
        activatedRun([
          failedCheck("alpha", "implementation"),
          failedCheck("beta", classification),
        ])
      );

      expect(classified.outcome).toBe("invalid");
      expect(classified.reason).toContain(
        `synthetic.beta_check: ${classification}`
      );
    }
  );

  test("keeps unrelated implementation failures as collateral of a kill", () => {
    expect(
      classifyMutantRun(
        control,
        activatedRun([
          failedCheck("alpha", "implementation"),
          failedCheck("beta", "implementation"),
        ])
      )
    ).toMatchObject({
      collateral: { count: 1 },
      designatedFailures: [ALPHA],
      outcome: "killed",
    });
  });
  test.each(["missing_fault_activation", "unexpected_rejection"])(
    "instrumentation requires its designated rejection: %s",
    (code) => {
      const check = {
        ...failedCheck("alpha", "verification"),
        details: { experimentStatus: "invalid", rejection: { code } },
      };
      const instrumentation = {
        ...control,
        kind: "instrumentation",
        expectedRejection: "missing_fault_activation",
      };
      expect(
        classifyMutantRun(instrumentation, activatedRun([check])).outcome
      ).toBe(code === "missing_fault_activation" ? "killed" : "invalid");
    }
  );
  test("missing fault activation invalidates even an activated implementation's designated result failure", () => {
    const check = {
      ...failedCheck("alpha", "verification"),
      details: {
        experimentStatus: "invalid",
        rejection: { code: "missing_fault_activation" },
      },
    };
    expect(classifyMutantRun(control, activatedRun([check]))).toMatchObject({
      activated: true,
      designatedFailures: [ALPHA],
      outcome: "invalid",
    });
  });
  test("instrumentation rejection is not a kill without mutant activation", () => {
    const run = activatedRun([
      {
        ...failedCheck("alpha", "verification"),
        details: { rejection: { code: "missing_fault_activation" } },
      },
    ]);
    run.activations = run.activations.map((activation) => ({
      ...activation,
      activated: false,
      activationCount: 0,
    }));
    expect(
      classifyMutantRun(
        {
          ...control,
          kind: "instrumentation",
          expectedRejection: "missing_fault_activation",
        },
        run
      ).outcome
    ).toBe("invalid");
  });

  const ALPHA_STATE = "synthetic.alpha_check.1.stateField";

  const unresolvedCheck = (assertionId: string): ConformanceCheckResult => ({
    assertionResults: [
      {
        assertionId,
        message: "unresolved actual operand",
        status: "fail",
      },
    ],
    checkId: assertionId.replace(CHECK_ID_SUFFIX, ""),
    failure: { classification: "verification", replay: "replay" },
    status: "fail",
  });

  test("an unresolved designated stateField after an accepted forbidden call is a kill", () => {
    const designated = { ...control, designatedAssertions: [ALPHA_STATE] };
    expect(
      classifyMutantRun(
        designated,
        activatedRun([unresolvedCheck(ALPHA_STATE)])
      )
    ).toMatchObject({
      designatedFailures: [ALPHA_STATE],
      outcome: "killed",
    });
  });

  test("a verification failure on a non-designated check is still invalid", () => {
    const designated = { ...control, designatedAssertions: [ALPHA_STATE] };
    const passingDesignated: ConformanceCheckResult = {
      assertionResults: [{ assertionId: ALPHA_STATE, status: "pass" }],
      checkId: "synthetic.alpha_check",
      status: "pass",
    };
    const classified = classifyMutantRun(
      designated,
      activatedRun([
        passingDesignated,
        unresolvedCheck("synthetic.beta_check.1.stateField"),
      ])
    );

    expect(classified.outcome).toBe("invalid");
    expect(classified.reason).toContain("verification");
  });

  test("an activated mutant with no designated failure still survives", () => {
    const designated = { ...control, designatedAssertions: [ALPHA_STATE] };
    const passingDesignated: ConformanceCheckResult = {
      assertionResults: [{ assertionId: ALPHA_STATE, status: "pass" }],
      checkId: "synthetic.alpha_check",
      status: "pass",
    };

    expect(
      classifyMutantRun(designated, activatedRun([passingDesignated])).outcome
    ).toBe("survived");
  });
});

test("control batches overlap independent adapter profiles while preserving each profile queue and report order", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const starts: string[] = [];
  const finishes: string[] = [];
  let active = 0;
  let peak = 0;
  const configs = [
    { controlAdapter: "a", id: "a0", profile: "p1" },
    { controlAdapter: "./a", id: "a1", profile: "p1" },
    { controlAdapter: "a", id: "a2", profile: "p2" },
    { controlAdapter: "b", id: "b0", profile: "p1" },
  ];
  const result = runControlBatches(configs, async ({ id }) => {
    starts.push(id);
    active += 1;
    peak = Math.max(peak, active);
    if (starts.length === 3) {
      started.resolve();
    }
    if (id !== "a1") {
      await gate.promise;
    }
    finishes.push(id);
    active -= 1;
    return id;
  });
  await started.promise;
  expect(starts).toEqual(["a0", "a2", "b0"]);
  gate.resolve();
  expect(await result).toEqual(["a0", "a1", "a2", "b0"]);
  expect(finishes.indexOf("a1")).toBeGreaterThan(finishes.indexOf("a0"));
  expect(peak).toBe(3);
});

test("a failed control queue drains the other active adapter before rejecting", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const failure = new Error("batch failed");
  let settled = false;
  const result = runControlBatches(
    [
      { controlAdapter: "a", profile: "p1" },
      { controlAdapter: "b", profile: "p1" },
    ],
    async ({ controlAdapter }) => {
      if (controlAdapter === "a") {
        throw failure;
      }
      started.resolve();
      await gate.promise;
      return "finished";
    }
  ).then(
    () => {
      settled = true;
      return undefined;
    },
    (error: unknown) => {
      settled = true;
      return error;
    }
  );
  await started.promise;
  await Promise.resolve();
  expect(settled).toBe(false);
  gate.resolve();
  const error = await result;
  expect(error).toBeInstanceOf(AggregateError);
  if (!(error instanceof AggregateError)) {
    throw new Error("missing batch error");
  }
  expect(error.errors).toEqual([failure]);
});
