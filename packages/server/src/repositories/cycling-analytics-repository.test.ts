import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChartRange } from "../lib/chart-range.ts";
import { makeMockSensorStore } from "../lib/test-helpers.ts";
import { CyclingAnalyticsRepository } from "./cycling-analytics-repository.ts";
import {
  type CyclingActivityPowerMetrics,
  CyclingThresholdRepository,
} from "./cycling-threshold-repository.ts";

vi.mock("dofek/personalization/storage", () => ({
  loadPersonalizedParams: vi.fn().mockResolvedValue(null),
}));

function cyclingActivityRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    started_at: "2026-07-10T10:00:00.000Z",
    ended_at: "2026-07-10T11:00:00.000Z",
    canonical_type: "cycling",
    primary_canonical_type: null,
    modality: null,
    activity_name: "Steady Ride",
    provider_id: "wahoo",
    source_providers: ["wahoo"],
    distance_meters: 40000,
    date: "2026-07-10",
    normalized_power: 220,
    average_power: 200,
    intensity_factor: 0.933,
    elevation_gain_meters: null,
    elapsed_seconds: 3600,
    max_hr: null,
    avg_power_z2: null,
    avg_hr_z2: null,
    efficiency_factor: null,
    z2_samples: null,
    ...overrides,
  };
}

function performanceActivityRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    date: "2026-07-10",
    duration_min: 60,
    avg_hr: 150,
    max_hr: 180,
    global_max_hr: 190,
    resting_hr: 55,
    avg_power: 250,
    power_samples: 3600,
    hr_samples: 3600,
    normalized_power: 280,
    power_tss: 80,
    activity_name: "Intervals",
    latest_weight_kg: 80,
    ...overrides,
  };
}

function powerComparisonRow(
  durationSeconds: number,
  recentBestPower: number | null,
  seasonBestPower: number | null,
  overrides: Record<string, unknown> = {},
) {
  return {
    duration_seconds: durationSeconds,
    recent_best_power: recentBestPower,
    recent_activity_date: "2026-07-10",
    season_best_power: seasonBestPower,
    season_activity_date: "2026-03-15",
    ...overrides,
  };
}

describe("CyclingAnalyticsRepository", () => {
  function mockThresholds(ftp: number | null, np: number | null) {
    vi.spyOn(CyclingThresholdRepository.prototype, "getCurrent").mockResolvedValue({
      value: ftp,
      unit: "watt",
      method: "configured",
      effective_from: ftp == null ? null : "2026-01-01",
      source_record_id: ftp == null ? null : "00000000-0000-4000-8000-000000000001",
      unavailable_reason: ftp == null ? "No configured cycling FTP is effective today." : null,
    });
    vi.spyOn(CyclingThresholdRepository.prototype, "getForActivities").mockImplementation(
      async (ids) =>
        new Map(
          ids.map((id) => {
            const intensityFactor = ftp == null || np == null ? null : np / ftp;
            const metrics: CyclingActivityPowerMetrics = {
              activity_id: id,
              started_at: "2026-07-10T10:00:00.000Z",
              ended_at: "2026-07-10T11:00:00.000Z",
              activity_date: "2026-07-10",
              canonical_type: "cycling",
              normalized_power: np,
              power_sample_count: np == null ? 0 : 3600,
              ftp,
              intensity_factor: intensityFactor,
              power_tss: intensityFactor == null ? null : (intensityFactor ** 2 * 3600) / 36,
              threshold:
                ftp == null
                  ? null
                  : {
                      value: ftp,
                      unit: "watt",
                      effective_from: "2026-01-01",
                      source_record_id: "00000000-0000-4000-8000-000000000001",
                      kind: "configured",
                    },
            };
            return [id, metrics] as const;
          }),
        ),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-14T12:00:00.000Z"));
    mockThresholds(250, 250);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("preserves zero intensity factor when normalized power is zero", async () => {
    mockThresholds(250, 0);
    const sensorStore = makeMockSensorStore([cyclingActivityRow({ normalized_power: 0 })]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );
    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });
    expect(result.variability.rows).toHaveLength(1);
    expect(result.variability.rows[0]?.intensityFactor).toBe(0);
  });

  it("keeps activity cards when the batched threshold lookup has no matching row", async () => {
    const getForActivities = vi
      .spyOn(CyclingThresholdRepository.prototype, "getForActivities")
      .mockResolvedValue(new Map());
    const sensorStore = makeMockSensorStore([cyclingActivityRow()]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.activities.items).toMatchObject([{ id: "11111111-1111-4111-8111-111111111111" }]);
    expect(result.variability).toMatchObject({
      rows: [],
      totalCount: 0,
      emptyReason: "no_normalized_power",
    });
    expect(getForActivities).toHaveBeenCalledWith(["11111111-1111-4111-8111-111111111111"]);
  });

  it("loads power exploration and configured FTP-dependent load", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([
        {
          duration_seconds: 300,
          recent_best_power: 400,
          recent_activity_date: "2026-07-10",
          season_best_power: 500,
          season_activity_date: "2026-03-15",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "11111111-1111-4111-8111-111111111111",
          date: "2026-07-10",
          duration_min: 60,
          avg_hr: 150,
          max_hr: 180,
          global_max_hr: 190,
          resting_hr: 55,
          avg_power: 250,
          power_samples: 3600,
          hr_samples: 3600,
          normalized_power: 280,
          power_tss: 80,
          activity_name: "Intervals",
          latest_weight_kg: 80,
        },
      ]);

    const repository = new CyclingAnalyticsRepository(
      {
        execute: vi.fn().mockResolvedValue([{ id: "11111111-1111-4111-8111-111111111111" }]),
      },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(sensorStore.query).toHaveBeenCalledTimes(2);
    expect(result.powerCurve.recent.points).toEqual([
      {
        durationSeconds: 300,
        label: "5min",
        bestPower: 400,
        activityDate: "2026-07-10",
        sourceActivityId: null,
        sourceActivityName: null,
      },
    ]);
    expect(result.powerCurve.season.points[0]?.bestPower).toBe(500);
    expect(result.powerSummary.weightKg).toBe(80);
    expect(result.powerSummary.recent.maximalAerobicPower).toBe(400);
    expect(result.powerSummary.recent.vo2Max).toBe(61);
    expect(result.availability).toMatchObject({
      powerCurve: {
        status: "available",
        observedCount: 1,
        minimumCount: 1,
        message: "cycling power-curve data is available from Cycling power-curve read model.",
      },
      pmc: {
        status: "available",
        observedCount: result.pmc.data.length,
        minimumCount: 1,
        message: "training-load data is available from Cycling training-load model.",
      },
    });
    expect(result.estimateEvidence.recent.vo2Max).toMatchObject({
      confidence: "not_available",
      confidenceLabel: "Not available",
      sourceWorkouts: [],
    });
    expect(vi.mocked(sensorStore.query).mock.calls[1]?.[1]).toMatch(
      /FROM analytics\.daily_body_measurement FINAL[\s\S]*AND is_deleted = 0/,
    );
    expect(sensorStore.query).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.stringContaining("analytics.activity_power_curve"),
      expect.objectContaining({ userId: "11111111-1111-4111-8111-111111111111", days: 90 }),
      { priority: "dashboard" },
    );
    expect(sensorStore.query).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.stringContaining("analytics.daily_cycling"),
      expect.objectContaining({ userId: "11111111-1111-4111-8111-111111111111", timezone: "UTC" }),
      { priority: "dashboard" },
    );
  });

  it("keeps PMC date mapping safe when a ride has no batched threshold metric", async () => {
    const getForActivities = vi
      .spyOn(CyclingThresholdRepository.prototype, "getForActivities")
      .mockResolvedValue(new Map());
    const sensorStore = makeMockSensorStore();
    const comparisonRows = [
      {
        duration_seconds: 300,
        recent_best_power: 400,
        recent_activity_date: "2026-07-10",
        season_best_power: 500,
        season_activity_date: "2026-03-15",
      },
    ];
    const activityRows = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        date: "2026-07-10",
        duration_min: 60,
        avg_hr: 150,
        max_hr: 180,
        global_max_hr: 190,
        resting_hr: 55,
        avg_power: 250,
        power_samples: 3600,
        hr_samples: 3600,
        normalized_power: 280,
        power_tss: 80,
        activity_name: "Intervals",
        latest_weight_kg: 80,
      },
    ];
    vi.mocked(sensorStore.query).mockImplementation(async (schema, queryText) => {
      const rows = queryText?.includes("analytics.activity_power_curve")
        ? comparisonRows
        : queryText?.includes("analytics.daily_cycling")
          ? activityRows
          : [];
      return rows.map((row) => schema.parse(row));
    });
    const repository = new CyclingAnalyticsRepository(
      {
        execute: vi.fn().mockResolvedValue([{ id: "11111111-1111-4111-8111-111111111111" }]),
      },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(getForActivities).toHaveBeenCalledWith(["11111111-1111-4111-8111-111111111111"]);
    expect(result.pmc).toBeDefined();
    expect(result.pmc.data).toBeInstanceOf(Array);
    expect(result.pmc.data).toEqual([]);
    expect(result.pmc.trainingLoadWarning).toEqual({
      totalCount: 1,
      missingPowerCount: 0,
      missingFtpCount: 0,
      otherCount: 1,
    });
  });

  it.each([
    {
      label: "known missing power",
      ftp: 250,
      np: null,
      expectedWarning: {
        totalCount: 1,
        missingPowerCount: 1,
        missingFtpCount: 0,
        otherCount: 0,
      },
    },
    {
      label: "known power with no dated FTP",
      ftp: null,
      np: 220,
      expectedWarning: {
        totalCount: 1,
        missingPowerCount: 0,
        missingFtpCount: 1,
        otherCount: 0,
      },
    },
  ])(
    "classifies the PMC training-load warning for $label",
    async ({ ftp, np, expectedWarning }) => {
      mockThresholds(ftp, np);
      const sensorStore = makeMockSensorStore();
      vi.mocked(sensorStore.query)
        .mockResolvedValueOnce([powerComparisonRow(300, 400, 500)])
        .mockResolvedValueOnce([performanceActivityRow()]);
      const repository = new CyclingAnalyticsRepository(
        { execute: vi.fn().mockResolvedValue([{ id: "11111111-1111-4111-8111-111111111111" }]) },
        "11111111-1111-4111-8111-111111111111",
        "UTC",
        sensorStore,
      );

      const result = await repository.getPerformance(ChartRange.fromDays(90));

      expect(result.pmc.data).toEqual([]);
      expect(result.pmc.trainingLoadWarning).toEqual(expectedWarning);
    },
  );

  it("classifies present power and FTP evidence without power TSS as other", async () => {
    vi.spyOn(CyclingThresholdRepository.prototype, "getForActivities").mockResolvedValue(
      new Map([
        [
          "11111111-1111-4111-8111-111111111111",
          {
            activity_id: "11111111-1111-4111-8111-111111111111",
            started_at: "2026-07-10T10:00:00.000Z",
            ended_at: "2026-07-10T11:00:00.000Z",
            activity_date: "2026-07-10",
            canonical_type: "cycling",
            normalized_power: 220,
            power_sample_count: 3600,
            ftp: 250,
            intensity_factor: 220 / 250,
            power_tss: null,
            threshold: {
              value: 250,
              unit: "watt",
              effective_from: "2026-01-01",
              source_record_id: "00000000-0000-4000-8000-000000000001",
              kind: "configured",
            },
          } satisfies CyclingActivityPowerMetrics,
        ],
      ]),
    );
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([powerComparisonRow(300, 400, 500)])
      .mockResolvedValueOnce([performanceActivityRow()]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([{ id: "11111111-1111-4111-8111-111111111111" }]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.pmc.data).toEqual([]);
    expect(result.pmc.trainingLoadWarning).toEqual({
      totalCount: 1,
      missingPowerCount: 0,
      missingFtpCount: 0,
      otherCount: 1,
    });
  });

  it("leaves the PMC training-load warning null when power TSS is available", async () => {
    mockThresholds(250, 220);
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([powerComparisonRow(300, 400, 500)])
      .mockResolvedValueOnce([performanceActivityRow()]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([{ id: "11111111-1111-4111-8111-111111111111" }]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.pmc.trainingLoadWarning).toBeNull();
    expect(result.pmc.data.length).toBeGreaterThan(0);
  });

  it("builds critical-power summaries and omits incomplete curve points", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([
        powerComparisonRow(5, 1000, 1100),
        powerComparisonRow(15, 800, null, { recent_activity_date: null }),
        powerComparisonRow(60, 700, 750),
        powerComparisonRow(120, 550, 570),
        powerComparisonRow(300, 400, 420),
        powerComparisonRow(600, 350, 370),
        powerComparisonRow(1200, 325, 340),
      ])
      .mockResolvedValueOnce([performanceActivityRow()]);
    const repository = new CyclingAnalyticsRepository(
      {
        execute: vi.fn().mockResolvedValue([{ id: "11111111-1111-4111-8111-111111111111" }]),
      },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.powerCurve.recent.points.map((point) => point.durationSeconds)).toEqual([
      5, 60, 120, 300, 600, 1200,
    ]);
    expect(result.powerCurve.recent.model).toEqual({ cp: 300, wPrime: 30000, r2: 1 });
    expect(result.powerCurve.season.model).toEqual({ cp: 320, wPrime: 30000, r2: 1 });
    expect(result.powerSummary.recent).toEqual({
      efforts: [
        { durationSeconds: 5, watts: 1000, wattsPerKg: 12.5 },
        { durationSeconds: 60, watts: 700, wattsPerKg: 8.75 },
        { durationSeconds: 300, watts: 400, wattsPerKg: 5 },
        { durationSeconds: 1200, watts: 325, wattsPerKg: 4.06 },
      ],
      maximalAerobicPower: 400,
      vo2Max: 61,
      timeToExhaustionSeconds: 300,
    });
  });

  it("leaves weight-derived summary metrics empty for a zero body weight", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([powerComparisonRow(300, 400, 500)])
      .mockResolvedValueOnce([performanceActivityRow({ latest_weight_kg: 0 })]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.powerSummary.weightKg).toBe(0);
    expect(result.powerSummary.recent).toMatchObject({
      efforts: [{ durationSeconds: 300, watts: 400, wattsPerKg: null }],
      maximalAerobicPower: 400,
      vo2Max: null,
      timeToExhaustionSeconds: null,
    });
  });

  it("returns estimate methods, confidence, and source workouts", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([
        powerComparisonRow(120, 425, 450, {
          recent_source_activity_id: "11111111-1111-4111-8111-111111111111",
          recent_source_activity_name: "Threshold Intervals",
          season_source_activity_id: "22222222-2222-4222-8222-222222222222",
          season_source_activity_name: "Season Opener",
        }),
        powerComparisonRow(180, 380, 410, {
          recent_source_activity_id: "11111111-1111-4111-8111-111111111111",
          recent_source_activity_name: "Threshold Intervals",
          season_source_activity_id: "22222222-2222-4222-8222-222222222222",
          season_source_activity_name: "Season Opener",
        }),
        powerComparisonRow(300, 350, 375, {
          recent_source_activity_id: "33333333-3333-4333-8333-333333333333",
          recent_source_activity_name: "Five-Minute Test",
          season_source_activity_id: "22222222-2222-4222-8222-222222222222",
          season_source_activity_name: "Season Opener",
        }),
        powerComparisonRow(420, 330, 355, {
          recent_source_activity_id: "44444444-4444-4444-8444-444444444444",
          recent_source_activity_name: "Long Intervals",
          season_source_activity_id: "22222222-2222-4222-8222-222222222222",
          season_source_activity_name: "Season Opener",
        }),
        powerComparisonRow(600, 315, 340, {
          recent_source_activity_id: "44444444-4444-4444-8444-444444444444",
          recent_source_activity_name: "Long Intervals",
          season_source_activity_id: "22222222-2222-4222-8222-222222222222",
          season_source_activity_name: "Season Opener",
        }),
      ])
      .mockResolvedValueOnce([
        performanceActivityRow({
          id: "11111111-1111-4111-8111-111111111111",
          activity_name: "Threshold Intervals",
          normalized_power: 280,
        }),
        performanceActivityRow({
          id: "33333333-3333-4333-8333-333333333333",
          activity_name: "Five-Minute Test",
          date: "2026-07-11",
          normalized_power: 300,
        }),
      ]);

    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.estimateEvidence.recent.threshold).toMatchObject({
      method: "Critical Power model fitted to 120–600 second best-power efforts",
      confidence: "high",
      confidenceLabel: "High fit quality",
      sourceWorkouts: [
        { id: "11111111-1111-4111-8111-111111111111", name: "Threshold Intervals" },
        { id: "33333333-3333-4333-8333-333333333333", name: "Five-Minute Test" },
        { id: "44444444-4444-4444-8444-444444444444", name: "Long Intervals" },
      ],
    });
    expect(result.estimateEvidence.recent.vo2Max).toMatchObject({
      method: "Indirect estimate from 5-minute maximal aerobic power and latest body weight",
      confidence: "limited",
      confidenceLabel: "Indirect estimate",
      sourceWorkouts: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          name: "Five-Minute Test",
          date: "2026-07-10",
        },
      ],
    });
    expect(result.estimateEvidence.season.threshold).toMatchObject({
      sourceWorkouts: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          name: "Season Opener",
          date: "2026-03-15",
        },
      ],
    });
  });

  it("applies threshold boundaries and preserves recent and season source workouts", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([
        powerComparisonRow(60, 900, 900, {
          recent_source_activity_id: "recent-outside",
          recent_source_activity_name: "Recent Sprint",
          season_source_activity_id: "season-outside",
          season_source_activity_name: "Season Sprint",
        }),
        powerComparisonRow(120, 500, 510, {
          recent_source_activity_id: "recent-a",
          recent_source_activity_name: "Recent Threshold",
          season_source_activity_id: "season-a",
          season_source_activity_name: "Season Threshold",
        }),
        powerComparisonRow(180, 400, 410, {
          recent_source_activity_id: "recent-a",
          recent_source_activity_name: "Recent Threshold",
          season_source_activity_id: "season-a",
          season_source_activity_name: "Season Threshold",
        }),
        powerComparisonRow(300, 250, 260, {
          recent_source_activity_id: "recent-b",
          recent_source_activity_name: "Recent Five-Minute",
          season_source_activity_id: "season-b",
          season_source_activity_name: "Season Five-Minute",
        }),
        powerComparisonRow(420, 300, 310, {
          season_source_activity_id: "season-c",
          season_source_activity_name: "Season Seven-Minute",
        }),
        powerComparisonRow(600, 200, 0, {
          recent_source_activity_id: "recent-d",
          recent_source_activity_name: "Recent Ten-Minute",
          season_source_activity_id: "season-zero",
          season_source_activity_name: "Season Zero Power",
        }),
        powerComparisonRow(1200, 1000, 1000, {
          recent_source_activity_id: "recent-outside-long",
          recent_source_activity_name: "Recent Long Ride",
          season_source_activity_id: "season-outside-long",
          season_source_activity_name: "Season Long Ride",
        }),
      ])
      .mockResolvedValueOnce([performanceActivityRow({ normalized_power: null })]);

    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.estimateEvidence.recent.threshold).toMatchObject({
      confidenceDetail: expect.stringContaining("5 observed power durations"),
      sourceWorkouts: [
        { id: "recent-a", name: "Recent Threshold" },
        { id: "recent-b", name: "Recent Five-Minute" },
        { id: "recent-d", name: "Recent Ten-Minute" },
      ],
    });
    expect(result.estimateEvidence.season.threshold).toMatchObject({
      confidenceDetail: expect.stringContaining("4 observed power durations"),
      sourceWorkouts: [
        { id: "season-a", name: "Season Threshold" },
        { id: "season-b", name: "Season Five-Minute" },
        { id: "season-c", name: "Season Seven-Minute" },
      ],
    });
    expect(result.estimateEvidence.recent.vo2Max.sourceWorkouts).toEqual([
      { id: "recent-b", name: "Recent Five-Minute", date: "2026-07-10" },
    ]);
    expect(result.estimateEvidence.season.vo2Max.sourceWorkouts).toEqual([
      { id: "season-b", name: "Season Five-Minute", date: "2026-03-15" },
    ]);
  });

  it.each([
    {
      label: "high at four fitting points and an exact 90 percent fit",
      powers: [510, 512, 508, 380],
      expectedConfidence: "high",
      expectedLabel: "High fit quality",
    },
    {
      label: "moderate at three fitting points and an exact 75 percent fit",
      powers: [500, 400, 250],
      expectedConfidence: "moderate",
      expectedLabel: "Moderate fit quality",
    },
    {
      label: "limited when the fit quality is below the moderate boundary",
      powers: [500, 250, 300],
      expectedConfidence: "limited",
      expectedLabel: "Limited fit quality",
    },
  ])(
    "classifies threshold confidence as $label",
    async ({ powers, expectedConfidence, expectedLabel }) => {
      const sensorStore = makeMockSensorStore();
      vi.mocked(sensorStore.query)
        .mockResolvedValueOnce(
          powers.map((bestPower, index) =>
            powerComparisonRow([120, 180, 300, 420][index] ?? 120, bestPower, null),
          ),
        )
        .mockResolvedValueOnce([performanceActivityRow({ normalized_power: null })]);
      const repository = new CyclingAnalyticsRepository(
        { execute: vi.fn().mockResolvedValue([]) },
        "11111111-1111-4111-8111-111111111111",
        "UTC",
        sensorStore,
      );

      const result = await repository.getPerformance(ChartRange.fromDays(90));

      expect(result.estimateEvidence.recent.threshold).toMatchObject({
        confidence: expectedConfidence,
        confidenceLabel: expectedLabel,
      });
    },
  );

  it("reports unavailable evidence when a fit or its required inputs are missing", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query)
      .mockResolvedValueOnce([
        powerComparisonRow(120, 500, null),
        powerComparisonRow(180, 400, null),
      ])
      .mockResolvedValueOnce([performanceActivityRow({ normalized_power: null })]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getPerformance(ChartRange.fromDays(90));

    expect(result.estimateEvidence.recent.threshold).toMatchObject({
      confidence: "not_available",
      confidenceLabel: "Not available",
      confidenceDetail: "At least three usable power durations are required for this fit.",
      sourceWorkouts: [],
    });
    expect(result.estimateEvidence.recent.vo2Max).toMatchObject({
      confidence: "not_available",
      confidenceLabel: "Not available",
      sourceWorkouts: [],
    });
  });

  it("requires both a sourced five-minute effort and positive weight for the VO2 max estimate", async () => {
    const run = async (weightKg: number, sourceActivityId: string | null) => {
      const sensorStore = makeMockSensorStore();
      vi.mocked(sensorStore.query)
        .mockResolvedValueOnce([
          powerComparisonRow(120, null, null),
          powerComparisonRow(300, 350, null, {
            recent_source_activity_id: sourceActivityId,
            recent_source_activity_name: sourceActivityId == null ? null : "Five-Minute Test",
          }),
        ])
        .mockResolvedValueOnce([
          performanceActivityRow({ normalized_power: null, latest_weight_kg: weightKg }),
        ]);
      const repository = new CyclingAnalyticsRepository(
        { execute: vi.fn().mockResolvedValue([]) },
        "11111111-1111-4111-8111-111111111111",
        "UTC",
        sensorStore,
      );

      return repository.getPerformance(ChartRange.fromDays(90));
    };

    const missingSource = await run(80, null);
    expect(missingSource.estimateEvidence.recent.vo2Max).toMatchObject({
      confidence: "not_available",
      confidenceLabel: "Not available",
      sourceWorkouts: [],
    });

    const nonPositiveWeight = await run(0, "33333333-3333-4333-8333-333333333333");
    expect(nonPositiveWeight.estimateEvidence.recent.vo2Max).toMatchObject({
      confidence: "not_available",
      confidenceLabel: "Not available",
      sourceWorkouts: [{ id: "33333333-3333-4333-8333-333333333333", name: "Five-Minute Test" }],
    });
  });

  it("loads ride cards and all activity charts with one ClickHouse statement", async () => {
    mockThresholds(300, 280);
    const sensorStore = makeMockSensorStore([
      {
        id: "11111111-1111-4111-8111-111111111111",
        started_at: "2026-07-10T10:00:00.000Z",
        ended_at: "2026-07-10T11:00:00.000Z",
        canonical_type: "cycling",
        primary_canonical_type: "running",
        modality: null,
        activity_name: "Intervals",
        provider_id: "wahoo",
        source_providers: ["wahoo"],
        distance_meters: 40000,
        date: "2026-07-10",
        normalized_power: 280,
        average_power: 250,
        intensity_factor: 0.933,
        elevation_gain_meters: 500,
        elapsed_seconds: 3600,
        max_hr: 190,
        avg_power_z2: 180,
        avg_hr_z2: 135,
        efficiency_factor: 1.333,
        z2_samples: 600,
      },
    ]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(sensorStore.query).toHaveBeenCalledTimes(1);
    expect(result.activities).toEqual({
      totalCount: 1,
      items: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          started_at: "2026-07-10T10:00:00.000Z",
          ended_at: "2026-07-10T11:00:00.000Z",
          canonical_type: "cycling",
          primary_canonical_type: "running",
          name: "Intervals",
          provider_id: "wahoo",
          source_providers: ["wahoo"],
          distance_meters: 40000,
          distance_state: { status: "available" },
          elevation_gain_m: 500,
          elevation_state: { status: "available" },
        },
      ],
    });
    expect(result.variability).toEqual({
      rows: [
        {
          activityId: "11111111-1111-4111-8111-111111111111",
          date: "2026-07-10",
          activityName: "Intervals",
          normalizedPower: 280,
          averagePower: 250,
          variabilityIndex: 1.12,
          intensityFactor: 0.933,
        },
      ],
      totalCount: 1,
      emptyReason: null,
    });
    expect(result.verticalAscent).toEqual([
      {
        activityId: "11111111-1111-4111-8111-111111111111",
        date: "2026-07-10",
        activityName: "Intervals",
        activityType: "cycling",
        modality: null,
        verticalAscentRate: 500,
        elevationGainMeters: 500,
        elapsedMinutes: 60,
      },
    ]);
    expect(result.aerobicEfficiency).toEqual({
      maxHr: 190,
      activities: [
        {
          date: "2026-07-10",
          activityType: "cycling",
          name: "Intervals",
          avgPowerZ2: 180,
          avgHrZ2: 135,
          efficiencyFactor: 1.333,
          z2Samples: 600,
        },
      ],
    });
    expect(result.availability).toMatchObject({
      verticalAscent: {
        status: "available",
        observedCount: 1,
        minimumCount: 1,
        message:
          "vertical ascent data is available from Cycling activity altitude sensor summaries.",
      },
      aerobicEfficiency: {
        status: "available",
        observedCount: 1,
        minimumCount: 1,
        message:
          "aerobic efficiency data is available from Cycling Zone 2 power and heart-rate summaries.",
      },
    });
    expect(sensorStore.query).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("analytics.cycling_activity"),
      expect.objectContaining({
        userId: "11111111-1111-4111-8111-111111111111",
        timezone: "UTC",
        days: 90,
      }),
      { priority: "dashboard" },
    );
  });

  it.each([
    { primaryType: "running", expectedTitle: "Cycling" },
    { primaryType: null, expectedTitle: "Cycling" },
  ])(
    "filters, paginates, and orders activity analytics with primary type $primaryType",
    async ({ primaryType, expectedTitle }) => {
      const sensorStore = makeMockSensorStore([
        cyclingActivityRow({
          activity_name: null,
          primary_canonical_type: primaryType,
          elevation_gain_meters: 120,
          avg_power_z2: 180,
          avg_hr_z2: 135,
          efficiency_factor: 1.333,
          z2_samples: 600,
        }),
        cyclingActivityRow({
          id: "22222222-2222-4222-8222-222222222222",
          activity_name: "Hill Repeats",
          normalized_power: 300,
          average_power: 250,
          intensity_factor: 300 / 320,
          elevation_gain_meters: 500,
          elapsed_seconds: 1800,
          max_hr: 190,
          avg_power_z2: 200,
          avg_hr_z2: 140,
          efficiency_factor: 1.429,
          z2_samples: 700,
        }),
        cyclingActivityRow({
          id: "33333333-3333-4333-8333-333333333333",
          activity_name: "Incomplete Ride",
          normalized_power: null,
          average_power: null,
          elevation_gain_meters: 100,
          elapsed_seconds: 0,
          max_hr: 200,
          avg_power_z2: 100,
          avg_hr_z2: 100,
          efficiency_factor: 1,
          z2_samples: null,
        }),
      ]);
      const repository = new CyclingAnalyticsRepository(
        { execute: vi.fn().mockResolvedValue([]) },
        "11111111-1111-4111-8111-111111111111",
        "UTC",
        sensorStore,
      );

      const result = await repository.getActivities(ChartRange.fromDays(90), {
        activityLimit: 1,
        activityOffset: 1,
        variabilityLimit: 2,
        variabilityOffset: 0,
      });

      expect(result.activities).toMatchObject({
        totalCount: 3,
        items: [{ id: "22222222-2222-4222-8222-222222222222", name: "Hill Repeats" }],
      });
      expect(result.variability.totalCount).toBe(2);
      expect(result.variability.rows.map((row) => row.activityName)).toEqual([
        expectedTitle,
        "Hill Repeats",
      ]);
      expect(result.verticalAscent).toEqual([
        expect.objectContaining({
          activityId: "11111111-1111-4111-8111-111111111111",
          activityName: expectedTitle,
          activityType: "cycling",
          verticalAscentRate: 120,
        }),
        expect.objectContaining({
          activityId: "22222222-2222-4222-8222-222222222222",
          activityName: "Hill Repeats",
          verticalAscentRate: 1000,
        }),
      ]);
      expect(result.aerobicEfficiency).toEqual({
        maxHr: 190,
        activities: [
          expect.objectContaining({ name: "Hill Repeats", efficiencyFactor: 1.429 }),
          expect.objectContaining({ name: expectedTitle, efficiencyFactor: 1.333 }),
        ],
      });
    },
  );

  it("serves duration-qualified sparse samples and requires positive efficiency values", async () => {
    const sensorStore = makeMockSensorStore([
      cyclingActivityRow({
        activity_name: "Five Minutes at Five-Second Cadence",
        avg_power_z2: 180,
        avg_hr_z2: 135,
        efficiency_factor: 1.333,
        z2_samples: 60,
      }),
      cyclingActivityRow({
        id: "22222222-2222-4222-8222-222222222222",
        activity_name: "Zero Power Ride",
        avg_power_z2: 0,
        avg_hr_z2: 135,
        efficiency_factor: 1.333,
        z2_samples: 600,
      }),
      cyclingActivityRow({
        id: "33333333-3333-4333-8333-333333333333",
        activity_name: "Zero Heart Rate Ride",
        avg_power_z2: 180,
        avg_hr_z2: 0,
        efficiency_factor: 1.333,
        z2_samples: 600,
      }),
      cyclingActivityRow({
        id: "44444444-4444-4444-8444-444444444444",
        activity_name: "Zero Efficiency Ride",
        avg_power_z2: 180,
        avg_hr_z2: 135,
        efficiency_factor: 0,
        z2_samples: 600,
      }),
      cyclingActivityRow({
        id: "55555555-5555-4555-8555-555555555555",
        activity_name: "Missing Samples Ride",
        avg_power_z2: 180,
        avg_hr_z2: 135,
        efficiency_factor: 1.333,
        z2_samples: null,
      }),
      cyclingActivityRow({
        id: "66666666-6666-4666-8666-666666666666",
        activity_name: "No Samples Ride",
        avg_power_z2: 180,
        avg_hr_z2: 135,
        efficiency_factor: 1.333,
        z2_samples: 0,
      }),
    ]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.aerobicEfficiency.activities.map((activity) => activity.name)).toEqual([
      "Five Minutes at Five-Second Cadence",
    ]);
  });

  it("excludes indoor and virtual cycling workouts from vertical ascent", async () => {
    const sensorStore = makeMockSensorStore([
      cyclingActivityRow({
        activity_name: "Spin Class",
        canonical_type: "cycling",
        primary_canonical_type: null,
        modality: "indoor",
        elevation_gain_meters: 500,
      }),
      cyclingActivityRow({
        id: "22222222-2222-4222-8222-222222222222",
        activity_name: "Virtual Climb",
        canonical_type: "cycling",
        primary_canonical_type: null,
        modality: "virtual",
        elevation_gain_meters: 1000,
      }),
      cyclingActivityRow({
        id: "33333333-3333-4333-8333-333333333333",
        activity_name: "Outdoor Climb",
        canonical_type: "cycling",
        primary_canonical_type: null,
        modality: "road",
        elevation_gain_meters: 750,
      }),
    ]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.verticalAscent.map((activity) => activity.activityName)).toEqual([
      "Outdoor Climb",
    ]);
  });

  it("treats an empty modality from the read model as unknown", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query).mockImplementation(async (schema) => [
      schema.parse(cyclingActivityRow({ modality: "", elevation_gain_meters: 100 })),
    ]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.verticalAscent[0]?.modality).toBeNull();
  });

  it("preserves a non-empty modality from the read model", async () => {
    const sensorStore = makeMockSensorStore();
    vi.mocked(sensorStore.query).mockImplementation(async (schema) => [
      schema.parse(cyclingActivityRow({ modality: "road", elevation_gain_meters: 100 })),
    ]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.verticalAscent[0]?.modality).toBe("road");
  });

  it("returns the cycling empty state when there are no activities", async () => {
    const sensorStore = makeMockSensorStore([]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result).toEqual({
      activities: { items: [], totalCount: 0 },
      variability: { rows: [], totalCount: 0, emptyReason: "no_cycling_activities" },
      verticalAscent: [],
      aerobicEfficiency: { maxHr: null, activities: [] },
      availability: {
        verticalAscent: {
          status: "insufficient_data",
          sourceLabel: "Cycling activity altitude sensor summaries",
          observedCount: 0,
          minimumCount: 1,
          message:
            "No vertical ascent data is available from Cycling activity altitude sensor summaries. Record at least 1 cycling activity with altitude data to show this chart.",
        },
        aerobicEfficiency: {
          status: "insufficient_data",
          sourceLabel: "Cycling Zone 2 power and heart-rate summaries",
          observedCount: 0,
          minimumCount: 1,
          message:
            "No aerobic efficiency data is available from Cycling Zone 2 power and heart-rate summaries. Record at least 1 cycling activity with Zone 2 power and heart-rate data to show this chart.",
        },
      },
    });
  });

  it("applies limited access bounds to every ClickHouse statement", async () => {
    const sensorStore = makeMockSensorStore([[], [], []]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "America/Los_Angeles",
      sensorStore,
      {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-07-01T00:00:00.000Z",
        endDateExclusive: "2026-07-08T00:00:00.000Z",
      },
    );

    await repository.getPerformance(ChartRange.fromDays(null));
    await repository.getActivities(ChartRange.fromDays(null), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(sensorStore.query).toHaveBeenCalledTimes(3);
    for (const queryCall of vi.mocked(sensorStore.query).mock.calls) {
      expect(queryCall[1]).toContain("accessStartDate");
      expect(queryCall[1]).toContain("accessEndDateExclusive");
      expect(queryCall[2]).toMatchObject({
        accessStartDate: "2026-07-01T00:00:00.000Z",
        accessEndDateExclusive: "2026-07-08T00:00:00.000Z",
      });
      expect(queryCall[3]).toEqual({ priority: "dashboard" });
    }
  });

  it("reports a missing configured FTP when power data exists", async () => {
    mockThresholds(null, 220);
    const sensorStore = makeMockSensorStore([
      {
        id: "11111111-1111-4111-8111-111111111111",
        started_at: "2026-07-10T10:00:00.000Z",
        ended_at: "2026-07-10T11:00:00.000Z",
        canonical_type: "cycling",
        primary_canonical_type: null,
        modality: null,
        activity_name: "Steady Ride",
        provider_id: "wahoo",
        source_providers: ["wahoo"],
        distance_meters: 40000,
        date: "2026-07-10",
        normalized_power: 220,
        average_power: 200,
        intensity_factor: null,
        elevation_gain_meters: null,
        elapsed_seconds: 3600,
        max_hr: null,
        avg_power_z2: null,
        avg_hr_z2: null,
        efficiency_factor: null,
        z2_samples: null,
      },
    ]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.variability).toMatchObject({
      rows: [],
      totalCount: 0,
      emptyReason: "no_configured_ftp",
    });
  });

  it.each([
    {
      label: "zero average power",
      row: cyclingActivityRow({ average_power: 0 }),
      emptyReason: "no_normalized_power",
    },
    {
      label: "missing configured FTP",
      row: cyclingActivityRow({ intensity_factor: null }),
      emptyReason: "no_configured_ftp",
    },
  ])("rejects $label before calculating variability", async ({ row, emptyReason }) => {
    if (emptyReason === "no_configured_ftp") mockThresholds(null, row.normalized_power ?? 220);
    const sensorStore = makeMockSensorStore([row]);
    const repository = new CyclingAnalyticsRepository(
      { execute: vi.fn().mockResolvedValue([]) },
      "11111111-1111-4111-8111-111111111111",
      "UTC",
      sensorStore,
    );

    const result = await repository.getActivities(ChartRange.fromDays(90), {
      activityLimit: 20,
      activityOffset: 0,
      variabilityLimit: 20,
      variabilityOffset: 0,
    });

    expect(result.variability).toMatchObject({ rows: [], totalCount: 0, emptyReason });
  });
});
