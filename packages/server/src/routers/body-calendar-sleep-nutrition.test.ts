import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

const captureException = vi.hoisted(() => vi.fn());

vi.mock("dofek/lib/error-reporting", () => ({ captureException }));

vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC
    .context<{ db: unknown; sensorStore?: unknown; userId: string | null; timezone: string }>()
    .create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure,
    cachedProtectedQuery: () => trpc.procedure,
    CacheTTL: { SHORT: 120_000, MEDIUM: 600_000, LONG: 3_600_000 },
  };
});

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

import { bodyRouter } from "./body.ts";
import { calendarRouter } from "./calendar.ts";
import { nutritionRouter } from "./nutrition.ts";
import { sleepRouter } from "./sleep.ts";

function makeCaller<T extends ReturnType<typeof import("../trpc.ts").router>>(
  routerDef: T,
  rows: Record<string, unknown>[] = [],
) {
  const factory = createTestCallerFactory(routerDef);
  return factory({
    db: { execute: vi.fn().mockResolvedValue(rows) },
    sensorStore: makeMockSensorStore(rows),
    userId: "user-1",
  });
}

describe("bodyRouter", () => {
  describe("list", () => {
    it("returns body measurement rows", async () => {
      const rows = [
        {
          id: "1",
          weight_kg: 80,
          recorded_at: "2024-01-01",
          provider_id: "p1",
          user_id: "user-1",
          external_id: null,
          body_fat_pct: null,
          muscle_mass_kg: null,
          bone_mass_kg: null,
          water_pct: null,
          bmi: null,
          height_cm: null,
          waist_circumference_cm: null,
          systolic_bp: null,
          diastolic_bp: null,
          heart_pulse: null,
          temperature_c: null,
          source_name: null,
          created_at: "2024-01-01",
        },
      ];
      const caller = makeCaller(bodyRouter, rows);
      const result = await caller.list({ days: 90 });
      expect(result[0]?.weightKg).toBe(80);
      expect(result[0]?.recordedAt).toBe("2024-01-01");
    });

    it("returns empty array when no data", async () => {
      const caller = makeCaller(bodyRouter, []);
      const result = await caller.list({ days: 90 });
      expect(result).toEqual([]);
    });
  });
});

describe("calendarRouter", () => {
  describe("calendarData", () => {
    beforeEach(() => {
      captureException.mockReset();
    });

    it("returns mapped calendar days", async () => {
      const rows = [
        {
          date: "2024-01-15",
          activity_count: 2,
          total_minutes: 120,
          canonical_types: ["cycling", "running"],
        },
      ];
      const caller = makeCaller(calendarRouter, rows);
      const result = await caller.calendarData({ days: 365 });

      expect(result).toEqual([
        {
          date: "2024-01-15",
          activityCount: 2,
          totalMinutes: 120,
          activityTypes: ["cycling", "running"],
          trainingTimeBand: "high",
          trainingTimeMeaning: "High recorded training volume",
        },
      ]);
    });

    it("returns empty array when no activities", async () => {
      const caller = makeCaller(calendarRouter, []);
      const result = await caller.calendarData({ days: 365 });
      expect(result).toEqual([]);
    });

    it("returns an actionable server error for malformed training durations", async () => {
      const caller = makeCaller(calendarRouter, [
        {
          date: "2024-01-15",
          activity_count: 1,
          total_minutes: -1,
          activity_types: ["cycling"],
        },
      ]);

      await expect(caller.calendarData({ days: 365 })).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
        message: "Activity calendar data is invalid. Please re-sync activities and try again.",
      });
      expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: { trpcPath: "calendar.calendarData" },
      });
    });

    it("reports and rethrows unexpected calendar data failures", async () => {
      const failure = new Error("database unavailable");
      const caller = createTestCallerFactory(calendarRouter)({
        db: { execute: vi.fn().mockRejectedValue(failure) },
        sensorStore: makeMockSensorStore(),
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(caller.calendarData({ days: 365 })).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
        message: failure.message,
        cause: failure,
      });
      expect(captureException).toHaveBeenCalledWith(failure, {
        tags: { trpcPath: "calendar.calendarData" },
      });
    });
  });
});

describe("sleepRouter", () => {
  const sleepRow = {
    date: "2024-01-01",
    provider_id: "p1",
    source_name: null,
    source_providers: [],
    selected_session_id: null,
    overlapping_sessions: [],
    timezone: null,
    start_utc_offset_minutes: null,
    end_utc_offset_minutes: null,
    local_time_source: "unknown",
    started_at: "2024-01-01T22:00:00Z",
    ended_at: "2024-01-02T06:00:00Z",
    duration_minutes: 480,
    deep_minutes: 90,
    rem_minutes: 110,
    light_minutes: 250,
    awake_minutes: 30,
    efficiency_pct: 93.5,
    staging_available: true,
    sleep_onset: null,
    source_session_ids: [],
  };

  describe("list", () => {
    it("returns sleep rows", async () => {
      const caller = makeCaller(sleepRouter, [sleepRow]);
      const result = await caller.list({ days: 30, endDate: sleepRow.date });
      expect(result).toEqual([sleepRow]);
    });
  });

  describe("latest", () => {
    it("returns latest sleep record", async () => {
      const caller = makeCaller(sleepRouter, [sleepRow]);
      const result = await caller.latest();
      expect(result).toEqual(sleepRow);
    });

    it("returns null when no sleep data", async () => {
      const caller = makeCaller(sleepRouter, []);
      const result = await caller.latest();
      expect(result).toBeNull();
    });
  });
});

describe("nutritionRouter", () => {
  describe("daily", () => {
    it("uses the account day by default and respects explicit end dates", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-07-09T20:00:00Z"));
        const execute = vi.fn().mockResolvedValue([]);
        const caller = createTestCallerFactory(nutritionRouter)({
          db: { execute },
          userId: "user-1",
          timezone: "Asia/Tokyo",
        });
        await caller.daily({ days: 1 });
        await caller.daily({ days: 1, endDate: "2026-06-29" });
        expect(JSON.stringify(execute.mock.calls[0])).toContain("2026-07-10");
        expect(JSON.stringify(execute.mock.calls[1])).toContain("2026-06-29");
      } finally {
        vi.useRealTimers();
      }
    });

    it("returns nutrition rows", async () => {
      const rows = [
        {
          date: "2024-01-15",
          provider_id: "p1",
          user_id: "user-1",
          calories: 2000,
          protein_g: 150,
          carbs_g: null,
          fat_g: null,
          fiber_g: null,
          sugar_g: null,
          sodium_mg: null,
          cholesterol_mg: null,
          saturated_fat_g: null,
          trans_fat_g: null,
          potassium_mg: null,
          calcium_mg: null,
          iron_mg: null,
          vitamin_a_mcg: null,
          vitamin_c_mg: null,
          vitamin_d_mcg: null,
          alcohol_g: null,
          water_ml: null,
          caffeine_mg: null,
        },
      ];
      const caller = makeCaller(nutritionRouter, rows);
      const result = await caller.daily({ days: 30 });
      expect(result[0]?.calories).toBe(2000);
      expect(result[0]?.protein_g).toBe(150);
    });
  });
});
