import { shiftDateYmd } from "@dofek/format/format";
import { median, medianAbsoluteDeviation } from "simple-statistics";
import type { BodyTrendEvidence } from "../contracts/insights-findings.ts";

interface DatedValue {
  date: string;
  value: number;
}

interface EvaluateBodyTrendInput {
  observations: readonly DatedValue[];
  evaluationDate: string;
  minimumChange: number;
}

const WINDOW_DAYS = 14;
const BASELINE_WINDOWS = 4;
/** One recent window plus every non-overlapping baseline window. */
export const BODY_TREND_HISTORY_DAYS = WINDOW_DAYS * (BASELINE_WINDOWS + 1);
const MIN_OBSERVATIONS_PER_HALF = 3;
const MIN_COMPARABLE_WINDOWS = 3;
const VARIATION_MAD_MULTIPLIER = 3;

interface WindowEvidence {
  startDate: string;
  endDate: string;
  median: number;
  observationCount: number;
  halves: [number[], number[]];
}

function valuesInWindow(
  byDate: ReadonlyMap<string, number>,
  startDate: string,
  endDate: string,
): number[] {
  return [...byDate]
    .filter(([date]) => date >= startDate && date <= endDate)
    .map(([, value]) => value);
}

function evaluateWindow(
  byDate: ReadonlyMap<string, number>,
  startDate: string,
  endDate: string,
): WindowEvidence | null {
  const firstHalfEnd = shiftDateYmd(startDate, WINDOW_DAYS / 2 - 1);
  const secondHalfStart = shiftDateYmd(startDate, WINDOW_DAYS / 2);
  const firstHalf = valuesInWindow(byDate, startDate, firstHalfEnd);
  const secondHalf = valuesInWindow(byDate, secondHalfStart, endDate);
  if (
    firstHalf.length < MIN_OBSERVATIONS_PER_HALF ||
    secondHalf.length < MIN_OBSERVATIONS_PER_HALF
  ) {
    return null;
  }
  return {
    startDate,
    endDate,
    median: median([...firstHalf, ...secondHalf]),
    observationCount: firstHalf.length + secondHalf.length,
    halves: [firstHalf, secondHalf],
  };
}

/**
 * Evaluate a sustained change from dated actual measurements. Windows are
 * anchored to the evaluation date in the account's local dates; interpolated
 * or missing days contribute no evidence. Returns null unless coverage,
 * persistence, historical variation, and the minimum change all qualify.
 */
export function evaluateBodyTrend(input: EvaluateBodyTrendInput): BodyTrendEvidence | null {
  const byDate = new Map<string, number>();
  for (const observation of input.observations) {
    if (!Number.isFinite(observation.value) || byDate.has(observation.date)) continue;
    byDate.set(observation.date, observation.value);
  }

  const recentStart = shiftDateYmd(input.evaluationDate, -(WINDOW_DAYS - 1));
  const recent = evaluateWindow(byDate, recentStart, input.evaluationDate);
  if (!recent) return null;

  const comparable: WindowEvidence[] = [];
  let windowEnd = shiftDateYmd(recentStart, -1);
  for (let index = 0; index < BASELINE_WINDOWS; index += 1) {
    const windowStart = shiftDateYmd(windowEnd, -(WINDOW_DAYS - 1));
    const candidate = evaluateWindow(byDate, windowStart, windowEnd);
    if (candidate) comparable.push(candidate);
    windowEnd = shiftDateYmd(windowStart, -1);
  }
  if (comparable.length < MIN_COMPARABLE_WINDOWS) return null;

  const windowMedians = comparable.map((window) => window.median);
  const baselineMedian = median(windowMedians);
  const variation = VARIATION_MAD_MULTIPLIER * medianAbsoluteDeviation(windowMedians);
  const change = recent.median - baselineMedian;
  const requiredChange = Number(Math.max(variation, input.minimumChange).toFixed(4));
  const absoluteShift = Number(Math.abs(change).toFixed(4));
  if (absoluteShift < requiredChange) return null;

  const increasing = change > 0;
  const halvesPersist = recent.halves.every((half) => {
    const halfMedian = median(half);
    return increasing ? halfMedian > baselineMedian : halfMedian < baselineMedian;
  });
  if (!halvesPersist) return null;

  const oldestComparable = comparable[comparable.length - 1];
  const newestComparable = comparable[0];
  if (!oldestComparable || !newestComparable) return null;

  return {
    recent: {
      startDate: recent.startDate,
      endDate: recent.endDate,
      median: recent.median,
      observationCount: recent.observationCount,
    },
    baseline: {
      startDate: oldestComparable.startDate,
      endDate: newestComparable.endDate,
      median: baselineMedian,
      observationCount: comparable.reduce((total, window) => total + window.observationCount, 0),
    },
    change,
  };
}
