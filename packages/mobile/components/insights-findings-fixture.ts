import type { AppRouterOutputs } from "dofek-server/router";

export type InsightFinding = AppRouterOutputs["insights"]["findings"]["findings"][number];

export const sleepDurationFinding: InsightFinding = {
  id: "sleep_duration",
  category: "sleep",
  kind: "sleep_duration",
  evidence: {
    recent: { startDate: "2026-11-23", endDate: "2026-11-29", value: 420, nights: 6 },
    baseline: { startDate: "2026-10-26", endDate: "2026-11-22", value: 480, nights: 24 },
    changeMinutes: -60,
  },
};

export const climbingVolumeFinding: InsightFinding = {
  id: "climbing_volume",
  category: "climbing",
  kind: "climbing_volume",
  evidence: {
    recentValue: 300,
    baselineWeeklyAverage: 210,
    increasePercent: 42.86,
    recentWindow: { startDate: "2026-11-23", endDate: "2026-11-29" },
    baselineWindow: { startDate: "2026-11-01", endDate: "2026-11-22" },
  },
};

export const hrvAnomalyFinding: InsightFinding = {
  id: "daily_anomaly:hrv",
  category: "recovery",
  kind: "daily_anomaly",
  evidence: {
    metric: "hrv",
    observedOn: "2026-11-29",
    value: 42,
    baselineMean: 60,
    baselineStddev: 6,
    zScore: -3,
  },
};

export const hrvDeviationFinding: InsightFinding = {
  id: "baseline_deviation:hrv",
  category: "recovery",
  kind: "baseline_deviation",
  evidence: {
    metric: "hrv",
    observedOn: "2026-11-29",
    value: 44,
    baselineMean: 60,
    baselineStddev: 6,
    deviation: -2.67,
    statusToken: "far_from_baseline",
    intent: "higher",
    comparison: {
      recentDays: 7,
      baselineDays: 28,
      recentMean: 45,
      baselineMean: 60,
      delta: -15,
      direction: "decreasing",
    },
  },
};

export const readyStrengthFinding: InsightFinding = {
  id: "strength_progression:bench-press:barbell",
  category: "strength",
  kind: "strength_progression",
  evidence: {
    identityKey: "bench-press:barbell",
    exerciseId: "00000000-0000-4000-8000-000000000001",
    exerciseName: "Bench press",
    equipment: "Barbell",
    status: "ready",
    evidence: {
      kind: "rep_improvement",
      slot: 1,
      weightKg: 60,
      effort: { provider: "fitnotes", rpeSpread: 0.5, comparable: true },
      observations: [
        {
          date: "2026-11-20",
          activityId: "00000000-0000-4000-8000-000000000002",
          sourceActivityId: "00000000-0000-4000-8000-000000000003",
          sourceSetId: "00000000-0000-4000-8000-000000000004",
          provider: "fitnotes",
          setIndex: 1,
          weightKg: 60,
          reps: 10,
          rpe: 8,
          estimatedMaxKg: 80,
        },
      ],
    },
    latestEvidenceDate: "2026-11-20",
  },
};
