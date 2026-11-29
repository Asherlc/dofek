import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSleepChangeFindings: vi.fn(),
  checkAnomalies: vi.fn(),
  fetchRhrRows: vi.fn(),
  buildRhrCte: vi.fn(),
  lookupGoalWeightKg: vi.fn(),
  getIncrease: vi.fn(),
  getAttemptIncrease: vi.fn(),
  getTrends: vi.fn(),
  listRange: vi.fn(),
  getSmoothedWeight: vi.fn(),
  getRecomposition: vi.fn(),
  getStrengthProgression: vi.fn(),
}));

vi.mock("../repositories/sleep-change-findings.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../repositories/sleep-change-findings.ts")>();
  return { ...original, loadSleepChangeFindings: mocks.loadSleepChangeFindings };
});

vi.mock("../repositories/anomaly-detection-repository.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../repositories/anomaly-detection-repository.ts")>();
  return { ...original, checkAnomalies: mocks.checkAnomalies };
});

vi.mock("../repositories/resting-heart-rate-query.ts", () => ({
  fetchRestingHeartRateRows: mocks.fetchRhrRows,
  restingHeartRateValuesCte: mocks.buildRhrCte,
}));

vi.mock("../repositories/climbing-volume-repository.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../repositories/climbing-volume-repository.ts")>();
  return {
    ...original,
    ClimbingVolumeRepository: class {
      getIncrease = mocks.getIncrease;
      getAttemptIncrease = mocks.getAttemptIncrease;
    },
  };
});

vi.mock("../repositories/daily-metrics-repository.ts", () => ({
  DailyMetricsRepository: class {
    getTrends = mocks.getTrends;
  },
}));

vi.mock("../repositories/recovery-baseline-repository.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../repositories/recovery-baseline-repository.ts")>();
  return {
    ...original,
    RecoveryBaselineRepository: class {
      listRange = mocks.listRange;
    },
  };
});

vi.mock("../repositories/body-analytics-repository.ts", () => ({
  BodyAnalyticsRepository: class {
    getSmoothedWeight = mocks.getSmoothedWeight;
    getRecomposition = mocks.getRecomposition;
  },
}));

vi.mock("../repositories/strength-progression-repository.ts", () => ({
  StrengthProgressionRepository: class {
    getStrengthProgression = mocks.getStrengthProgression;
  },
}));

vi.mock("./body-status.ts", () => ({ lookupGoalWeightKg: mocks.lookupGoalWeightKg }));

import { baselineRelativeMetricSchema } from "../contracts/baseline-relative-metrics.ts";
import { loadInsightsFindings } from "./insights-findings.ts";

const now = new Date("2026-11-29T08:00:00.000Z");
const endDate = "2026-11-29";
const fullAccess = { kind: "full" as const, paid: true, reason: "paid_grant" as const };
const dummyCte = sql`resting_heart_rate AS (SELECT NULL::date AS date WHERE false)`;

function dateDaysBefore(days: number): string {
  const date = new Date(`${endDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    db: { execute: vi.fn(), transaction: vi.fn() },
    sensorStore: { query: vi.fn() },
    userId: "user-1",
    timezone: "UTC",
    accessWindow: fullAccess,
    now,
    ...overrides,
  };
}

function baseTrends() {
  return {
    avg_hrv: 60,
    avg_resting_hr: 54,
    avg_spo2: 98,
    avg_steps: 8000,
    avg_skin_temp: 36.5,
    stddev_hrv: 10,
    stddev_resting_hr: 2,
    stddev_spo2: 0.5,
    stddev_steps: 1000,
    stddev_skin_temp: 0.3,
    latest_hrv: 62,
    latest_resting_hr: 53,
    latest_spo2: 98,
    latest_steps: 20000,
    latest_skin_temp: 36.6,
    sample_count_hrv: 20,
    sample_count_resting_hr: 20,
    sample_count_spo2: 20,
    sample_count_steps: 20,
    sample_count_skin_temp: 20,
    latest_date: endDate,
    latest_steps_date: endDate,
  };
}

function baselineMetric(metric: string, value: number, mean: number, standardDeviation: number) {
  return baselineRelativeMetricSchema.parse({
    metric,
    label: metric,
    value,
    baseline: {
      windowDays: 30 as const,
      mean,
      standardDeviation,
      zScore: (value - mean) / standardDeviation,
      sampleCount: 25,
      coverage: 0.9,
    },
    comparison: {
      recentDays: 7 as const,
      baselineDays: 28 as const,
      recentMean: value,
      baselineMean: mean,
      delta: value - mean,
      direction: value < mean ? "decreasing" : "increasing",
    },
  });
}

function baselineRow(date: string, metrics: ReturnType<typeof baselineMetric>[]) {
  return { date, metrics };
}

function anomaly(metric: string) {
  return {
    date: endDate,
    metric,
    value: 75,
    baselineMean: 60,
    baselineStddev: 5,
    zScore: 3,
    rawZScore: 3.004,
    severity: "warning" as const,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadSleepChangeFindings.mockResolvedValue([]);
  mocks.checkAnomalies.mockResolvedValue({ anomalies: [], checkedMetrics: [] });
  mocks.fetchRhrRows.mockResolvedValue([]);
  mocks.buildRhrCte.mockReturnValue(dummyCte);
  mocks.lookupGoalWeightKg.mockResolvedValue(null);
  mocks.getIncrease.mockResolvedValue({ status: "insufficient_data" });
  mocks.getAttemptIncrease.mockResolvedValue({ status: "insufficient_data" });
  mocks.getTrends.mockResolvedValue(baseTrends());
  mocks.listRange.mockResolvedValue([]);
  mocks.getSmoothedWeight.mockResolvedValue([]);
  mocks.getRecomposition.mockResolvedValue([]);
  mocks.getStrengthProgression.mockResolvedValue([]);
});

describe("loadInsightsFindings", () => {
  it("runs only the requested category's detectors", async () => {
    mocks.getIncrease.mockResolvedValue({
      status: "increase",
      recentMinutes: 240,
      baselineMinutes: 150,
      increasePercent: 60,
    });

    const result = await loadInsightsFindings(baseInput({ category: "climbing" }));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      id: "climbing_volume",
      category: "climbing",
      kind: "climbing_volume",
    });
    expect(mocks.getIncrease).toHaveBeenCalledWith(now);
    expect(mocks.getAttemptIncrease).toHaveBeenCalledWith(now);
    expect(mocks.loadSleepChangeFindings).not.toHaveBeenCalled();
    expect(mocks.checkAnomalies).not.toHaveBeenCalled();
    expect(mocks.getTrends).not.toHaveBeenCalled();
    expect(mocks.getStrengthProgression).not.toHaveBeenCalled();
  });

  it("normalizes the resting-heart-rate anomaly metric and id", async () => {
    mocks.getTrends.mockResolvedValue({ ...baseTrends(), latest_steps: 8000 });
    mocks.checkAnomalies.mockResolvedValue({
      anomalies: [anomaly("Resting Heart Rate")],
      checkedMetrics: ["resting_hr"],
    });

    const result = await loadInsightsFindings(baseInput({ category: "recovery" }));

    expect(result.findings).toEqual([
      expect.objectContaining({
        id: "daily_anomaly:resting_heart_rate",
        category: "recovery",
        kind: "daily_anomaly",
        evidence: {
          metric: "resting_heart_rate",
          observedOn: endDate,
          value: 75,
          baselineMean: 60,
          baselineStddev: 5,
          zScore: 3.004,
        },
      }),
    ]);
    expect(mocks.checkAnomalies).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "UTC",
      endDate,
      expect.anything(),
      {
        metrics: ["resting_hr", "hrv"],
        includeRawZScore: true,
        restingHeartRateCte: dummyCte,
      },
    );
    expect(mocks.fetchRhrRows).toHaveBeenCalledTimes(1);
    expect(mocks.getTrends).toHaveBeenCalledWith(90, endDate, dummyCte);
  });

  it("bounds anomaly RHR to 35 dates while Health Status keeps the 90-day fallback", async () => {
    const beyondAnomalyWindow = dateDaysBefore(36);
    const anomalyBoundary = dateDaysBefore(35);
    mocks.fetchRhrRows.mockResolvedValue([
      { date: beyondAnomalyWindow, resting_hr: 50 },
      { date: anomalyBoundary, resting_hr: 51 },
      { date: endDate, resting_hr: 52 },
    ]);

    await loadInsightsFindings(baseInput({ category: "recovery" }));

    expect(mocks.fetchRhrRows).toHaveBeenCalledWith(expect.objectContaining({ days: 90, endDate }));
    expect(mocks.buildRhrCte).toHaveBeenCalledTimes(2);
    const cteRows = mocks.buildRhrCte.mock.calls.map((call) => call[0]);
    const healthRows = cteRows.find((rows) => rows.some((row) => row.date === beyondAnomalyWindow));
    const anomalyRows = cteRows.find(
      (rows) => !rows.some((row) => row.date === beyondAnomalyWindow),
    );
    expect(healthRows?.map((row) => row.date)).toContain(anomalyBoundary);
    expect(anomalyRows?.map((row) => row.date)).not.toContain(anomalyBoundary);
    expect(anomalyRows?.map((row) => row.date)).toEqual([endDate]);
  });

  it("does not load recovery sources for a sleep-only anomaly read", async () => {
    mocks.checkAnomalies.mockResolvedValue({
      anomalies: [anomaly("Sleep Duration")],
      checkedMetrics: ["sleep_duration"],
    });

    const result = await loadInsightsFindings(baseInput({ category: "sleep" }));

    expect(result.findings).toEqual([
      expect.objectContaining({
        id: "daily_anomaly:sleep_duration",
        category: "sleep",
        kind: "daily_anomaly",
        evidence: expect.objectContaining({ metric: "sleep_duration" }),
      }),
    ]);
    expect(mocks.checkAnomalies).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "UTC",
      endDate,
      expect.anything(),
      { metrics: ["sleep_duration"], includeRawZScore: true },
    );
    expect(mocks.fetchRhrRows).not.toHaveBeenCalled();
    expect(mocks.getTrends).not.toHaveBeenCalled();
  });

  it("keeps sleep changes and the daily sleep anomaly as separate findings", async () => {
    mocks.loadSleepChangeFindings.mockResolvedValue([
      {
        id: "sleep_duration",
        category: "sleep",
        kind: "sleep_duration",
        evidence: {
          recent: { startDate: "2026-11-23", endDate, value: 410, nights: 6 },
          baseline: { startDate: "2026-10-26", endDate: "2026-11-22", value: 470, nights: 24 },
          changeMinutes: -60,
        },
      },
    ]);
    mocks.checkAnomalies.mockResolvedValue({
      anomalies: [anomaly("Sleep Duration")],
      checkedMetrics: ["sleep_duration"],
    });

    const result = await loadInsightsFindings(baseInput({ category: "sleep" }));

    expect(result.findings.map((finding) => finding.id)).toEqual([
      "sleep_duration",
      "daily_anomaly:sleep_duration",
    ]);
    expect(mocks.loadSleepChangeFindings).toHaveBeenCalledWith(
      expect.objectContaining({ now, accessWindow: fullAccess }),
    );
  });

  it("maps sleep-efficiency status to sleep with intent, comparison, and its recorded date", async () => {
    mocks.listRange.mockResolvedValue([
      baselineRow("2026-11-27", [baselineMetric("sleep_efficiency", 72, 85, 4)]),
      baselineRow("2026-11-28", [baselineMetric("hrv", 60, 60, 10)]),
    ]);

    const result = await loadInsightsFindings(baseInput({ category: "sleep" }));

    expect(mocks.listRange).toHaveBeenCalledWith("2026-09-01", endDate);
    expect(result.findings).toEqual([
      expect.objectContaining({
        id: "baseline_deviation:sleep_efficiency",
        category: "sleep",
        kind: "baseline_deviation",
        evidence: expect.objectContaining({
          metric: "sleep_efficiency",
          observedOn: "2026-11-27",
          value: 72,
          baselineMean: 85,
          baselineStddev: 4,
          deviation: -3.25,
          statusToken: "far_from_baseline",
          intent: "higher",
          comparison: expect.objectContaining({ recentDays: 7, baselineDays: 28 }),
        }),
      }),
    ]);
  });

  it("uses the last non-null precomputed row as the observation date", async () => {
    mocks.listRange.mockResolvedValue([
      baselineRow(endDate, []),
      baselineRow("2026-11-20", [baselineMetric("sleep_efficiency", 72, 85, 4)]),
    ]);

    const result = await loadInsightsFindings(baseInput({ category: "sleep" }));

    expect(result.findings[0]).toMatchObject({
      id: "baseline_deviation:sleep_efficiency",
      evidence: { observedOn: "2026-11-20" },
    });
  });

  it("maps body statuses to the body category with precise observation dates", async () => {
    mocks.getSmoothedWeight.mockResolvedValue(
      [80, 80, 80, 80, 80, 80, 80, 95].map((smoothedWeight, index) => ({
        date: index === 7 ? endDate : `2026-11-${String(21 + index).padStart(2, "0")}`,
        smoothedWeight,
      })),
    );
    mocks.getRecomposition.mockResolvedValue(
      [20, 20, 20, 20, 20, 20, 20, 28].map((bodyFatPct, index) => ({
        date: index === 7 ? endDate : `2026-11-${String(21 + index).padStart(2, "0")}`,
        bodyFatPct,
      })),
    );

    const result = await loadInsightsFindings(baseInput({ category: "body" }));

    expect(result.findings.map((finding) => finding.id)).toEqual([
      "baseline_deviation:trend_weight",
      "baseline_deviation:body_fat_percentage",
    ]);
    expect(result.findings.every((finding) => finding.category === "body")).toBe(true);
    expect(result.findings).toEqual([
      expect.objectContaining({
        id: "baseline_deviation:trend_weight",
        evidence: expect.objectContaining({ observedOn: endDate }),
      }),
      expect.objectContaining({
        id: "baseline_deviation:body_fat_percentage",
        evidence: expect.objectContaining({ observedOn: endDate }),
      }),
    ]);
    expect(mocks.getSmoothedWeight).toHaveBeenCalledWith(90, endDate);
    expect(mocks.getRecomposition).toHaveBeenCalledWith(90, endDate);
  });

  it("dates body evidence from the last usable row when the newest row is null", async () => {
    mocks.getSmoothedWeight.mockResolvedValue([]);
    mocks.getRecomposition.mockResolvedValue([
      ...[20, 20, 20, 20, 20, 20].map((bodyFatPct, index) => ({
        date: `2026-11-${String(21 + index).padStart(2, "0")}`,
        bodyFatPct,
      })),
      { date: "2026-11-27", bodyFatPct: 28 },
      { date: endDate, bodyFatPct: null },
    ]);

    const result = await loadInsightsFindings(baseInput({ category: "body" }));

    expect(result.findings).toEqual([
      expect.objectContaining({
        id: "baseline_deviation:body_fat_percentage",
        evidence: expect.objectContaining({ observedOn: "2026-11-27" }),
      }),
    ]);
  });

  it("keeps only qualified strength rows with identity-based ids", async () => {
    mocks.getStrengthProgression.mockResolvedValue([
      {
        identityKey: "bench-press:barbell",
        exerciseId: "00000000-0000-4000-8000-000000000004",
        exerciseName: "Bench Press",
        equipment: "Barbell",
        status: "ready",
        evidence: {
          kind: "flat_benchmark",
          formula: "Epley",
          reps: 5,
          effort: { provider: "fitnotes", rpeSpread: null, comparable: true },
          observedDates: 8,
          spanDays: 40,
          observedRangeKg: { min: 80, max: 81, spreadPercent: 1.25 },
          observations: [],
        },
        latestEvidenceDate: "2026-11-20",
      },
      {
        identityKey: "squat:barbell",
        exerciseId: "00000000-0000-4000-8000-000000000005",
        exerciseName: "Squat",
        equipment: null,
        status: null,
        evidence: {
          kind: "flat_benchmark",
          formula: "Epley",
          reps: 5,
          effort: { provider: "fitnotes", rpeSpread: null, comparable: true },
          observedDates: 8,
          spanDays: 40,
          observedRangeKg: { min: 100, max: 101, spreadPercent: 1 },
          observations: [],
        },
        latestEvidenceDate: "2026-11-20",
      },
    ]);

    const result = await loadInsightsFindings(baseInput({ category: "strength" }));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      id: "strength_progression:bench-press:barbell",
      category: "strength",
      kind: "strength_progression",
      evidence: { status: "ready", latestEvidenceDate: "2026-11-20" },
    });
  });

  it("withholds anomaly and precomputed recovery findings outside full access", async () => {
    const limited = {
      kind: "limited" as const,
      paid: false,
      reason: "free_recent_week" as const,
      startDate: "2026-11-20",
      endDateExclusive: "2026-11-30",
    };

    await loadInsightsFindings(baseInput({ accessWindow: limited }));

    expect(mocks.checkAnomalies).not.toHaveBeenCalled();
    expect(mocks.listRange).not.toHaveBeenCalled();
    expect(mocks.getTrends).toHaveBeenCalled();
  });

  it("returns an empty feed when nothing qualifies", async () => {
    mocks.getTrends.mockResolvedValue({ ...baseTrends(), latest_steps: 8000 });
    const result = await loadInsightsFindings(baseInput());

    expect(result).toEqual({
      evaluatedAt: now.toISOString(),
      timezone: "UTC",
      findings: [],
    });
  });

  it("surfaces unexpected goal-weight lookup failures on the new feed", async () => {
    mocks.lookupGoalWeightKg.mockRejectedValueOnce(new Error("settings unavailable"));

    await expect(loadInsightsFindings(baseInput({ category: "body" }))).rejects.toThrow(
      "settings unavailable",
    );
  });

  it("propagates detector failures", async () => {
    mocks.getIncrease.mockRejectedValue(new Error("climbing store unavailable"));

    await expect(loadInsightsFindings(baseInput({ category: "climbing" }))).rejects.toThrow(
      "climbing store unavailable",
    );
  });

  it("runs every detector when no category is supplied", async () => {
    mocks.getIncrease.mockResolvedValue({
      status: "increase",
      recentMinutes: 240,
      baselineMinutes: 150,
      increasePercent: 60,
    });
    mocks.getStrengthProgression.mockResolvedValue([
      {
        identityKey: "bench-press:barbell",
        exerciseId: "00000000-0000-4000-8000-000000000004",
        exerciseName: "Bench Press",
        equipment: null,
        status: "stagnating",
        evidence: {
          kind: "flat_benchmark",
          formula: "Epley",
          reps: 5,
          effort: { provider: "fitnotes", rpeSpread: null, comparable: true },
          observedDates: 8,
          spanDays: 40,
          observedRangeKg: { min: 80, max: 81, spreadPercent: 1.25 },
          observations: [],
        },
        latestEvidenceDate: "2026-11-20",
      },
    ]);

    const result = await loadInsightsFindings(baseInput());

    expect(mocks.loadSleepChangeFindings).toHaveBeenCalled();
    expect(mocks.checkAnomalies).toHaveBeenCalledTimes(2);
    expect(mocks.getIncrease).toHaveBeenCalled();
    expect(mocks.getTrends).toHaveBeenCalled();
    expect(mocks.getSmoothedWeight).toHaveBeenCalled();
    expect(mocks.getStrengthProgression).toHaveBeenCalled();
    expect(result.findings.map((finding) => finding.category)).toContain("strength");
  });
});
