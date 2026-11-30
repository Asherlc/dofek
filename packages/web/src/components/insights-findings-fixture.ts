import type { AppRouterOutputs } from "dofek-server/router";

type Finding = AppRouterOutputs["insights"]["findings"]["findings"][number];

export const sleepDurationFinding = {
  id: "sleep_duration",
  category: "sleep",
  kind: "sleep_duration",
  evidence: {
    recent: { startDate: "2026-04-12", endDate: "2026-04-18", value: 480, nights: 7 },
    baseline: { startDate: "2026-02-15", endDate: "2026-04-11", value: 420, nights: 28 },
    changeMinutes: 60,
  },
} satisfies Finding;

export const sleepOnsetFinding = {
  id: "sleep_onset",
  category: "sleep",
  kind: "sleep_onset",
  evidence: {
    recent: { startDate: "2026-04-12", endDate: "2026-04-18", value: 1410, nights: 7 },
    baseline: { startDate: "2026-02-15", endDate: "2026-04-11", value: 1380, nights: 28 },
    changeMinutes: 30,
  },
} satisfies Finding;

export const climbingVolumeFinding = {
  id: "climbing_volume",
  category: "climbing",
  kind: "climbing_volume",
  evidence: {
    recentValue: 300,
    baselineWeeklyAverage: 210,
    increasePercent: 42.86,
    recentWindow: { startDate: "2026-04-12", endDate: "2026-04-18" },
    baselineWindow: { startDate: "2026-02-15", endDate: "2026-04-11" },
  },
} satisfies Finding;

export const hrvAnomalyFinding = {
  id: "daily_anomaly:hrv:2026-04-18",
  category: "recovery",
  kind: "daily_anomaly",
  evidence: {
    metric: "hrv",
    observedOn: "2026-04-18",
    value: 42,
    baselineMean: 60,
    baselineStddev: 6,
    zScore: -3,
  },
} satisfies Finding;

export const hrvDeviationFinding = {
  id: "baseline_deviation:hrv",
  category: "recovery",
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
} satisfies Finding;

export const strengthFinding = {
  id: "strength_progression:bench-press|barbell",
  category: "strength",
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
      effort: { provider: "whoop", rpeSpread: 0.2, comparable: true },
      observations: [
        {
          date: "2026-11-20",
          activityId: "00000000-0000-4000-8000-000000000002",
          sourceActivityId: "00000000-0000-4000-8000-000000000003",
          sourceSetId: "00000000-0000-4000-8000-000000000004",
          provider: "whoop",
          setIndex: 1,
          weightKg: 60,
          reps: 10,
          rpe: 8,
          estimatedMaxKg: null,
        },
      ],
    },
    latestEvidenceDate: "2026-11-20",
  },
} satisfies Finding;

export const insightsFindingsFixture = [
  sleepDurationFinding,
  sleepOnsetFinding,
  climbingVolumeFinding,
  hrvAnomalyFinding,
  hrvDeviationFinding,
  strengthFinding,
] satisfies Finding[];
