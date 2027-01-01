import { activePostgresReadTiming } from "dofek/db/pool-read-timing";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../logger.ts", () => ({ logger: { info: vi.fn() } }));

type BodyWeightRow = { date: string; weight_kg: number; body_fat_pct: number | null };
type BodyCompRow = {
  date: string;
  recorded_at: string;
  weight_kg: number | null;
  body_fat_pct: number | null;
};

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
  fetchBodyWeightRows: vi.fn(),
  fetchBodyCompRows: vi.fn(),
  getStrengthProgression: vi.fn(),
  processingDelayMs: 0,
  weightBodyRows: Array.of<BodyWeightRow>(),
  bodyCompRows: Array.of<BodyCompRow>(),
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
    latestRecoveryBaselineMetrics: (
      ...args: Parameters<typeof original.latestRecoveryBaselineMetrics>
    ) => {
      if (mocks.processingDelayMs > 0 && vi.isFakeTimers()) {
        vi.advanceTimersByTime(mocks.processingDelayMs);
      }
      return original.latestRecoveryBaselineMetrics(...args);
    },
    RecoveryBaselineRepository: class {
      listRange = mocks.listRange;
    },
  };
});

// Only the isolated-spike regression below populates these; the current
// service reads canonical rows through fetchBodyWeightRows instead.
vi.mock("../repositories/body-analytics-repository.ts", () => ({
  BodyAnalyticsRepository: class {
    getSmoothedWeight = mocks.getSmoothedWeight;
    getRecomposition = mocks.getRecomposition;
  },
}));

vi.mock("../repositories/body-clickhouse.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../repositories/body-clickhouse.ts")>();
  return {
    ...original,
    fetchBodyWeightRows: mocks.fetchBodyWeightRows,
    fetchBodyCompRows: mocks.fetchBodyCompRows,
  };
});

vi.mock("../repositories/strength-progression-repository.ts", () => ({
  StrengthProgressionRepository: class {
    getStrengthProgression = mocks.getStrengthProgression;
  },
}));

vi.mock("./body-status.ts", () => ({ lookupGoalWeightKg: mocks.lookupGoalWeightKg }));

import { logger } from "../logger.ts";
import { loadInsightsFindings } from "./insights-findings.ts";
import { anomaly, baselineMetric, baselineRow, baseTrends, delayed } from "./test-helpers.ts";

const now = new Date("2026-11-29T08:00:00.000Z");
const endDate = "2026-11-29";
const fullAccess = { kind: "full" as const, paid: true, reason: "paid_grant" as const };
const dummyCte = sql`resting_heart_rate AS (SELECT NULL::date AS date WHERE false)`;

function dateDaysBefore(days: number): string {
  const date = new Date(`${endDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

// Every other local date, so each seven-day half of a 14-day window has
// at least three actual measurements.
const BODY_TREND_OFFSETS = Array.from({ length: 35 }, (_, index) => index * 2);

function bodySeries(valueFor: (daysAgo: number) => number) {
  return BODY_TREND_OFFSETS.map((daysAgo) => ({ daysAgo, value: valueFor(daysAgo) }));
}

function setBodyObservations(
  weight: ReadonlyArray<{ daysAgo: number; value: number }>,
  bodyFat: ReadonlyArray<{ daysAgo: number; value: number }>,
) {
  mocks.weightBodyRows = weight.map(({ daysAgo, value }) => ({
    date: dateDaysBefore(daysAgo),
    weight_kg: value,
    body_fat_pct: null,
  }));
  mocks.bodyCompRows = bodyFat.map(({ daysAgo, value }) => {
    const date = dateDaysBefore(daysAgo);
    return {
      date,
      recorded_at: `${date}T00:00:00.000Z`,
      weight_kg: null,
      body_fat_pct: value,
    };
  });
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadSleepChangeFindings.mockResolvedValue([]);
  mocks.checkAnomalies.mockResolvedValue({ anomalies: [], checkedMetrics: [] });
  mocks.fetchRhrRows.mockResolvedValue([]);
  mocks.buildRhrCte.mockReturnValue(dummyCte);
  mocks.lookupGoalWeightKg.mockResolvedValue(null);
  mocks.getIncrease.mockResolvedValue({ status: "insufficient_data" });
  mocks.getAttemptIncrease.mockResolvedValue({ status: "insufficient_data" });
  mocks.getTrends.mockResolvedValue(baseTrends(endDate));
  mocks.listRange.mockResolvedValue([]);
  // The weight-keyed reader excludes body-fat rows whose weight is null.
  mocks.fetchBodyWeightRows.mockImplementation(
    async (
      _store: unknown,
      _userId: string,
      _timezone: string,
      _endDate: string,
      _days: number,
      options: { requireBodyFat?: boolean } = {},
    ) => (options.requireBodyFat ? [] : mocks.weightBodyRows),
  );
  mocks.fetchBodyCompRows.mockImplementation(async () => mocks.bodyCompRows);
  mocks.weightBodyRows = Array.of<BodyWeightRow>();
  mocks.bodyCompRows = Array.of<BodyCompRow>();
  mocks.getStrengthProgression.mockResolvedValue([]);
  mocks.processingDelayMs = 0;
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

  it("keeps each overnight change tied to its measurement date without recovery rows", async () => {
    const evidence = {
      sourceProviders: ["watch"],
      observedDays: 20,
      recentMean: null,
      baselineMean: null,
    };
    mocks.getTrends.mockResolvedValue({
      ...baseTrends(endDate),
      latest_spo2: 96,
      latest_skin_temp: 37.5,
      metric_evidence: {
        hrv: null,
        steps: null,
        spo2: { ...evidence, latestDate: "2026-11-17" },
        skin_temperature: { ...evidence, latestDate: "2026-11-24" },
      },
    });
    const { findings } = await loadInsightsFindings(baseInput({ category: "recovery" }));
    expect(findings.find((item) => item.id === "baseline_deviation:spo2")?.evidence).toMatchObject({
      observedOn: "2026-11-17",
      delta: -2,
    });
    expect(
      findings.find((item) => item.id === "baseline_deviation:skin_temperature")?.evidence,
    ).toMatchObject({ observedOn: "2026-11-24", delta: 1 });
  });

  it("normalizes the resting-heart-rate anomaly metric and id", async () => {
    mocks.getTrends.mockResolvedValue({ ...baseTrends(endDate), latest_steps: 8000 });
    mocks.checkAnomalies.mockResolvedValue({
      anomalies: [anomaly("Resting Heart Rate", endDate)],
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
          delta: 15,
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
    const callback = expect.any(Function);
    expect(mocks.getTrends).toHaveBeenCalledWith(90, endDate, expect.any(Promise), callback);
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
      anomalies: [anomaly("Sleep Duration", endDate)],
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
      anomalies: [anomaly("Sleep Duration", endDate)],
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

  it("omits body findings for an isolated spike and stale readings", async () => {
    // The old single-reading detector found this spike; the trend path must not.
    mocks.getSmoothedWeight.mockResolvedValue(
      [80, 80, 80, 80, 80, 80, 80, 95].map((smoothedWeight, index) => ({
        date: index === 7 ? endDate : `2026-11-${String(22 + index).padStart(2, "0")}`,
        rawWeight: smoothedWeight,
        rawWeightStatus: null,
        smoothedWeight,
        smoothedWeightStatus: "estimated",
        weeklyChange: null,
        interpolated: false,
      })),
    );
    mocks.getRecomposition.mockResolvedValue([]);
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo === 0 ? 95 : 80)),
      bodySeries((daysAgo) => (daysAgo === 0 ? 28 : 20)),
    );
    expect((await loadInsightsFindings(baseInput({ category: "body" }))).findings).toEqual([]);
    mocks.getSmoothedWeight.mockResolvedValue([]);
    mocks.getRecomposition.mockResolvedValue([]);

    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo >= 14 ? 84 : 80)).filter(({ daysAgo }) => daysAgo >= 14),
      bodySeries((daysAgo) => (daysAgo >= 14 ? 24 : 20)).filter(({ daysAgo }) => daysAgo >= 14),
    );
    expect((await loadInsightsFindings(baseInput({ category: "body" }))).findings).toEqual([]);
  });

  it("omits a finding when one recent half is exactly one measurement short", async () => {
    // Full baseline coverage; recent half one (days 7-13) has only two dates.
    const eligibleBaseline = (daysAgo: number) => daysAgo >= 14;
    const sparseRecent = [0, 2, 4, 6, 10, 12];
    setBodyObservations(
      [
        ...bodySeries((daysAgo) => (daysAgo < 14 ? 84 : 80)).filter(({ daysAgo }) =>
          eligibleBaseline(daysAgo),
        ),
        ...sparseRecent.map((daysAgo) => ({ daysAgo, value: 84 })),
      ],
      [
        ...bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)).filter(({ daysAgo }) =>
          eligibleBaseline(daysAgo),
        ),
        ...sparseRecent.map((daysAgo) => ({ daysAgo, value: 24 })),
      ],
    );
    expect((await loadInsightsFindings(baseInput({ category: "body" }))).findings).toEqual([]);
  });

  it("detects sustained upward and downward changes for weight and body fat", async () => {
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 84 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)),
    );
    const up = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(up.findings).toEqual([
      expect.objectContaining({
        id: "baseline_deviation:trend_weight",
        category: "body",
        evidence: expect.objectContaining({
          value: 84,
          baselineMean: 80,
          observedOn: null,
          deviation: null,
          statusToken: "notable_deviation",
        }),
      }),
      expect.objectContaining({
        id: "baseline_deviation:body_fat_percentage",
        category: "body",
        evidence: expect.objectContaining({ value: 24, baselineMean: 20, observedOn: null }),
      }),
    ]);
    expect(up.findings[0]?.evidence).toMatchObject({ trend: { change: 4 } });
    expect(up.findings[1]?.evidence).toMatchObject({ trend: { change: 4 } });

    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 76 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 16 : 20)),
    );
    const down = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(down.findings.map((finding) => finding.id)).toEqual([
      "baseline_deviation:trend_weight",
      "baseline_deviation:body_fat_percentage",
    ]);
    expect(down.findings[0]?.evidence).toMatchObject({ trend: { change: -4 } });
    expect(down.findings[1]?.evidence).toMatchObject({ trend: { change: -4 } });
  });

  it("requires both recent halves on the indicated side of the baseline", async () => {
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo >= 7 ? 79 : 83)),
      bodySeries((daysAgo) => (daysAgo >= 7 ? 19 : 23)),
    );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(result.findings).toEqual([]);
  });

  it("rejects opposite-direction halves even when the overall change meets the floor", async () => {
    const changeByDate = (daysAgo: number) => (daysAgo >= 14 ? 0 : daysAgo >= 7 ? -1 : 3);
    setBodyObservations(
      bodySeries((daysAgo) => 80 + changeByDate(daysAgo)),
      bodySeries((daysAgo) => 20 + changeByDate(daysAgo)),
    );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(result.findings).toEqual([]);
  });

  it("applies the change floor exactly and rejects a smaller change", async () => {
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 81 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 21 : 20)),
    );
    const exact = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(exact.findings).toHaveLength(2);
    expect(exact.findings[0]?.evidence).toMatchObject({ trend: { change: 1 } });

    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 80.9 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 20.9 : 20)),
    );
    const below = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(below.findings).toEqual([]);
  });

  it("accepts an exact floor after rounding Float32 body percentages to four decimals", async () => {
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 81 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? Math.fround(16.4) : Math.fround(15.4))),
    );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    const bodyFat = result.findings.find(
      (finding) => finding.id === "baseline_deviation:body_fat_percentage",
    );
    expect(bodyFat?.evidence).toMatchObject({
      value: Math.fround(16.4),
      baselineMean: Math.fround(15.4),
    });
    expect(bodyFat?.evidence).toMatchObject({
      trend: { change: Math.fround(16.4) - Math.fround(15.4) },
    });
  });

  it("reads body fat from body-composition rows whose weight is null", async () => {
    mocks.weightBodyRows = Array.of<BodyWeightRow>();
    setBodyObservations(
      [],
      bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)),
    );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(result.findings.map((finding) => finding.id)).toEqual([
      "baseline_deviation:body_fat_percentage",
    ]);
    expect(mocks.bodyCompRows.every((row) => row.weight_kg === null)).toBe(true);
  });

  it("uses the first canonical body-fat reading on each local date", async () => {
    setBodyObservations(
      [],
      bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)),
    );
    mocks.bodyCompRows = mocks.bodyCompRows
      .reverse()
      .flatMap((row) =>
        row.date >= dateDaysBefore(13)
          ? [row, { ...row, recorded_at: `${row.date}T12:00:00.000Z`, body_fat_pct: 18 }]
          : [row],
      );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.evidence).toMatchObject({
      trend: { recent: { median: 24, observationCount: 7 }, change: 4 },
    });
  });

  it("keeps a meaningful change within historical variation out of the feed", async () => {
    setBodyObservations(
      bodySeries((daysAgo) =>
        daysAgo < 14 ? 82 : Math.floor((daysAgo - 14) / 14) % 2 === 0 ? 79 : 81,
      ),
      bodySeries((daysAgo) =>
        daysAgo < 14 ? 22 : Math.floor((daysAgo - 14) / 14) % 2 === 0 ? 19 : 21,
      ),
    );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(result.findings).toEqual([]);
  });

  it("requires the entire 70-day access window", async () => {
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 84 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)),
    );
    const limited = {
      kind: "limited" as const,
      paid: false,
      reason: "free_recent_week" as const,
      startDate: dateDaysBefore(68),
      endDateExclusive: dateDaysBefore(-1),
    };
    const result = await loadInsightsFindings(
      baseInput({ category: "body", accessWindow: limited }),
    );
    expect(result.findings).toEqual([]);
    expect(mocks.fetchBodyWeightRows).not.toHaveBeenCalled();
    expect(mocks.fetchBodyCompRows).not.toHaveBeenCalled();
  });

  it("suppresses goal-aligned weight movement but keeps an independent body-fat trend", async () => {
    mocks.lookupGoalWeightKg.mockResolvedValue(76);
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 78 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)),
    );
    const lowering = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(lowering.findings.map((finding) => finding.id)).toEqual([
      "baseline_deviation:body_fat_percentage",
    ]);

    mocks.lookupGoalWeightKg.mockResolvedValue(86);
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 82 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 20 : 20)),
    );
    const raising = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(raising.findings).toEqual([]);
  });

  it("asserts exact window dates and eligible measurement counts", async () => {
    setBodyObservations(
      bodySeries((daysAgo) => (daysAgo < 14 ? 84 : 80)),
      bodySeries((daysAgo) => (daysAgo < 14 ? 24 : 20)),
    );
    const result = await loadInsightsFindings(baseInput({ category: "body" }));
    expect(result.findings[0]?.evidence).toMatchObject({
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
    });
    expect(mocks.fetchBodyWeightRows).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "UTC",
      endDate,
      70,
      expect.objectContaining({ requireBodyFat: false, accessWindow: fullAccess }),
    );
    expect(mocks.fetchBodyCompRows).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "UTC",
      endDate,
      70,
    );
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
          effort: { provider: "strong", rpeSpread: null, comparable: true },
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
          effort: { provider: "strong", rpeSpread: null, comparable: true },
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
    mocks.getTrends.mockResolvedValue({ ...baseTrends(endDate), latest_steps: 8000 });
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
          effort: { provider: "strong", rpeSpread: null, comparable: true },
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
    expect(mocks.fetchBodyWeightRows).toHaveBeenCalled();
    expect(mocks.getStrengthProgression).toHaveBeenCalled();
    expect(result.findings.map((finding) => finding.category)).toContain("strength");
  });

  describe("timing telemetry", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("starts baseline and trends while the shared input is pending", async () => {
      const { promise: rowsPromise, resolve: resolveRows } = Promise.withResolvers<unknown[]>();
      mocks.fetchRhrRows.mockReturnValueOnce(rowsPromise);

      const pendingResult = loadInsightsFindings(baseInput({ category: "recovery" }));
      await Promise.resolve();

      expect(mocks.listRange).toHaveBeenCalledTimes(1);
      expect(mocks.getTrends).toHaveBeenCalledTimes(1);
      expect(mocks.getTrends.mock.calls[0]?.[2]).toBeInstanceOf(Promise);

      resolveRows([]);
      await pendingResult;
      await expect(mocks.getTrends.mock.calls[0]?.[2]).resolves.toBe(dummyCte);
    });

    it.each([
      { sharedMs: 100, baselineMs: 11, trendsMs: 20, hasRead: true },
      { sharedMs: 10, baselineMs: 40, trendsMs: 20, hasRead: true },
      { sharedMs: 10, baselineMs: 11, trendsMs: 20, hasRead: true },
      { sharedMs: 10, baselineMs: 11, trendsMs: 20, hasRead: false },
    ])(
      "logs parallel health-status reads ($sharedMs, $baselineMs, $trendsMs, read: $hasRead)",
      async ({ sharedMs, baselineMs, trendsMs, hasRead }) => {
        mocks.processingDelayMs = 7;
        mocks.listRange.mockImplementationOnce(() => delayed([], baselineMs));
        mocks.fetchRhrRows.mockImplementation(() => delayed([], sharedMs));
        const read = {
          dispatchOffsetMs: 3,
          checkoutMs: 4,
          heldMs: 9,
          idleCount: 2,
          waitingCount: 1,
        };
        mocks.getTrends.mockImplementation(
          async (_days, _date, restingHeartRateInput, onTiming) => {
            await Promise.all([restingHeartRateInput, delayed(undefined, trendsMs)]);
            await delayed(undefined, 13);
            onTiming?.(trendsMs, 13, hasRead ? { ...read, privateMarker: "omit" } : undefined);
            return { ...baseTrends(endDate), latest_steps: 8000 };
          },
        );
        mocks.getStrengthProgression.mockImplementation(() => delayed([], 150));
        mocks.loadSleepChangeFindings.mockImplementation(() => delayed([], 40));

        vi.advanceTimersByTime(1000);
        const pendingResult = loadInsightsFindings(baseInput());
        await vi.runAllTimersAsync();
        const result = await pendingResult;

        expect(result.findings).toEqual([]);
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.findings.timing",
            {
              sharedInputMs: sharedMs,
              sleepChangeMs: 40,
              climbingMs: 0,
              climbingVolumeMs: 0,
              climbingAttemptsMs: 0,
              anomalyMs: sharedMs,
              healthStatusMs: Math.max(baselineMs, Math.max(sharedMs, trendsMs) + 13) + 7,
              healthStatusInputMs: sharedMs,
              healthStatusBaselineMs: baselineMs,
              healthStatusTrendsMs: Math.max(sharedMs, trendsMs) + 13,
              healthStatusTrendsSourceMs: trendsMs,
              healthStatusTrendsQueryMs: 13,
              ...(hasRead ? { healthStatusTrendsPostgresRead: read } : {}),
              healthStatusProcessingMs: 7,
              bodyMs: 0,
              strengthMs: 150,
            },
          ],
        ]);
      },
    );

    it.each([
      { volumeMs: 30, attemptsMs: 70 },
      { volumeMs: 70, attemptsMs: 30 },
    ])("times parallel reads ($volumeMs, $attemptsMs)", async ({ volumeMs, attemptsMs }) => {
      mocks.getIncrease.mockImplementation(() =>
        delayed(
          { status: "increase", recentMinutes: 240, baselineMinutes: 150, increasePercent: 60 },
          volumeMs,
        ),
      );
      mocks.getAttemptIncrease.mockImplementation(() =>
        delayed({ status: "below_threshold" }, attemptsMs),
      );

      vi.advanceTimersByTime(1000);
      const pendingResult = loadInsightsFindings(baseInput({ category: "climbing" }));
      await vi.runAllTimersAsync();
      const result = await pendingResult;

      expect(result.findings.map((finding) => finding.id)).toEqual(["climbing_volume"]);
      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        [
          "insights.findings.timing",
          {
            climbingMs: Math.max(volumeMs, attemptsMs),
            climbingVolumeMs: volumeMs,
            climbingAttemptsMs: attemptsMs,
          },
        ],
      ]);
    });

    it.each([
      {
        checkoutMs: 17,
        heldMs: 29,
        expected: { climbingAttemptsCheckoutMs: 17, climbingAttemptsHeldMs: 29 },
      },
      { checkoutMs: 0, heldMs: undefined, expected: { climbingAttemptsCheckoutMs: 0 } },
      { checkoutMs: undefined, heldMs: 0, expected: { climbingAttemptsHeldMs: 0 } },
    ])(
      "logs only defined climbing attempt pool timings: $expected",
      async ({ checkoutMs, heldMs, expected }) => {
        mocks.getAttemptIncrease.mockImplementation(() => {
          activePostgresReadTiming.getStore()?.postgresReads.push({
            dispatchOffsetMs: 3,
            ...(checkoutMs === undefined ? {} : { checkoutMs }),
            ...(heldMs === undefined ? {} : { heldMs }),
            idleCount: 4,
            waitingCount: 2,
          });
          return Promise.resolve({ status: "below_threshold" });
        });

        await loadInsightsFindings(baseInput({ category: "climbing" }));

        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.findings.timing",
            {
              climbingMs: expect.any(Number),
              climbingVolumeMs: 0,
              climbingAttemptsMs: 0,
              ...expected,
            },
          ],
        ]);
      },
    );

    it("records nonzero health-status processing and omits skipped phases", async () => {
      mocks.processingDelayMs = 7;
      mocks.listRange.mockImplementationOnce(() =>
        delayed([baselineRow("2026-11-27", [baselineMetric("sleep_efficiency", 72, 85, 4)])], 11),
      );

      vi.advanceTimersByTime(1000);
      const pendingResult = loadInsightsFindings(baseInput({ category: "sleep" }));
      await vi.runAllTimersAsync();
      const result = await pendingResult;

      expect(result.findings.map((finding) => finding.id)).toEqual([
        "baseline_deviation:sleep_efficiency",
      ]);
      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        [
          "insights.findings.timing",
          {
            sleepChangeMs: 0,
            anomalyMs: 0,
            healthStatusMs: 18,
            healthStatusBaselineMs: 11,
            healthStatusProcessingMs: 7,
          },
        ],
      ]);
    });

    it("does not log health-status phase timings when a phase fails", async () => {
      mocks.getTrends.mockRejectedValueOnce(new Error("trends unavailable"));

      const pendingResult = loadInsightsFindings(baseInput({ category: "recovery" }));
      const rejection = expect(pendingResult).rejects.toThrow("trends unavailable");
      await vi.runAllTimersAsync();
      await rejection;

      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([]);
    });

    it("does not log timing on failure", async () => {
      mocks.getIncrease.mockRejectedValue(new Error("unavailable"));

      const pendingResult = loadInsightsFindings(baseInput({ category: "climbing" }));
      const rejection = expect(pendingResult).rejects.toThrow("unavailable");
      await vi.runAllTimersAsync();
      await rejection;

      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([]);
    });
  });
});
