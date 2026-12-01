import { describe, expect, it } from "vitest";
import {
  bodyTrendEvidenceSchema,
  findingsCategorySchema,
  insightFindingSchema,
  insightsFindingsResponseSchema,
  qualifiedStrengthRowSchema,
} from "./insights-findings.ts";

const sleepEvidence = {
  recent: { startDate: "2026-11-23", endDate: "2026-11-29", value: 410, nights: 6 },
  baseline: { startDate: "2026-10-26", endDate: "2026-11-22", value: 470, nights: 24 },
  changeMinutes: -60,
};

const strengthEvidence = {
  kind: "rep_improvement" as const,
  slot: 1,
  weightKg: 60,
  effort: { provider: "strong", rpeSpread: 0.5, comparable: true },
  observations: [
    {
      date: "2026-11-20",
      activityId: "00000000-0000-4000-8000-000000000001",
      sourceActivityId: "00000000-0000-4000-8000-000000000002",
      sourceSetId: "00000000-0000-4000-8000-000000000003",
      provider: "strong",
      setIndex: 1,
      weightKg: 60,
      reps: 10,
      rpe: 8,
      estimatedMaxKg: 80,
    },
  ],
};

describe("insights findings contract", () => {
  it("accepts the five category values and rejects others", () => {
    expect(findingsCategorySchema.parse("recovery")).toBe("recovery");
    expect(findingsCategorySchema.safeParse("workouts").success).toBe(false);
  });

  it("validates each finding kind with a stable identity", () => {
    const findings = [
      {
        id: "sleep_duration",
        category: "sleep",
        kind: "sleep_duration",
        evidence: sleepEvidence,
      },
      {
        id: "climbing_volume",
        category: "climbing",
        kind: "climbing_volume",
        evidence: {
          recentValue: 240,
          baselineWeeklyAverage: 150,
          increasePercent: 60,
          recentWindow: { startDate: "2026-11-23", endDate: "2026-11-29" },
          baselineWindow: { startDate: "2026-10-26", endDate: "2026-11-22" },
        },
      },
      {
        id: "daily_anomaly:resting_heart_rate",
        category: "recovery",
        kind: "daily_anomaly",
        evidence: {
          metric: "resting_heart_rate",
          observedOn: "2026-11-29",
          value: 75,
          baselineMean: 60,
          baselineStddev: 5,
          zScore: 3,
        },
      },
      {
        id: "baseline_deviation:sleep_efficiency",
        category: "sleep",
        kind: "baseline_deviation",
        evidence: {
          metric: "sleep_efficiency",
          observedOn: null,
          value: 72,
          baselineMean: 85,
          baselineStddev: 4,
          deviation: -3.25,
          statusToken: "far_from_baseline",
          intent: "higher",
          comparison: {
            recentDays: 7,
            baselineDays: 28,
            recentMean: 73,
            baselineMean: 85,
            delta: -12,
            direction: "decreasing",
          },
        },
      },
      {
        id: "strength_progression:bench-press:barbell",
        category: "strength",
        kind: "strength_progression",
        evidence: {
          identityKey: "bench-press:barbell",
          exerciseId: "00000000-0000-4000-8000-000000000004",
          exerciseName: "Bench Press",
          equipment: "Barbell",
          status: "ready",
          evidence: strengthEvidence,
          latestEvidenceDate: "2026-11-20",
        },
      },
    ];

    expect(findings.map((finding) => insightFindingSchema.parse(finding).kind)).toEqual([
      "sleep_duration",
      "climbing_volume",
      "daily_anomaly",
      "baseline_deviation",
      "strength_progression",
    ]);
  });

  it("accepts additive trend evidence on body baseline deviations", () => {
    const finding = {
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
      },
    };
    const trend = {
      recent: { startDate: "2026-11-16", endDate: "2026-11-29", median: 84, observationCount: 7 },
      baseline: {
        startDate: "2026-09-21",
        endDate: "2026-11-15",
        median: 80,
        observationCount: 28,
      },
      change: 4,
    };

    expect(insightFindingSchema.parse(finding).evidence).not.toHaveProperty("trend");
    expect(
      insightFindingSchema.parse({
        ...finding,
        evidence: { ...finding.evidence, trend },
      }).evidence,
    ).toMatchObject({ trend });
    expect(
      insightFindingSchema.safeParse({
        ...finding,
        evidence: { ...finding.evidence, trend: { ...trend, change: "up" } },
      }).success,
    ).toBe(false);
  });

  it("requires positive counts and a signed change consistent with the medians", () => {
    const trend = {
      recent: { startDate: "2026-11-16", endDate: "2026-11-29", median: 16.4, observationCount: 7 },
      baseline: {
        startDate: "2026-09-21",
        endDate: "2026-11-15",
        median: 15.4,
        observationCount: 28,
      },
      change: 1,
    };
    expect(bodyTrendEvidenceSchema.safeParse(trend).success).toBe(true);
    expect(
      bodyTrendEvidenceSchema.safeParse({
        ...trend,
        recent: { ...trend.recent, observationCount: 0 },
      }).success,
    ).toBe(false);
    expect(bodyTrendEvidenceSchema.safeParse({ ...trend, change: -1 }).success).toBe(false);
  });

  it("rejects missing evidence and unknown kinds", () => {
    expect(
      insightFindingSchema.safeParse({ id: "x", category: "sleep", kind: "sleep_duration" })
        .success,
    ).toBe(false);
    expect(
      insightFindingSchema.safeParse({
        id: "mystery",
        category: "sleep",
        kind: "mystery",
        evidence: sleepEvidence,
      }).success,
    ).toBe(false);
  });

  it("narrows nullable strength status in the qualified row schema", () => {
    const row = {
      identityKey: "bench-press:barbell",
      exerciseId: "00000000-0000-4000-8000-000000000004",
      exerciseName: "Bench Press",
      equipment: null,
      status: "ready",
      evidence: strengthEvidence,
      latestEvidenceDate: "2026-11-20",
    };
    expect(qualifiedStrengthRowSchema.parse(row).status).toBe("ready");
    expect(qualifiedStrengthRowSchema.safeParse({ ...row, status: null }).success).toBe(false);
  });

  it("validates the response envelope", () => {
    const response = insightsFindingsResponseSchema.parse({
      evaluatedAt: "2026-11-29T08:00:00.000Z",
      timezone: "America/Los_Angeles",
      findings: [],
    });
    expect(response.timezone).toBe("America/Los_Angeles");
    expect(response.findings).toEqual([]);
  });
});
