import { CYCLING_ACTIVITY_TYPES } from "@dofek/training/training";
import { loadPersonalizedParams } from "dofek/personalization/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChartRange } from "../lib/chart-range.ts";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "../trpc-timing.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { CyclingThresholdRepository } from "./cycling-threshold-repository.ts";
import { loadPmcChartParameters, PmcRepository } from "./pmc-repository.ts";

afterEach(() => vi.restoreAllMocks());

vi.mock("dofek/personalization/storage", () => ({
  loadPersonalizedParams: vi.fn().mockResolvedValue(null),
}));

vi.mock("dofek/personalization/params", () => ({
  getEffectiveParams: vi.fn().mockReturnValue({
    exponentialMovingAverage: {
      chronicTrainingLoadDays: 42,
      acuteTrainingLoadDays: 7,
    },
  }),
}));

it("uses historical personalized settings only for accounts with full access", async () => {
  const db = { execute: vi.fn() };
  const range = ChartRange.fromDays(30);
  const load = vi.mocked(loadPersonalizedParams);
  load.mockClear();
  await loadPmcChartParameters(db, "user-1", range, {
    kind: "limited",
    paid: false,
    reason: "free_recent_week",
    startDate: "2026-04-13",
    endDateExclusive: "2026-04-20",
  });
  expect(load).not.toHaveBeenCalled();
  await loadPmcChartParameters(db, "user-1", range, {
    kind: "full",
    paid: true,
    reason: "paid_grant",
  });
  expect(load).toHaveBeenCalledWith(db, "user-1");
});

function dateStringDaysAgo(daysAgo: number): string {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  return date.toISOString().slice(0, 10);
}

function makeActivityRow(overrides: Record<string, unknown> = {}) {
  return {
    global_max_hr: 190,
    resting_hr: 60,
    id: "activity-1",
    date: dateStringDaysAgo(2),
    duration_min: 60,
    avg_hr: 150,
    max_hr: 180,
    avg_power: 200,
    power_samples: 3600,
    hr_samples: 3600,
    ...overrides,
  };
}

function makeSensorStore(activityRows: unknown[]): ActivitySensorStore {
  const query = vi.fn(
    async (schema: { parse: (row: unknown) => unknown }, _queryText = ""): Promise<unknown[]> => {
      return activityRows.map((row, rowIndex) => {
        try {
          return schema.parse(row);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Invalid PMC sensor-store fixture at row ${rowIndex}: ${message}`);
        }
      });
    },
  );
  return {
    query,
    getActivitySummaries: vi.fn().mockResolvedValue([]),
    getStream: vi.fn().mockResolvedValue([]),
    getHeartRateZoneSeconds: vi.fn().mockResolvedValue([]),
    getPowerZoneSeconds: vi.fn().mockResolvedValue([]),
    getPowerCurveSamples: vi.fn().mockResolvedValue([]),
    getNormalizedPowerSamples: vi.fn().mockResolvedValue([]),
    getVo2MaxEstimates: vi.fn().mockResolvedValue([]),
    getHeartRateCurveRows: vi.fn().mockResolvedValue([]),
    getPaceCurveRows: vi.fn().mockResolvedValue([]),
  } satisfies ActivitySensorStore;
}

function makeRepoHarness(
  activityRows: Record<string, unknown>[] = [],
  normalizedPowerRows: Record<string, unknown>[] = [],
  timezone = "UTC",
  rawActivityCount = activityRows.length,
  currentFtp: number | null = null,
) {
  const execute = vi.fn();
  execute.mockResolvedValueOnce([{ activity_count: rawActivityCount }]);
  if (activityRows.length > 0) {
    execute.mockResolvedValueOnce(activityRows.map((row) => ({ id: String(row.id) })));
  }
  execute.mockResolvedValue([]);
  const db = { execute };
  const sensorStore = makeSensorStore(activityRows);
  const getForActivities = vi
    .spyOn(CyclingThresholdRepository.prototype, "getForActivities")
    .mockResolvedValue(
      new Map(
        normalizedPowerRows.map((row) => [
          String(row.activity_id),
          {
            activity_id: String(row.activity_id),
            started_at: "2026-06-15T10:00:00.000Z",
            ended_at: "2026-06-15T11:00:00.000Z",
            activity_date: "2026-06-15",
            canonical_type: "cycling",
            normalized_power:
              typeof row.normalized_power === "number" ? row.normalized_power : null,
            power_sample_count: null,
            ftp: typeof row.ftp === "number" ? row.ftp : null,
            power_tss: typeof row.power_tss === "number" ? row.power_tss : null,
            intensity_factor: null,
            threshold:
              typeof row.ftp === "number"
                ? {
                    value: row.ftp,
                    unit: "watt" as const,
                    effective_from: "2026-06-15",
                    source_record_id: "00000000-0000-4000-8000-000000000001",
                    kind: "configured" as const,
                  }
                : null,
          },
        ]),
      ),
    );
  vi.spyOn(CyclingThresholdRepository.prototype, "getCurrent").mockResolvedValue({
    value: currentFtp,
    unit: "watt",
    method: "configured",
    effective_from: currentFtp === null ? null : "2026-06-15",
    source_record_id: currentFtp === null ? null : "00000000-0000-4000-8000-000000000001",
    unavailable_reason: currentFtp === null ? "No current FTP" : null,
  });
  return {
    repo: new PmcRepository(db, "user-1", timezone, sensorStore),
    execute: db.execute,
    query: sensorStore.query,
    getForActivities,
  };
}

function findQueryCall(
  query: ReturnType<typeof makeSensorStore>["query"],
  includes: string,
): { queryText: string; params: Record<string, unknown> } {
  const call = vi.mocked(query).mock.calls.find((queryCall) => queryCall[1]?.includes(includes));
  const queryText = call?.[1];
  const params = call?.[2];
  if (!call || typeof queryText !== "string" || params === null || typeof params !== "object") {
    throw new Error(`Expected ClickHouse query containing ${includes}`);
  }
  return { queryText, params };
}

describe("PmcRepository", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function expectCyclingOnlyActivityTypes(activityTypes: unknown) {
    expect(activityTypes).toEqual([...CYCLING_ACTIVITY_TYPES]);
    expect(activityTypes).not.toContain("walking");
    expect(activityTypes).not.toContain("running");
    expect(activityTypes).not.toContain("hiking");
  }

  describe("getChart", () => {
    it("records numeric stage timings when no raw activities exist", async () => {
      const { repo } = makeRepoHarness([], [], "UTC", 0);
      const state: ProcedureTiming = {
        path: "pmc.chart",
        startedAt: Date.now(),
        isQuery: true,
        timing: new TrpcTiming(),
      };

      await activeProcedure.run(state, () => repo.getChart(ChartRange.fromDays(180)));

      expect(state.pmcChart).toMatchObject({
        parametersMs: expect.any(Number),
        countMs: expect.any(Number),
      });
      expect(Object.keys(state.pmcChart ?? {}).sort()).toEqual(["countMs", "parametersMs"]);
    });

    it("records each chart stage, including both activity-power reads and build time", async () => {
      const { repo, getForActivities } = makeRepoHarness(
        [makeActivityRow()],
        [{ activity_id: "activity-1", power_tss: 80, normalized_power: 220, ftp: 250 }],
      );
      getForActivities.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(4019);
        return new Map();
      });
      const state: ProcedureTiming = {
        path: "pmc.chart",
        startedAt: Date.now(),
        isQuery: true,
        timing: new TrpcTiming(),
      };

      await activeProcedure.run(state, () => repo.getChart(ChartRange.fromDays(90)));

      expect(state.pmcChart).toEqual({
        parametersMs: expect.any(Number),
        countMs: expect.any(Number),
        activitiesMs: expect.any(Number),
        visibilityMs: expect.any(Number),
        powerMs: 4019,
        currentThresholdMs: expect.any(Number),
        buildMs: expect.any(Number),
      });
    });

    it("keeps chart timing private to the active procedure", async () => {
      const { repo } = makeRepoHarness([], [], "UTC", 0);
      const hiddenState: ProcedureTiming = {
        path: "pmc.chart",
        startedAt: Date.now(),
        isQuery: true,
        timing: new TrpcTiming(),
      };
      const siblingState: ProcedureTiming = {
        path: "training.weeklyVolume",
        startedAt: Date.now(),
        isQuery: true,
        timing: new TrpcTiming(),
      };

      const siblingRepo = makeRepoHarness([], [], "UTC", 0).repo;
      await Promise.all([
        activeProcedure.run(hiddenState, () => repo.getChart(ChartRange.fromDays(30))),
        activeProcedure.run(siblingState, () => siblingRepo.getChart(ChartRange.fromDays(30))),
      ]);

      expect(hiddenState.pmcChart).toMatchObject({
        parametersMs: expect.any(Number),
        countMs: expect.any(Number),
      });
      expect(siblingState.pmcChart).toBeUndefined();
    });

    it("retains completed chart stage timings when a later stage fails", async () => {
      const { repo, execute } = makeRepoHarness([], [], "UTC", 1);
      execute.mockReset().mockRejectedValueOnce(new Error("synthetic PMC failure"));
      const state: ProcedureTiming = {
        path: "pmc.chart",
        startedAt: Date.now(),
        isQuery: true,
        timing: new TrpcTiming(),
      };

      await expect(
        activeProcedure.run(state, () => repo.getChart(ChartRange.fromDays(180))),
      ).rejects.toThrow("synthetic PMC failure");

      expect(state.pmcChart).toMatchObject({
        parametersMs: expect.any(Number),
      });
      expect(state.pmcChart?.countMs).toEqual(expect.any(Number));
    });

    it("returns empty data with threshold metadata when no raw activities exist", async () => {
      const { repo } = makeRepoHarness([], [], "UTC", 0);

      const result = await repo.getChart(ChartRange.fromDays(180));

      expect(result.data).toEqual([]);
      expect(result.model).toEqual({
        ftp: null,
      });
    });

    it("does not scan activity_summary or deduped_sensor when no raw activities exist", async () => {
      const { repo, execute, query } = makeRepoHarness([], [], "UTC", 0);

      const result = await repo.getChart(ChartRange.fromDays(180));

      expect(result.data).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(query).not.toHaveBeenCalled();
    });

    it("passes timezone and expanded query window to ClickHouse activity and power queries", async () => {
      const { repo, query } = makeRepoHarness(
        [makeActivityRow({ avg_power: null, power_samples: 0 })],
        [],
        "America/Los_Angeles",
      );

      await repo.getChart(ChartRange.fromDays(30));

      const { queryText: activityQuery, params: activityParams } = findQueryCall(
        query,
        "FROM analytics.activity_summary asum",
      );
      expect(activityQuery).toContain("has({activityTypes:Array(String)}, asum.canonical_type)");
      expect(activityParams).toMatchObject({
        userId: "user-1",
        timezone: "America/Los_Angeles",
        queryDays: 407,
      });
      expectCyclingOnlyActivityTypes(activityParams.activityTypes);
    });

    it("extends query history when requested display days exceed the minimum history", async () => {
      const { repo, query } = makeRepoHarness([], [], "UTC", 1);

      await repo.getChart(ChartRange.fromDays(400));

      const { queryText: activityQuery, params: activityParams } = findQueryCall(
        query,
        "FROM analytics.activity_summary asum",
      );
      expect(activityQuery).toContain("INTERVAL {queryDays:Int32} DAY");
      expect(activityParams).toMatchObject({ queryDays: 442 });
    });

    it("applies finite selected-range lower-bound filters with expanded history", async () => {
      const { repo, query } = makeRepoHarness([], [], "UTC", 1);

      await repo.getChart(ChartRange.fromDays(30));

      const { queryText: activityQuery, params: activityParams } = findQueryCall(
        query,
        "FROM analytics.activity_summary asum",
      );
      expect(activityQuery).toContain("asum.started_at > now() - INTERVAL {queryDays:Int32} DAY");
      expect(activityParams).toHaveProperty("queryDays", 407);
    });

    it("omits selected-range lower-bound filters when days is null", async () => {
      const { repo, query } = makeRepoHarness(
        [makeActivityRow()],
        [{ activity_id: "activity-1", power_tss: 220, ftp: 190 }],
      );

      await repo.getChart(ChartRange.fromDays(null));

      const { queryText: activityQuery, params: activityParams } = findQueryCall(
        query,
        "FROM analytics.activity_summary asum",
      );
      expect(activityQuery).not.toContain(
        "asum.started_at > now() - INTERVAL {queryDays:Int32} DAY",
      );
      expect(activityParams).not.toHaveProperty("queryDays");
    });

    it("uses days since earliest visible activity for all-history chart length", async () => {
      const { repo } = makeRepoHarness(
        [
          makeActivityRow({ id: "recent-activity", date: "2026-07-07" }),
          makeActivityRow({ id: "earliest-activity", date: "2026-06-29" }),
        ],
        [
          { activity_id: "recent-activity", power_tss: 50 },
          { activity_id: "middle-activity", power_tss: 50 },
          { activity_id: "earliest-activity", power_tss: 50 },
        ],
      );

      const result = await repo.getChart(ChartRange.fromDays(null));

      expect(result.data).toHaveLength(11);
      expect(result.data[0]?.date).toBe("2026-06-29");
      expect(result.data.at(-1)?.date).toBe("2026-07-09");
    });

    it("sorts activity dates before computing all-history chart length", async () => {
      const { repo } = makeRepoHarness(
        [
          makeActivityRow({ id: "recent-activity", date: "2026-07-07" }),
          makeActivityRow({ id: "middle-activity", date: "2026-07-03" }),
          makeActivityRow({ id: "earliest-activity", date: "2026-06-29" }),
        ],
        [
          { activity_id: "recent-activity", power_tss: 50 },
          { activity_id: "middle-activity", power_tss: 50 },
          { activity_id: "earliest-activity", power_tss: 50 },
        ],
      );

      const result = await repo.getChart(ChartRange.fromDays(null));

      expect(result.data).toHaveLength(11);
    });

    it("uses the canonical current threshold reader independently of per-activity thresholds", async () => {
      const getCurrent = vi
        .spyOn(CyclingThresholdRepository.prototype, "getCurrent")
        .mockResolvedValueOnce({
          value: 287,
          unit: "watt",
          method: "configured",
          effective_from: "2026-06-01",
          source_record_id: "00000000-0000-4000-8000-000000000001",
          unavailable_reason: null,
        });
      const { repo, getForActivities } = makeRepoHarness(
        [makeActivityRow({ id: "power-activity" })],
        [{ activity_id: "power-activity", power_tss: 220, ftp: 190 }],
      );

      const result = await repo.getChart(ChartRange.fromDays(90));

      expect(result.model.ftp).toBe(287);
      expect(getCurrent).toHaveBeenCalledOnce();
      expect(result.data.length).toBeGreaterThan(0);
      expect(result.unavailableReason).toBeNull();
      expect(getForActivities).toHaveBeenCalledWith(["power-activity"]);
    });
    it.each([
      {
        label: "a missing metric row",
        normalizedPowerRows: [],
        expectedWarning: {
          totalCount: 1,
          missingPowerCount: 0,
          missingFtpCount: 0,
          otherCount: 1,
        },
      },
      {
        label: "known missing power",
        normalizedPowerRows: [
          { activity_id: "activity-1", power_tss: null, normalized_power: null, ftp: 250 },
        ],
        expectedWarning: {
          totalCount: 1,
          missingPowerCount: 1,
          missingFtpCount: 0,
          otherCount: 0,
        },
      },
      {
        label: "known power with no dated FTP",
        normalizedPowerRows: [
          { activity_id: "activity-1", power_tss: null, normalized_power: 220, ftp: null },
        ],
        expectedWarning: {
          totalCount: 1,
          missingPowerCount: 0,
          missingFtpCount: 1,
          otherCount: 0,
        },
      },
      {
        label: "present power and FTP evidence without power TSS",
        normalizedPowerRows: [
          { activity_id: "activity-1", power_tss: null, normalized_power: 220, ftp: 250 },
        ],
        expectedWarning: {
          totalCount: 1,
          missingPowerCount: 0,
          missingFtpCount: 0,
          otherCount: 1,
        },
      },
    ])(
      "classifies the training-load warning for $label",
      async ({ normalizedPowerRows, expectedWarning }) => {
        const { repo } = makeRepoHarness([makeActivityRow()], normalizedPowerRows);

        const result = await repo.getChart(ChartRange.fromDays(90));

        expect(result.data).toEqual([]);
        expect(result.trainingLoadWarning).toEqual(expectedWarning);
      },
    );

    it("leaves the training-load warning null when power TSS is available", async () => {
      const { repo } = makeRepoHarness(
        [makeActivityRow()],
        [{ activity_id: "activity-1", power_tss: 80, normalized_power: 220, ftp: 250 }],
      );

      const result = await repo.getChart(ChartRange.fromDays(90));

      expect(result.trainingLoadWarning).toBeNull();
      expect(result.data.length).toBeGreaterThan(0);
    });

    it("keeps the current threshold unavailable when no current history exists", async () => {
      const { repo } = makeRepoHarness(
        [makeActivityRow()],
        [{ activity_id: "activity-1", power_tss: null, ftp: null }],
      );
      expect((await repo.getChart(ChartRange.fromDays(90))).model.ftp).toBeNull();
    });
  });
});
