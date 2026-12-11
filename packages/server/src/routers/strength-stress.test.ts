import { strengthExerciseIdentityKey } from "@dofek/training/training";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrengthExerciseOrderRepository } from "../repositories/strength-exercise-order-repository.ts";
import { StrengthProgressionRepository } from "../repositories/strength-progression-repository.ts";
import { EstimatedOneRepMax, StrengthRepository } from "../repositories/strength-repository.ts";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

const cachedQueryOptions = vi.hoisted((): Array<{ maxAge: number; keyVersion?: string }> => []);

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
    cachedProtectedQuery: (options: { maxAge: number; keyVersion?: string }) => {
      cachedQueryOptions.push(options);
      return trpc.procedure;
    },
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

import { strengthRouter } from "./strength.ts";
import { stressRouter } from "./stress.ts";

// ── Strength Router ──

describe("strengthRouter", () => {
  const createCaller = createTestCallerFactory(strengthRouter);

  function makeCaller(rows: Record<string, unknown>[] = []) {
    return createCaller({
      db: { execute: vi.fn().mockResolvedValue(rows) },
      userId: "user-1",
      timezone: "UTC",
      sensorStore: makeMockSensorStore([]),
    });
  }

  describe("volumeOverTime", () => {
    it("returns weekly volume", async () => {
      const rows = [{ week: "2024-01-15", total_volume_kg: 5000, set_count: 50, workout_count: 3 }];
      const caller = makeCaller(rows);
      const result = await caller.volumeOverTime({ days: 90 });

      expect(result).toHaveLength(1);
      expect(result[0]?.totalVolumeKg).toBe(5000);
      expect(result[0]?.workoutCount).toBe(3);
    });
  });

  it("returns grouped strength estimates with logged sessions using the current cache version", async () => {
    const exerciseId = "00000000-0000-4000-8000-000000000001";
    const estimatedStrength = new EstimatedOneRepMax(
      { exerciseName: "Bench Press", equipment: "Barbell" },
      [1, 2, 3].map((day) => ({
        date: `2026-05-0${day}`,
        estimatedMax: 52.9,
        actualWeight: 45.359,
        actualReps: 5,
        sourceSetId: `set-${day}`,
        provider: "strong-csv",
        fatigueMarker: "Failure",
        recordedWeight: { value: 100, unit: "lbs" },
      })),
    ).toDetail();
    const data = {
      exercises: [
        {
          exerciseId,
          exerciseName: "Bench Press",
          equipment: "Barbell",
          totalLoggedSets: 3,
          comparisons: [],
          sessions: [],
          estimatedStrength,
        },
      ],
      research: { summary: "Recorded set evidence", url: "https://example.com/study" },
    };
    const load = vi.spyOn(StrengthProgressionRepository.prototype, "listLoggedSetComparison");
    try {
      load.mockResolvedValue(data);
      await expect(makeCaller().loggedSetComparison({ days: 90 })).resolves.toEqual(data);
      expect(load).toHaveBeenCalledWith(90);
      expect(cachedQueryOptions).toContainEqual(
        expect.objectContaining({ maxAge: 3_600_000, keyVersion: "logged-set-comparison-v3" }),
      );
    } finally {
      load.mockRestore();
    }
  });

  describe("estimatedOneRepMax", () => {
    it("uses the fatigue-qualified estimate cache key", async () => {
      await makeCaller([]).estimatedOneRepMax({ days: 90 });
      expect(cachedQueryOptions).toContainEqual({
        maxAge: 3_600_000,
        keyVersion: "estimated-max-trend-v3",
      });
    });

    it("returns empty for no data", async () => {
      const caller = makeCaller([]);
      const result = await caller.estimatedOneRepMax({ days: 90 });
      expect(result).toEqual([]);
    });
  });

  describe("exerciseHistory", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const entry = {
      date: "2026-05-01",
      estimatedMax: 100,
      actualWeight: 90,
      actualReps: 5,
      sourceSetId: "00000000-0000-4000-8000-000000000001",
      provider: "strong-csv",
      fatigueMarker: "Failure" as const,
    };
    const orderSession = {
      activityId: "11111111-1111-4111-8111-111111111111",
      date: "2026-05-01",
      position: 1,
      sets: [{ position: 1, resistance: 60, unit: "KG" as const, reps: 5 }],
    };

    it("pairs estimates with order, keeps estimate-only rows, and appends order-only lifts", async () => {
      vi.spyOn(StrengthRepository.prototype, "getEstimatedOneRepMax").mockResolvedValue([
        new EstimatedOneRepMax({ exerciseName: "Bench Press", equipment: "barbell" }, [entry]),
        new EstimatedOneRepMax({ exerciseName: "Back Squat", equipment: "barbell" }, [entry]),
      ]);
      vi.spyOn(StrengthExerciseOrderRepository.prototype, "getExerciseOrders").mockResolvedValue(
        new Map([
          [
            strengthExerciseIdentityKey({ exerciseName: "Bench Press", equipment: "barbell" }),
            {
              exerciseName: "Bench Press",
              equipment: "barbell",
              evidence: { source: "Crimpd", baseline: orderSession, earlier: null },
            },
          ],
          [
            strengthExerciseIdentityKey({ exerciseName: "Pull Up", equipment: "Cable" }),
            {
              exerciseName: "Pull Up",
              equipment: "Cable",
              evidence: { source: "Crimpd", baseline: orderSession, earlier: null },
            },
          ],
          [
            strengthExerciseIdentityKey({ exerciseName: "Pull Up", equipment: null }),
            {
              exerciseName: "Pull Up",
              equipment: null,
              evidence: { source: "Crimpd", baseline: orderSession, earlier: null },
            },
          ],
          [
            strengthExerciseIdentityKey({ exerciseName: "Dip", equipment: null }),
            {
              exerciseName: "Dip",
              equipment: null,
              evidence: { source: "Crimpd", baseline: orderSession, earlier: null },
            },
          ],
        ]),
      );

      const caller = makeCaller([]);
      const result = await caller.exerciseHistory({ days: 90 });

      expect(result).toEqual([
        {
          exerciseName: "Bench Press",
          equipment: "barbell",
          estimatedStrength: expect.objectContaining({
            exerciseName: "Bench Press",
            equipment: "barbell",
            history: [entry],
          }),
          exerciseOrder: { source: "Crimpd", baseline: orderSession, earlier: null },
        },
        {
          exerciseName: "Back Squat",
          equipment: "barbell",
          estimatedStrength: expect.objectContaining({
            exerciseName: "Back Squat",
            equipment: "barbell",
            history: [entry],
          }),
          exerciseOrder: null,
        },
        {
          exerciseName: "Dip",
          equipment: null,
          estimatedStrength: null,
          exerciseOrder: { source: "Crimpd", baseline: orderSession, earlier: null },
        },
        {
          exerciseName: "Pull Up",
          equipment: null,
          estimatedStrength: null,
          exerciseOrder: { source: "Crimpd", baseline: orderSession, earlier: null },
        },
        {
          exerciseName: "Pull Up",
          equipment: "Cable",
          estimatedStrength: null,
          exerciseOrder: { source: "Crimpd", baseline: orderSession, earlier: null },
        },
      ]);
      expect(cachedQueryOptions).toContainEqual({
        maxAge: 3_600_000,
        keyVersion: "strength-exercise-history-v1",
      });
    });
  });

  describe("muscleGroupVolume", () => {
    it("groups by muscle group", async () => {
      const rows = [
        { muscle_group: "chest", week: "2024-01-15", sets: 12 },
        { muscle_group: "chest", week: "2024-01-22", sets: 14 },
        { muscle_group: "back", week: "2024-01-15", sets: 15 },
      ];
      const caller = makeCaller(rows);
      const result = await caller.muscleGroupVolume({ days: 90 });

      expect(result).toHaveLength(2);
      const chest = result.find((r) => r.muscleGroup === "chest");
      expect(chest?.weeklyData).toHaveLength(2);
    });
  });

  describe("progressiveOverload", () => {
    it("computes regression slope and descriptive direction for exercises", async () => {
      const rows = [
        {
          exercise_name: "Squat",
          equipment: null,
          week: "2024-01-08",
          weekly_volume: 3000,
        },
        {
          exercise_name: "Squat",
          equipment: null,
          week: "2024-01-15",
          weekly_volume: 3200,
        },
        {
          exercise_name: "Squat",
          equipment: null,
          week: "2024-01-22",
          weekly_volume: 3400,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.progressiveOverload({ days: 90 });

      expect(result).toHaveLength(1);
      expect(result[0]?.trend).toBe("increasing");
      expect(result[0]?.slopeKgPerWeek).toBe(200);
      expect(result[0]?.period).toEqual({
        startWeek: "2024-01-08",
        endWeek: "2024-01-22",
        observationCount: 3,
        elapsedWeekCount: 3,
      });
      expect(result[0]?.uncertainty).toMatchObject({
        availability: "unavailable",
        reason: "insufficient_observations",
      });
      expect(cachedQueryOptions).toContainEqual({
        maxAge: 3_600_000,
        keyVersion: "progressive-overload-evidence-v2",
      });
    });

    it("filters exercises with fewer than 2 weeks", async () => {
      const rows = [
        { exercise_name: "Curl", equipment: null, week: "2024-01-15", weekly_volume: 500 },
      ];
      const caller = makeCaller(rows);
      const result = await caller.progressiveOverload({ days: 90 });
      expect(result).toEqual([]);
    });
  });

  describe("workoutSummary", () => {
    it("returns workout summaries", async () => {
      const rows = [
        {
          date: "2024-01-15",
          name: "Push Day",
          exercise_count: 5,
          total_sets: 20,
          total_volume_kg: 4000,
          duration_minutes: 65,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.workoutSummary({ days: 90 });

      expect(result).toHaveLength(1);
      expect(result[0]?.name).toBe("Push Day");
      expect(result[0]?.durationMinutes).toBe(65);
    });

    it("accepts an unbounded selected range", async () => {
      const caller = makeCaller([]);

      await expect(caller.workoutSummary({ days: null })).resolves.toEqual([]);
    });

    it("rejects invalid selected range days", async () => {
      const caller = makeCaller([]);

      await expect(caller.workoutSummary({ days: -1 })).rejects.toThrow();
    });
  });
});

// ── Stress Router ──

describe("stressRouter", () => {
  const createCaller = createTestCallerFactory(stressRouter);

  function makeCaller(rows: Record<string, unknown>[] = []) {
    return createCaller({
      db: { execute: vi.fn().mockResolvedValue(rows) },
      userId: "user-1",
      timezone: "UTC",
      sensorStore: {
        ...makeMockSensorStore([]),
        query: vi.fn(async (_schema: unknown, query: string) => {
          if (query.includes("analytics.daily_recovery")) return rows;
          return [];
        }),
      },
    });
  }

  describe("scores", () => {
    it("returns empty when no data", async () => {
      const caller = makeCaller([]);
      const result = await caller.scores({ days: 90 });

      expect(result.daily).toEqual([]);
      expect(result.weekly).toEqual([]);
      expect(result.latestScore).toBeNull();
      expect(result.trend).toBe("stable");
    });

    it("computes stress from elevated HR and depressed HRV", async () => {
      const rows = [
        {
          date: "2024-01-15",
          hrv_z_score: -2.5,
          resting_hr_z_score: 10 / 3,
          efficiency_pct: 75,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.scores({ days: 90 });

      expect(result.daily).toHaveLength(1);
      // HRV well below baseline + HR above baseline + poor sleep => high stress
      expect(result.daily[0]?.stressScore).toBeGreaterThan(0);
      expect(result.daily[0]?.hrvDeviation).toBeLessThan(0);
      expect(result.daily[0]?.restingHrDeviation).toBeGreaterThan(0);
    });

    it("computes zero stress for optimal metrics", async () => {
      const rows = [
        {
          date: "2024-01-15",
          hrv_z_score: 0.625,
          resting_hr_z_score: -1,
          efficiency_pct: 95,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.scores({ days: 90 });

      // HRV above baseline, HR below baseline, great sleep => low/no stress
      expect(result.daily[0]?.stressScore).toBeLessThanOrEqual(0.3);
    });

    it("computes weekly aggregation", async () => {
      // Create 7 days in same week
      const rows = [];
      for (let i = 0; i < 7; i++) {
        const date = new Date("2024-01-15"); // Monday
        date.setDate(date.getDate() + i);
        rows.push({
          date: date.toISOString().slice(0, 10),
          hrv_z_score: -2,
          resting_hr_z_score: 2,
          efficiency_pct: 85,
        });
      }
      const caller = makeCaller(rows);
      const result = await caller.scores({ days: 90 });

      expect(result.weekly.length).toBeGreaterThan(0);
      expect(result.weekly[0]).toHaveProperty("cumulativeStress");
      expect(result.weekly[0]).toHaveProperty("avgDailyStress");
    });

    it("detects improving trend", async () => {
      const rows = [];
      // First 7 days: high stress
      for (let i = 0; i < 7; i++) {
        const date = new Date("2024-01-01");
        date.setDate(date.getDate() + i);
        rows.push({
          date: date.toISOString().slice(0, 10),
          hrv_z_score: -3,
          resting_hr_z_score: 4,
          efficiency_pct: 70,
        });
      }
      // Next 7 days: no stress
      for (let i = 7; i < 14; i++) {
        const date = new Date("2024-01-01");
        date.setDate(date.getDate() + i);
        rows.push({
          date: date.toISOString().slice(0, 10),
          hrv_z_score: 1,
          resting_hr_z_score: -1,
          efficiency_pct: 95,
        });
      }
      const caller = makeCaller(rows);
      const result = await caller.scores({ days: 90 });

      expect(result.trend).toBe("improving");
    });
  });
});
