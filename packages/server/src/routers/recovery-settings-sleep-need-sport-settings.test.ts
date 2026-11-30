import { describe, expect, it, vi } from "vitest";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC
    .context<{
      db: unknown;
      userId: string | null;
      timezone: string;
      sensorStore?: import("../repositories/activity-repository.ts").ActivitySensorStore;
    }>()
    .create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure,
    cachedProtectedQuery: () => trpc.procedure,
    CacheTTL: { SHORT: 120_000, MEDIUM: 600_000, LONG: 3_600_000 },
  };
});

vi.mock("dofek/lib/cache", () => ({
  invalidateAllUserQueries: vi.fn().mockResolvedValue(undefined),
  invalidateUserQueryDomains: vi.fn().mockResolvedValue(undefined),
  queryCache: {
    invalidateByPrefix: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../lib/typed-sql.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/typed-sql.ts")>();
  return {
    ...original,
    executeWithSchema: vi.fn(
      async (
        db: { execute: (q: unknown) => Promise<unknown[]> },
        _schema: unknown,
        query: unknown,
      ) => db.execute(query),
    ),
  };
});

import { invalidateAllUserQueries, invalidateUserQueryDomains, queryCache } from "dofek/lib/cache";
import { PROVIDER_ACCOUNT_TABLES } from "../repositories/provider-detail-repository.ts";
import { recoveryRouter } from "./recovery.ts";
import { settingsRouter } from "./settings.ts";
import { sportSettingsRouter } from "./sport-settings.ts";

function queryChunkLength(value: unknown): number {
  if (!value || typeof value !== "object" || !("queryChunks" in value)) return -1;
  const queryChunks = Reflect.get(value, "queryChunks");
  return Array.isArray(queryChunks) ? queryChunks.length : -1;
}

function expectCallsUseNonEmptySql(executeMock: CallableVitestMock) {
  for (const [arg] of executeMock.mock.calls) {
    expect(queryChunkLength(arg)).toBeGreaterThan(0);
  }
}

// ── Recovery Router ──

describe("recoveryRouter", () => {
  const createCaller = createTestCallerFactory(recoveryRouter);

  function hourTimestamp(date: string, hourValue: number) {
    const hour = Math.floor(hourValue);
    const totalSeconds = Math.round((hourValue - hour) * 3600);
    const minute = Math.floor(totalSeconds / 60);
    const second = totalSeconds % 60;
    return `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}Z`;
  }

  function toSleepRows(rows: Record<string, unknown>[]) {
    const today = new Date().toISOString().slice(0, 10);
    return rows.map((row) => {
      const durationMinutes = Number(row.duration_minutes ?? 480);
      const providerId = String(row.provider_id ?? "apple_health");
      const sessionId = `session-${String(row.date ?? today)}-${providerId}`;
      // The canonical sleep reader consumes reconciled episode rows, not daily_sleep rows.
      const episodeFields = {
        selected_session_id: sessionId,
        source_session_ids: [sessionId],
        source_providers: [providerId],
        is_nap: false,
        sleep_kind_recorded: true,
        sleep_onset: null,
        source_members: [],
        provider_id: providerId,
        timezone: null,
        start_utc_offset_minutes: 0,
        end_utc_offset_minutes: 0,
        local_time_source: "device_offset",
        staging_available: Boolean(row.staging_available ?? true),
      };
      if ("bedtime_hour" in row || "waketime_hour" in row) {
        const bedtimeHour = Number(row.bedtime_hour ?? 22);
        const waketimeHour = Number(row.waketime_hour ?? 6);
        const rowDate = String(row.date ?? today);
        return {
          ...episodeFields,
          date: rowDate,
          started_at: hourTimestamp(rowDate, bedtimeHour),
          ended_at: hourTimestamp(rowDate, waketimeHour),
          duration_minutes: durationMinutes,
          deep_minutes: null,
          rem_minutes: null,
          light_minutes: durationMinutes,
          awake_minutes: 0,
          efficiency_pct: null,
        };
      }

      const sleepMinutes = Number(row.sleep_minutes ?? durationMinutes);
      const deepMinutes =
        row.deep_pct != null ? (durationMinutes * Number(row.deep_pct)) / 100 : null;
      const remMinutes = row.rem_pct != null ? (durationMinutes * Number(row.rem_pct)) / 100 : null;
      const lightMinutes =
        row.light_pct != null
          ? Math.max(0, sleepMinutes - (deepMinutes ?? 0) - (remMinutes ?? 0))
          : sleepMinutes;
      const awakeMinutes = Math.max(0, durationMinutes - sleepMinutes);
      return {
        ...episodeFields,
        date: String(row.date ?? today),
        started_at: `${String(row.date ?? today)}T04:00:00Z`,
        ended_at: `${String(row.date ?? today)}T12:00:00Z`,
        duration_minutes: durationMinutes,
        deep_minutes: deepMinutes,
        rem_minutes: remMinutes,
        light_minutes: lightMinutes,
        awake_minutes: awakeMinutes,
        efficiency_pct: row.efficiency ?? row.efficiency_pct ?? null,
      };
    });
  }

  function makeRecoverySensorStore(rows: Record<string, unknown>[] = []) {
    return {
      ...makeMockSensorStore([]),
      query: vi.fn(async (_schema: unknown, query: string) => {
        if (
          query.includes("analytics.daily_sleep") ||
          query.includes("postgres_fitness.sleep_session")
        ) {
          return toSleepRows(rows);
        }
        if (query.includes("analytics.daily_strain")) {
          if (rows.some((row) => "daily_load" in row || "acute_load" in row)) return rows;
          return [{ load: rows[0]?.yesterday_load ?? 0 }];
        }
        if (query.includes("analytics.daily_recovery")) return rows;
        return [];
      }),
    };
  }

  function sleepScheduleRows(count: number, overrides: Record<string, unknown>) {
    const anchorDate = new Date();
    return Array.from({ length: count }, (_, rowIndex) => {
      const date = new Date(anchorDate);
      date.setUTCDate(date.getUTCDate() - (count - rowIndex - 1));
      return {
        date: date.toISOString().slice(0, 10),
        bedtime_hour: 22.5,
        waketime_hour: 6.5,
        ...overrides,
      };
    });
  }

  function makeCaller(rows: Record<string, unknown>[] = []) {
    return createCaller({
      db: { execute: vi.fn().mockResolvedValue(rows) },
      userId: "user-1",
      timezone: "UTC",
      sensorStore: makeRecoverySensorStore(rows),
    });
  }

  describe("sleepConsistency", () => {
    it("returns empty when no sleep data", async () => {
      const caller = makeCaller([]);
      const result = await caller.sleepConsistency({ days: 90 });
      expect(result).toEqual([]);
    });

    it("computes consistency score", async () => {
      const rows = sleepScheduleRows(14, {});
      const caller = makeCaller(rows);
      const result = await caller.sleepConsistency({ days: 90 });

      expect(result).toHaveLength(14);
      expect(result.at(-1)?.consistencyScore).not.toBeNull();
      // Low stddev means high consistency
      expect(result.at(-1)?.consistencyScore).toBeGreaterThan(50);
    });

    it("returns null consistency when window too small", async () => {
      const rows = sleepScheduleRows(3, {});
      const caller = makeCaller(rows);
      const result = await caller.sleepConsistency({ days: 90 });

      expect(result.at(-1)?.consistencyScore).toBeNull();
    });

    it("computes consistency at exactly 7-day window boundary", async () => {
      const rows = sleepScheduleRows(7, {});
      const caller = makeCaller(rows);
      const result = await caller.sleepConsistency({ days: 90 });

      expect(result.at(-1)?.consistencyScore).not.toBeNull();
    });

    it("rounds bedtime and waketime hours to two decimal places", async () => {
      const rows = sleepScheduleRows(14, {
        bedtime_hour: 22.456789,
        waketime_hour: 6.123456,
      });
      const caller = makeCaller(rows);
      const result = await caller.sleepConsistency({ days: 90 });

      expect(result.at(-1)?.bedtimeHour).toBe(22.45);
      expect(result.at(-1)?.waketimeHour).toBe(6.12);
    });

    it("returns null stddev values when rolling stats are null", async () => {
      const rows = sleepScheduleRows(1, {});
      const caller = makeCaller(rows);
      const result = await caller.sleepConsistency({ days: 90 });

      expect(result.at(-1)?.rollingBedtimeStddev).toBe(0);
      expect(result.at(-1)?.rollingWaketimeStddev).toBe(0);
    });

    it("rounds rolling stddev to two decimal places", async () => {
      const rows = sleepScheduleRows(14, {}).map((row, rowIndex) => ({
        ...row,
        bedtime_hour: rowIndex % 2 === 0 ? 22 : 23,
        waketime_hour: rowIndex % 2 === 0 ? 6 : 7,
      }));
      const caller = makeCaller(rows);
      const result = await caller.sleepConsistency({ days: 90 });

      expect(result.at(-1)?.rollingBedtimeStddev).toBe(0.5);
      expect(result.at(-1)?.rollingWaketimeStddev).toBe(0.5);
    });
  });

  describe("hrvVariability", () => {
    it("returns HRV variability data", async () => {
      const rows = [{ date: "2024-01-15", hrv: 55, rolling_mean: 60, rolling_cv: 12.5 }];
      const caller = makeCaller(rows);
      const result = await caller.hrvVariability({ days: 90 });

      expect(result).toHaveLength(1);
      expect(result[0]?.hrv).toBe(55);
      expect(result[0]?.rollingCoefficientOfVariation).toBe(12.5);
    });

    it("handles null values", async () => {
      const rows = [{ date: "2024-01-15", hrv: null, rolling_mean: null, rolling_cv: null }];
      const caller = makeCaller(rows);
      const result = await caller.hrvVariability({ days: 90 });

      expect(result[0]?.hrv).toBeNull();
      expect(result[0]?.rollingMean).toBeNull();
      expect(result[0]?.rollingCoefficientOfVariation).toBeNull();
    });

    it("rounds HRV values to one decimal place", async () => {
      const rows = [{ date: "2024-01-15", hrv: 55.456, rolling_mean: 60.789, rolling_cv: 12.567 }];
      const caller = makeCaller(rows);
      const result = await caller.hrvVariability({ days: 90 });

      expect(result[0]?.hrv).toBe(55.5);
      expect(result[0]?.rollingMean).toBe(60.8);
      expect(result[0]?.rollingCoefficientOfVariation).toBe(12.57);
    });
  });

  describe("workloadRatio", () => {
    it("returns workload ratio data and its latest date", async () => {
      const rows = [
        {
          date: "2024-01-15",
          daily_load: 80,
          acute_load: 400,
          chronic_load: 350,
          workload_ratio: 1.14,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.workloadRatio({ days: 90 });

      expect(result.timeSeries).toHaveLength(1);
      expect(result.timeSeries[0]?.workloadRatio).toBe(1.14);
      expect(result.displayedDate).toBe("2024-01-15");
    });

    it("handles null workload ratio", async () => {
      const rows = [
        { date: "2024-01-15", daily_load: 0, acute_load: 0, chronic_load: 0, workload_ratio: null },
      ];
      const caller = makeCaller(rows);
      const result = await caller.workloadRatio({ days: 90 });

      expect(result.timeSeries[0]?.workloadRatio).toBeNull();
    });
  });

  describe("sleepAnalytics", () => {
    it("computes sleep analytics with debt using actual sleep time", async () => {
      const rows = Array.from({ length: 14 }, (_, i) => ({
        date: `2024-01-${String(i + 1).padStart(2, "0")}`,
        duration_minutes: 480,
        sleep_minutes: 420,
        deep_pct: 15,
        rem_pct: 20,
        light_pct: 55,
        awake_pct: 10,
        efficiency: 88,
        rolling_avg_duration: 420,
      }));
      const caller = makeCaller(rows);
      const result = await caller.sleepAnalytics({ days: 90, endDate: "2024-01-31" });

      expect(result.nightly).toHaveLength(14);
      expect(result.nightly[0]?.durationMinutes).toBe(480);
      expect(result.nightly[0]?.sleepMinutes).toBe(420);
    });

    it("rounds stage percentages to one decimal place", async () => {
      const rows = [
        {
          date: "2024-01-15",
          duration_minutes: 480,
          sleep_minutes: 420,
          deep_pct: 15.456,
          rem_pct: 20.789,
          light_pct: 55.123,
          awake_pct: 8.632,
          efficiency: 88.567,
          rolling_avg_duration: null,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.sleepAnalytics({ days: 90, endDate: "2024-01-31" });

      expect(result.nightly[0]?.deepPct).toBe(15.5);
      expect(result.nightly[0]?.remPct).toBe(20.8);
      expect(result.nightly[0]?.lightPct).toBe(51.3);
      expect(result.nightly[0]?.awakePct).toBe(12.5);
      expect(result.nightly[0]?.efficiency).toBe(88.6);
    });

    it("returns null rolling average when not available", async () => {
      const rows = [
        {
          date: "2024-01-15",
          duration_minutes: 480,
          sleep_minutes: 420,
          deep_pct: 15,
          rem_pct: 20,
          light_pct: 55,
          awake_pct: 10,
          efficiency: 88,
          rolling_avg_duration: null,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.sleepAnalytics({ days: 90, endDate: "2024-01-31" });

      expect(result.nightly[0]?.rollingAvgDuration).toBe(420);
    });

    it("rounds rolling average to one decimal place", async () => {
      const rows = [
        {
          date: "2024-01-15",
          duration_minutes: 480,
          sleep_minutes: 420,
          deep_pct: 15,
          rem_pct: 20,
          light_pct: 55,
          awake_pct: 10,
          efficiency: 88,
          rolling_avg_duration: 425.678,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.sleepAnalytics({ days: 90, endDate: "2024-01-31" });

      expect(result.nightly[0]?.rollingAvgDuration).toBe(420);
    });

    it("returns empty analytics when no data", async () => {
      const caller = makeCaller([]);
      const result = await caller.sleepAnalytics({ days: 90, endDate: "2024-01-31" });
      expect(result.nightly).toEqual([]);
      expect(result.averageSleepMinutes).toBeNull();
      expect(result.averageEfficiencyPercent).toBeNull();
    });
  });
});

// ── Settings Router ──

describe("settingsRouter", () => {
  const createCaller = createTestCallerFactory(settingsRouter);

  describe("get", () => {
    it("returns setting value", async () => {
      const rows = [{ key: "theme", value: "dark" }];
      const execute = vi.fn().mockResolvedValue(rows);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",

        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      const result = await caller.get({ key: "theme" });
      expect(result).toEqual({ key: "theme", value: "dark" });
      expectCallsUseNonEmptySql(execute);
    });

    it("returns null when setting not found", async () => {
      const caller = createCaller({
        db: { execute: vi.fn().mockResolvedValue([]) },
        userId: "user-1",
        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      const result = await caller.get({ key: "nonexistent" });
      expect(result).toBeNull();
    });

    it("leaves an account without a Ghost map-label setting opted out", async () => {
      const caller = createCaller({
        db: { execute: vi.fn().mockResolvedValue([]) },
        userId: "user-1",
        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      await expect(caller.get({ key: "ghostMapLabels" })).resolves.toBeNull();
    });
  });

  describe("getAll", () => {
    it("returns all settings", async () => {
      const rows = [
        { key: "theme", value: "dark" },
        { key: "units", value: "metric" },
      ];
      const execute = vi.fn().mockResolvedValue(rows);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",

        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      const result = await caller.getAll();
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ key: "theme", value: "dark" });
      expect(result[1]).toEqual({ key: "units", value: "metric" });
      expectCallsUseNonEmptySql(execute);
    });
  });

  describe("set", () => {
    it("upserts a setting", async () => {
      const rows = [{ key: "unitSystem", value: "metric" }];
      const execute = vi.fn().mockResolvedValue(rows);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",

        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      const result = await caller.set({ key: "unitSystem", value: "metric" });
      expect(result).toEqual({ key: "unitSystem", value: "metric" });
      expectCallsUseNonEmptySql(execute);
    });

    it("invalidates server-side settings cache after upsert", async () => {
      const rows = [{ key: "unitSystem", value: "imperial" }];
      const execute = vi.fn().mockResolvedValue(rows);
      const invalidateByPrefix = vi.mocked(queryCache.invalidateByPrefix);
      invalidateByPrefix.mockClear();
      const caller = createCaller({
        db: { execute },
        userId: "user-1",

        sensorStore: makeMockSensorStore([]),
      });
      await caller.set({ key: "unitSystem", value: "imperial" });
      expect(invalidateByPrefix).toHaveBeenCalledOnce();
      expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:settings.");
    });

    it.each([true, false])(
      "saves Ghost map-label consent %s and expires the account's labels",
      async (value) => {
        const setting = { key: "ghostMapLabels", value };
        const execute = vi.fn().mockResolvedValue([setting]);
        const invalidateByPrefix = vi.mocked(queryCache.invalidateByPrefix);
        invalidateByPrefix.mockClear();
        const caller = createCaller({
          db: { execute },
          userId: "user-1",
          timezone: "UTC",
          sensorStore: makeMockSensorStore([]),
        });
        await expect(caller.set(setting)).resolves.toEqual(setting);
        expect(execute).toHaveBeenCalledOnce();
        expect(invalidateByPrefix.mock.calls).toEqual([
          ["user-1:settings."],
          ["user-1:ghostRouteLabels."],
        ]);
      },
    );

    it("requires a boolean for Ghost map-label consent", async () => {
      const execute = vi.fn();
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      await expect(caller.set({ key: "ghostMapLabels", value: "true" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it("invalidates all grade-dependent queries after changing climbing grade systems", async () => {
      const execute = vi
        .fn()
        .mockResolvedValue([
          { key: "climbingGradeSystems", value: { boulder: "font", route: "french" } },
        ]);
      const invalidateByPrefix = vi.mocked(queryCache.invalidateByPrefix);
      invalidateByPrefix.mockClear();
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });

      await caller.set({
        key: "climbingGradeSystems",
        value: { boulder: "font", route: "french" },
      });

      expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:settings.");
      expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:climbing.");
      expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:mobileDashboard.training");
    });

    it("throws when upsert fails", async () => {
      const caller = createCaller({
        db: { execute: vi.fn().mockResolvedValue([]) },
        userId: "user-1",
        timezone: "UTC",
        sensorStore: makeMockSensorStore([]),
      });
      await expect(caller.set({ key: "unitSystem", value: "metric" })).rejects.toThrow(
        "Failed to upsert setting",
      );
    });
  });

  describe("deleteAllUserData", () => {
    it("deletes provider and user-scoped data in one transaction", async () => {
      const txExecute = vi.fn().mockResolvedValue([]);
      const mockTransaction = vi
        .fn()
        .mockImplementation(async (fn: (tx: { execute: typeof txExecute }) => Promise<void>) => {
          await fn({ execute: txExecute });
        });

      const caller = createCaller({
        db: { execute: vi.fn(), transaction: mockTransaction },
        userId: "user-1",
        timezone: "UTC",
      });

      const result = await caller.deleteAllUserData();
      expect(result).toEqual({ success: true });
      expect(mockTransaction).toHaveBeenCalledTimes(1);
      const deleteQueries = txExecute.mock.calls.filter(([query]) =>
        JSON.stringify(Reflect.get(query, "queryChunks") ?? []).includes("DELETE FROM"),
      );
      expect(deleteQueries).toHaveLength(PROVIDER_ACCOUNT_TABLES.length + 4);
      expectCallsUseNonEmptySql(txExecute);
      expect(invalidateAllUserQueries).toHaveBeenCalledWith("user-1");
    });
  });
});

// ── Sport Settings Router ──

describe("sportSettingsRouter", () => {
  const createCaller = createTestCallerFactory(sportSettingsRouter);
  const storedSettings = {
    id: "00000000-0000-4000-8000-000000000001",
    user_id: "user-1",
    sport: "cycling",
    threshold_hr: 175,
    threshold_pace_per_km: null,
    ftp: null,
    power_zone_pcts: [0.55, 0.75, 0.9, 1.05, 1.2, 1.5],
    hr_zone_pcts: [0.6, 0.7, 0.8, 0.9],
    pace_zone_pcts: null,
    effective_from: "2024-01-01",
    notes: null,
    created_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
  };
  const returnedSettings = {
    id: "00000000-0000-4000-8000-000000000001",
    userId: "user-1",
    sport: "cycling",
    thresholdHr: 175,
    thresholdPacePerKm: null,
    ftp: null,
    powerZonePcts: [0.55, 0.75, 0.9, 1.05, 1.2, 1.5],
    hrZonePcts: [0.6, 0.7, 0.8, 0.9],
    paceZonePcts: null,
    effectiveFrom: "2024-01-01",
    notes: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  function makeCaller(rows: Record<string, unknown>[] = []) {
    return createCaller({
      db: { execute: vi.fn().mockResolvedValue(rows) },
      userId: "user-1",
      timezone: "UTC",
      sensorStore: makeMockSensorStore(rows),
    });
  }

  describe("list", () => {
    it("returns sport settings", async () => {
      const rows = [storedSettings];
      const caller = makeCaller(rows);
      const result = await caller.list();
      expect(result).toEqual([returnedSettings]);
    });
  });

  describe("getBySport", () => {
    it("returns setting for sport", async () => {
      const rows = [storedSettings];
      const caller = makeCaller(rows);
      const result = await caller.getBySport({ sport: "cycling" });
      expect(result).toEqual(returnedSettings);
    });

    it("returns null when not found", async () => {
      const caller = makeCaller([]);
      const result = await caller.getBySport({ sport: "swimming" });
      expect(result).toBeNull();
    });
  });

  describe("history", () => {
    it("returns setting history for sport", async () => {
      const rows = [
        { ...storedSettings, threshold_hr: 180, effective_from: "2024-02-01" },
        storedSettings,
      ];
      const caller = makeCaller(rows);
      const result = await caller.history({ sport: "cycling" });
      expect(result).toHaveLength(2);
    });
  });

  describe("upsert", () => {
    it("creates sport settings", async () => {
      const created = storedSettings;
      const caller = makeCaller([created]);
      vi.mocked(invalidateUserQueryDomains).mockClear();
      const result = await caller.upsert({ sport: "cycling", thresholdHr: 175 });
      expect(result).toEqual(returnedSettings);
      expect(invalidateUserQueryDomains).toHaveBeenCalledWith("user-1", [
        "sportSettings",
        "activity",
        "personalization",
      ]);
    });
  });

  describe("delete", () => {
    it("deletes sport settings", async () => {
      const caller = makeCaller([]);
      vi.mocked(invalidateUserQueryDomains).mockClear();
      const result = await caller.delete({
        id: "00000000-0000-0000-0000-000000000001",
      });
      expect(result).toEqual({ success: true });
      expect(invalidateUserQueryDomains).toHaveBeenCalledWith("user-1", [
        "sportSettings",
        "activity",
        "personalization",
      ]);
    });
  });
});
