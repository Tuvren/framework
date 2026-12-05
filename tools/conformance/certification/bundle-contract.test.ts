import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { spawn, which } from "bun";

import { assertConformanceEvidence } from "../../scripts/lib/conformance-contract.ts";
import { ADAPTER_PROTOCOL_SCHEMA_PATHS } from "../adapter-protocol/protocol-contract.ts";
import type { AdapterManifest } from "../harness/adapter-client.ts";
import { selectCheck } from "../harness/check-selection.ts";
import { createMemoryAuthoritySource } from "../harness/core/authority-source.ts";
import {
  completedProcess,
  completedProcesses,
} from "../harness/core/certificate.ts";
import { readAdapterManifest, readPlans } from "../harness/run-plans.ts";
import {
  postgresServerVersion,
  withCheckStorage,
} from "../harness/storage-resource.ts";
import {
  claimAssertions,
  profileConditionalAssertions,
  profileSemanticAssertions,
} from "../meta-conformance/claim-coverage.ts";
import { finishCertificate } from "./bundle.ts";
import {
  controlOutcomes,
  controlRunId,
  matchesControlRun,
} from "./control-link.ts";
import { finalizeProfileBundles } from "./profile-bundles.ts";
import {
  readClaimedProfiles,
  readProfileScopedControls,
  readProfileUndetectedClaims,
} from "./profile.ts";
import type { CertificationProfile } from "./profile.ts";
import {
  computeCertificateDigests,
  computeSourceVerifierDigests,
} from "./provenance.ts";
import type { CertificateDigests, VerifierDigests } from "./provenance.ts";
import type { CertificationAuthorityInput } from "./schema-validation.ts";
import {
  CERTIFICATION_SCHEMA_PATHS,
  loadCertificationAuthorityInput,
} from "./schema-validation.ts";

const root = path.resolve(import.meta.dirname, "../../..");

test("host runtime identities are distinct across a check's process tree", () => {
  const epoch = (runtimeId: string) => ({
    epoch: 1,
    runtimeId,
    hostExit: {
      epoch: 1,
      runtimeId,
      disposition: "clean",
      nativeExit: { observed: true },
    },
  });
  const result = {
    checkId: "identity",
    status: "pass" as const,
    assertionResults: [],
    details: {
      schedule: [],
      processes: [
        { name: "primary", epochs: [epoch("first")] },
        { name: "fork", epochs: [epoch("second")] },
      ],
    },
  };
  expect(completedProcesses(result, true)).toBe(true);
  result.details.processes[1] = { name: "fork", epochs: [epoch("first")] };
  expect(completedProcesses(result, true)).toBe(false);
});

test("native PIDs are distinct across a check's process tree", () => {
  const epoch = (pid: number) => ({
    epoch: 1,
    pid,
    signal: null,
    exit: { code: 0, signal: null },
  });
  const result = {
    checkId: "identity",
    status: "pass" as const,
    assertionResults: [],
    details: {
      schedule: [],
      processes: [
        { name: "primary", epochs: [epoch(5)] },
        { name: "fork", epochs: [epoch(6)] },
      ],
    },
  };
  expect(completedProcesses(result)).toBe(true);
  result.details.processes[1] = { name: "fork", epochs: [epoch(5)] };
  expect(completedProcesses(result)).toBe(false);

  const legacy = {
    ...result,
    details: { process: { pid: 5, exit: { code: 0 } } },
  };
  expect(completedProcesses(legacy)).toBe(true);
});

test("host completion requires observed hard death and a fresh runtime", () => {
  const schedule = [{ action: "kill" }];
  const hostExit = (epoch: number, runtimeId: string, disposition: string) => ({
    epoch,
    runtimeId,
    disposition,
    nativeExit: { native: "observed" },
  });
  const process = {
    epochs: [
      {
        epoch: 1,
        runtimeId: "first",
        hostExit: hostExit(1, "first", "hard-terminated"),
      },
      {
        epoch: 2,
        runtimeId: "second",
        hostExit: hostExit(2, "second", "clean"),
      },
    ],
  };
  expect(completedProcess(process, schedule, true)).toBe(true);
  expect(completedProcess(process, schedule)).toBe(false);
  expect(
    completedProcess(
      {
        epochs: [
          {
            epoch: 1,
            pid: 5,
            signal: "SIGKILL",
            exit: { code: null, signal: "SIGKILL" },
          },
          { epoch: 2, pid: 5, signal: null, exit: { code: 0, signal: null } },
        ],
      },
      schedule
    )
  ).toBe(false);
  expect(
    completedProcess(
      {
        epochs: [
          process.epochs[0],
          {
            ...process.epochs[1],
            runtimeId: "first",
            hostExit: hostExit(2, "first", "clean"),
          },
        ],
      },
      schedule,
      true
    )
  ).toBe(false);
  expect(
    completedProcess(
      {
        epochs: [
          { ...process.epochs[0], hostExit: hostExit(1, "first", "clean") },
          process.epochs[1],
        ],
      },
      schedule,
      true
    )
  ).toBe(false);
  expect(
    completedProcess(
      {
        epochs: [
          {
            ...process.epochs[0],
            hostExit: { ...process.epochs[0]?.hostExit, nativeExit: null },
          },
          process.epochs[1],
        ],
      },
      schedule,
      true
    )
  ).toBe(false);
  expect(
    completedProcess(
      {
        epochs: [
          {
            ...process.epochs[0],
            hostExit: {
              ...process.epochs[0]?.hostExit,
              nativeExit: { code: 0, signal: null },
            },
          },
          process.epochs[1],
        ],
      },
      schedule,
      true
    )
  ).toBe(false);
});
const adapters = [
  "typescript/kernel/conformance-adapter/adapter.json",
] as const;
const rustAdapter = "rust/kernel-conformance-adapter/adapter.json";
const LEGACY_PACKET = "spec/kernel/legacy/authority-packet.json";
const verifierFields = [
  "harness",
  "packet",
  "plans",
  "catalogs",
  "fixtures",
  "profiles",
  "controls",
  "verifierAuthority",
] as const;

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("expected an object");
  }
  return Object.fromEntries(Object.entries(value));
};
const string = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new TypeError("expected a string");
  }
  return value;
};
const run = async (
  args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const child = spawn(["bun", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

const legacyPlanCheckIds = async (): Promise<Set<string>> => {
  const packet = record(
    JSON.parse(await readFile(path.join(root, LEGACY_PACKET), "utf8"))
  );
  const plans = packet.conformancePlans;
  if (!Array.isArray(plans)) {
    throw new TypeError("missing legacy conformance plans");
  }
  const ids = new Set<string>();
  for (const value of plans) {
    const plan = record(
      JSON.parse(
        await readFile(path.join(root, string(record(value).path)), "utf8")
      )
    );
    const checks = plan.checks;
    if (!Array.isArray(checks)) {
      throw new TypeError("missing legacy plan checks");
    }
    for (const check of checks) {
      ids.add(string(record(check).checkId));
    }
  }
  return ids;
};

test("certificate links require the selected implementation branch", async () => {
  const verifierDigests: VerifierDigests = {
    harness: "harness",
    packet: "packet",
    plans: "plans",
    catalogs: "catalogs",
    fixtures: "fixtures",
    profiles: "profiles",
    controls: "controls",
    verifierAuthority: "verifier",
  };
  const primary = {
    adapter: "memory",
    adapterManifest: "m",
    implementation: "i",
  };
  const supporting = {
    adapter: "postgres",
    adapterManifest: "p",
    implementation: "j",
  };
  const expected = {
    ...primary,
    conditionalAssertions: ["worker"],
    scopedControls: ["mutant"],
    semanticAssertions: ["detector"],
    negativeControls: ["mutant"],
    profile: "kernel.memory",
    verifierDigests,
  };
  const makeRun = async (
    status: string,
    includeDigest: boolean,
    applied: string
  ) => {
    const reports = [
      {
        control: {
          adapter: primary.adapter,
          status: "pass",
          postBaseline: {
            status: "pass",
            conditionalAssertions: [
              { assertionId: "worker", status: "pass", when: "applied" },
            ],
          },
          conditionalAssertions: [
            { assertionId: "worker", status: "pass", when: "applied" },
          ],
          branchControls: [
            {
              adapter: supporting.adapter,
              status,
              conditionalAssertions: [
                { assertionId: "shared", status: "pass", when: applied },
              ],
            },
          ],
        },
        counted: true,
        findings: [],
        mode: "enforcing",
        notRun: [],
        profile: expected.profile,
        mutants: [
          {
            mutantId: "mutant",
            kind: "implementation",
            outcome: "killed",
            activated: true,
            designatedFailures: ["detector"],
            designatedAssertionsEvaluated: ["detector"],
          },
        ],
      },
    ];
    const identity = {
      profile: expected.profile,
      status: "pass" as const,
      verifierDigests,
      adapters: includeDigest ? [primary, supporting] : [primary],
      outcomes: controlOutcomes(reports),
    };
    return {
      reports,
      controlRun: { ...identity, id: await controlRunId(identity) },
    };
  };
  const passing = await makeRun("pass", true, "applied");
  expect(await matchesControlRun(passing, expected)).toBe(
    passing.controlRun.id
  );
  expect(
    await matchesControlRun(passing, {
      ...expected,
      semanticAssertions: ["outside-profile"],
    })
  ).toBeUndefined();
  expect(
    await matchesControlRun(passing, {
      ...expected,
      scopedControls: [],
      semanticAssertions: ["outside-profile"],
    })
  ).toBe(passing.controlRun.id);
  expect(
    await matchesControlRun(await makeRun("fail", true, "applied"), expected)
  ).toBeDefined();
  expect(
    await matchesControlRun(await makeRun("pass", false, "applied"), expected)
  ).toBeDefined();
  expect(
    await matchesControlRun(
      await makeRun("pass", true, "not_applied"),
      expected
    )
  ).toBeDefined();
  expect(
    await matchesControlRun(passing, {
      ...expected,
      conditionalAssertions: ["shared"],
    })
  ).toBeUndefined();
});

test("a PostgreSQL kill cannot certify SQLite's unreasoned non-activation", async () => {
  const verifierDigests: VerifierDigests = {
    harness: "h",
    packet: "p",
    plans: "pl",
    catalogs: "c",
    fixtures: "f",
    profiles: "pr",
    controls: "co",
    verifierAuthority: "a",
  };
  const sqlite = {
    adapter: "typescript/kernel/conformance-adapter/adapter-sqlite.json",
    adapterManifest: "s",
    implementation: "s",
  };
  const postgres = {
    adapter: "typescript/kernel/conformance-adapter/adapter-postgres.json",
    adapterManifest: "p",
    implementation: "p",
  };
  const profile = "kernel.process-crash";
  for (const reason of [undefined, "never activated; not counted"]) {
    const reports = [sqlite, postgres].map((entry) => ({
      control: {
        adapter: entry.adapter,
        status: "pass",
        postBaseline: { status: "pass", conditionalAssertions: [] },
        conditionalAssertions: [],
      },
      counted: true,
      findings: [],
      mode: "enforcing",
      notRun: [],
      profile,
      mutants: [
        {
          mutantId: "mutant",
          kind: "implementation",
          outcome: entry === sqlite ? "unsupported" : "killed",
          activated: entry !== sqlite,
          designatedFailures: entry === sqlite ? [] : ["detector"],
          designatedAssertionsEvaluated: ["detector"],
          ...(entry === sqlite && reason !== undefined ? { reason } : {}),
        },
      ],
    }));
    const identity = {
      profile,
      status: "pass" as const,
      verifierDigests,
      adapters: [sqlite, postgres],
      outcomes: controlOutcomes(reports),
    };
    const report = {
      reports,
      controlRuns: [{ ...identity, id: await controlRunId(identity) }],
    };
    expect(
      await matchesControlRun(report, {
        ...sqlite,
        profile,
        verifierDigests,
        negativeControls: ["mutant"],
        scopedControls: ["mutant"],
        semanticAssertions: ["detector"],
        conditionalAssertions: [],
      })
    ).toBeUndefined();
  }
});

test("certificate environment identifies the adapter storage backend", async () => {
  const adapter = adapters[0];
  const manifest = await readAdapterManifest(adapter);
  const [profile] = await readClaimedProfiles(
    manifest,
    manifest.authorityPackets
  );
  if (profile === undefined) {
    throw new Error("missing memory profile");
  }
  const before = await computeCertificateDigests(manifest, adapter);
  for (const [storage, kind] of [
    ["none", "memory"],
    ["sqlite-directory", "sqlite"],
    ["postgres-database", "postgres"],
  ] as const) {
    const serverVersion =
      storage === "postgres-database"
        ? await withCheckStorage(storage, postgresServerVersion)
        : undefined;
    const bundle = await finishCertificate(
      { adapter, capabilities: [], checks: [], packets: [], plans: [] },
      { ...manifest, storage },
      profile,
      [],
      serverVersion === undefined
        ? []
        : [
            {
              checkId: "version",
              status: "pass",
              assertionResults: [],
              details: { storageIdentity: { serverVersion } },
            },
          ],
      "pass",
      before
    );
    const packageValue = record(
      JSON.parse(
        await readFile(
          path.join(root, `typescript/kernel/backends/${kind}/package.json`),
          "utf8"
        )
      )
    );
    expect(record(bundle.environment).backend).toEqual({
      kind,
      version: packageValue.version,
      ...(serverVersion === undefined ? {} : { serverVersion }),
    });
  }
}, 120_000);

test("missing PostgreSQL version leaves an incomplete bundle and conflicting versions reject", async () => {
  const adapter = "typescript/kernel/conformance-adapter/adapter-postgres.json";
  const manifest = await readAdapterManifest(adapter);
  const [profile] = await readClaimedProfiles(
    manifest,
    manifest.authorityPackets
  );
  if (profile === undefined) {
    throw new Error("missing PostgreSQL profile");
  }
  const digests = await computeCertificateDigests(manifest, adapter);
  const options = {
    adapter,
    capabilities: [],
    checks: [],
    packets: [],
    plans: [],
  };
  const failed = {
    checkId: "setup",
    status: "fail" as const,
    assertionResults: [],
    details: { error: "PostgreSQL unavailable" },
  };
  const snapshot = {
    digests,
    undetectedClaims: await readProfileUndetectedClaims(
      manifest.authorityPackets,
      profile
    ),
  };
  const bundle = await finishCertificate(
    options,
    manifest,
    profile,
    [],
    [failed],
    "fail",
    digests,
    snapshot
  );
  expect(bundle.certificate).toEqual({
    complete: false,
    profile: profile.profileId,
    status: "uncertified",
  });
  expect(bundle.digests).toEqual(digests);
  expect(bundle.environment).toBeUndefined();
  await expect(
    finishCertificate(
      options,
      manifest,
      profile,
      [],
      ["17.1", "17.2"].map((serverVersion) => ({
        ...failed,
        details: { storageIdentity: { serverVersion } },
      })),
      "fail",
      digests,
      snapshot
    )
  ).rejects.toThrow("single PostgreSQL server version");
}, 120_000);

test("a survived tagged control leaves the certificate uncertified", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "de006-control-link-"));
  try {
    const adapter = adapters[0];
    const manifest = await readAdapterManifest(adapter);
    const digests = await computeCertificateDigests(manifest, adapter);
    const { adapterManifest, implementation, ...verifierDigests } = digests;
    const adapterIdentity = { adapter, adapterManifest, implementation };
    const [memoryProfile] = await readClaimedProfiles(
      manifest,
      manifest.authorityPackets
    );
    if (memoryProfile === undefined) {
      throw new Error("missing memory profile");
    }
    const profile = {
      profileId: memoryProfile.profileId,
      claimIds: [...memoryProfile.claimIds, "synthetic.claim"],
      faultPoints: [],
      negativeControls: ["required"],
      requiredCapabilities: [],
      requiredEvidence: [],
    };
    const check = {
      assertions: [
        { kind: "resultField" as const, field: "$.value", equals: 1 },
      ],
      checkId: "synthetic.check",
      claimIds: ["synthetic.claim"],
      operation: "synthetic.operation",
    };
    const plan = {
      applicability: { capabilities: [] },
      checks: [check],
      packetId: "synthetic",
      planId: "synthetic.plan",
      planVersion: "0.1.0",
    };
    const plans = [
      {
        checks: [{ check, requiredEvidence: [] }],
        fixtures: new Map(),
        path: "synthetic.plan.json",
        plan,
        scenarios: new Map(),
      },
    ];
    const results = [
      {
        assertionResults: [],
        checkId: check.checkId,
        details: {
          process: { pid: 1, exit: { code: 0 } },
          schedule: [],
          storageIdentity: {},
        },
        status: "pass" as const,
      },
    ];
    const makeReport = async (
      requiredOutcome: string,
      taggedOutcome: string
    ) => {
      const reports = [
        {
          control: {
            adapter,
            status: "pass",
            postBaseline: { status: "pass", conditionalAssertions: [] },
            conditionalAssertions: [],
          },
          counted: true,
          findings: [],
          mode: "enforcing",
          notRun: [],
          profile: profile.profileId,
          mutants: [
            {
              mutantId: "required",
              kind: "implementation",
              outcome: requiredOutcome,
              activated: true,
              designatedAssertionsEvaluated: ["synthetic.check.1.resultField"],
              designatedFailures:
                requiredOutcome === "killed"
                  ? ["synthetic.check.1.resultField"]
                  : [],
            },
            {
              mutantId: "tagged",
              kind: "implementation",
              outcome: taggedOutcome,
              activated: true,
              designatedAssertionsEvaluated: ["synthetic.check.1.resultField"],
              designatedFailures:
                taggedOutcome === "killed"
                  ? ["synthetic.check.1.resultField"]
                  : [],
            },
          ],
        },
      ];
      const identity = {
        profile: profile.profileId,
        status: "pass" as const,
        verifierDigests,
        adapters: [adapterIdentity],
        outcomes: controlOutcomes(reports),
      };
      return {
        reports,
        controlRun: { ...identity, id: await controlRunId(identity) },
      };
    };
    const expected = {
      ...adapterIdentity,
      profile: profile.profileId,
      verifierDigests,
      negativeControls: profile.negativeControls,
      conditionalAssertions: [],
      scopedControls: ["required", "tagged"],
      semanticAssertions: ["synthetic.check.1.resultField"],
    };
    const reportPath = path.join(directory, "controls.json");
    const options = {
      adapter,
      controlReport: reportPath,
      capabilities: [],
      checks: [],
      packets: [],
      plans: [],
    };
    const passing = await makeReport("killed", "killed");
    await writeFile(reportPath, JSON.stringify(passing));
    expect(await matchesControlRun(passing, expected)).toBe(
      passing.controlRun.id
    );
    const certified = await finishCertificate(
      options,
      manifest,
      profile,
      plans,
      results,
      "pass",
      digests
    );
    expect(certified.certificate).toEqual({
      complete: true,
      profile: profile.profileId,
      status: "certified",
    });
    for (const controlRuns of [
      [{ ...passing.controlRun, profile: "other.profile" }],
      [passing.controlRun, passing.controlRun],
    ]) {
      await writeFile(
        reportPath,
        JSON.stringify({ reports: passing.reports, controlRuns })
      );
      const invalid = await finishCertificate(
        options,
        manifest,
        profile,
        plans,
        results,
        "pass",
        digests
      );
      expect(invalid.certificate?.status).toBe("uncertified");
    }
    await writeFile(reportPath, JSON.stringify(passing));
    for (const [action, firstExit, expected] of [
      ["restart", { code: 0, signal: null }, "certified"],
      ["kill", { code: null, signal: "SIGKILL" }, "certified"],
      ["kill", { code: 0, signal: null }, "uncertified"],
      ["restart", { code: null, signal: "SIGKILL" }, "uncertified"],
    ] as const) {
      const supervised = [
        {
          ...results[0],
          details: {
            process: {
              epochs: [
                { pid: 1, epoch: 1, signal: firstExit.signal, exit: firstExit },
                {
                  pid: 2,
                  epoch: 2,
                  signal: null,
                  exit: { code: 0, signal: null },
                },
              ],
            },
            schedule: [{ action }],
            storageIdentity: {},
          },
        },
      ];
      const outcome = await finishCertificate(
        options,
        manifest,
        profile,
        plans,
        supervised,
        "pass",
        digests
      );
      expect(outcome.certificate?.status).toBe(expected);
    }
    const badFinal = [
      {
        ...results[0],
        details: {
          process: {
            epochs: [
              {
                pid: 1,
                epoch: 1,
                signal: "SIGKILL",
                exit: { code: null, signal: "SIGKILL" },
              },
              {
                pid: 2,
                epoch: 2,
                signal: "SIGTERM",
                exit: { code: null, signal: "SIGTERM" },
              },
            ],
          },
          schedule: [{ action: "kill" }],
          storageIdentity: {},
        },
      },
    ];
    expect(
      (
        await finishCertificate(
          options,
          manifest,
          profile,
          plans,
          badFinal,
          "pass",
          digests
        )
      ).certificate?.status
    ).toBe("uncertified");
    const branchAdapter =
      "typescript/kernel/conformance-adapter/adapter-postgres.json";
    const forgedReports = passing.reports.map((report) => ({
      ...report,
      control: {
        ...report.control,
        branchControls: [
          { adapter: branchAdapter, status: "pass", conditionalAssertions: [] },
        ],
      },
    }));
    const branchManifestDigest = createHash("sha256")
      .update(await readFile(path.join(root, branchAdapter)))
      .digest("hex");
    const forgedIdentity = {
      profile: profile.profileId,
      status: "pass" as const,
      verifierDigests,
      adapters: [
        adapterIdentity,
        {
          adapter: branchAdapter,
          adapterManifest: branchManifestDigest,
          implementation: "stale",
        },
      ],
      outcomes: controlOutcomes(forgedReports),
    };
    await writeFile(
      reportPath,
      JSON.stringify({
        reports: forgedReports,
        controlRun: {
          ...forgedIdentity,
          id: await controlRunId(forgedIdentity),
        },
      })
    );
    const staleBranch = await finishCertificate(
      options,
      manifest,
      profile,
      plans,
      results,
      "pass",
      digests
    );
    expect(staleBranch.certificate).toMatchObject({ status: "certified" });
    expect(
      await matchesControlRun(await makeReport("survived", "killed"), expected)
    ).toBeUndefined();
    const survived = await makeReport("killed", "survived");
    await writeFile(reportPath, JSON.stringify(survived));
    const uncertified = await finishCertificate(
      options,
      manifest,
      profile,
      plans,
      results,
      "pass",
      digests
    );
    expect(uncertified.certificate).toEqual({
      complete: false,
      profile: profile.profileId,
      status: "uncertified",
    });
    expect(await matchesControlRun(survived, expected)).toBeUndefined();

    const conditionalCheck = {
      ...check,
      assertions: [
        ...check.assertions,
        {
          kind: "resultField" as const,
          field: "$.value",
          equals: 1,
          when: { path: "$.capture.capability", equals: false },
        },
        {
          kind: "resultField" as const,
          field: "$.value",
          equals: 1,
          when: { path: "$.capture.capability", equals: true },
        },
      ],
    };
    const conditionalPlans = [
      {
        ...plans[0],
        checks: [{ check: conditionalCheck, requiredEvidence: [] }],
        plan: { ...plan, checks: [conditionalCheck] },
      },
    ];
    for (const assertionId of [
      "synthetic.check.2.resultField",
      "synthetic.check.3.resultField",
    ]) {
      const branch = {
        assertionId,
        status: "pass" as const,
        when: "applied" as const,
      };
      const observed = [{ ...results[0], assertionResults: [branch] }];
      const original = await makeReport("killed", "killed");
      const reports = original.reports.map((entry) => ({
        ...entry,
        control: {
          ...entry.control,
          conditionalAssertions: [branch],
          postBaseline: { status: "pass", conditionalAssertions: [branch] },
        },
      }));
      const identity = {
        profile: profile.profileId,
        status: "pass" as const,
        verifierDigests,
        adapters: [adapterIdentity],
        outcomes: controlOutcomes(reports),
      };
      const withBranch = {
        reports,
        controlRun: { ...identity, id: await controlRunId(identity) },
      };
      await writeFile(reportPath, JSON.stringify(withBranch));
      const fields = await finishCertificate(
        options,
        manifest,
        profile,
        conditionalPlans,
        observed,
        "pass",
        digests
      );
      expect(fields.certificate?.status).toBe("certified");
      expect(fields.controlRunExecution).toBeUndefined();
      const missingSelected = await finishCertificate(
        options,
        manifest,
        profile,
        conditionalPlans,
        results,
        "pass",
        digests
      );
      expect(missingSelected.certificate?.status).toBe("uncertified");
      const published = { ...options, publishedTestkit: true };
      expect(
        (
          await finishCertificate(
            published,
            manifest,
            profile,
            conditionalPlans,
            observed,
            "pass",
            digests
          )
        ).certificate?.status
      ).toBe("uncertified");
      const inProcessReports = reports.map((entry) => ({
        ...entry,
        control: { ...entry.control, execution: "in-process" },
      }));
      const inProcessIdentity = {
        ...identity,
        outcomes: controlOutcomes(inProcessReports),
      };
      await writeFile(
        reportPath,
        JSON.stringify({
          reports: inProcessReports,
          controlRun: {
            ...inProcessIdentity,
            id: await controlRunId(inProcessIdentity),
          },
        })
      );
      const disclosed = await finishCertificate(
        published,
        manifest,
        profile,
        conditionalPlans,
        observed,
        "pass",
        digests
      );
      expect(disclosed.certificate?.status).toBe("certified");
      expect(disclosed.controlRunExecution).toBe("in-process");
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}, 120_000);

const checkDesignatedFailures = (
  report: unknown,
  manifest: unknown,
  applicableAssertions: ReadonlySet<string>,
  profileClaims: ReadonlySet<string>,
  profileAssertions: ReadonlySet<string>
): void => {
  const reports = record(report).reports;
  const controls = record(manifest).controls;
  if (!(Array.isArray(reports) && Array.isArray(controls))) {
    throw new TypeError("missing control results");
  }
  for (const value of reports) {
    const port = record(value);
    const adapter = string(record(port.control).adapter);
    if (!Array.isArray(port.mutants)) {
      throw new TypeError("missing mutant results");
    }
    for (const value of port.mutants) {
      const mutant = record(value);
      if (mutant.outcome !== "killed" || mutant.kind !== "implementation") {
        continue;
      }
      const control = controls
        .map(record)
        .find((entry) => entry.mutantId === mutant.mutantId);
      if (
        control === undefined ||
        !Array.isArray(control.designatedAssertions) ||
        !Array.isArray(control.claimIds) ||
        !Array.isArray(mutant.designatedFailures)
      ) {
        throw new TypeError("missing designated assertion evidence");
      }
      expect(mutant.designatedFailures.length).toBeGreaterThan(0);
      if (adapter === adapters[0]) {
        const scoped = control.claimIds.some((claim) =>
          profileClaims.has(string(claim))
        );
        const applicable = control.designatedAssertions.filter(
          (assertion) =>
            typeof assertion === "string" &&
            applicableAssertions.has(assertion) &&
            (!scoped || profileAssertions.has(assertion))
        );
        expect(applicable.length).toBeGreaterThan(0);
        for (const assertion of mutant.designatedFailures) {
          expect(applicable).toContain(assertion);
        }
      }
    }
  }
};

test("real fleet controls certify TypeScript and reject Rust and changed verifier inputs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "de006-bundle-"));
  try {
    const reportPath = path.join(directory, "controls.json");
    const controls = await run([
      "tools/conformance/meta-conformance/negative-controls.ts",
      "--port",
      "kernel",
      "--profile",
      "kernel.memory",
      "--profile",
      "kernel.backend-spi",
      "--profile",
      "kernel.backend-spi.transaction-clock",
      "--profile",
      "kernel.backend-spi.scope-removal",
      "--profile",
      "kernel.backend-spi.reclamation",
      "--profile",
      "kernel.backend-spi.thread-enumeration",
      "--report-out",
      reportPath,
    ]);
    expect(controls.code, controls.stderr + controls.stdout).toBe(0);
    const report: unknown = JSON.parse(await readFile(reportPath, "utf8"));
    const controlManifest: unknown = JSON.parse(
      await readFile(
        path.join(root, "spec/conformance/kernel/negative-controls.json"),
        "utf8"
      )
    );
    const memoryAdapter = await readAdapterManifest(adapters[0]);
    const memoryProfiles = memoryAdapter.profiles ?? [];
    expect(memoryProfiles).toContain("kernel.memory");
    const plans = await readPlans(memoryAdapter, { packets: [], plans: [] });
    const capabilities = new Set(memoryAdapter.capabilities);
    const applicable = new Set(
      plans.flatMap((plan) =>
        plan.checks.flatMap(({ check }) => {
          const selection = selectCheck({
            adapter: capabilities,
            checkId: check.checkId,
            protocolVersion: memoryAdapter.protocol.version,
            requested: new Set(),
            required: [
              ...plan.plan.applicability.capabilities,
              ...(check.capabilities ?? []),
            ],
            steps: check.steps,
          });
          return selection.selected
            ? claimAssertions(check).map((assertion) => assertion.assertionId)
            : [];
        })
      )
    );
    const runs = record(report).controlRuns;
    if (!Array.isArray(runs)) {
      throw new TypeError("missing implementation control runs");
    }
    const expectUncertified = async (output: string): Promise<void> => {
      for (const profileId of memoryProfiles) {
        const certificate = record(
          JSON.parse(
            await readFile(
              path.join(output, "certificates", `${profileId}.json`),
              "utf8"
            )
          )
        );
        expect(certificate.certificate).toEqual({
          complete: false,
          profile: profileId,
          status: "uncertified",
        });
      }
    };
    const controlRun = record(
      runs.find((run) => {
        const entries = record(run).adapters;
        return (
          record(run).profile === "kernel.memory" &&
          Array.isArray(entries) &&
          entries.some((entry) => record(entry).adapter === adapters[0])
        );
      })
    );
    expect(controlRun.status).toBe("pass");
    const controlRunIdentifier = string(controlRun.id);
    const controlDigests = record(controlRun.verifierDigests);
    const verifierDigests: VerifierDigests = {
      harness: string(controlDigests.harness),
      packet: string(controlDigests.packet),
      plans: string(controlDigests.plans),
      catalogs: string(controlDigests.catalogs),
      fixtures: string(controlDigests.fixtures),
      profiles: string(controlDigests.profiles),
      controls: string(controlDigests.controls),
      verifierAuthority: string(controlDigests.verifierAuthority),
    };
    const profiles = record(
      JSON.parse(
        await readFile(
          path.join(root, "spec/conformance/kernel/profiles.json"),
          "utf8"
        )
      )
    ).profiles;
    if (!Array.isArray(profiles)) {
      throw new TypeError("missing profiles");
    }
    const profile = profiles
      .map(record)
      .find((entry) => entry.profileId === "kernel.memory");
    if (
      profile === undefined ||
      !Array.isArray(profile.negativeControls) ||
      !Array.isArray(profile.claimIds)
    ) {
      throw new TypeError("missing memory profile obligations");
    }
    const negativeControls = profile.negativeControls.map(string);
    const claims = profile.claimIds.map(string);
    const reports = record(report).reports;
    if (!Array.isArray(reports)) {
      throw new TypeError("missing control reports");
    }
    checkDesignatedFailures(
      {
        reports: reports.filter(
          (entry) => record(entry).profile === "kernel.memory"
        ),
      },
      controlManifest,
      applicable,
      new Set(claims),
      new Set(profileSemanticAssertions(claims, plans))
    );
    const legacyIds = await legacyPlanCheckIds();
    expect(legacyIds.size).toBeGreaterThan(0);
    const assertionIds = new Set(
      plans.flatMap((plan) =>
        plan.checks.flatMap(({ check }) =>
          claimAssertions(check).map((entry) => entry.assertionId)
        )
      )
    );
    const manifestControls = record(controlManifest).controls;
    if (!Array.isArray(manifestControls)) {
      throw new TypeError("missing control manifest entries");
    }
    expect(manifestControls.length).toBeGreaterThan(0);
    let designatedAssertionCount = 0;
    for (const value of manifestControls) {
      const designated = record(value).designatedAssertions;
      if (!Array.isArray(designated)) {
        continue;
      }
      for (const assertion of designated) {
        expect(assertionIds.has(string(assertion))).toBe(true);
        designatedAssertionCount += 1;
      }
    }
    expect(designatedAssertionCount).toBeGreaterThan(0);
    for (const adapter of adapters) {
      const evidencePath = path.join(
        directory,
        `${adapter.startsWith("rust/") ? "rust" : "typescript"}.json`
      );
      const result = await run([
        "tools/conformance/harness/run.ts",
        "--adapter",
        adapter,
        "--control-report",
        reportPath,
        "--require-certified",
        "--concurrency",
        "4",
        "--evidence-out",
        evidencePath,
        "--summary-only",
      ]);
      expect(result.code, result.stderr + result.stdout).toBe(0);
      for (const profileId of memoryProfiles) {
        const certificate = record(
          JSON.parse(
            await readFile(
              path.join(directory, "certificates", `${profileId}.json`),
              "utf8"
            )
          )
        );
        expect(certificate.certificate).toEqual({
          complete: true,
          profile: profileId,
          status: "certified",
        });
        const linked = runs
          .map(record)
          .find((run) => run.id === certificate.negativeControlRunId);
        expect(linked?.profile).toBe(profileId);
        expect(linked?.status).toBe("pass");
      }
      const evidence: unknown = JSON.parse(
        await readFile(
          path.join(directory, "certificates", "kernel.memory.json"),
          "utf8"
        )
      );
      assertConformanceEvidence(evidence, adapter);
      const bundle = record(evidence);
      const digests = record(bundle.digests);
      expect(bundle.certificate).toEqual({
        complete: true,
        profile: "kernel.memory",
        status: "certified",
      });
      expect(bundle.undetectedClaims).toEqual(
        await readProfileUndetectedClaims(memoryAdapter.authorityPackets, {
          profileId: "kernel.memory",
          claimIds: claims,
        })
      );
      expect(bundle.negativeControlRunId).toBe(controlRunIdentifier);
      for (const check of evidence.checkResults) {
        expect(legacyIds.has(check.checkId)).toBe(false);
      }
      for (const entry of evidence.selection ?? []) {
        expect(legacyIds.has(entry.checkId)).toBe(false);
      }
      const canonicalOnly = await computeSourceVerifierDigests(
        memoryAdapter.authorityPackets
      );
      const legacySelecting = await computeSourceVerifierDigests([
        ...memoryAdapter.authorityPackets,
        LEGACY_PACKET,
      ]);
      for (const field of [
        "packet",
        "plans",
        "catalogs",
        "fixtures",
        "verifierAuthority",
      ] as const) {
        expect(string(digests[field])).toBe(canonicalOnly[field]);
        expect(canonicalOnly[field]).not.toBe(legacySelecting[field]);
      }
      if (adapter === adapters[0]) {
        const manifest = await readAdapterManifest(adapter);
        const claimed = (
          await readClaimedProfiles(manifest, manifest.authorityPackets)
        ).find((entry) => entry.profileId === "kernel.memory");
        if (claimed === undefined) {
          throw new Error("missing claimed profile");
        }
        const options = {
          adapter,
          controlReport: reportPath,
          capabilities: [],
          checks: [],
          packets: [],
          plans: [],
        };
        const before = await computeCertificateDigests(manifest, adapter);
        const plans = await readPlans(manifest, { packets: [], plans: [] });
        const git = which("git");
        if (git === null) {
          throw new Error("source provenance requires Git");
        }
        const gitPath = await mkdtemp(path.join(directory, "git-path-"));
        await symlink(git, path.join(gitPath, "git"));
        const previousPath = process.env.PATH;
        process.env.PATH = gitPath;
        try {
          expect(which("rustc", { PATH: gitPath })).toBeNull();
          expect(which("cargo", { PATH: gitPath })).toBeNull();
          const complete = await finishCertificate(
            options,
            manifest,
            claimed,
            plans,
            evidence.checkResults,
            evidence.status,
            before
          );
          expect(complete.certificate).toMatchObject({
            complete: true,
            status: "certified",
          });
          const incomplete = await finishCertificate(
            options,
            manifest,
            {
              ...claimed,
              requiredEvidence: [
                ...claimed.requiredEvidence,
                "trace.missing.result",
              ],
            },
            plans,
            evidence.checkResults,
            evidence.status,
            before
          );
          expect(incomplete.certificate).toMatchObject({
            complete: false,
            status: "uncertified",
          });
        } finally {
          if (previousPath === undefined) {
            delete process.env.PATH;
          } else {
            process.env.PATH = previousPath;
          }
        }
      }
      for (const field of verifierFields) {
        expect(digests[field]).toBe(controlDigests[field]);
      }
      expect(record(bundle.environment)).toMatchObject({
        backend: { kind: "memory", version: expect.any(String) },
        fingerprint: expect.any(String),
        toolchains: adapter.startsWith("rust/")
          ? {
              bun: expect.any(String),
              cargo: expect.any(String),
              rustc: expect.any(String),
            }
          : { bun: expect.any(String), typescript: expect.any(String) },
      });
      if (!adapter.startsWith("rust/")) {
        expect(
          record(record(bundle.environment).toolchains)
        ).not.toHaveProperty("cargo");
        expect(
          record(record(bundle.environment).toolchains)
        ).not.toHaveProperty("rustc");
      }
      for (const check of evidence.checkResults) {
        const details = record(check.details);
        expect(Array.isArray(details.schedule)).toBe(true);
        expect(record(details.storageIdentity).kind).toBe("none");
        expect(record(record(details.process).exit)).toHaveProperty("code");
      }
      if (adapter.startsWith("rust/")) {
        expect(digests.implementation).toBe(
          createHash("sha256")
            .update(
              await readFile(
                path.join(
                  root,
                  "target/debug/tuvren-kernel-rust-conformance-adapter"
                )
              )
            )
            .digest("hex")
        );
      }
      const expected = {
        adapter,
        adapterManifest: string(digests.adapterManifest),
        implementation: string(digests.implementation),
        profile: "kernel.memory",
        verifierDigests,
        negativeControls,
        scopedControls: await readProfileScopedControls(
          await readAdapterManifest(adapter),
          { profileId: "kernel.memory", claimIds: claims }
        ),
        semanticAssertions: profileSemanticAssertions(
          claims,
          await readPlans(await readAdapterManifest(adapter), {
            packets: [],
            plans: [],
          })
        ),
        conditionalAssertions: evidence.checkResults
          .flatMap((check) =>
            check.assertionResults
              .filter(
                (assertion) =>
                  assertion.when === "applied" && assertion.status === "pass"
              )
              .map((assertion) => assertion.assertionId)
          )
          .filter((id) =>
            profileConditionalAssertions(claims, plans).includes(id)
          ),
      };
      expect(await matchesControlRun(report, expected)).toBe(
        controlRunIdentifier
      );
      expect(
        await matchesControlRun(report, {
          ...expected,
          implementation: "0".repeat(64),
        })
      ).toBeUndefined();
      expect(
        await matchesControlRun(report, {
          ...expected,
          adapterManifest: "0".repeat(64),
        })
      ).toBeUndefined();
      for (const field of verifierFields) {
        const changed = structuredClone(report);
        const changedDocument = record(changed);
        const changedRuns = changedDocument.controlRuns;
        if (!Array.isArray(changedRuns)) {
          throw new Error("missing runs");
        }
        const changedRun = record(
          changedRuns.find((run) => record(run).id === controlRunIdentifier)
        );
        const changedDigests = record(changedRun.verifierDigests);
        changedDigests[field] = "0".repeat(64);
        changedRun.verifierDigests = changedDigests;
        changedDocument.controlRuns = changedRuns.map((run) =>
          record(run).id === controlRunIdentifier ? changedRun : run
        );
        expect(
          await matchesControlRun(changedDocument, expected)
        ).toBeUndefined();
      }
      const altered = record(structuredClone(report));
      if (!(
        Array.isArray(altered.reports) && Array.isArray(controlRun.adapters)
      )) {
        throw new TypeError("missing control runs");
      }
      const first = record(altered.reports[0]);
      if (!Array.isArray(first.mutants)) {
        throw new TypeError("missing mutants");
      }
      const index = first.mutants.findIndex((value: unknown) =>
        negativeControls.includes(string(record(value).mutantId))
      );
      if (index < 0) {
        throw new Error("missing required control");
      }
      const mutant = record(first.mutants[index]);
      mutant.outcome = "survived";
      first.mutants[index] = mutant;
      altered.reports[0] = first;
      const alteredRun = { ...controlRun };
      alteredRun.outcomes = controlOutcomes([first]);
      alteredRun.id = await controlRunId({
        profile: "kernel.memory",
        status: "pass",
        verifierDigests,
        adapters: controlRun.adapters.map((value) => {
          const entry = record(value);
          return {
            adapter: string(entry.adapter),
            adapterManifest: string(entry.adapterManifest),
            implementation: string(entry.implementation),
          };
        }),
        outcomes: controlOutcomes([first]),
      });
      altered.controlRuns = runs.map((run) =>
        record(run).id === controlRunIdentifier ? alteredRun : run
      );
      expect(await matchesControlRun(altered, expected)).toBeUndefined();
    }
    const rustRequired = await run([
      "tools/conformance/harness/run.ts",
      "--adapter",
      rustAdapter,
      "--control-report",
      reportPath,
      "--require-certified",
      "--concurrency",
      "4",
      "--evidence-out",
      path.join(directory, "rust.json"),
      "--summary-only",
    ]);
    expect(rustRequired.code).toBe(1);
    const rustEvidence = record(
      JSON.parse(await readFile(path.join(directory, "rust.json"), "utf8"))
    );
    expect(rustEvidence.status).toBe("pass");
    expect(rustEvidence.certificate).toBeUndefined();
    expect(rustEvidence.digests).toBeUndefined();
    const rustChecks = rustEvidence.checkResults;
    if (!Array.isArray(rustChecks)) {
      throw new TypeError("missing Rust check results");
    }
    for (const check of rustChecks) {
      expect(legacyIds.has(string(record(check).checkId))).toBe(false);
    }
    const rustSelection = rustEvidence.selection;
    if (!Array.isArray(rustSelection)) {
      throw new TypeError("missing Rust selection");
    }
    for (const value of rustSelection) {
      expect(legacyIds.has(string(record(value).checkId))).toBe(false);
    }
    const filtered = await run([
      "tools/conformance/harness/run.ts",
      "--adapter",
      adapters[0],
      "--control-report",
      reportPath,
      "--evidence-out",
      path.join(directory, "filtered", "run.json"),
      "--check",
      "kernel.syscall.concurrent_writer.a_first",
      "--summary-only",
    ]);
    expect(filtered.code, filtered.stderr + filtered.stdout).toBe(0);
    await expectUncertified(path.join(directory, "filtered"));
    const requiredFiltered = await run([
      "tools/conformance/harness/run.ts",
      "--adapter",
      adapters[0],
      "--control-report",
      reportPath,
      "--evidence-out",
      path.join(directory, "required-filtered.json"),
      "--require-certified",
      "--check",
      "kernel.syscall.concurrent_writer.a_first",
      "--summary-only",
    ]);
    expect(requiredFiltered.code).toBe(1);
    const capabilityFiltered = await run([
      "tools/conformance/harness/run.ts",
      "--adapter",
      adapters[0],
      "--control-report",
      reportPath,
      "--evidence-out",
      path.join(directory, "capability-filtered", "run.json"),
      "--capability",
      "kernel.codec",
      "--require-certified",
      "--summary-only",
    ]);
    expect(
      capabilityFiltered.code,
      capabilityFiltered.stderr + capabilityFiltered.stdout
    ).toBe(1);
    await expectUncertified(path.join(directory, "capability-filtered"));
    const output = path.join(directory, "comparison");
    const comparison = await run([
      "tools/conformance/meta-conformance/disagreements.ts",
      "--adapter",
      adapters[0],
      "--adapter",
      rustAdapter,
      "--capability",
      "kernel.syscall",
      "--output",
      output,
    ]);
    expect(comparison.code, comparison.stderr + comparison.stdout).toBe(0);
    const differences = record(
      JSON.parse(
        await readFile(path.join(output, "disagreements.json"), "utf8")
      )
    );
    expect(differences.counts).toMatchObject({
      disagreement: { differences: 0 },
      coverage: { differences: 0 },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 3_600_000);

test("control assertion scoping follows manifest claims alone", async () => {
  const manifest = await readAdapterManifest(adapters[0]);
  const [profile] = await readClaimedProfiles(
    manifest,
    manifest.authorityPackets
  );
  const packetPath = manifest.authorityPackets[0];
  if (profile === undefined || packetPath === undefined) {
    throw new Error("missing memory profile authority");
  }
  const scoped = await readProfileScopedControls(manifest, profile);
  expect(scoped).toContain("kernel.drop-uncommitted-staged-result-on-recovery");
  expect(scoped).toContain("kernel.accept-noncanonical-cbor");
  const packet = record(JSON.parse(await readFile(packetPath, "utf8")));
  const controls = record(
    JSON.parse(await readFile(string(packet.negativeControlManifest), "utf8"))
  ).controls;
  if (!Array.isArray(controls)) {
    throw new Error("missing control manifest entries");
  }
  const outside = controls
    .map(record)
    .find(
      (control) => control.mutantId === "kernel.resolve-object-across-scopes"
    );
  if (outside === undefined || !Array.isArray(outside.claimIds)) {
    throw new Error("missing scope control authority");
  }
  const outsideClaims = outside.claimIds.map(string);
  const excluded = await readProfileScopedControls(manifest, {
    ...profile,
    claimIds: profile.claimIds.filter(
      (claim) => !outsideClaims.includes(claim)
    ),
  });
  const outsideId = string(outside.mutantId);
  expect(excluded).not.toContain(outsideId);
  const reassigned = await readProfileScopedControls(manifest, {
    ...profile,
    claimIds: outside.claimIds.map(string),
  });
  expect(reassigned).toContain(outsideId);
  expect(reassigned).not.toContain("kernel.accept-noncanonical-cbor");
  expect(reassigned).not.toContain(
    "kernel.drop-uncommitted-staged-result-on-recovery"
  );
});

// Memory-authority regression evidence for mid-flow authority threading: every
// semantic document below lives only at synthetic memory paths that do not
// exist in the repository, so any silent fallthrough to repository authority
// either throws or observably changes the certificate outcome.
const syntheticAuthorityManifest: AdapterManifest = {
  adapterId: "synthetic-adapter",
  authorityPackets: ["synthetic/packet.json"],
  boundary: "shared",
  capabilities: ["synthetic.core"],
  command: ["bun", "synthetic/adapter.ts"],
  implementationId: "synthetic-implementation",
  language: "typescript",
  profiles: ["synthetic.profile"],
  protocol: {
    name: "tuvren.conformance-adapter",
    transport: "json-rpc-2.0-stdio",
    version: "0.1.0",
  },
  storage: "none",
  suiteId: "tuvren.synthetic",
  suiteVersion: "0.1.0",
};

const syntheticAuthorityProfile: CertificationProfile = {
  claimIds: ["synthetic.claim"],
  faultPoints: [],
  negativeControls: ["synthetic.mutant"],
  profileId: "synthetic.profile",
  requiredCapabilities: ["synthetic.core"],
  requiredEvidence: [],
};

const syntheticUndetectedClaims = [
  { claimId: "synthetic.claim", reason: "memory-only undetected reason" },
];

const syntheticCertificateAuthority =
  async (): Promise<CertificationAuthorityInput> => {
    const schemaEntries = await Promise.all(
      [
        ...Object.values(CERTIFICATION_SCHEMA_PATHS),
        ADAPTER_PROTOCOL_SCHEMA_PATHS.adapterManifest,
      ].map(
        async (schemaPath) =>
          [schemaPath, await readFile(schemaPath, "utf8")] as const
      )
    );
    const memory = createMemoryAuthoritySource({
      ...Object.fromEntries(schemaEntries),
      "synthetic/adapter.json": `${JSON.stringify(syntheticAuthorityManifest)}\n`,
      "synthetic/negative-controls.json": `${JSON.stringify({
        controls: [
          {
            activation: {
              precondition: "synthetic",
              signal: "synthetic.mutant.entered",
            },
            claimIds: ["synthetic.claim"],
            designatedAssertions: ["synthetic.check.1.resultField"],
            kind: "implementation",
            mutantId: "synthetic.mutant",
            profiles: ["synthetic.profile"],
            rule: "synthetic",
          },
        ],
      })}\n`,
      "synthetic/packet.json": `${JSON.stringify({
        certificationProfiles: "synthetic/profiles.json",
        negativeControlManifest: "synthetic/negative-controls.json",
        packetId: "synthetic.packet",
        undetectedRegisters: {
          "synthetic.profile": "synthetic/register.json",
        },
      })}\n`,
      "synthetic/profiles.json": `${JSON.stringify({
        profiles: [syntheticAuthorityProfile],
      })}\n`,
      "synthetic/register.json": `${JSON.stringify({
        "synthetic.claim": "memory-only undetected reason",
      })}\n`,
    });
    return await loadCertificationAuthorityInput(memory);
  };

const syntheticCertificatePlans = () => {
  const check = {
    assertions: [{ kind: "resultField" as const, field: "$.value", equals: 1 }],
    checkId: "synthetic.check",
    claimIds: ["synthetic.claim"],
    operation: "synthetic.operation",
  };
  const plan = {
    applicability: { capabilities: [] },
    checks: [check],
    packetId: "synthetic.packet",
    planId: "synthetic.plan",
    planVersion: "0.1.0",
  };
  return [
    {
      checks: [{ check, requiredEvidence: [] }],
      fixtures: new Map(),
      path: "synthetic.plan.json",
      plan,
      scenarios: new Map(),
    },
  ];
};

const syntheticCertificateDigests = (): CertificateDigests => ({
  adapterManifest: "synthetic-adapter-manifest-digest",
  catalogs: "synthetic-catalogs-digest",
  controls: "synthetic-controls-digest",
  fixtures: "synthetic-fixtures-digest",
  harness: "synthetic-harness-digest",
  implementation: "synthetic-implementation-digest",
  packet: "synthetic-packet-digest",
  plans: "synthetic-plans-digest",
  profiles: "synthetic-profiles-digest",
  verifierAuthority: "synthetic-verifier-authority-digest",
});

test("certificate composition reads authority only through the injected input", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "de006-authority-"));
  try {
    const authority = await syntheticCertificateAuthority();
    const profile = syntheticAuthorityProfile;
    const plans = syntheticCertificatePlans();
    const digests = syntheticCertificateDigests();
    const results = [
      {
        assertionResults: [],
        checkId: "synthetic.check",
        details: {
          process: { pid: 1, exit: { code: 0 } },
          schedule: [],
          storageIdentity: {},
        },
        status: "pass" as const,
      },
    ];
    const { adapterManifest, implementation, ...verifierDigests } = digests;
    const adapterIdentity = {
      adapter: "synthetic/adapter.json",
      adapterManifest,
      implementation,
    };
    const reports = [
      {
        control: {
          adapter: "synthetic/adapter.json",
          status: "pass",
          postBaseline: { status: "pass", conditionalAssertions: [] },
          conditionalAssertions: [],
        },
        counted: true,
        findings: [],
        mode: "enforcing",
        notRun: [],
        profile: profile.profileId,
        mutants: [
          {
            mutantId: "synthetic.mutant",
            kind: "implementation",
            outcome: "killed",
            activated: true,
            designatedAssertionsEvaluated: ["synthetic.check.1.resultField"],
            designatedFailures: ["synthetic.check.1.resultField"],
          },
        ],
      },
    ];
    const identity = {
      profile: profile.profileId,
      status: "pass" as const,
      verifierDigests,
      adapters: [adapterIdentity],
      outcomes: controlOutcomes(reports),
    };
    const reportPath = path.join(directory, "controls.json");
    await writeFile(
      reportPath,
      JSON.stringify({
        reports,
        controlRun: { ...identity, id: await controlRunId(identity) },
      })
    );
    const options = {
      adapter: "synthetic/adapter.json",
      controlReport: reportPath,
      capabilities: [],
      checks: [],
      packets: [],
      plans: [],
    };
    const certified = await finishCertificate(
      options,
      syntheticAuthorityManifest,
      profile,
      plans,
      results,
      "pass",
      digests,
      { digests, undetectedClaims: syntheticUndetectedClaims },
      authority
    );
    expect(certified.certificate).toEqual({
      complete: true,
      profile: profile.profileId,
      status: "certified",
    });
    expect(certified.undetectedClaims).toEqual(syntheticUndetectedClaims);
    expect(certified.negativeControlRunId).toBe(await controlRunId(identity));

    // The same composition without the injected input must fail: every
    // semantic document exists only in memory, so a repository read cannot
    // silently substitute for it anywhere in the chain.
    await expect(
      finishCertificate(
        options,
        syntheticAuthorityManifest,
        profile,
        plans,
        results,
        "pass",
        digests,
        { digests, undetectedClaims: syntheticUndetectedClaims }
      )
    ).rejects.toThrow();
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("profile bundle finalization reads registers and certificates through the injected input", async () => {
  const authority = await syntheticCertificateAuthority();
  const profile = syntheticAuthorityProfile;
  const options = {
    adapter: "synthetic/adapter.json",
    capabilities: [],
    checks: [],
    packets: [],
    plans: [],
  };
  const evidence = {
    boundary: "shared",
    checkResults: [],
    implementationId: "synthetic-implementation",
    language: "typescript",
    status: "pass" as const,
    suiteId: "tuvren.synthetic",
    suiteVersion: "0.1.0",
    summary: { failedChecks: 0, passedChecks: 0, totalChecks: 0 },
  };
  const bundles = await finalizeProfileBundles(
    options,
    syntheticAuthorityManifest,
    [profile],
    [],
    evidence,
    undefined,
    authority
  );
  expect(bundles).toHaveLength(1);
  expect(bundles[0]?.profileId).toBe(profile.profileId);
  expect(bundles[0]?.fields.undetectedClaims).toEqual(
    syntheticUndetectedClaims
  );
  expect(bundles[0]?.fields.certificate).toEqual({
    complete: false,
    profile: profile.profileId,
    status: "uncertified",
  });

  // Both the register read and the certificate finish inside finalization
  // must use the injected input: without it the memory-only packet cannot be
  // found through repository authority.
  await expect(
    finalizeProfileBundles(
      options,
      syntheticAuthorityManifest,
      [profile],
      [],
      evidence,
      undefined
    )
  ).rejects.toThrow();
});
