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

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import process from "node:process";

const DOC_SOURCES = [
  {
    boundary: "framework",
    claimPrefix: "FWK",
    path: "docs/KrakenFrameworkSpecification.md",
  },
  {
    boundary: "kernel",
    claimPrefix: "KER",
    path: "docs/KrakenKernelSpecification.md",
  },
] as const;

const OUTPUT_DIR = ".constitution/reports";
const INVENTORY_PATH = `${OUTPUT_DIR}/epic-ad-normative-docs-claim-inventory.json`;
const MATRIX_PATH = `${OUTPUT_DIR}/epic-ad-docs-to-authority-coverage-matrix.json`;
const SUMMARY_PATH = `${OUTPUT_DIR}/epic-ad-docs-to-authority-freeze-gate-summary.md`;
const FRAMEWORK_DECISIONS_PATH = `${OUTPUT_DIR}/epic-ad-framework-deferred-surface-decisions.md`;
const LOCAL_DECISIONS_PATH = `${OUTPUT_DIR}/epic-ad-kernel-backend-provider-local-surface-decisions.md`;
const REPORT_PATH = `${OUTPUT_DIR}/epic-ad-typescript-freeze-gate-report.md`;
const CLOSURE_PATH = `${OUTPUT_DIR}/epic-ad-docs-to-authority-freeze-gate-closure-inventory.md`;

const NORMATIVE_PATTERN_SOURCE = String.raw`\b(must|must not|should|cannot|can not|never|always|required|requires|required|guarantee|guarantees|only|canonical|authoritative|valid|invalid|deferred|MUST|SHOULD|MAY)\b|\bdoes not define\b`;
const NORMATIVE_PATTERN = new RegExp(NORMATIVE_PATTERN_SOURCE, "iu");
const ANCHOR_BACKTICK_PATTERN = /`/gu;
const ANCHOR_UNSAFE_CHAR_PATTERN = /[^a-z0-9\s-]/gu;
const CODE_FENCE_COMMENT_PATTERN = /^\s*\/\//u;
const CODE_FENCE_INLINE_COMMENT_PATTERN = /\/\/(?<comment>.+)$/u;
const CODE_FENCE_STRONG_NORMATIVE_PATTERN = /\b(?<keyword>MUST|SHOULD|MAY)\b/u;
const HEADING_PATTERN = /^(?<marks>#{1,6})\s+(?<text>.+)$/u;
const LEADING_LIST_MARKER_PATTERN = /^\s*[-*]\s+/u;
const LINE_SPLIT_PATTERN = /\r?\n/u;
const LIST_ITEM_PATTERN = /^\s*(?:[-*]|\d+[.)])\s+/u;
const SECTION_NUMBER_PATTERN = /^(?<number>\d+(?:\.\d+)*)\b/u;
const SECTION_TRAILING_DASH_PATTERN = /-+$/gu;
const SECTION_UNSAFE_CHAR_PATTERN = /[^a-z0-9]+/gu;
const TABLE_ROW_PATTERN = /^\s*\|/u;
const WHITESPACE_PATTERN = /\s+/gu;
const EVIDENCE_PATH_PATTERN =
  /\b(?:typescript|rust|spec|reports|tools|constitution)\/[^\s;,)`]+/gu;
const CLAIM_ID_HASH_LENGTH = 12;
const REQUIRED_AUTHORITY_ANCHOR_FIELDS = [
  "authorityPacket",
  "conformancePlan",
  "fixture",
  "compatibilityEvidence",
] as const;

type SourceBoundary = (typeof DOC_SOURCES)[number]["boundary"];

type Classification =
  | "authority-backed-conformance-covered"
  | "implementation-local-evidence"
  | "implementation-defined"
  | "explicitly-deferred"
  | "missing-conformance-follow-up"
  | "stale-docs-corrected"
  | "unclassified";

interface DocSource {
  boundary: SourceBoundary;
  claimPrefix: string;
  path: string;
}

interface HeadingState {
  anchor: string;
  heading: string;
  level: number;
  sectionKey: string;
}

interface PendingProseBlock {
  heading: HeadingState;
  line: number;
  lines: string[];
}

interface DocParseState {
  claimedIds: Map<string, string>;
  claims: NormativeClaim[];
  headingStack: HeadingState[];
  inCodeFence: boolean;
  proseBlock: PendingProseBlock | null;
  rationaleLineCounts: Map<string, RationaleSection>;
  source: DocSource;
}

interface NormativeClaim {
  affectedBoundary: string;
  claimFingerprint: string;
  claimId: string;
  duplicateOf: string | null;
  line: number;
  rationaleContext: string;
  sectionAnchor: string;
  sectionHeading: string;
  sectionKey: string;
  sourceFile: string;
  text: string;
}

interface ClaimInventoryEntry extends NormativeClaim {
  adapterCapability: string;
  surface: string;
}

interface CoverageEntry extends ClaimInventoryEntry {
  authorityPacket: string;
  classification: Classification;
  compatibilityEvidence: string;
  conformancePlan: string;
  deferralRationale: string;
  docsCorrection: string;
  fixture: string;
  followUpTicket: string;
  generatedArtifact: string;
  implementationEvidence: string;
}

interface RationaleSection {
  affectedBoundary: string;
  nonNormativeLineCount: number;
  sectionAnchor: string;
  sectionHeading: string;
  sectionKey: string;
  sourceFile: string;
}

interface ClaimInventory {
  claims: ClaimInventoryEntry[];
  duplicateNormativeClaims: number;
  generatedBy: string;
  normativePattern: string;
  rationaleSections: RationaleSection[];
  sources: string[];
  totalIndependentClaims: number;
  totalNormativeClaims: number;
}

interface CoverageMatrix {
  duplicateClaims: number;
  entries: CoverageEntry[];
  generatedBy: string;
  primaryClassificationRule: string;
  totalClaims: number;
  totalIndependentClaims: number;
  unclassifiedClaims: number;
}

interface OutputArtifact {
  content: string;
  path: string;
}

interface EvidenceTemplate {
  adapterCapability: string;
  authorityPacket: string;
  compatibilityEvidence: string;
  conformancePlan: string;
  fixture: string;
  generatedArtifact: string;
}

const EVIDENCE = {
  // KRT-BC001/BC002: capability-orchestration model (ADR-0046) — four
  // execution classes, MCP-as-binding, exposure/invocation policy, and
  // per-class observation limits. All §11 normative claims are backed by
  // the cross-class integration conformance plan plus the per-class plans
  // promoted by Epics AW–BB.
  capabilityOrchestration: {
    adapterCapability: "framework.runtime-api",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/tools/plans/capability-orchestration-integration.json; spec/conformance/tools/plans/tuvren-server-execution-class.json; spec/conformance/tools/plans/tuvren-client-execution-class.json; spec/conformance/telemetry/plans/invocation-lifecycle-observation.json; spec/conformance/tools/plans/capability-policy.json",
    fixture: "spec/conformance/engine/scenarios/runtime-api-scenarios.json",
    generatedArtifact: "spec/core/artifacts/json-schema",
  },
  // Conversation-state ownership (framework spec §1.1 v0.21 note, ADR-0053,
  // PRD CAP-P0-069). The durable lineage is the unconditional source of truth
  // for a provider request; provider server-side state, carried continuity
  // artifacts, and provider-side caching are reconstructable optimizations,
  // never a correctness dependency. KRT-BH001 declared the conversation-state
  // conformance plan and registered it in the provider-api authority packet;
  // KRT-BH002–BH005 realized and proved the surface — reconstruct-from-DAG
  // request equality with no provider-held state, shreddable continuity (typed
  // erased read + byte-identical lineage hashes), the AY005 multi-turn
  // providerContinuity round-trip, correctness-neutral caching (identical
  // produced canonical result on miss vs hit), and the providerExecuted/dynamic
  // bridge-fidelity audit against vercel/ai #10888. The providers adapter
  // advertises providers.conversation-state-ownership and answers the plan's
  // operations, so the plan is runnable, registered, and evidence-backed: the
  // claim is now authority-backed-conformance-covered.
  conversationStateOwnership: {
    adapterCapability: "providers.conversation-state-ownership",
    authorityPacket: "spec/providers/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.providers-typescript-certification.json",
    conformancePlan:
      "spec/conformance/providers/plans/provider-api-conversation-state.json",
    fixture: "spec/conformance/providers/fixtures/provider-fixtures.json",
    generatedArtifact:
      "N/A - conversation-state ownership is conformance-plan authority without generated schema artifacts",
  },
  eventStream: {
    adapterCapability: "framework.event-stream",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/streaming/plans/event-stream-core.json; spec/conformance/streaming/plans/event-stream-extended.json",
    fixture: "spec/conformance/streaming/fixtures/stream-events.json",
    generatedArtifact: "spec/streaming/artifacts/json-schema",
  },
  // KRT-BD008: §4.12 Execution Bounds (ADR-0043) — the framework-owned hard-stop
  // guard above runner LoopPolicy. All §4.12 normative claims are backed by the
  // runtime-api execution-bounds checks promoted into
  // `runtime-api-callables-extended.json` (KRT-BD007) and the ExecutionBounds /
  // ExecutionBoundExceededDetails shapes generated from the shared-core packet.
  executionBounds: {
    adapterCapability: "framework.runtime-api",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/engine/plans/runtime-api-callables-extended.json",
    fixture: "spec/conformance/engine/scenarios/runtime-api-scenarios.json",
    generatedArtifact: "spec/core/artifacts/json-schema",
  },
  scopeRetirement: {
    adapterCapability: "kernel.backend-spi; kernel.backend-spi.scope-removal",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-postgres-certification.json",
    conformancePlan: "spec/conformance/kernel/plans/kernel-backend-spi.json",
    fixture: "spec/conformance/kernel/fixtures/backend-spi/records.json",
    generatedArtifact:
      "tools/conformance/harness/generated/authority/data-kernel-plans.ts",
  },
  turnOrder: {
    adapterCapability:
      "kernel.syscall; kernel.logical; kernel.protocol; kernel.backend-spi",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-postgres-certification.json; reports/compatibility/evidence/certification-harness.kernel-rust-certification.json",
    conformancePlan:
      "spec/conformance/kernel/plans/kernel-protocol-core-syscall.json; spec/conformance/kernel/plans/kernel-backend-spi.json",
    fixture:
      "spec/conformance/kernel/fixtures/lineage/turn-order.json; spec/conformance/kernel/fixtures/backend-spi/records.json",
    generatedArtifact:
      "tools/conformance/harness/generated/authority/data-kernel-plans.ts",
  },
  kernelProtocol: {
    adapterCapability: "kernel.protocol; kernel.logical",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json; reports/compatibility/evidence/certification-harness.kernel-rust-certification.json",
    conformancePlan:
      "spec/conformance/kernel/plans/kernel-protocol-core.json; spec/conformance/kernel/plans/kernel-protocol-extended.json",
    fixture:
      "spec/conformance/kernel/fixtures/kernel-protocol-logical.json; spec/conformance/kernel/fixtures/kernel-protocol-deterministic.json",
    generatedArtifact:
      "N/A - kernel protocol behavior is fixture/conformance-backed; grammar source is spec/kernel/cddl/kernel-records.cddl",
  },
  providerApi: {
    adapterCapability: "providers.provider-api; providers.ai-sdk-bridge",
    authorityPacket: "spec/providers/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.providers-typescript-certification.json",
    conformancePlan:
      "spec/conformance/providers/plans/provider-api-bridge.json; spec/conformance/providers/plans/provider-api-bridge-extended.json",
    fixture: "spec/conformance/providers/fixtures/provider-fixtures.json",
    generatedArtifact:
      "spec/providers/artifacts/json-schema; spec/providers/artifacts/openapi",
  },
  reactRunner: {
    adapterCapability: "framework.react-runner",
    authorityPacket: "spec/runners/react/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/runners/plans/react-runner-callables.json; spec/conformance/runners/plans/react-runner-extended.json",
    fixture: "spec/conformance/runners/scenarios/runner-api-scenarios.json",
    generatedArtifact:
      "N/A - react-runner packet is conformance-plan authority without generated schema artifacts",
  },
  // Data-lifecycle reclamation + crypto-shredding erasure (kernel spec §9.4,
  // ADR-0051). KRT-BF001 declared the maintenance.reclamation surface and its
  // conformance-plan reference; KRT-BF003/BF004 realize the primitive across the
  // memory, SQLite, and PostgreSQL backends. KRT-BF007 promoted the plan to
  // runnable, registered, evidence-backed conformance: the plan is registered in
  // the kernel-protocol packet, the three adapters advertise kernel.reclamation
  // and answer the reclaim-probe and erasure-probe operations, and the
  // compatibility evidence below records both across all three backends, so the
  // §9.4 claim is now authority-backed-conformance-covered.
  reclamation: {
    adapterCapability: "kernel.reclamation",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-postgres-certification.json",
    conformancePlan: "spec/conformance/kernel/plans/kernel-reclamation.json",
    fixture: "spec/conformance/kernel/fixtures/kernel-protocol-logical.json",
    generatedArtifact:
      "N/A - data-lifecycle reclamation and crypto-shredding erasure are conformance-plan authority without generated schema artifacts",
  },
  restartRecovery: {
    adapterCapability: "kernel.restart-recovery",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json",
    conformancePlan:
      "spec/conformance/kernel/plans/kernel-restart-recovery.json",
    fixture: "spec/conformance/kernel/fixtures/kernel-protocol-logical.json",
    generatedArtifact:
      "N/A - restart recovery is conformance-plan authority without generated schema artifacts",
  },
  // Backend-authoritative execution-lease clock (kernel spec §5.2, ADR-0050)
  // composed with side-effect-once under preemption (framework spec "Running
  // Lease Ownership", ADR-0052). KRT-BG001 declared the surface and its
  // conformance-plan reference; KRT-BG002/BG003/BG004 realized the backend-time
  // lease clock, the idempotency envelope, the no-retry-on-authority-loss
  // guarantee, and the client-result-as-proposal invariant. KRT-BG005 promoted
  // the plan to runnable, registered, evidence-backed conformance: the
  // PostgreSQL kernel adapter advertises kernel.shared-lease-clock and answers
  // the clock-skew-preemption operation (a peer's skewed-ahead wall clock cannot
  // preempt a lease the backend clock still considers live; after genuine
  // backend-clock expiry the completed side-effecting call is incorporated by
  // callId so the effect is driven at most once), and the framework adapter
  // answers the client-result-as-proposal operation (a client result returning
  // after authority loss is never committed). The compatibility evidence below
  // records both, so the claim is now authority-backed-conformance-covered.
  runLiveness: {
    adapterCapability:
      "kernel.run-liveness; kernel.shared-lease-clock; framework.run-liveness",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-postgres-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json; reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/kernel/plans/kernel-run-liveness.json; spec/conformance/engine/plans/runtime-api-lifecycle-extended.json",
    fixture: "spec/conformance/kernel/fixtures/kernel-protocol-logical.json",
    generatedArtifact:
      "N/A - run-liveness is conformance-plan authority without generated schema artifacts",
  },
  runnerApi: {
    adapterCapability: "framework.runner-api",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/runners/plans/runner-api-core.json; spec/conformance/runners/plans/runner-api-extended.json",
    fixture: "spec/conformance/runners/scenarios/runner-api-scenarios.json",
    generatedArtifact: "spec/runners/artifacts/json-schema",
  },
  runtimeApi: {
    adapterCapability: "framework.runtime-api",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/engine/plans/runtime-api-lifecycle.json; spec/conformance/engine/plans/runtime-api-lifecycle-extended.json; spec/conformance/engine/plans/runtime-api-callables.json; spec/conformance/engine/plans/runtime-api-callables-extended.json",
    fixture: "spec/conformance/engine/scenarios/runtime-api-scenarios.json",
    generatedArtifact: "spec/host/artifacts/json-schema",
  },
  runtimeOrchestration: {
    adapterCapability: "framework.orchestration",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/engine/plans/runtime-api-orchestration.json",
    fixture: "spec/conformance/engine/scenarios/runtime-api-scenarios.json",
    generatedArtifact: "spec/host/artifacts/json-schema",
  },
  // Scope-resolved object identity (kernel spec §2.3, ADR-0048/0049). KRT-BE001
  // declared the surface and its conformance-plan reference in the
  // kernel-protocol authority packet (bindingSections.scope-isolation), with the
  // cross-scope isolation conformance contract at kernel-scope-isolation.json.
  // KRT-BE007 promoted the plan to runnable, registered, evidence-backed
  // conformance: the plan is registered in the packet, the memory/SQLite/
  // PostgreSQL adapters advertise kernel.scope-isolation, and the
  // compatibility evidence below records the cross-scope-probe results, so the
  // claim is now authority-backed-conformance-covered.
  scopeIsolation: {
    adapterCapability: "kernel.scope-isolation",
    authorityPacket: "spec/kernel/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.kernel-typescript-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-sqlite-certification.json; reports/compatibility/evidence/certification-harness.kernel-typescript-postgres-certification.json",
    conformancePlan:
      "spec/conformance/kernel/plans/kernel-scope-isolation.json",
    fixture: "spec/conformance/kernel/fixtures/kernel-protocol-logical.json",
    generatedArtifact:
      "N/A - scope isolation is conformance-plan authority without generated schema artifacts",
  },
  // KRT-AL002 G1 split tool and approval-result authority out of
  // `runtime-api` into a dedicated `tuvren.framework.tool-contracts`
  // packet. Doc classifications that previously rooted tool/approval
  // claims at `runtimeApi` now route here so the freeze gate stops
  // blessing stale `runtime-api` anchors for those promoted claims.
  toolContracts: {
    adapterCapability: "framework.runtime-api",
    authorityPacket: "spec/core/authority-packet.json",
    compatibilityEvidence:
      "reports/compatibility/evidence/certification-harness.framework-typescript-certification.json",
    conformancePlan:
      "spec/conformance/tools/plans/tool-contracts-extended.json",
    fixture: "spec/conformance/engine/scenarios/runtime-api-scenarios.json",
    generatedArtifact:
      "spec/tools/artifacts/json-schema; spec/tools/artifacts/openapi/tool-contracts.openapi.json",
  },
} as const satisfies Record<string, EvidenceTemplate>;

const EMPTY_EVIDENCE: EvidenceTemplate = {
  adapterCapability: "N/A",
  authorityPacket: "N/A",
  compatibilityEvidence: "N/A",
  conformancePlan: "N/A",
  fixture: "N/A",
  generatedArtifact: "N/A",
};

interface ClassificationDecision {
  classification: Classification;
  deferralRationale: string;
  docsCorrection: string;
  evidence: EvidenceTemplate;
  followUpTicket: string;
  implementationEvidence: string;
  surface: string;
}

const resolveCliMode = (): "check" | "write" => {
  const args = process.argv.slice(2);
  const unexpectedArgs = args.filter((arg) => arg !== "--check");
  if (unexpectedArgs.length > 0) {
    throw new Error(
      `unsupported docs authority freeze gate arguments: ${unexpectedArgs.join(
        ", "
      )}`
    );
  }

  return args.includes("--check") ? "check" : "write";
};

const authorityAnchorPresenceFailures = (entry: CoverageEntry): string[] => {
  const failures: string[] = [];

  if (
    entry.adapterCapability === "N/A" ||
    entry.adapterCapability.length === 0
  ) {
    failures.push(`${entry.claimId} adapterCapability is missing`);
  }

  for (const field of REQUIRED_AUTHORITY_ANCHOR_FIELDS) {
    if (entry[field] === "N/A" || entry[field].length === 0) {
      failures.push(`${entry.claimId} ${field} is missing`);
    }
  }

  return failures;
};

const extractEvidencePaths = (value: string): string[] => {
  if (value === "N/A") {
    return [];
  }

  if (!value.startsWith("N/A -")) {
    return value.split(";").map((part) => part.trim());
  }

  return [...value.matchAll(EVIDENCE_PATH_PATTERN)].map((match) =>
    (match[0] ?? "").replaceAll(/[.,]+$/gu, "")
  );
};

const authorityEvidenceReferences = (
  entry: CoverageEntry
): {
  field: string;
  path: string;
}[] => {
  const references: { field: string; path: string }[] = [];

  for (const field of REQUIRED_AUTHORITY_ANCHOR_FIELDS) {
    references.push(
      ...extractEvidencePaths(entry[field]).map((path) => ({ field, path }))
    );
  }

  references.push(
    ...extractEvidencePaths(entry.generatedArtifact).map((path) => ({
      field: "generatedArtifact",
      path,
    }))
  );

  return references;
};

const isSection = (section: string, expected: string): boolean =>
  section === expected || section.startsWith(`${expected}.`);

const isSectionMajor = (section: string, major: string): boolean =>
  section === major || section.startsWith(`${major}.`);

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

const currentHeadingFor = (
  state: DocParseState,
  line: number
): HeadingState => {
  const currentHeading = state.headingStack.at(-1);
  if (currentHeading === undefined) {
    throw new Error(`missing heading state at ${state.source.path}:${line}`);
  }
  return currentHeading;
};

const isNormativeCodeFenceLine = (trimmed: string): boolean => {
  const commentMatch = CODE_FENCE_INLINE_COMMENT_PATTERN.exec(trimmed);
  if (commentMatch?.[1] !== undefined) {
    return NORMATIVE_PATTERN.test(commentMatch[1]);
  }

  return CODE_FENCE_STRONG_NORMATIVE_PATTERN.test(trimmed);
};

const addRationaleLines = (
  state: DocParseState,
  heading: HeadingState,
  lineCount: number
): void => {
  const rationaleKey = `${state.source.path}:${heading.anchor}`;
  const existing = state.rationaleLineCounts.get(rationaleKey);
  if (existing === undefined) {
    state.rationaleLineCounts.set(rationaleKey, {
      affectedBoundary: state.source.boundary,
      nonNormativeLineCount: lineCount,
      sectionAnchor: heading.anchor,
      sectionHeading: heading.heading,
      sectionKey: heading.sectionKey,
      sourceFile: state.source.path,
    });
    return;
  }

  existing.nonNormativeLineCount += lineCount;
};

const isImplicitScopeBoundaryBlock = (block: PendingProseBlock): boolean => {
  if (block.heading.sectionKey !== "10.9" || block.lines.length !== 1) {
    return false;
  }

  const [line] = block.lines;
  return (
    line === "This specification does not define:" ||
    LIST_ITEM_PATTERN.test(line ?? "")
  );
};

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  );
};

const toStableClaimId = async (
  source: DocSource,
  heading: HeadingState,
  text: string,
  claimedIds: Map<string, string>
): Promise<{
  claimFingerprint: string;
  claimId: string;
}> => {
  const fingerprintInput = [
    source.path,
    source.boundary,
    heading.sectionKey,
    heading.anchor,
    text.toLowerCase(),
  ].join("\n");
  const claimFingerprint = await sha256Hex(fingerprintInput);
  const baseClaimId = `${source.claimPrefix}-${claimFingerprint
    .slice(0, CLAIM_ID_HASH_LENGTH)
    .toUpperCase()}`;
  let claimId = baseClaimId;
  let suffix = 2;

  while (claimedIds.has(claimId)) {
    claimId = `${baseClaimId}-${suffix}`;
    suffix += 1;
  }

  claimedIds.set(claimId, claimFingerprint);

  return {
    claimFingerprint,
    claimId,
  };
};

const addDuplicateLinks = (
  claims: readonly NormativeClaim[]
): NormativeClaim[] => {
  const firstByNormalizedText = new Map<string, string>();

  return claims.map((claim) => {
    const normalized = claim.text.toLowerCase().replaceAll(/\W+/gu, " ").trim();
    const firstClaimId = firstByNormalizedText.get(normalized);

    if (firstClaimId === undefined) {
      firstByNormalizedText.set(normalized, claim.claimId);
      return claim;
    }

    return {
      ...claim,
      duplicateOf: firstClaimId,
    };
  });
};

const toInventoryEntry = (entry: CoverageEntry): ClaimInventoryEntry => ({
  adapterCapability: entry.adapterCapability,
  affectedBoundary: entry.affectedBoundary,
  claimFingerprint: entry.claimFingerprint,
  claimId: entry.claimId,
  duplicateOf: entry.duplicateOf,
  line: entry.line,
  rationaleContext: entry.rationaleContext,
  sectionAnchor: entry.sectionAnchor,
  sectionHeading: entry.sectionHeading,
  sectionKey: entry.sectionKey,
  sourceFile: entry.sourceFile,
  surface: entry.surface,
  text: entry.text,
});

const deferredDecision = (
  surface: string,
  rationale: string
): ClassificationDecision => ({
  classification: "explicitly-deferred",
  deferralRationale: rationale,
  docsCorrection:
    "Deferred scope is labeled in the docs authority notes and freeze gate report.",
  evidence: EMPTY_EVIDENCE,
  followUpTicket:
    "Future TechSpec/Tasks revision after TypeScript freeze closure",
  implementationEvidence: "N/A",
  surface,
});

const authorityDecision = (
  surface: string,
  evidence: EvidenceTemplate
): ClassificationDecision => ({
  classification: "authority-backed-conformance-covered",
  deferralRationale: "N/A",
  docsCorrection: "N/A",
  evidence,
  followUpTicket: "N/A",
  implementationEvidence: "N/A - measured through shared conformance evidence",
  surface,
});

// Kernel v0.12 / framework v0.21 SaaS-readiness *target* semantics are frozen
// human authority whose PORTABLE machine authority is deliberately deferred
// until the SaaS-readiness epics (BE/BF/BG/BH) promote it through the
// authority-packet + conformance + evidence cascade. Without explicit routing
// each claim would inherit its enclosing section's
// `authority-backed-conformance-covered` label by section-key prefix and falsely
// report coverage that does not exist yet, directly contradicting the
// "classified as deferred until the SaaS-readiness epics promote them" status
// lines in both specs. Route the version-status headers to explicitly-deferred
// and each behavioral target claim to its owning epic's alignment ticket.
const classifySaaSReadinessTargetClaim = (
  section: string,
  text: string
): ClassificationDecision | null => {
  if (
    text.includes("saas-readiness target semantics") &&
    text.includes("deferred until the saas-readiness epics")
  ) {
    return deferredDecision(
      "saas-readiness target authority status",
      "The v0.12/v0.21 status header lists SaaS-readiness target semantics whose portable machine authority is deferred until the SaaS-readiness epics (BE/BF/BG/BH) promote them."
    );
  }

  if (text.includes("scope-resolved identity (v0.12)")) {
    // KRT-BE007 promoted the §2.3 scope-resolved identity surface to runnable,
    // registered, evidence-backed conformance: the kernel-scope-isolation plan
    // is registered in the kernel-protocol authority packet, the memory, SQLite,
    // and PostgreSQL adapters advertise kernel.scope-isolation and answer the
    // cross-scope-probe operation, and per-backend compatibility evidence
    // records store.has / store.get / enumeration staying scope-confined.
    return authorityDecision(
      "kernel scope-resolved identity",
      EVIDENCE.scopeIsolation
    );
  }

  if (
    text.includes("backend-authoritative lease clock (v0.12)") ||
    text.includes("backend-authoritative lease clock (v0.21)")
  ) {
    // KRT-BG002 realized backend-time lease stamping and expiry comparison;
    // KRT-BG005 promoted the kernel-run-liveness plan to runnable, registered,
    // evidence-backed conformance via the PostgreSQL clock-skew-preemption check
    // (a peer's skewed-ahead clock cannot preempt a lease the backend clock still
    // considers live), so the claim is authority-backed-conformance-covered.
    return authorityDecision(
      "backend-authoritative lease clock",
      EVIDENCE.runLiveness
    );
  }

  if (text.includes("side-effect-once under preemption (v0.21)")) {
    // KRT-BG003/BG004 realized the idempotency envelope, the no-retry of
    // in-flight nonRetryable on authority loss, and the client-result-as-proposal
    // invariant; KRT-BG005 promoted the conformance to evidence-backed coverage.
    // The PostgreSQL clock-skew-preemption check proves the completed
    // side-effecting call is incorporated by callId so the effect is driven at
    // most once, and the framework client-result-as-proposal check proves a
    // client result returning after authority loss is never committed, so the
    // claim is authority-backed-conformance-covered. (ADR-0065 replaced the
    // original (runId, callId, fencingToken) triple with the (turnId, callId)
    // logical call identity: runId is per-attempt and the fencing token rotates
    // per renewal, so the old key churned on retry, resume, and recovery. The
    // identity is now genuinely stable across those, rather than cross-recovery
    // side-effect-once resting solely on composition.)
    return authorityDecision(
      "side-effect-once under preemption",
      EVIDENCE.runLiveness
    );
  }

  if (text.includes("conversation-state ownership (v0.21)")) {
    // KRT-BH001 declared the conversation-state conformance plan and registered
    // it in the provider-api authority packet; KRT-BH002–BH005 realized the
    // surface (reconstruct-from-DAG request equality with no provider-held
    // state, shreddable continuity, the AY005 multi-turn providerContinuity
    // round-trip, correctness-neutral caching, and the providerExecuted/dynamic
    // bridge-fidelity audit), and the providers adapter now advertises
    // providers.conversation-state-ownership and answers the plan's operations
    // under compatibility evidence, so the claim is now
    // authority-backed-conformance-covered (EPIC-BH closeout promotion).
    return authorityDecision(
      "conversation-state ownership",
      EVIDENCE.conversationStateOwnership
    );
  }

  // §9.4 carries the reclamation primitive directly; the appendix capability
  // index also summarizes "Reachability reclamation". Both are the same surface.
  // KRT-BF007 promoted the data-lifecycle conformance plan to runnable,
  // registered, evidence-backed coverage (reclaim-probe + erasure-probe across
  // the memory, SQLite, and PostgreSQL adapters), so the reclamation *mechanism*
  // is authority-backed-conformance-covered.
  //
  // The promoted plan's applicability is `kernel.reclamation`, so it only ever
  // runs against capability-bearing backends; it does NOT exercise the §9.4
  // `false` non-support row (a backend advertising maintenance.reclamation=false
  // rejecting with the `kernel_capability_unsupported` typed error). That row is
  // governed by the capability-gate contract (ADR-0034), not the reclamation
  // mechanism, so it is deliberately excluded here and left to the canonical
  // capability-gating classifier (classifyKernelCoreSection, §9 → KRT-AM010).
  // Letting the single ADR-0034 rule own that decision keeps this branch from
  // re-asserting coverage the capable-path evidence never produced. The
  // discriminator is the `kernel_capability_unsupported` typed-error code — a
  // stable contract token (kernel-types.ts / the kernel-protocol authority
  // packet), not incidental prose.
  if (
    (isSection(section, "9.4") ||
      (section === "appendix" && text.includes("reachab"))) &&
    text.includes("reclamation") &&
    !text.includes("kernel_capability_unsupported")
  ) {
    return authorityDecision(
      "kernel reachability reclamation",
      EVIDENCE.reclamation
    );
  }

  return null;
};

const isApprovalControlClaim = (text: string): boolean =>
  text.includes("approval") ||
  text.includes("resolveapproval") ||
  text.includes("paused run") ||
  text.includes("paused handle") ||
  text.includes("paused turn");

const promotedEpicAfDecision = (
  surface: string,
  evidence: EvidenceTemplate,
  followUpTicket: string
): ClassificationDecision => ({
  classification: "authority-backed-conformance-covered",
  deferralRationale:
    "N/A - Epic AF promoted this claim into boundary-owned authority and shared conformance evidence.",
  docsCorrection:
    "Epic AF closure records this claim as freeze-covered by authority packets, conformance plans, adapter observations, and compatibility evidence.",
  evidence,
  followUpTicket,
  implementationEvidence:
    "Shared certification-harness evidence is the portable authority; TypeScript local tests remain regression evidence only.",
  surface,
});

const missingConformanceDecision = (
  surface: string,
  evidence: EvidenceTemplate,
  followUpTicket: string,
  rationale: string
): ClassificationDecision => {
  if (followUpTicket.startsWith("KRT-AF")) {
    return promotedEpicAfDecision(surface, evidence, followUpTicket);
  }

  return {
    classification: "missing-conformance-follow-up",
    deferralRationale: rationale,
    docsCorrection:
      "Docs and AD reports label this as not freeze-covered until the follow-up ticket closes.",
    evidence,
    followUpTicket,
    implementationEvidence:
      "TypeScript local tests remain implementation evidence only until shared checks are promoted.",
    surface,
  };
};

const classifyFrameworkControlSurfaceClaim = (
  section: string,
  text: string
): ClassificationDecision | null => {
  if (isApprovalControlClaim(text)) {
    // KRT-AL002 G1 moved approval/tool authority onto the tool-contracts
    // packet, so approval-control claims must anchor to that packet (not
    // runtime-api) once the freeze gate routes its evidence accordingly.
    return missingConformanceDecision(
      "approval and cancellation control",
      EVIDENCE.toolContracts,
      "KRT-AF004",
      "Approval resume, paused cancellation, rejection, and resolveApproval control semantics require AF tool/approval checks before freeze closure."
    );
  }

  if (isSection(section, "6.10") && text.includes("cancellation")) {
    // Cancellation lifecycle stays on runtime-api: it is a lifecycle
    // behavior on the runtime callable, not part of the tool/approval
    // contract surface.
    return missingConformanceDecision(
      "runtime cancellation control",
      EVIDENCE.runtimeApi,
      "KRT-AF002",
      "Running cancellation and partial-staging behavior needs AF lifecycle negative/interleaving checks before freeze closure."
    );
  }

  return null;
};

const classifyFrameworkEventStreamSection = (
  section: string
): ClassificationDecision | null => {
  if (isSection(section, "6.4")) {
    // §6.4 covers parallel tool caps and mixed approval ordering, which
    // live under the AL-promoted tool-contracts packet; runtime-api no
    // longer owns these claims.
    return missingConformanceDecision(
      "tool parallelism and event ordering",
      EVIDENCE.toolContracts,
      "KRT-AF004",
      "Parallel tool caps, known non-executed outcomes, and mixed approval ordering need AF tool/approval checks before freeze closure."
    );
  }

  if (isSection(section, "6.5")) {
    return missingConformanceDecision(
      "aroundModel live/durable reconciliation",
      EVIDENCE.reactRunner,
      "KRT-AF003",
      "aroundModel replacement, retry, and durable/live response reconciliation need AF ReAct and extension-hook promotion before freeze closure."
    );
  }

  if (isSection(section, "6.7")) {
    return missingConformanceDecision(
      "worker subtree event forwarding",
      EVIDENCE.runtimeOrchestration,
      "KRT-AF005",
      "Worker subtree event forwarding is orchestration behavior that needs AF leftover closure before freeze coverage."
    );
  }

  return null;
};

const implementationDefinedDecision = (
  surface: string,
  rationale: string
): ClassificationDecision => ({
  classification: "implementation-defined",
  deferralRationale: rationale,
  docsCorrection:
    "Implementation-defined posture is labeled in the nearest docs authority note or decision report.",
  evidence: EMPTY_EVIDENCE,
  followUpTicket: "N/A unless AF promotes the surface",
  implementationEvidence:
    "Implementation evidence may exist, but it is not portable authority.",
  surface,
});

const implementationLocalDecision = (
  surface: string,
  implementationEvidence: string,
  rationale: string
): ClassificationDecision => ({
  classification: "implementation-local-evidence",
  deferralRationale: rationale,
  docsCorrection:
    "Docs and AD decision reports label this as local evidence rather than cross-language authority.",
  evidence: EMPTY_EVIDENCE,
  followUpTicket: "KRT-AF001 if portability is selected",
  implementationEvidence,
  surface,
});

const classifyFrameworkIntegrationSection = (
  section: string,
  text: string
): ClassificationDecision | null => {
  if (
    (isSection(section, "3.4") && text.includes("provider-")) ||
    text.includes("provider-anthropic")
  ) {
    return deferredDecision(
      "future provider adapter packages",
      "Future direct provider packages remain deferred until a later TechSpec activates concrete provider package work."
    );
  }

  if (
    [
      "adapter-normalization",
      "streaming-behavior",
      "validation",
      "lifecycle",
    ].includes(section)
  ) {
    return missingConformanceDecision(
      "structured output contract",
      EVIDENCE.runtimeApi,
      "KRT-AF004",
      "Structured-output adapter, streaming, validation, and lifecycle semantics need AF tool/provider/error-boundary checks before freeze closure."
    );
  }

  if (isSectionMajor(section, "3")) {
    return authorityDecision("provider API bridge", EVIDENCE.providerApi);
  }

  if (section === "approval-resume") {
    // KRT-AL002 G1: approval continuity is now owned by tool-contracts;
    // route approval-resume claims through the tool-contracts packet.
    return missingConformanceDecision(
      "approval resume semantics",
      EVIDENCE.toolContracts,
      "KRT-AF004",
      "Approval resume has TypeScript runtime evidence, but AF must promote the selected approval continuity checks into shared conformance."
    );
  }

  if (
    section === "running-lease-ownership" ||
    section === "stale-running-recovery"
  ) {
    return authorityDecision(
      "runtime lifecycle recovery",
      EVIDENCE.runLiveness
    );
  }

  if (isSection(section, "4.8") || isSection(section, "4.9")) {
    return authorityDecision(
      "runtime lifecycle recovery",
      EVIDENCE.runLiveness
    );
  }

  if (isSectionMajor(section, "4")) {
    return authorityDecision(
      "runtime and ReAct execution",
      EVIDENCE.runtimeApi
    );
  }

  if (isSection(section, "5.6")) {
    return authorityDecision("runner contract", EVIDENCE.runnerApi);
  }

  if (isSection(section, "5.3")) {
    return missingConformanceDecision(
      "runtime loop policy",
      EVIDENCE.runnerApi,
      "KRT-AF003",
      "Loop-policy continuation and invalid-combination semantics are shared runner behavior that AF must promote before freeze closure."
    );
  }

  if (isSectionMajor(section, "9")) {
    if (
      text.includes("ordering") ||
      text.includes("around") ||
      text.includes("beforeiteration") ||
      text.includes("afteriteration")
    ) {
      return missingConformanceDecision(
        "ReAct and extension hooks",
        EVIDENCE.reactRunner,
        "KRT-AF003",
        "Some hook behavior is already packet-backed, but AF must choose which ordering and nesting details become portable."
      );
    }

    return implementationDefinedDecision(
      "extension contracts",
      "Extension storage, composition, custom event, and hook policy details are intentionally local unless AF promotes selected ReAct behavior."
    );
  }

  if (isSectionMajor(section, "5")) {
    return implementationLocalDecision(
      "framework integration contracts",
      "typescript/runtime/test/runtime-core.foundation.test.ts; typescript/runners/react/test/react-runner.test.ts",
      "The local TypeScript contract implementations are not cross-language authority until selected by an authority packet and shared plan."
    );
  }

  return null;
};

const classifyFrameworkRuntimeSection = (
  section: string
): ClassificationDecision | null => {
  if (
    ["system-prompt", "reading-and-updating", "namespace-isolation"].includes(
      section
    )
  ) {
    return implementationDefinedDecision(
      "extension state and prompt contracts",
      "Extension prompt and state policy is explicitly framework-local unless AF promotes selected hook behavior."
    );
  }

  if (
    [
      "interceptresult",
      "handler-signature",
      "afterturn",
      "beforeiteration",
      "afteriteration",
      "aroundtool",
    ].includes(section)
  ) {
    return missingConformanceDecision(
      "ReAct and extension hooks",
      EVIDENCE.reactRunner,
      "KRT-AF003",
      "Extension hook result, ordering, and persistence semantics need AF promotion before they become portable cross-language authority."
    );
  }

  if (isSectionMajor(section, "7")) {
    return authorityDecision("host execution handle", EVIDENCE.runtimeApi);
  }

  if (
    [
      "agent-signaled-handoff",
      "handoff-context-engineering",
      "default-handoff-context-builder-preserve-trace",
    ].includes(section)
  ) {
    return missingConformanceDecision(
      "handoff and context engineering",
      EVIDENCE.runtimeOrchestration,
      "KRT-AF005",
      "Handoff and context-engineering behavior remains blocked on AF orchestration leftover closure."
    );
  }

  if (isSection(section, "10.1") || isSection(section, "10.7")) {
    return implementationDefinedDecision(
      "orchestration static config and extension scoping",
      "Epic AC left static config snapshotting and extension scoping as local evidence; KRT-AF005 decides whether to promote or keep them local."
    );
  }

  if (isSection(section, "10.2") || isSection(section, "10.5")) {
    return implementationDefinedDecision(
      "orchestration optional worker modes",
      "Synchronous workers and ordered pipelines are explicitly above the shared-core freeze surface."
    );
  }

  if (isSection(section, "10.9")) {
    return deferredDecision(
      "orchestration out-of-core boundaries",
      "Worker process management, agent discovery, delegated construction modes, and related higher-layer concerns require a later product plan."
    );
  }

  if (isSectionMajor(section, "10")) {
    return authorityDecision(
      "runtime orchestration",
      EVIDENCE.runtimeOrchestration
    );
  }

  if (isSectionMajor(section, "11")) {
    return authorityDecision(
      "capability orchestration",
      EVIDENCE.capabilityOrchestration
    );
  }

  return null;
};

const classifyKernelPortabilityNoteText = (
  text: string
): ClassificationDecision | null => {
  if (!(
    text.includes("epic ad freezes the portability reading") &&
    text.includes("docs-to-authority matrix")
  )) {
    return null;
  }

  return implementationDefinedDecision(
    "kernel docs-to-authority framing",
    "The Epic AD portability note describes the freeze gate classification model rather than portable kernel protocol behavior."
  );
};

const classifyKernelDeferredText = (
  section: string,
  text: string
): ClassificationDecision | null => {
  if (section !== "appendix" || !text.includes("deferred")) {
    return null;
  }

  return deferredDecision(
    "kernel deferred maintenance surfaces",
    "Merge rules, garbage collection, and related maintenance policies remain deferred until a later kernel storage or lifecycle plan activates them."
  );
};

const staleDocsDecision = (
  surface: string,
  docsCorrection: string
): ClassificationDecision => ({
  classification: "stale-docs-corrected",
  deferralRationale:
    "The previous wording could be read as Markdown carrying machine portability authority.",
  docsCorrection,
  evidence: EMPTY_EVIDENCE,
  followUpTicket: "N/A",
  implementationEvidence: "N/A",
  surface,
});

const classifyKernelPostureText = (
  text: string
): ClassificationDecision | null => {
  if (!(
    text.includes("single authoritative") || text.includes("authoritative for")
  )) {
    return null;
  }

  return staleDocsDecision(
    "kernel authority posture",
    "Docs preamble now distinguishes frozen human kernel semantics from promoted machine authority."
  );
};

const classifyKernelFramingSection = (
  section: string
): ClassificationDecision | null => {
  if (
    section === "preamble" ||
    section === "purpose" ||
    section === "1" ||
    section === "kraken-kernel-specification" ||
    section.startsWith("1.")
  ) {
    return authorityDecision(
      "kernel boundary framing",
      EVIDENCE.kernelProtocol
    );
  }

  return null;
};

const classifyKernelBackendSection = (
  _section: string,
  text: string
): ClassificationDecision | null => {
  if (
    (text.includes("structural sharing") ||
      text.includes("subtree hashes") ||
      text.includes("reused by reference")) &&
    !text.includes("cannot be diffed")
  ) {
    return implementationDefinedDecision(
      "kernel storage structural sharing",
      "Structural sharing and direct hash-node reuse are implementation freedoms unless a future storage-level packet promotes them."
    );
  }

  if (text.includes("implementation") && text.includes("may maintain")) {
    return implementationDefinedDecision(
      "kernel backend acceleration indexes",
      "Backend-local indexes may exist only as derived acceleration structures and are never canonical kernel records."
    );
  }

  if (text.includes("sqlite") || text.includes("physical")) {
    return implementationDefinedDecision(
      "kernel backend physical storage",
      "Physical storage strategy and backend internals remain implementation-defined unless a future storage packet promotes them."
    );
  }

  return null;
};

const classifyKernelRunLivenessSection = (
  section: string
): ClassificationDecision | null => {
  if (
    section.startsWith("5.2") ||
    section.includes("run-execution-leases") ||
    section.includes("stale-running-preemption")
  ) {
    return authorityDecision("kernel run liveness", EVIDENCE.runLiveness);
  }

  if (section.startsWith("5.7")) {
    return missingConformanceDecision(
      "kernel recovery edge states",
      EVIDENCE.restartRecovery,
      "KRT-AF006",
      "Restart recovery has a promoted smoke check, but the full crash-class matrix needs AF edge-state expansion before freeze closure."
    );
  }

  if (section === "crash-recovery-invariant") {
    return missingConformanceDecision(
      "kernel recovery edge states",
      EVIDENCE.restartRecovery,
      "KRT-AF006",
      "Checkpoint commit visibility and resume-or-fail-clean recovery semantics are covered by the promoted restart-recovery authority lane."
    );
  }

  return null;
};

const classifyKernelTurnOrder = (
  section: string,
  text: string
): ClassificationDecision | null => {
  if (section === "scope-retirement") {
    return {
      ...authorityDecision("kernel Scope retirement", EVIDENCE.scopeRetirement),
      implementationEvidence:
        "Shared scope-cutoff and scope-retirement checks on TypeScript memory, SQLite and PostgreSQL sample stale Object write rejection, committed readback, lifecycle retries and non-reuse after purge and reattachment. Native tests in typescript/kernel/backends/shared/test/scope-lifecycle.ts exercise both serialization orders, every mutation family, rollback before commit and recovery after lost confirmations through each store’s purge-scope tests.",
    };
  }
  if (
    section === "durable-creation-order" ||
    section === "turn-operations" ||
    (section === "turn-update-legality" && text.includes("ordered parent")) ||
    (section === "turn-lifecycle" && text.includes("ordered predecessor"))
  ) {
    return {
      ...authorityDecision("kernel Turn creation order", EVIDENCE.turnOrder),
      implementationEvidence:
        "Eight shared syscall scenarios sample lineage admission, rejection and Turn readback on TypeScript memory, SQLite, PostgreSQL and Rust. Only the three TypeScript stores also pass the shared turns-by-thread ordered list check. Native tests exercise all 25 histories at every prefix and in final order using typescript/kernel/runtime/test/turn-order-histories.ts, rust/kernel/src/memory/turn_order.rs, go/kernel/turn_test.go, python/kernel/tests/test_turn_order.py and dart/kernel/test/turn_order_test.dart. Native TypeScript tests also check integrity and reclamation. The *.turn-order.test.ts suites under typescript/kernel/backends check ordinals and rollback, with incompatible storage refusal and reopen on SQLite and PostgreSQL.",
    };
  }
  return null;
};

const classifyKernelAppendixSection = (
  section: string
): ClassificationDecision | null => {
  if (!(
    section.startsWith("appendix") ||
    [
      "run-status-transitions",
      "run-creation-legality",
      "turn-update-legality",
      "schema",
      "thread",
      "turntree",
      "turnnode",
      "branch",
      "staging",
      "run-lifecycle",
      "turn-lifecycle",
    ].includes(section)
  )) {
    return null;
  }

  return missingConformanceDecision(
    "kernel appendix validation matrix",
    EVIDENCE.kernelProtocol,
    "KRT-AF006",
    "Appendix legality and validation prose is portable intent, but AF must select edge-state checks before treating every row as freeze-covered."
  );
};

const classifyKernelCoreSection = (
  section: string
): ClassificationDecision | null => {
  if (
    [
      "tree-operations",
      "turnnode-operations",
      "run-lifecycle-operations",
    ].includes(section)
  ) {
    return authorityDecision(
      "kernel logical operations",
      EVIDENCE.kernelProtocol
    );
  }

  if (section.startsWith("2") || section.startsWith("3")) {
    return authorityDecision(
      "kernel protocol records",
      EVIDENCE.kernelProtocol
    );
  }

  if (section.startsWith("4") || section.startsWith("5")) {
    return authorityDecision(
      "kernel logical operations",
      EVIDENCE.kernelProtocol
    );
  }

  if (section.startsWith("6") || section.startsWith("7")) {
    return missingConformanceDecision(
      "kernel verdict and syscall edge states",
      EVIDENCE.kernelProtocol,
      "KRT-AF006",
      "Core protocol plans cover promoted logical behavior; AF decides which remaining verdict/syscall edge states need portable checks."
    );
  }

  if (section.startsWith("8")) {
    return authorityDecision("kernel invariants", EVIDENCE.kernelProtocol);
  }

  if (section.startsWith("9")) {
    return missingConformanceDecision(
      "kernel capability-gated syscalls",
      EVIDENCE.kernelProtocol,
      "KRT-AM010",
      "ADR-0034 capability gate semantics are authority-backed; conformance plans gain thread.enumeration check sets in KRT-AM010."
    );
  }

  return null;
};

const unclassifiedDecision = (
  surface: string,
  rationale: string
): ClassificationDecision => ({
  classification: "unclassified",
  deferralRationale: rationale,
  docsCorrection:
    "N/A - the docs authority freeze gate must classify this claim before closure.",
  evidence: EMPTY_EVIDENCE,
  followUpTicket: "Epic AD classifier update required",
  implementationEvidence: "N/A",
  surface,
});

const uniqueClaimEntries = <T extends Pick<NormativeClaim, "duplicateOf">>(
  entries: readonly T[]
): T[] => entries.filter((entry) => entry.duplicateOf === null);

const groupCount = <T>(
  values: readonly T[],
  keySelector: (value: T) => string
): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();

  for (const value of values) {
    const key = keySelector(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
};

const duplicateClaimCount = (
  entries: readonly Pick<NormativeClaim, "duplicateOf">[]
): number => entries.filter((entry) => entry.duplicateOf !== null).length;

const escapeTableCell = (value: string): string =>
  value.replaceAll("|", "\\|").replaceAll("\n", " ");

const renderCountTable = (
  counts: ReadonlyMap<string, number>,
  label: string
): string => {
  const lines = [`| ${label} | Count |`, "| --- | ---: |"];
  for (const [key, count] of [...counts.entries()].toSorted(([left], [right]) =>
    left.localeCompare(right)
  )) {
    lines.push(`| ${escapeTableCell(key)} | ${count} |`);
  }
  return lines.join("\n");
};

const renderSummary = (entries: readonly CoverageEntry[]): string => {
  const independentEntries = uniqueClaimEntries(entries);
  const byClassification = groupCount(
    independentEntries,
    (entry) => entry.classification
  );
  const byBoundary = groupCount(
    independentEntries,
    (entry) => entry.affectedBoundary
  );

  return [
    "# Epic AD Docs-to-Authority Freeze Gate Summary",
    "",
    "## Status",
    "",
    "Epic AD generated the normative claim inventory, coverage matrix, deferred-surface decisions, local-surface decisions, docs cleanup anchors, and TypeScript freeze gate report.",
    "",
    "## Source Inputs",
    "",
    "- `docs/KrakenFrameworkSpecification.md`",
    "- `docs/KrakenKernelSpecification.md`",
    "- `spec/*/authority-packet.json`",
    "- `spec/conformance/*/plans/*.json`",
    "- `reports/compatibility/compatibility-matrix.json` and `reports/compatibility/evidence/*.json`",
    "",
    "## Claim Counts",
    "",
    `- Matrix rows: ${entries.length}`,
    `- Independent claims: ${independentEntries.length}`,
    `- Duplicate rows linked by \`duplicateOf\`: ${duplicateClaimCount(entries)}`,
    "",
    "## Independent Claims By Boundary",
    "",
    renderCountTable(byBoundary, "Boundary"),
    "",
    "## Independent Claims By Primary Classification",
    "",
    renderCountTable(byClassification, "Classification"),
    "",
    "## Generated Artifacts",
    "",
    `- Claim inventory: \`${INVENTORY_PATH}\``,
    `- Coverage matrix: \`${MATRIX_PATH}\``,
    `- Framework decisions: \`${FRAMEWORK_DECISIONS_PATH}\``,
    `- Kernel/backend/provider decisions: \`${LOCAL_DECISIONS_PATH}\``,
    `- Freeze gate report: \`${REPORT_PATH}\``,
    `- Closure inventory: \`${CLOSURE_PATH}\``,
    "",
  ].join("\n");
};

const groupBy = <T>(
  values: readonly T[],
  keySelector: (value: T) => string
): ReadonlyMap<string, readonly T[]> => {
  const groups = new Map<string, T[]>();

  for (const value of values) {
    const key = keySelector(value);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, [value]);
    } else {
      existing.push(value);
    }
  }

  return groups;
};

const renderSurfaceTable = (
  groups: ReadonlyMap<string, readonly CoverageEntry[]>
): string => {
  const lines = [
    "| Surface | Independent Claims | Classifications | Follow-up | Blocks future implementation line? |",
    "| --- | ---: | --- | --- | --- |",
  ];

  for (const [surface, surfaceEntries] of [...groups.entries()].toSorted(
    ([left], [right]) => left.localeCompare(right)
  )) {
    const independentEntries = uniqueClaimEntries(surfaceEntries);
    const classifications = [
      ...new Set(independentEntries.map((entry) => entry.classification)),
    ].join(", ");
    const followUps = [
      ...new Set(independentEntries.map((entry) => entry.followUpTicket)),
    ]
      .filter((value) => value !== "N/A")
      .join(", ");
    const nonBlockingText =
      independentEntries.length > 0 &&
      independentEntries.every(
        (entry) =>
          entry.classification === "authority-backed-conformance-covered"
      )
        ? "No"
        : "No, if kept local/deferred";
    const blocks = independentEntries.some((entry) =>
      [
        "implementation-local-evidence",
        "missing-conformance-follow-up",
        "stale-docs-corrected",
      ].includes(entry.classification)
    )
      ? "Yes, until AF/docs evidence resolves it"
      : nonBlockingText;

    lines.push(
      `| ${escapeTableCell(surface)} | ${independentEntries.length} | ${escapeTableCell(classifications)} | ${escapeTableCell(followUps || "N/A")} | ${blocks} |`
    );
  }

  return lines.join("\n");
};

const renderFrameworkDecisions = (
  entries: readonly CoverageEntry[]
): string => {
  const frameworkEntries = entries.filter(
    (entry) => entry.affectedBoundary === "framework"
  );
  const surfaces = groupBy(frameworkEntries, (entry) => entry.surface);

  return [
    "# Epic AD Framework Deferred-Surface Decisions",
    "",
    "## Status",
    "",
    "Framework deferred-surface decisions are recorded from the docs-to-authority matrix. Claims with `authority-backed-conformance-covered` are portable only through the named packets/plans/evidence. Every other framework surface below is local, implementation-defined, deferred, or explicitly outside portable authority.",
    "",
    renderSurfaceTable(surfaces),
    "",
    "## Freeze Decisions",
    "",
    "- Promoted through Epic AF: selected `KRT-AF001`, `KRT-AF003`, `KRT-AF004`, and `KRT-AF005` rows are now `authority-backed-conformance-covered`.",
    "- Implementation-defined: extension storage/composition details, synchronous workers, ordered pipelines, stream adapter package topology, and orchestration static config or extension scoping unless a later plan promotes them.",
    "- Explicitly deferred: future direct provider packages, worker process management, agent discovery, delegated construction modes, custom future protocols, and ordered pipeline product work.",
    "- Stale docs: preamble wording that implied Markdown was the single machine authority has been corrected by the docs authority notes.",
    "",
  ].join("\n");
};

const renderLocalSurfaceDecisions = (
  entries: readonly CoverageEntry[]
): string => {
  const selected = entries.filter(
    (entry) =>
      entry.affectedBoundary === "kernel" ||
      entry.surface.includes("provider") ||
      entry.surface.includes("tool")
  );
  const surfaces = groupBy(selected, (entry) => entry.surface);

  return [
    "# Epic AD Kernel, Backend, and Provider Local-Surface Decisions",
    "",
    "## Status",
    "",
    "Kernel, backend, provider, and tool surfaces are separated from cross-language authority unless the matrix maps them to a packet, shared plan, fixture, adapter capability, and compatibility evidence.",
    "",
    renderSurfaceTable(surfaces),
    "",
    "## Decisions",
    "",
    "- Official backend guarantees: kernel logical behavior is portable through `tuvren.kernel.protocol`; backend physical storage, acceleration indexes, SQLite details, and process-local choices remain implementation-defined.",
    "- Provider behavior: provider-neutral bridge behavior is portable through `tuvren.providers.provider-api`; provider-family packages and native wire-format mechanics remain deferred or local.",
    "- Tool and approval behavior: the provider-neutral rows selected by `KRT-AF004` are now shared-conformance-covered; provider-family-native mechanics remain local or deferred.",
    "- Optional extensions: run-liveness remains capability-gated through `kernel.run-liveness`; it is not retroactively folded into the base protocol for implementations that do not advertise it.",
    "",
  ].join("\n");
};

const renderFreezeGateReport = (entries: readonly CoverageEntry[]): string => {
  const independentEntries = uniqueClaimEntries(entries);
  const authorityCount = independentEntries.filter(
    (entry) => entry.classification === "authority-backed-conformance-covered"
  ).length;
  const blocking = independentEntries.filter((entry) =>
    [
      "implementation-local-evidence",
      "missing-conformance-follow-up",
      "stale-docs-corrected",
    ].includes(entry.classification)
  );
  const nonBlocking = independentEntries.filter((entry) =>
    ["implementation-defined", "explicitly-deferred"].includes(
      entry.classification
    )
  );
  const remaining = independentEntries.filter(
    (entry) => entry.classification !== "authority-backed-conformance-covered"
  );
  const remainingSurfaces = groupBy(remaining, (entry) => entry.surface);

  return [
    "# Epic AD TypeScript Freeze Gate Report",
    "",
    "## Decision",
    "",
    "Epic AD established the docs-to-authority classification gate; this generated report now incorporates the closed Epic AF promotions for the selected portable surfaces. TypeScript freeze-readiness for the currently promoted surfaces is recorded by the Epic AF closure inventory and remains scoped to those surfaces.",
    "",
    "Rust framework product work remains blocked until a later TechSpec/Tasks revision explicitly activates a product implementation line.",
    "",
    "## Authority-Backed and Conformance-Covered Claims",
    "",
    `- Independent claims currently classified as authority-backed and conformance-covered: ${authorityCount}`,
    `- Duplicate matrix rows linked by \`duplicateOf\`: ${duplicateClaimCount(entries)}`,
    "- Evidence anchors: framework, provider, and kernel authority packets; shared conformance plans; boundary fixtures/scenarios; adapter capabilities; and compatibility evidence under `reports/compatibility/evidence/`.",
    "",
    "## Remaining Surfaces",
    "",
    `- Potentially blocking because still implementation-local or stale-docs-corrected: ${blocking.length}`,
    `- Non-blocking because they are explicitly implementation-defined or deferred: ${nonBlocking.length}`,
    "",
    "## Remaining Surface Detail",
    "",
    "Every remaining non-authority surface is listed below with its current posture. Rows kept implementation-defined or explicitly deferred are not portable runtime authority.",
    "",
    renderSurfaceTable(remainingSurfaces),
    "",
    "## Freeze Closure Evidence",
    "",
    "- `KRT-AE009` recorded the TypeScript semantic gravity-well decomposition without public API churn.",
    "- `KRT-AF001` converted selected portability claims into a generated packet/plan/fixture/adapter/evidence gap plan.",
    "- `KRT-AF002` through `KRT-AF006` added the selected shared checks and kept local/deferred behavior out of portable authority.",
    "- `KRT-AF007` wired guardrails so docs/conformance drift fails validation unless generated artifacts are updated.",
    "- `KRT-AF008` regenerated clean evidence through `bun run verify`, `bun run release-check`, `bun run conformance`, `bun run codegen`, and `bun run interop-smoke`.",
    "- `reports/compatibility/compatibility-matrix.json` reports the final check-level evidence for every affected implementation.",
    "",
    "## Blocker Statement",
    "",
    "No future framework implementation line, including Rust framework product behavior, is activated by Epic AD/AE/AF closure alone. A later planning revision must still name the next implementation line and its evidence gates.",
    "",
  ].join("\n");
};

const renderClosureInventory = (entries: readonly CoverageEntry[]): string => {
  const independentEntries = uniqueClaimEntries(entries);

  return [
    "# Epic AD Docs-to-Authority Freeze Gate Closure Inventory",
    "",
    "## Status",
    "",
    "Epic AD is closed in current repo reality.",
    "",
    "## Delivered Scope",
    "",
    "- The active freeze-readiness scope was already activated in `.constitution/tasks/` and `.constitution/tech-spec/` before this closure pass.",
    `- The normative docs claim inventory covers ${entries.length} matrix rows and ${independentEntries.length} independent claims from ` +
      "`docs/KrakenFrameworkSpecification.md` and `docs/KrakenKernelSpecification.md`.",
    "- The docs-to-authority coverage matrix assigns exactly one primary classification to every row and links duplicate rows through `duplicateOf` instead of treating them as separate independent requirements.",
    "- Framework deferred-surface decisions and kernel/backend/provider local-surface decisions are checked in as Epic AD handoff records.",
    "- Docs preambles now distinguish human semantic authority from machine portability authority and point readers to the AD matrix for freeze-readiness classification.",
    "- The freeze gate report records that TypeScript is not freeze-ready from AD alone and that Rust framework remains blocked until AE/AF and a later planning revision close the gate.",
    "",
    "## Evidence Anchors",
    "",
    `- Claim inventory: \`${INVENTORY_PATH}\``,
    `- Coverage matrix: \`${MATRIX_PATH}\``,
    `- Summary: \`${SUMMARY_PATH}\``,
    `- Framework deferred decisions: \`${FRAMEWORK_DECISIONS_PATH}\``,
    `- Kernel/backend/provider decisions: \`${LOCAL_DECISIONS_PATH}\``,
    `- Freeze gate report: \`${REPORT_PATH}\``,
    "- Docs cleanup: `docs/KrakenFrameworkSpecification.md`; `docs/KrakenKernelSpecification.md`; `.constitution/tech-spec/`",
    "",
    "## Closure Notes",
    "",
    "- TypeScript implementation source, implementation tests, conformance adapters, generic runner code, and Markdown prose remain forbidden authority for cross-implementation meaning.",
    "- Epic AF owns promotion of any remaining portable behavior into packet-backed shared conformance.",
    "- Epic AE owns TypeScript modular hardening. Epic AD did not change runtime behavior.",
    "",
  ].join("\n");
};

const independentClaimCount = (
  entries: readonly Pick<NormativeClaim, "duplicateOf">[]
): number => uniqueClaimEntries(entries).length;

const normalizeClaimText = (text: string): string =>
  text
    .replace(LEADING_LIST_MARKER_PATTERN, "")
    .replace(WHITESPACE_PATTERN, " ")
    .trim();

const toAnchor = (heading: string): string =>
  `#${heading
    .toLowerCase()
    .replace(ANCHOR_BACKTICK_PATTERN, "")
    .replace(ANCHOR_UNSAFE_CHAR_PATTERN, "")
    .trim()
    .replace(WHITESPACE_PATTERN, "-")}`;

const toSectionKey = (heading: string): string => {
  const numbered = SECTION_NUMBER_PATTERN.exec(heading);
  if (numbered?.[1] !== undefined) {
    return numbered[1];
  }

  if (heading.startsWith("Appendix")) {
    return "appendix";
  }

  return heading
    .toLowerCase()
    .replace(SECTION_UNSAFE_CHAR_PATTERN, "-")
    .replace(SECTION_TRAILING_DASH_PATTERN, "");
};

const formatJson = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`;

const forEachSequential = async <T>(
  values: readonly T[],
  operation: (value: T, index: number) => Promise<void>,
  index = 0
): Promise<void> => {
  const value = values[index];
  if (value === undefined) {
    return;
  }

  await operation(value, index);
  await forEachSequential(values, operation, index + 1);
};

const writeArtifacts = async (
  artifacts: readonly OutputArtifact[]
): Promise<void> => {
  await mkdir(OUTPUT_DIR, { recursive: true });

  await forEachSequential(artifacts, async (artifact) => {
    await writeFile(artifact.path, artifact.content, "utf-8");
  });
};

const checkArtifacts = async (
  artifacts: readonly OutputArtifact[]
): Promise<void> => {
  const stalePaths: string[] = [];

  await forEachSequential(artifacts, async (artifact) => {
    let currentContent: string;
    try {
      currentContent = await readFile(artifact.path, "utf-8");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        stalePaths.push(artifact.path);
        return;
      }
      throw error;
    }

    if (currentContent !== artifact.content) {
      stalePaths.push(artifact.path);
    }
  });

  if (stalePaths.length > 0) {
    throw new Error(
      "docs authority freeze gate artifacts are stale. " +
        `Run \`bun run docs:authority-freeze\` and commit the updated files: ${stalePaths.join(
          ", "
        )}`
    );
  }
};

const pushClaim = async (
  state: DocParseState,
  heading: HeadingState,
  claimText: string,
  line: number
): Promise<void> => {
  const normalizedText = normalizeClaimText(claimText);
  const { claimFingerprint, claimId } = await toStableClaimId(
    state.source,
    heading,
    normalizedText,
    state.claimedIds
  );
  state.claims.push({
    affectedBoundary: state.source.boundary,
    claimFingerprint,
    claimId,
    duplicateOf: null,
    line,
    rationaleContext: "normative",
    sectionAnchor: heading.anchor,
    sectionHeading: heading.heading,
    sectionKey: heading.sectionKey,
    sourceFile: state.source.path,
    text: normalizedText,
  });
};

const flushProseBlock = async (state: DocParseState): Promise<void> => {
  if (state.proseBlock === null) {
    return;
  }

  const block = state.proseBlock;
  state.proseBlock = null;
  const claimText = block.lines.join(" ");

  if (
    NORMATIVE_PATTERN.test(claimText) ||
    isImplicitScopeBoundaryBlock(block)
  ) {
    await pushClaim(state, block.heading, claimText, block.line);
    return;
  }

  addRationaleLines(state, block.heading, block.lines.length);
};

const parseStandaloneClaimLine = async (
  state: DocParseState,
  heading: HeadingState,
  trimmed: string,
  line: number
): Promise<void> => {
  await flushProseBlock(state);
  if (NORMATIVE_PATTERN.test(trimmed)) {
    await pushClaim(state, heading, trimmed, line);
  } else {
    addRationaleLines(state, heading, 1);
  }
};

const parseCodeFenceLine = async (
  state: DocParseState,
  heading: HeadingState,
  trimmed: string,
  line: number
): Promise<void> => {
  if (trimmed.length === 0) {
    return;
  }

  if (CODE_FENCE_COMMENT_PATTERN.test(trimmed)) {
    addRationaleLines(state, heading, 1);
    return;
  }

  if (isNormativeCodeFenceLine(trimmed)) {
    await parseStandaloneClaimLine(state, heading, trimmed, line);
    return;
  }

  addRationaleLines(state, heading, 1);
};

const parseHeadingLine = async (
  state: DocParseState,
  headingMatch: RegExpExecArray,
  line: number
): Promise<void> => {
  await flushProseBlock(state);
  const [, marker, headingText] = headingMatch;
  if (marker === undefined || headingText === undefined) {
    throw new Error(`invalid heading at ${state.source.path}:${line}`);
  }
  const level = marker.length;
  state.headingStack.splice(level - 1);
  state.headingStack.push({
    anchor: toAnchor(headingText),
    heading: headingText,
    level,
    sectionKey: toSectionKey(headingText),
  });
};

const appendProseLine = async (
  state: DocParseState,
  heading: HeadingState,
  trimmed: string,
  line: number
): Promise<void> => {
  if (LIST_ITEM_PATTERN.test(trimmed)) {
    await flushProseBlock(state);
  }

  if (state.proseBlock === null) {
    state.proseBlock = {
      heading,
      line,
      lines: [trimmed],
    };
    return;
  }

  state.proseBlock.lines.push(trimmed);
};

const parseDocLine = async (
  state: DocParseState,
  rawLine: string,
  line: number
): Promise<void> => {
  const trimmed = rawLine.trim();

  if (trimmed.startsWith("```")) {
    await flushProseBlock(state);
    state.inCodeFence = !state.inCodeFence;
    return;
  }

  const currentHeading = currentHeadingFor(state, line);

  if (state.inCodeFence) {
    await parseCodeFenceLine(state, currentHeading, trimmed, line);
    return;
  }

  if (trimmed.length === 0 || trimmed === "---") {
    await flushProseBlock(state);
    return;
  }

  const headingMatch = HEADING_PATTERN.exec(trimmed);
  if (headingMatch !== null) {
    await parseHeadingLine(state, headingMatch, line);
    return;
  }

  if (TABLE_ROW_PATTERN.test(trimmed)) {
    await parseStandaloneClaimLine(state, currentHeading, trimmed, line);
    return;
  }

  await appendProseLine(state, currentHeading, trimmed, line);
};

const parseDocSource = async (
  source: DocSource
): Promise<{
  claims: NormativeClaim[];
  rationaleSections: RationaleSection[];
}> => {
  const text = await readFile(source.path, "utf-8");
  const state: DocParseState = {
    claimedIds: new Map<string, string>(),
    claims: [],
    headingStack: [
      {
        anchor: "#top",
        heading: "Document Preamble",
        level: 1,
        sectionKey: "preamble",
      },
    ],
    inCodeFence: false,
    proseBlock: null,
    rationaleLineCounts: new Map<string, RationaleSection>(),
    source,
  };

  await forEachSequential(
    text.split(LINE_SPLIT_PATTERN),
    async (rawLine, index) => {
      await parseDocLine(state, rawLine, index + 1);
    }
  );

  await flushProseBlock(state);

  return {
    claims: state.claims,
    rationaleSections: [...state.rationaleLineCounts.values()],
  };
};

const classifyFrameworkCoreSection = (
  section: string,
  text: string
): ClassificationDecision | null => {
  if (section === "6.9" && text.includes("package topology")) {
    return implementationDefinedDecision(
      "stream adapter package topology",
      "TypeScript stream adapter package topology and AG-UI version pinning are implementation-line evidence, not portable event-stream authority."
    );
  }

  const eventSectionDecision = classifyFrameworkEventStreamSection(section);
  if (eventSectionDecision !== null) {
    return eventSectionDecision;
  }

  if (isSection(section, "1.8") || isSectionMajor(section, "6")) {
    return authorityDecision("framework event stream", EVIDENCE.eventStream);
  }

  if (isSection(section, "1.5") || isSection(section, "4.10")) {
    return authorityDecision(
      "runtime resolution and errors",
      EVIDENCE.runtimeApi
    );
  }

  if (isSection(section, "1.7") || isSectionMajor(section, "8")) {
    // KRT-AL002 G1: tool and approval contracts now own a dedicated
    // packet at `tuvren.framework.tool-contracts`; route here instead of
    // runtime-api so the freeze evidence anchors to the packet that
    // actually owns these shapes.
    return missingConformanceDecision(
      "tool and approval contracts",
      EVIDENCE.toolContracts,
      "KRT-AF004",
      "Tool and approval shapes have TypeScript artifacts and runtime evidence, but the freeze pass keeps them out of portable truth until AF selects neutral checks."
    );
  }

  if (isSectionMajor(section, "1")) {
    return missingConformanceDecision(
      "shared framework type shapes",
      EVIDENCE.runtimeApi,
      "KRT-AF001",
      "Shared type prose is not by itself portable truth; AF must decide whether to promote more shape checks or leave them as binding projections."
    );
  }

  if (isSectionMajor(section, "2")) {
    return promotedEpicAfDecision(
      "framework state schema",
      EVIDENCE.runtimeApi,
      "KRT-AF001 if portability is selected"
    );
  }

  return classifyFrameworkIntegrationSection(section, text);
};

const classifyFrameworkClaim = (
  claim: NormativeClaim
): ClassificationDecision => {
  const section = claim.sectionKey;
  const text = claim.text.toLowerCase();

  const saasTargetDecision = classifySaaSReadinessTargetClaim(section, text);
  if (saasTargetDecision !== null) {
    return saasTargetDecision;
  }

  // KRT-BD008: §4.12 Execution Bounds is the framework-owned guard above
  // LoopPolicy (ADR-0043). Route every §4.12 claim deterministically to the
  // execution-bounds authority so incidental keywords (e.g. "tool", "cancel")
  // cannot misroute it through the control-surface or runtime classifiers.
  if (isSection(section, "4.12")) {
    return authorityDecision(
      "framework execution bounds",
      EVIDENCE.executionBounds
    );
  }

  if (
    text.includes("single authoritative") ||
    text.includes("authoritative for")
  ) {
    return staleDocsDecision(
      "framework authority posture",
      "Docs preamble now distinguishes human semantic authority from machine portability authority."
    );
  }

  if (text.includes("future runners")) {
    return deferredDecision(
      "future framework runners",
      "Future framework runners remain deferred until a later TechSpec and Tasks revision activates a concrete runner line."
    );
  }

  const controlSurfaceDecision = classifyFrameworkControlSurfaceClaim(
    section,
    text
  );
  if (controlSurfaceDecision !== null) {
    return controlSurfaceDecision;
  }

  if (
    section === "preamble" ||
    section === "0" ||
    section === "kraken-framework-specification"
  ) {
    return implementationDefinedDecision(
      "framework runner framing",
      "Runner framing explains the current semantic layering; portable claim status is determined by the matrix rows for the referenced concrete surfaces."
    );
  }

  const coreSectionDecision = classifyFrameworkCoreSection(section, text);
  if (coreSectionDecision !== null) {
    return coreSectionDecision;
  }

  const runtimeSectionDecision = classifyFrameworkRuntimeSection(section);
  if (runtimeSectionDecision !== null) {
    return runtimeSectionDecision;
  }

  return unclassifiedDecision(
    "framework unclassified surface",
    "Framework prose landed outside the Epic AD section classifier and must be explicitly routed before the freeze gate can pass."
  );
};

const classifyKernelClaim = (claim: NormativeClaim): ClassificationDecision => {
  const section = claim.sectionKey;
  const text = claim.text.toLowerCase();
  const saasTargetDecision = classifySaaSReadinessTargetClaim(section, text);
  if (saasTargetDecision !== null) {
    return saasTargetDecision;
  }
  const portabilityNoteDecision = classifyKernelPortabilityNoteText(text);
  if (portabilityNoteDecision !== null) {
    return portabilityNoteDecision;
  }
  const postureDecision = classifyKernelPostureText(text);
  if (postureDecision !== null) {
    return postureDecision;
  }
  const deferredDecisionResult = classifyKernelDeferredText(section, text);
  if (deferredDecisionResult !== null) {
    return deferredDecisionResult;
  }

  for (const classifier of [
    classifyKernelFramingSection,
    classifyKernelBackendSection,
    classifyKernelRunLivenessSection,
    classifyKernelTurnOrder,
    classifyKernelAppendixSection,
    classifyKernelCoreSection,
  ]) {
    const decision = classifier(section, text);
    if (decision !== null) {
      return decision;
    }
  }

  return unclassifiedDecision(
    "kernel unclassified surface",
    "Kernel prose landed outside the Epic AD section classifier and must be explicitly routed before the freeze gate can pass."
  );
};

const toCoverageEntry = (claim: NormativeClaim): CoverageEntry => {
  const decision =
    claim.affectedBoundary === "framework"
      ? classifyFrameworkClaim(claim)
      : classifyKernelClaim(claim);

  return {
    ...claim,
    adapterCapability: decision.evidence.adapterCapability,
    authorityPacket: decision.evidence.authorityPacket,
    classification: decision.classification,
    compatibilityEvidence: decision.evidence.compatibilityEvidence,
    conformancePlan: decision.evidence.conformancePlan,
    deferralRationale: decision.deferralRationale,
    docsCorrection: decision.docsCorrection,
    fixture: decision.evidence.fixture,
    followUpTicket: decision.followUpTicket,
    generatedArtifact: decision.evidence.generatedArtifact,
    implementationEvidence: decision.implementationEvidence,
    surface: decision.surface,
  };
};

const validateCoverageMatrixEvidence = async (
  entries: readonly CoverageEntry[]
): Promise<void> => {
  const failures: string[] = [];

  await forEachSequential(entries, async (entry) => {
    if (entry.classification !== "authority-backed-conformance-covered") {
      return;
    }

    failures.push(...authorityAnchorPresenceFailures(entry));

    await forEachSequential(
      authorityEvidenceReferences(entry),
      async (reference) => {
        if (!(await pathExists(reference.path))) {
          failures.push(
            `${entry.claimId} ${reference.field} path does not exist: ${reference.path}`
          );
        }
      }
    );
  });

  if (failures.length > 0) {
    throw new Error(
      `docs authority freeze gate evidence validation failed:\n${failures.join("\n")}`
    );
  }
};

const main = async (): Promise<void> => {
  const mode = resolveCliMode();
  const parsed = await Promise.all(DOC_SOURCES.map(parseDocSource));
  const claims = parsed.flatMap((result) => result.claims);
  const rationaleSections = parsed.flatMap(
    (result) => result.rationaleSections
  );
  const claimsWithDuplicates = addDuplicateLinks(claims);
  const matrixEntries = claimsWithDuplicates.map(toCoverageEntry);
  const inventoryClaims = matrixEntries.map(toInventoryEntry);
  const unclassifiedEntries = matrixEntries.filter(
    (entry) => entry.classification === "unclassified"
  );

  if (unclassifiedEntries.length > 0) {
    const examples = unclassifiedEntries
      .slice(0, 5)
      .map(
        (entry) =>
          `${entry.claimId} ${entry.sourceFile}:${entry.line} ${entry.sectionKey}`
      )
      .join("; ");
    throw new Error(
      `docs authority freeze gate found ${unclassifiedEntries.length} unclassified claims: ${examples}`
    );
  }
  await validateCoverageMatrixEvidence(matrixEntries);

  const inventory = {
    claims: inventoryClaims,
    duplicateNormativeClaims: duplicateClaimCount(claimsWithDuplicates),
    generatedBy: "bun tools/scripts/docs-authority-freeze-gate.ts",
    normativePattern: NORMATIVE_PATTERN.source,
    rationaleSections,
    sources: DOC_SOURCES.map((source) => source.path),
    totalIndependentClaims: independentClaimCount(claimsWithDuplicates),
    totalNormativeClaims: claimsWithDuplicates.length,
  } satisfies ClaimInventory;
  const matrix = {
    duplicateClaims: duplicateClaimCount(matrixEntries),
    entries: matrixEntries,
    generatedBy: "bun tools/scripts/docs-authority-freeze-gate.ts",
    primaryClassificationRule:
      "Each normative claim receives exactly one primary classification derived from its source section and explicit text markers.",
    totalClaims: matrixEntries.length,
    totalIndependentClaims: independentClaimCount(matrixEntries),
    unclassifiedClaims: unclassifiedEntries.length,
  } satisfies CoverageMatrix;
  const { claims: serializedClaims, ...inventoryMetadata } = inventory;
  const { entries: serializedEntries, ...matrixMetadata } = matrix;
  const claimsWithStableKeyOrder = serializedClaims.map(
    ({ affectedBoundary, ...claim }) => ({ affectedBoundary, ...claim })
  );
  const artifacts: readonly OutputArtifact[] = [
    {
      content: formatJson({
        ...inventoryMetadata,
        claims: claimsWithStableKeyOrder,
      }),
      path: INVENTORY_PATH,
    },
    {
      content: formatJson({ ...matrixMetadata, entries: serializedEntries }),
      path: MATRIX_PATH,
    },
    { content: renderSummary(matrixEntries), path: SUMMARY_PATH },
    {
      content: renderFrameworkDecisions(matrixEntries),
      path: FRAMEWORK_DECISIONS_PATH,
    },
    {
      content: renderLocalSurfaceDecisions(matrixEntries),
      path: LOCAL_DECISIONS_PATH,
    },
    { content: renderFreezeGateReport(matrixEntries), path: REPORT_PATH },
    { content: renderClosureInventory(matrixEntries), path: CLOSURE_PATH },
  ];

  if (mode === "check") {
    await checkArtifacts(artifacts);
    console.log(
      `docs authority freeze gate verified ${matrixEntries.length} classified claims`
    );
    return;
  }

  await writeArtifacts(artifacts);

  console.log(
    `docs authority freeze gate generated ${matrixEntries.length} classified claims`
  );
};

if (import.meta.main) {
  await main();
}
