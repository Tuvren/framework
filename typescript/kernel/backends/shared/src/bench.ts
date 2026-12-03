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

import type { PersistencePhase, PhaseSample } from "./index.js";

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * Best/median/p95/average timing summary over a set of duration samples.
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export interface TimingStats {
  averageNs: number;
  bestNs: number;
  medianNs: number;
  n: number;
  p95Ns: number;
}

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * A {@link TimingStats} summary for one named {@link PersistencePhase}.
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export interface PhaseStats extends TimingStats {
  phase: PersistencePhase;
}

const DECIMAL_INTEGER_PREFIX = /^[+-]?\d+/u;

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * Reads a benchmark sample-count override value.
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export const readSampleCount = (
  value: string | undefined
): number | undefined => {
  const raw = value;

  if (raw === undefined || raw.length === 0) {
    return undefined;
  }

  // Preserve decimal-prefix parsing, including trailing nondecimal text.
  const prefix = DECIMAL_INTEGER_PREFIX.exec(raw.trimStart())?.[0];
  const parsed = prefix === undefined ? Number.NaN : Number(prefix);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `BENCH_SAMPLE_COUNT must be a positive integer, received "${raw}"`
    );
  }

  return parsed;
};

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * The value at `rank` (e.g. `0.5` for median, `0.95` for p95) of
 * `sortedSamples`, which callers must already have sorted ascending.
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export const percentile = (
  sortedSamples: readonly number[],
  rank: number
): number => {
  if (sortedSamples.length === 0) {
    throw new Error("expected benchmark samples");
  }

  const index = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil(sortedSamples.length * rank) - 1)
  );
  const value = sortedSamples[index];

  if (value === undefined) {
    throw new Error("expected benchmark sample at percentile index");
  }

  return value;
};

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * Formats a nanosecond duration as the largest whole unit that keeps it readable.
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export const formatNs = (value: number): string => {
  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(3)}s`;
  }

  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(3)}ms`;
  }

  if (value >= 1000) {
    return `${(value / 1000).toFixed(3)}us`;
  }

  return `${value.toFixed(0)}ns`;
};

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * Groups recorded phase samples by phase and computes best/median/p95/avg/n per phase.
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export const summarizePhases = (
  samples: readonly PhaseSample[]
): PhaseStats[] => {
  const byPhase = new Map<PersistencePhase, number[]>();

  for (const sample of samples) {
    const durations = byPhase.get(sample.phase) ?? [];
    durations.push(sample.durationNs);
    byPhase.set(sample.phase, durations);
  }

  const phaseStats: PhaseStats[] = [];

  for (const [phase, durations] of byPhase) {
    const sorted = durations.toSorted((left, right) => left - right);
    phaseStats.push({
      averageNs:
        durations.reduce((total, duration) => total + duration, 0) /
        durations.length,
      bestNs: Math.min(...durations),
      medianNs: percentile(sorted, 0.5),
      n: durations.length,
      p95Ns: percentile(sorted, 0.95),
      phase,
    });
  }

  return phaseStats.toSorted((left, right) =>
    left.phase.localeCompare(right.phase)
  );
};

/* oxlint-disable jsdoc/check-tag-names -- Preserve the established API documentation tag. */
/**
 * Renders a phase-attribution table for stdout, one row per observed phase,
 * each line prefixed with `indent` (callers nesting this under their own
 * header line, e.g. sqlite-load-cost's "health phases:", pass a deeper
 * indent than a top-level table).
 *
 * @experimental
 */
/* oxlint-enable jsdoc/check-tag-names */
export const formatPhaseTable = (
  phases: readonly PhaseStats[],
  indent = "  "
): string => {
  if (phases.length === 0) {
    return `${indent}(no phase samples recorded)\n`;
  }

  const rows = phases.map(
    (phase) =>
      `${indent}${phase.phase.padEnd(10)} n=${phase.n} best ${formatNs(
        phase.bestNs
      )} median ${formatNs(phase.medianNs)} p95 ${formatNs(
        phase.p95Ns
      )} avg ${formatNs(phase.averageNs)}\n`
  );
  return rows.join("");
};
