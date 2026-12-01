import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { spawn } from "bun";

const root = path.resolve(import.meta.dirname, "../../../..");
const valid =
  '"activated":true,"activationCount":1,"kind":"implementation","mutantId":"probe","signal":"observed"';

/**
 * Observation encoding probes run against real checked-in catalog operations
 * because the precompiled runner is intentionally closed over generated
 * validator inventory. Two catalogued operations cover the probe matrix:
 *
 * - kernel.mutant.activation (spec/conformance/kernel/operations.json) declares
 *   a strict result-only observation schema, so result-domain encoding and
 *   schema rejections are genuine: the activation object is exactly the shape
 *   the schema declares.
 * - kernel.logical.branch-list (spec/conformance/kernel/legacy-operations.json)
 *   declares result, events, and state observations with permissive legacy
 *   value schemas. Because those schemas accept every structurally valid
 *   value, only the encoding layer can reject the probe payloads below — a
 *   schema rejection can never mask an encoding regression, and an undeclared
 *   domain can never masquerade as an encoding failure. Every rejected case
 *   also asserts the evidence diagnostic itself, not just the classification.
 */
interface EncodingProbe {
  readonly name: string;
  readonly fields: string;
  readonly events?: string;
  readonly inspectState?: string;
  readonly operation?: string;
  readonly packetId?: string;
  readonly catalog?: string;
  readonly diagnostic?: string;
  readonly domainLabel?: string;
}

const KERNEL_CATALOG = "spec/conformance/kernel/operations.json";
const LEGACY_CATALOG = "spec/conformance/kernel/legacy-operations.json";
const legacy = {
  catalog: LEGACY_CATALOG,
  operation: "kernel.logical.branch-list",
  packetId: "tuvren.kernel.legacy",
} as const;

const probes: readonly EncodingProbe[] = [
  { name: "valid", fields: valid },
  {
    name: "valid events and state encoding",
    fields: valid,
    ...legacy,
    events: '[{payload: {$bytes: "ff00"}}]',
    inspectState: '{payload: {$bytes: "ff00"}}',
  },
  { name: "legacy duplicate", fields: `${valid},"activationCount":1` },
  {
    name: "legacy fraction",
    fields: valid.replace('"activationCount":1', '"activationCount":1.5'),
  },
  {
    name: "duplicate",
    fields: `${valid},"activationCount":1`,
    diagnostic: "duplicate object key in adapter frame",
  },
  {
    name: "escaped duplicate",
    fields: `${valid},"activation\\u0043ount":1`,
    diagnostic: "duplicate object key in adapter frame",
  },
  {
    name: "fraction",
    fields: valid.replace('"activationCount":1', '"activationCount":1.5'),
    diagnostic: "integer in adapter frame",
  },
  {
    name: "rounded fraction",
    fields: valid.replace(
      '"activationCount":1',
      '"activationCount":1.0000000000000001'
    ),
    diagnostic: "integer in adapter frame",
  },
  {
    name: "unsafe integer",
    fields: valid.replace(
      '"activationCount":1',
      '"activationCount":9007199254740993'
    ),
    diagnostic: "integer in adapter frame",
  },
  {
    name: "negative zero",
    fields: valid.replace('"activationCount":1', '"activationCount":-0'),
    diagnostic: "integer in adapter frame",
  },
  {
    name: "undeclared",
    fields: `${valid},"verdict":true`,
    diagnostic: "additional properties",
    domainLabel: "kernel.mutant.activation.result",
  },
  {
    name: "map duplicate",
    fields: `${valid},"payload":{"$map":[["a",1],["a",2]]}`,
    ...legacy,
    diagnostic: "map keys must be unique strings",
    domainLabel: "kernel.logical.branch-list.result",
  },
  {
    name: "map non-string",
    fields: `${valid},"payload":{"$map":[[1,2]]}`,
    ...legacy,
    diagnostic: "map keys must be unique strings",
    domainLabel: "kernel.logical.branch-list.result",
  },
  {
    name: "events encoding",
    fields: valid,
    ...legacy,
    events: '[{payload: {$bytes: "FF"}}]',
    diagnostic: '$bytes must match pattern "^(?:[0-9a-f]{2})*$"',
    domainLabel: "kernel.logical.branch-list.events",
  },
  {
    name: "state encoding",
    fields: valid,
    ...legacy,
    inspectState: '{payload: {$bytes: "FF"}}',
    diagnostic: '$bytes must match pattern "^(?:[0-9a-f]{2})*$"',
    domainLabel: "kernel.logical.branch-list.state",
  },
];

for (const probe of probes) {
  test(`catalogued observation ${probe.name} is validated before captures and assertions`, async () => {
    const accepted = probe.diagnostic === undefined;
    const operation =
      probe.operation ??
      (probe.name.startsWith("legacy ")
        ? "probe.uncatalogued"
        : "kernel.mutant.activation");
    const packetId = probe.packetId ?? "tuvren.kernel.protocol";
    const catalog = probe.catalog ?? KERNEL_CATALOG;
    const dir = await mkdtemp(path.join(tmpdir(), "tuvren-db002-"));
    try {
      const packet = path.join(dir, "packet.json");
      const plan = path.join(dir, "plan.json");
      const adapter = path.join(dir, "adapter.json");
      const host = path.join(dir, "host.ts");
      await writeFile(
        host,
        `for await (const line of console) {
        const r = JSON.parse(line);
        if (r.method === "dispatch") {
          process.stdout.write('{"id":' + r.id + ',"jsonrpc":"2.0","result":{"kind":"result","value":{"result":{"activation":{${probe.fields}}}}}}\\n');
          continue;
        }
        const result = r.method === "initialize" ? { adapterId:"probe",capabilities:["probe"],packetId:r.params.packetId,planVersion:r.params.planVersion } : r.method === "events" ? ${probe.events ?? "[]"} : r.method === "inspectState" ? ${probe.inspectState === undefined ? "null" : probe.inspectState} : null;
        process.stdout.write(JSON.stringify({id:r.id,jsonrpc:"2.0",result}) + "\\n");
      }`
      );
      await writeFile(
        packet,
        JSON.stringify({
          conformancePlans: [
            { path: plan, planId: "probe", planVersion: "0.1.0" },
          ],
          // The precompiled runner intentionally supports checked-in authority
          // catalogs only, so the probe points at the real catalog file whose
          // operation declares the observation domains under test.
          operationCatalog: path.join(root, catalog),
          packetId,
        })
      );
      await writeFile(
        adapter,
        JSON.stringify({
          adapterId: "probe",
          authorityPackets: [packet],
          boundary: "shared",
          capabilities: ["probe"],
          command: ["bun", host],
          implementationId: "probe",
          language: "typescript",
          protocol: {
            name: "tuvren.conformance-adapter",
            transport: "json-rpc-2.0-stdio",
            version: "0.2.0",
          },
          suiteId: "probe",
          suiteVersion: "0.1.0",
        })
      );
      await writeFile(
        plan,
        JSON.stringify({
          applicability: { capabilities: ["probe"] },
          checks: [
            {
              assertions: [
                {
                  equals: "observed",
                  field: "$.trace.read.result.activation.signal",
                  kind: "resultField",
                },
              ],
              checkId: "probe",
              operation: "probe.trace",
              steps: [
                {
                  arguments: {},
                  capture: [
                    { name: "signal", path: "result.activation.signal" },
                  ],
                  operation,
                  stepId: "read",
                  ...(probe.inspectState === undefined
                    ? {}
                    : { inspectState: {} }),
                },
              ],
            },
          ],
          packetId,
          planId: "probe",
          planVersion: "0.1.0",
        })
      );
      const child = spawn(
        ["bun", "tools/conformance/harness/run.ts", "--adapter", adapter],
        {
          cwd: root,
          env: { ...process.env, VERIFY_LOG_DIR: path.join(dir, "logs") },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).not.toContain("SyntaxError");
      expect(code).toBe(accepted ? 0 : 1);
      const evidence: unknown = JSON.parse(stdout);
      expect(evidence).toMatchObject({
        checkResults: [
          accepted
            ? { status: "pass" }
            : {
                failure: { classification: "adapter_protocol" },
                status: "fail",
              },
        ],
      });
      if (!accepted) {
        expect(stdout).not.toContain('"errorEnvelope"');
        // Diagnostics-specific proof: the recorded failure message must be the
        // encoding or schema rejection under test — surfaced through the check
        // assertion messages — and never the undeclared-domain rejection, which
        // would mean the probe validated nothing about encoding at all.
        const messages = (
          evidence as {
            checkResults: { assertionResults?: { message?: string }[] }[];
          }
        ).checkResults.flatMap((check) =>
          (check.assertionResults ?? []).flatMap((assertion) =>
            assertion.message === undefined ? [] : [assertion.message]
          )
        );
        expect(messages.length).toBeGreaterThan(0);
        expect(
          messages.some((message) => message.includes(probe.diagnostic ?? "")),
          `expected a diagnostic containing ${JSON.stringify(probe.diagnostic)}; got ${JSON.stringify(messages)}`
        ).toBe(true);
        if (probe.domainLabel !== undefined) {
          expect(
            messages.some((message) =>
              message.includes(probe.domainLabel ?? "")
            ),
            `expected a diagnostic in domain ${probe.domainLabel}; got ${JSON.stringify(messages)}`
          ).toBe(true);
        }
        expect(
          messages.every((message) => !message.includes("does not declare")),
          `undeclared-domain rejection masqueraded as encoding rejection: ${JSON.stringify(messages)}`
        ).toBe(true);
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}
