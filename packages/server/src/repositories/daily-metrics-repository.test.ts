import { startPostgresCheckout } from "dofek/db/pool-read-timing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DailyMetricsRepository } from "./daily-metrics-repository.ts";
import { restingHeartRateValuesCte } from "./resting-heart-rate-query.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRepository(rows: Record<string, unknown>[] = []) {
  const execute = vi.fn().mockResolvedValue(rows);
  const sensorQuery = vi.fn().mockResolvedValue([]);
  const repo = new DailyMetricsRepository({ execute }, "user-1", "UTC", { query: sensorQuery });
  return { repo, execute, sensorQuery };
}

function makeDailyMetricsRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    date: "2025-03-15",
    user_id: "user-1",
    hrv: 45,
    spo2_avg: 97.5,
    respiratory_rate_avg: 14.2,
    skin_temp_c: 33.1,
    steps: 8500,
    distance_km: 6.2,
    flights_climbed: 8,
    exercise_minutes: 45,
    stand_hours: 10,
    walking_speed: 5.1,
    source_providers: ["apple_health", "whoop"],
    ...overrides,
  };
}

function makeHrvBaselineRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    date: "2025-03-15",
    hrv: "45",
    resting_hr: null,
    mean_60d: "42.5",
    sd_60d: "8.3",
    mean_7d: "44.1",
    resting_hr_mean_7d: null,
    ...overrides,
  };
}

function makeTrendsRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    avg_hrv: "43.8",
    avg_resting_hr: "56.2",
    avg_spo2: "97.1",
    avg_steps: "8200",
    avg_skin_temp: "33.0",
    stddev_hrv: "7.5",
    stddev_resting_hr: "3.1",
    stddev_spo2: "0.8",
    stddev_steps: "1200",
    stddev_skin_temp: "0.4",
    latest_hrv: "48",
    latest_resting_hr: "55",
    latest_spo2: "98",
    latest_steps: "9200",
    latest_skin_temp: "33.2",
    sample_count_hrv: "4",
    sample_count_resting_hr: "3",
    sample_count_spo2: "4",
    sample_count_steps: "4",
    sample_count_skin_temp: "4",
    latest_date: "2025-03-15",
    latest_steps_date: "2025-03-15",
    ...overrides,
  };
}

function makeAllNullTrendsRow(): Record<string, unknown> {
  return {
    avg_hrv: null,
    avg_resting_hr: null,
    avg_spo2: null,
    avg_steps: null,
    avg_skin_temp: null,
    stddev_hrv: null,
    stddev_resting_hr: null,
    stddev_spo2: null,
    stddev_steps: null,
    stddev_skin_temp: null,
    latest_hrv: null,
    latest_resting_hr: null,
    latest_spo2: null,
    latest_steps: null,
    latest_skin_temp: null,
    sample_count_hrv: 0,
    sample_count_resting_hr: 0,
    sample_count_spo2: 0,
    sample_count_steps: 0,
    sample_count_skin_temp: 0,
    latest_date: null,
    latest_steps_date: null,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("DailyMetricsRepository", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("list", () => {
    it("returns empty array when no data", async () => {
      const { repo } = makeRepository([]);
      expect(await repo.list(30, "2025-03-15")).toEqual([]);
    });

    it("returns parsed rows", async () => {
      const { repo } = makeRepository([makeDailyMetricsRow()]);
      const result = await repo.list(30, "2025-03-15");
      expect(result).toHaveLength(1);
      expect(result[0]?.date).toBe("2025-03-15");
      expect(result[0]?.hrv).toBe(45);
      expect(result[0]?.source_providers).toEqual(["apple_health", "whoop"]);
    });

    it("calls execute once when view has data", async () => {
      const { repo, execute } = makeRepository([makeDailyMetricsRow()]);
      await repo.list(30, "2025-03-15");
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not refresh when view data is recent (within 1 day of endDate)", async () => {
      const recentRow = makeDailyMetricsRow({ date: "2025-03-14" });
      const { repo, execute } = makeRepository([recentRow]);
      const result = await repo.list(30, "2025-03-15");
      expect(result).toHaveLength(1);
      // Only one query — no base table check
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not check missing metrics when key metrics have data in view", async () => {
      // Steps are present in view — no column-level staleness check needed
      const rowWithSteps = makeDailyMetricsRow({ date: "2025-03-15", steps: 8500 });
      const { repo, execute } = makeRepository([rowWithSteps]);
      const result = await repo.list(30, "2025-03-15");
      expect(result).toHaveLength(1);
      // Only one query — no base table check for missing metrics
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("returns rows with null key metrics without probing the base table", async () => {
      const rowNoSteps = makeDailyMetricsRow({
        date: "2025-03-15",
        steps: null,
      });
      const { repo, execute } = makeRepository([rowNoSteps]);
      const result = await repo.list(30, "2025-03-15");
      expect(result).toHaveLength(1);
      expect(result[0]?.steps).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("returns empty when both view and base table are empty", async () => {
      const { repo, execute } = makeRepository([]);
      const result = await repo.list(30, "2025-03-15");
      expect(result).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe("listRange", () => {
    it("returns resting heart rate alongside exact-range daily metrics", async () => {
      const { repo, sensorQuery } = makeRepository([makeDailyMetricsRow({ resting_hr: "52" })]);

      const result = await repo.listRange("2025-03-10", "2025-03-15");

      expect(result[0]?.resting_hr).toBe(52);
      expect(sensorQuery.mock.calls[0]?.[2]).toEqual({
        userId: "user-1",
        timezone: "UTC",
        spo2WindowStart: "2025-03-10",
        spo2EndDate: "2025-03-15",
      });
    });
  });

  describe("getLatest", () => {
    it("returns null when no data", async () => {
      const { repo } = makeRepository([]);
      expect(await repo.getLatest()).toBeNull();
    });

    it("returns the single row", async () => {
      const { repo } = makeRepository([makeDailyMetricsRow({ date: "2025-03-14" })]);
      const result = await repo.getLatest();
      expect(result).not.toBeNull();
      expect(result?.date).toBe("2025-03-14");
    });
  });

  describe("getHrvBaseline", () => {
    it("applies the accessible dates before the HRV rolling windows", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const repo = new DailyMetricsRepository(
        { execute },
        "user-1",
        "UTC",
        { query: vi.fn() },
        {
          kind: "limited",
          paid: false,
          reason: "free_recent_week",
          startDate: "2025-03-09",
          endDateExclusive: "2025-03-16",
        },
      );
      await repo.getHrvBaseline(90, "2025-03-15");
      const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(query.sql).toMatch(/base_dates\.date >= \$\d+::date/);
      expect(query.sql).toMatch(/base_dates\.date < \$\d+::date/);
      expect(query.params).toEqual(expect.arrayContaining(["2025-03-09", "2025-03-16"]));
      expect(query.sql.indexOf("base_dates.date >=")).toBeLessThan(
        query.sql.indexOf("AVG(hrv) OVER"),
      );
    });

    it("returns empty array when no data", async () => {
      const { repo } = makeRepository([]);
      expect(await repo.getHrvBaseline(30, "2025-03-15")).toEqual([]);
    });

    it("returns parsed baseline rows", async () => {
      const { repo } = makeRepository([makeHrvBaselineRow()]);
      const result = await repo.getHrvBaseline(30, "2025-03-15");
      expect(result).toHaveLength(1);
      expect(result[0]?.mean_60d).toBe(42.5);
      expect(result[0]?.sd_60d).toBe(8.3);
      expect(result[0]?.mean_7d).toBe(44.1);
    });

    it("returns exactly the inclusive requested dates after discarding warmup rows", async () => {
      // Request 30 days ending 2025-03-15, first included date = 2025-02-14
      // Warmup row on 2025-01-20 should be excluded (before cutoff)
      // Row on 2025-02-13 should be excluded (one day before the range)
      // Row on 2025-02-14 is included (the inclusive start)
      // Row on 2025-03-16 should be excluded (after the selected end date)
      const { repo } = makeRepository([
        makeHrvBaselineRow({ date: "2025-01-20" }),
        makeHrvBaselineRow({ date: "2025-02-13" }),
        makeHrvBaselineRow({ date: "2025-02-14" }),
        makeHrvBaselineRow({ date: "2025-03-15" }),
        makeHrvBaselineRow({ date: "2025-03-16" }),
      ]);
      const result = await repo.getHrvBaseline(30, "2025-03-15");
      expect(result).toHaveLength(2);
      expect(result[0]?.date).toBe("2025-02-14");
      expect(result[1]?.date).toBe("2025-03-15");
    });

    it("handles null HRV values in baseline rows", async () => {
      const { repo } = makeRepository([
        makeHrvBaselineRow({ hrv: null, mean_60d: null, sd_60d: null, mean_7d: null }),
      ]);
      const result = await repo.getHrvBaseline(30, "2025-03-15");
      expect(result).toHaveLength(1);
      expect(result[0]?.hrv).toBeNull();
      expect(result[0]?.mean_60d).toBeNull();
    });

    it("excludes rows after the selected end date when days is null", async () => {
      const { repo } = makeRepository([
        makeHrvBaselineRow({ date: "2025-03-14", hrv: "44" }),
        makeHrvBaselineRow({ date: "2025-03-15", hrv: "45" }),
        makeHrvBaselineRow({ date: "2025-03-16", hrv: "46" }),
      ]);

      const result = await repo.getHrvBaseline(null, "2025-03-15");

      expect(result.map((row) => row.date)).toEqual(["2025-03-14", "2025-03-15"]);
    });
  });

  describe("getTrends", () => {
    it("rounds source and query durations", async () => {
      const { repo } = makeRepository([makeTrendsRow()]);
      const performanceNow = vi
        .spyOn(performance, "now")
        .mockReturnValueOnce(100)
        .mockReturnValueOnce(101.4)
        .mockReturnValueOnce(200)
        .mockReturnValueOnce(202.6);
      const onTiming = vi.fn();

      try {
        await repo.getTrends(30, "2025-03-15", restingHeartRateValuesCte([]), onTiming);

        expect(onTiming).toHaveBeenCalledWith(1, 3, undefined);
      } finally {
        performanceNow.mockRestore();
      }
    });

    it.each([
      { sourceMs: 20, inputMs: 50 },
      { sourceMs: 50, inputMs: 20 },
    ])(
      "times overlapping inputs then query ($sourceMs, $inputMs)",
      async ({ sourceMs, inputMs }) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        try {
          const { repo, execute, sensorQuery } = makeRepository([makeTrendsRow()]);
          const delay = <Value>(value: Value, ms: number) =>
            new Promise<Value>((resolve) => setTimeout(() => resolve(value), ms));
          sensorQuery.mockImplementationOnce(() => delay([], sourceMs));
          execute.mockImplementationOnce(() => delay([makeTrendsRow()], 13));
          const durations: Array<[number, number]> = [];
          const pending = repo.getTrends(
            30,
            "2025-03-15",
            delay(restingHeartRateValuesCte([]), inputMs),
            (source, query) => durations.push([source, query]),
          );
          await vi.runAllTimersAsync();
          await pending;
          expect(durations).toEqual([[sourceMs, 13]]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("waits for a pending resting heart rate CTE before issuing one query", async () => {
      const { repo, execute, sensorQuery } = makeRepository([makeTrendsRow()]);
      const { promise: restingHeartRateInputPromise, resolve } = Promise.withResolvers<SQL>();

      const pendingTrends = repo.getTrends(30, "2025-03-15", restingHeartRateInputPromise);
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));

      expect(sensorQuery).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();

      resolve(restingHeartRateValuesCte([]));
      await expect(pendingTrends).resolves.toMatchObject({ avg_hrv: 43.8 });
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("propagates a pending CTE rejection without issuing a query", async () => {
      const { repo, execute, sensorQuery } = makeRepository();
      const { promise: restingHeartRateInputPromise, reject } = Promise.withResolvers<SQL>();

      const pendingTrends = repo.getTrends(30, "2025-03-15", restingHeartRateInputPromise);
      reject(new Error("shared input unavailable"));

      await expect(pendingTrends).rejects.toThrow("shared input unavailable");
      expect(sensorQuery).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
    });

    it("records PostgreSQL timing when the final trends query rejects", async () => {
      const { repo, execute } = makeRepository();
      const sentinel = new Error("synthetic trends query failure");
      execute.mockImplementationOnce(() => {
        startPostgresCheckout({ idleCount: 2, waitingCount: 3 })?.();
        return Promise.reject(sentinel);
      });
      const onTiming = vi.fn();

      await expect(repo.getTrends(30, "2025-03-15", undefined, onTiming)).rejects.toBe(sentinel);

      expect(onTiming).toHaveBeenCalledOnce();
      expect(onTiming).toHaveBeenCalledWith(
        expect.any(Number),
        expect.any(Number),
        expect.objectContaining({
          dispatchOffsetMs: expect.any(Number),
          checkoutMs: expect.any(Number),
          idleCount: 2,
          waitingCount: 3,
        }),
      );
      expect(onTiming.mock.calls[0]?.[2]).not.toHaveProperty("heldMs");
    });

    it("returns null when no data", async () => {
      const { repo } = makeRepository([]);
      expect(await repo.getTrends(30, "2025-03-15")).toBeNull();
    });

    it("returns parsed trends", async () => {
      const { repo, execute } = makeRepository([makeTrendsRow()]);
      const result = await repo.getTrends(30, "2025-03-15");
      expect(result).not.toBeNull();
      expect(result?.avg_hrv).toBe(43.8);
      expect(result?.avg_resting_hr).toBe(56.2);
      expect(result?.latest_hrv).toBe(48);
      expect(result?.latest_resting_hr).toBe(55);
      expect(result?.stddev_steps).toBe(1200);
      expect(result?.sample_count_hrv).toBe(4);
      expect(result?.sample_count_resting_hr).toBe(3);
      expect(result?.latest_date).toBe("2025-03-15");
      expect(execute).toHaveBeenCalledTimes(1);
      const compiledQuery = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiledQuery.sql).toContain("STDDEV(steps) AS stddev_steps");
      expect(compiledQuery.sql).toContain("COUNT(hrv) AS sample_count_hrv");
    });

    it("uses the same query when the resting heart rate CTE is omitted", async () => {
      const { repo, execute } = makeRepository([makeTrendsRow()]);

      await repo.getTrends(30, "2025-03-15");
      await repo.getTrends(30, "2025-03-15", restingHeartRateValuesCte([]));

      expect(execute).toHaveBeenCalledTimes(2);
      const defaultQuery = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      const explicitQuery = new PgDialect().sqlToQuery(execute.mock.calls[1]?.[0]);
      expect(defaultQuery).toEqual(explicitQuery);
    });

    it("normalizes database date objects in metric evidence", async () => {
      const { repo } = makeRepository([
        makeTrendsRow({
          metric_evidence: {
            hrv: {
              latestDate: new Date("2025-03-15T00:00:00.000Z"),
              sourceProviders: ["whoop"],
              observedDays: 1,
              recentMean: 60,
              baselineMean: 58,
            },
            spo2: null,
            steps: null,
            skin_temperature: null,
          },
        }),
      ]);

      const result = await repo.getTrends(30, "2025-03-15");

      expect(result?.metric_evidence?.hrv?.latestDate).toBe("2025-03-15");
    });

    it("uses the intended evidence window for null, short, and long ranges", async () => {
      const cases = [
        { days: null, startDate: undefined },
        { days: 7, startDate: "2025-02-09" },
        { days: 90, startDate: "2024-12-16" },
      ] as const;

      for (const { days, startDate } of cases) {
        const { repo, sensorQuery } = makeRepository([]);

        await repo.getTrends(days, "2025-03-15");

        expect(sensorQuery.mock.calls[0]?.[2]).toEqual({
          userId: "user-1",
          timezone: "UTC",
          spo2EndDate: "2025-03-15",
          ...(startDate ? { spo2WindowStart: startDate } : {}),
        });
      }
    });

    it("joins resting heart rate values into the trends query", async () => {
      const { repo, execute } = makeRepository([makeTrendsRow()]);

      await repo.getTrends(30, "2025-03-15");

      const sqlArg = execute.mock.calls[0]?.[0];
      const sqlText = JSON.stringify(sqlArg);
      expect(sqlText).toContain("resting_heart_rate");
      expect(sqlText).toContain("avg_resting_hr");
      expect(sqlText).toContain("latest_resting_hr");
    });

    it("returns all-null trends without probing the base table", async () => {
      const { repo, execute } = makeRepository([makeAllNullTrendsRow()]);
      const result = await repo.getTrends(30, "2025-03-15");
      expect(result).not.toBeNull();
      expect(result?.avg_hrv).toBeNull();
      expect(result?.latest_date).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not run refresh checks when trends has data", async () => {
      const { repo, execute } = makeRepository([makeTrendsRow()]);
      await repo.getTrends(30, "2025-03-15");
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("returns trends with missing latest steps without probing the base table", async () => {
      const row = makeTrendsRow({
        avg_steps: "8200",
        latest_steps: null,
        latest_date: "2025-03-15",
      });
      const { repo, execute } = makeRepository([row]);

      const result = await repo.getTrends(30, "2025-03-15");

      expect(result?.latest_steps).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not check latest missing metrics when the trends row has no latest date", async () => {
      const rowWithoutLatestDate = makeTrendsRow({
        latest_steps: null,
        latest_date: null,
        latest_steps_date: null,
      });
      const { repo, execute } = makeRepository([rowWithoutLatestDate]);

      const result = await repo.getTrends(30, "2025-03-15");

      expect(result?.latest_date).toBeNull();
      expect(result?.latest_steps).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("requires daily activity values to come from the requested end date", async () => {
      const { repo, execute } = makeRepository([makeTrendsRow()]);

      await repo.getTrends(30, "2025-03-15");

      const sqlArg = execute.mock.calls[0]?.[0];
      const sqlText = JSON.stringify(sqlArg);
      expect(sqlText).toContain("CASE WHEN latest.steps_date");
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("returns latest recovery values from most recent day in window when endDate has no data", async () => {
      // Simulates: stats are populated (data in 30-day window) but latest comes
      // from yesterday, not today — recovery values should use the most recent
      // row in the window rather than requiring an exact endDate match.
      const { repo, execute } = makeRepository([makeTrendsRow({ latest_date: "2025-03-14" })]);
      const result = await repo.getTrends(30, "2025-03-15");
      expect(result).not.toBeNull();
      expect(result?.latest_date).toBe("2025-03-14");
      expect(result?.latest_hrv).toBe(48);
      expect(result?.avg_hrv).toBe(43.8);

      // Verify the SQL uses a "latest" CTE to derive latest non-null values
      // instead of requiring an exact date match on endDate.
      const sqlArg = execute.mock.calls[0]?.[0];
      const sqlText = JSON.stringify(sqlArg);
      expect(sqlText).toContain("latest");
      expect(sqlText).toContain("ARRAY_AGG");
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("handles all-null trends row", async () => {
      const allNullTrends = makeTrendsRow({
        avg_hrv: null,
        avg_spo2: null,
        avg_steps: null,
        avg_skin_temp: null,
        stddev_hrv: null,
        stddev_spo2: null,
        stddev_steps: null,
        stddev_skin_temp: null,
        latest_hrv: null,
        latest_spo2: null,
        latest_steps: null,
        latest_skin_temp: null,
        latest_date: null,
      });
      const { repo, execute } = makeRepository([allNullTrends]);
      const result = await repo.getTrends(30, "2025-03-15");
      expect(result).not.toBeNull();
      expect(result?.avg_hrv).toBeNull();
      expect(result?.latest_date).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });
});
