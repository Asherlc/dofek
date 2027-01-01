import type { InsightFindingLike } from "./insights-findings.ts";

const window = (startDate: string, endDate: string, value: number, nights: number) => ({
  startDate,
  endDate,
  value,
  nights,
});

export const sleepDurationFinding: InsightFindingLike = {
  id: "sleep_duration",
  category: "sleep",
  kind: "sleep_duration",
  evidence: {
    recent: window("2026-04-12", "2026-04-18", 480, 7),
    baseline: window("2026-02-15", "2026-04-11", 420, 28),
    changeMinutes: 60,
  },
};

export const sleepOnsetFinding: InsightFindingLike = {
  id: "sleep_onset",
  category: "sleep",
  kind: "sleep_onset",
  evidence: {
    recent: window("2026-04-12", "2026-04-18", 1410, 7),
    baseline: window("2026-02-15", "2026-04-11", 1380, 28),
    changeMinutes: 30,
  },
};

export const climbingVolumeFinding: InsightFindingLike = {
  id: "climbing_volume",
  kind: "climbing_volume",
  evidence: {
    recentValue: 300,
    baselineWeeklyAverage: 210,
    increasePercent: 42.86,
    recentWindow: { startDate: "2026-04-12", endDate: "2026-04-18" },
    baselineWindow: { startDate: "2026-02-15", endDate: "2026-04-11" },
  },
};

export const hrvAnomalyFinding: InsightFindingLike = {
  id: "daily_anomaly:hrv:2026-04-18",
  kind: "daily_anomaly",
  evidence: {
    metric: "hrv",
    observedOn: "2026-04-18",
    value: 42,
    baselineMean: 60,
    baselineStddev: 6,
    zScore: -3,
  },
};

export const hrvDeviationFinding: InsightFindingLike = {
  id: "baseline_deviation:hrv",
  kind: "baseline_deviation",
  evidence: {
    metric: "hrv",
    observedOn: "2026-04-18",
    value: 42,
    baselineMean: 60,
    baselineStddev: 6,
    deviation: -18,
    statusToken: "notable_deviation",
    intent: "higher",
    comparison: null,
  },
};

/** One fixture shared by the format tests and both client feeds. */
export const bodyTrendFinding = {
  id: "baseline_deviation:trend_weight",
  category: "body",
  kind: "baseline_deviation",
  evidence: {
    metric: "trend_weight",
    observedOn: null,
    value: 84,
    baselineMean: 80,
    baselineStddev: null,
    deviation: null,
    statusToken: "notable_deviation",
    intent: "lower",
    comparison: null,
    trend: {
      recent: { startDate: "2026-11-16", endDate: "2026-11-29", median: 84, observationCount: 7 },
      baseline: {
        startDate: "2026-09-21",
        endDate: "2026-11-15",
        median: 80,
        observationCount: 28,
      },
      change: 4,
    },
  },
} as const;

export const dashboardFindingsFixture = {
  evaluation: { evaluatedAt: "2026-11-29T15:00:00Z", timezone: "America/Los_Angeles" },
  findings: [
    {
      id: "daily_anomaly:hrv",
      category: "recovery",
      kind: "daily_anomaly",
      evidence: {
        metric: "hrv",
        observedOn: "2026-11-29",
        value: 48,
        baselineMean: 63,
        baselineStddev: 6,
        zScore: -2.5,
      },
    },
    {
      id: "daily_anomaly:resting_heart_rate",
      category: "recovery",
      kind: "daily_anomaly",
      evidence: {
        metric: "resting_heart_rate",
        observedOn: "2026-11-29",
        value: 62,
        baselineMean: 56,
        baselineStddev: 2.5,
        zScore: 2.4,
      },
    },
    bodyTrendFinding,
    {
      ...bodyTrendFinding,
      id: "baseline_deviation:body_fat_percentage",
      evidence: {
        ...bodyTrendFinding.evidence,
        metric: "body_fat_percentage",
        intent: "neutral",
        value: 18.4,
        baselineMean: 17.2,
        trend: {
          recent: { ...bodyTrendFinding.evidence.trend.recent, median: 18.4, observationCount: 8 },
          baseline: {
            ...bodyTrendFinding.evidence.trend.baseline,
            median: 17.2,
            observationCount: 25,
          },
          change: 1.2,
        },
      },
    },
  ],
} as const;

export const strengthFinding: InsightFindingLike = {
  id: "strength_progression:bench-press|barbell",
  kind: "strength_progression",
  evidence: {
    identityKey: "bench-press|barbell",
    exerciseId: "00000000-0000-4000-8000-000000000001",
    exerciseName: "Bench press",
    equipment: "Barbell",
    status: "ready",
    evidence: {
      kind: "rep_improvement",
      slot: 1,
      weightKg: 60,
      effort: { provider: "strong", rpeSpread: null, comparable: true },
      observations: [],
    },
    latestEvidenceDate: "2026-04-18",
  },
};

const overnight = (
  metric: "hrv" | "spo2" | "sleep_efficiency" | "skin_temperature",
  value: number,
  baselineMean: number,
  delta: number,
  baselineStddev: number,
  deviation: number,
  markerPosition: number,
) =>
  ({
    id: `baseline_deviation:${metric}`,
    kind: "baseline_deviation",
    category: metric === "sleep_efficiency" ? "sleep" : "recovery",
    evidence: {
      metric,
      observedOn: "2026-11-29",
      value,
      baselineMean,
      delta,
      markerPosition,
      baselineStddev,
      deviation,
      statusToken: "notable_deviation",
      intent: metric === "skin_temperature" ? "maintain" : "higher",
      comparison: null,
    },
  }) as const;

export const mixedDashboard = {
  evaluation: dashboardFindingsFixture.evaluation,
  findings: [
    {
      id: "sleep_onset",
      category: "sleep",
      kind: "sleep_onset",
      evidence: {
        recent: window("2026-11-23", "2026-11-29", 15, 7),
        baseline: window("2026-10-26", "2026-11-22", 1425, 26),
        changeMinutes: 30,
      },
    },
    {
      ...dashboardFindingsFixture.findings[0],
      evidence: {
        ...dashboardFindingsFixture.findings[0].evidence,
        delta: -15,
        markerPosition: 8.333333333333332,
      },
    },
    overnight("hrv", 48, 68, -20, 10, -2, 16.666666666666664),
    overnight("sleep_efficiency", 83.2, 91.2, -8, 4, -2, 16.666666666666664),
    overnight("spo2", 94.5, 96, -1.5, 1, -1.5, 25),
    overnight("skin_temperature", 36.5, 35.5, 1, 0.4, 2.5, 91.66666666666667),
    bodyTrendFinding,
  ],
} as const;
