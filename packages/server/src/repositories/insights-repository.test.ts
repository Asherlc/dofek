import { activePostgresReadTiming } from "dofek/db/pool-read-timing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { makeMockSensorStore } from "../lib/test-helpers.ts";
import { logger } from "../logger.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { InsightsRepository } from "./insights-repository.ts";
import { LimitedActivitySensorStore } from "./limited-activity-sensor-store.ts";

const { captureException, getPostgresBackendPid } = vi.hoisted(() => ({
  captureException: vi.fn(),
  getPostgresBackendPid: vi.fn(),
}));

vi.mock("dofek/db", () => ({ getPostgresBackendPid }));
vi.mock("dofek/lib/error-reporting", () => ({ captureException }));

vi.mock("../insights/engine.ts", () => ({
  computeInsights: vi.fn().mockReturnValue([]),
}));

vi.mock("../logger.ts", () => ({ logger: { info: vi.fn() } }));

function makeDb(nutrition: unknown[] = []) {
  const execute = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(nutrition);
  return { execute, $client: { idleCount: 1, waitingCount: 0 } };
}

const emptyNutritionAnchor = {
  date: null,
  calories: null,
  protein_g: null,
  carbs_g: null,
  fat_g: null,
  fiber_g: null,
  water_ml: null,
  database_elapsed_ms: -3.4,
  backend_pid: 42,
  transaction_start_us: "1760000000000000",
};

const slowNutritionAnchor = { ...emptyNutritionAnchor, database_elapsed_ms: 800 };

function makeDelayedReadDb(
  probe: unknown[] | Promise<unknown[]> | (() => Promise<unknown[]>),
  pool = { idleCount: 1, waitingCount: 0 },
  elapsedMs = 800,
) {
  return {
    $client: pool,
    execute: vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () => resolve([{ ...slowNutritionAnchor, database_elapsed_ms: elapsedMs }]),
              800,
            ),
          ),
      )
      .mockImplementationOnce(() =>
        typeof probe === "function" ? probe() : Promise.resolve(probe),
      ),
  };
}

function makeSensorStore(): Pick<ActivitySensorStore, "query"> {
  return {
    query: vi.fn().mockResolvedValue([]),
  };
}

describe("InsightsRepository", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPostgresBackendPid.mockReturnValue(undefined);
  });

  describe("computeInsights", () => {
    it("lets a competing regular read start on the first released slot", async () => {
      const delegate = makeMockSensorStore();
      const firstRead = Promise.withResolvers<never[]>();
      const secondRead = Promise.withResolvers<never[]>();
      const firstStarted = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      vi.mocked(delegate.query)
        .mockImplementationOnce(() => {
          firstStarted.resolve();
          return firstRead.promise;
        })
        .mockImplementationOnce(() => {
          secondStarted.resolve();
          return secondRead.promise;
        });
      const sensorStore = new LimitedActivitySensorStore(delegate, 2);
      const repo = new InsightsRepository(makeDb(), "user-1", "UTC", sensorStore);

      const computePromise = repo.computeInsights(30, "2024-06-01");
      await Promise.all([firstStarted.promise, secondStarted.promise]);
      const competingPromise = sensorStore.query(z.object({ value: z.number() }), "competing read");

      secondRead.resolve([]);
      await competingPromise;
      firstRead.resolve([]);
      await expect(computePromise).resolves.toEqual([]);

      const competingReadIndex = vi
        .mocked(delegate.query)
        .mock.calls.findIndex(([, query]) => query === "competing read");
      expect(competingReadIndex).toBe(2);
      expect(delegate.query).toHaveBeenCalledTimes(5);
      const { computeInsights } = await import("../insights/engine.ts");
      expect(computeInsights).toHaveBeenCalledWith([], [], [], [], []);
    });

    it("executes Postgres queries only for non-vitals datasets", async () => {
      const db = makeDb();
      const sensorStore = makeSensorStore();
      const repo = new InsightsRepository(db, "user-1", "UTC", sensorStore);
      await repo.computeInsights(90, "2024-06-01");
      expect(db.execute).toHaveBeenCalledTimes(2);
      expect(sensorStore.query).toHaveBeenCalledTimes(4);
    });

    it("returns engine result for empty data", async () => {
      const db = makeDb();
      const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
      const result = await repo.computeInsights(90, "2024-06-01");
      expect(result).toEqual([]);
    });

    it("passes parsed rows to computeInsights engine", async () => {
      const { computeInsights } = await import("../insights/engine.ts");
      const db = makeDb();
      const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
      await repo.computeInsights(30, "2024-06-01");
      expect(computeInsights).toHaveBeenCalledWith([], [], [], [], []);
    });

    it("passes ClickHouse resting heart rate rows into same-date daily metrics", async () => {
      const { computeInsights } = await import("../insights/engine.ts");
      const db = makeDb();
      const sensorStore: Pick<ActivitySensorStore, "query"> = {
        query: vi
          .fn()
          .mockResolvedValueOnce([
            {
              date: "2024-05-30",
              resting_hr: null,
              hrv: 62,
              spo2_avg: 98,
              steps: 8_000,
              skin_temp_c: 33.2,
            },
            {
              date: "2024-05-31",
              resting_hr: null,
              hrv: 58,
              spo2_avg: 97,
              steps: 6_500,
              skin_temp_c: 33.4,
            },
          ])
          .mockResolvedValueOnce([
            { date: "2024-05-30", resting_hr: 48 },
            { date: "2024-06-01", resting_hr: 51 },
          ])
          .mockResolvedValue([]),
      };
      const repo = new InsightsRepository(db, "user-1", "UTC", sensorStore);

      await repo.computeInsights(30, "2024-06-01");

      expect(computeInsights).toHaveBeenCalledWith(
        [
          {
            date: "2024-05-30",
            resting_hr: 48,
            hrv: 62,
            spo2_avg: 98,
            steps: 8_000,
            skin_temp_c: 33.2,
          },
          {
            date: "2024-05-31",
            resting_hr: null,
            hrv: 58,
            spo2_avg: 97,
            steps: 6_500,
            skin_temp_c: 33.4,
          },
        ],
        [],
        [],
        [],
        [],
      );
    });

    it("queries precomputed resting heart rate windows for vitals", async () => {
      const db = makeDb();
      const sensorStore = makeSensorStore();
      const repo = new InsightsRepository(db, "user-1", "UTC", sensorStore);
      await repo.computeInsights(30, "2024-06-01");

      const vitalsQuery = String(vi.mocked(sensorStore.query).mock.calls[0]?.[1]);
      const restingHeartRateQuery = String(vi.mocked(sensorStore.query).mock.calls[1]?.[1]);
      expect(vitalsQuery).toContain("analytics.v_daily_metrics");
      expect(vitalsQuery).not.toContain("derived_resting_heart_rate");
      expect(restingHeartRateQuery).toContain("analytics.resting_heart_rate_sleep_window");
      expect(restingHeartRateQuery).not.toContain("analytics.deduped_sensor");
      expect(restingHeartRateQuery).not.toContain("derived_resting_heart_rate");
    });

    it("logs safe nutrition timing and strips it from engine rows", async () => {
      const { computeInsights } = await import("../insights/engine.ts");
      vi.spyOn(performance, "now").mockReturnValueOnce(1000).mockReturnValueOnce(1025.7);
      const base = {
        date: null,
        calories: null,
        protein_g: null,
        carbs_g: null,
        fat_g: null,
        fiber_g: null,
        water_ml: null,
      };
      const expectedRows = [
        { ...base, date: "2024-05-30" },
        { ...base, date: "2024-05-31" },
        { ...base, date: "2024-06-01" },
      ];
      try {
        const db = makeDb([
          {
            ...expectedRows[0],
            date: new Date("2024-05-30T00:00:00Z"),
            database_elapsed_ms: 14.4,
            backend_pid: 42,
            transaction_start_us: "1760000000000000",
          },
          {
            ...expectedRows[1],
            database_elapsed_ms: 15.7,
            backend_pid: 42,
            transaction_start_us: "1760000000000000",
          },
          {
            ...expectedRows[2],
            database_elapsed_ms: 13.8,
            backend_pid: 42,
            transaction_start_us: "1760000000000000",
          },
        ]);
        const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
        await repo.computeInsights(90, "2024-06-01");
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 26,
              databaseDurationMs: 16,
            },
          ],
        ]);
        expect(computeInsights).toHaveBeenCalledWith([], [], [], expectedRows, []);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("logs flat numeric pool timing on success, including zero values", async () => {
      const fixture = {
        dispatchOffsetMs: 0,
        checkoutMs: 0,
        heldMs: 0,
        idleCount: 0,
        waitingCount: 0,
      };
      const db = {
        $client: { idleCount: 1, waitingCount: 0 },
        execute: vi
          .fn()
          .mockImplementationOnce(async () => [])
          .mockImplementationOnce(async () => {
            activePostgresReadTiming.getStore()?.postgresReads.push(fixture);
            return [emptyNutritionAnchor];
          }),
      };
      const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());

      await repo.computeInsights(30, "2024-06-01");

      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        [
          "insights.nutrition_read",
          {
            event: "insights.nutrition_read",
            outcome: "success",
            durationMs: expect.any(Number),
            databaseDurationMs: 0,
            ...fixture,
          },
        ],
      ]);
    });

    it("passes an empty SQL anchor row to the engine as no nutrition", async () => {
      const { computeInsights } = await import("../insights/engine.ts");
      vi.spyOn(performance, "now").mockReturnValueOnce(2000).mockReturnValueOnce(2012);
      try {
        const db = makeDb([emptyNutritionAnchor]);
        const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());

        await repo.computeInsights(30, "2024-06-01");

        expect(computeInsights).toHaveBeenCalledWith([], [], [], [], []);
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 12,
              databaseDurationMs: 0,
            },
          ],
        ]);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it.each([
      { snapshot: [{ wait_event_type: "Lock" }], expected: "lock" },
      { snapshot: [{ wait_event_type: "IO" }], expected: "io" },
      { snapshot: [{ wait_event_type: "LWLock" }], expected: "lwlock" },
      { snapshot: [{ wait_event_type: null }], expected: "no_reported_wait" },
      { snapshot: [{ wait_event_type: "Untrusted event" }], expected: "other_wait" },
      { snapshot: [{ wait_event_type: "Lock", backend_pid: 43 }], expected: "unmatched" },
      {
        snapshot: [{ wait_event_type: "Lock", transaction_start_us: "1760000000000001" }],
        expected: "unmatched",
      },
      { snapshot: [], expected: "unmatched" },
    ] as const)("classifies a slow read as $expected", async ({ snapshot, expected }) => {
      vi.useFakeTimers();
      const loggerInfo = vi.mocked(logger.info);
      const identity = { backend_pid: 42, transaction_start_us: "1760000000000000" };
      const db = makeDelayedReadDb(snapshot.map((row) => ({ ...identity, ...row })));
      try {
        const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
        const pending = repo.computeInsights(30, "2024-06-01");
        await vi.advanceTimersByTimeAsync(750);
        await vi.advanceTimersByTimeAsync(100);
        await pending;

        expect(db.execute).toHaveBeenCalledTimes(3);
        expect(loggerInfo.mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 800,
              databaseDurationMs: 800,
              postgresWaitCategory: expected,
            },
          ],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      { pool: { idleCount: 0, waitingCount: 0 } },
      { pool: { idleCount: 1, waitingCount: 1 } },
    ])("skips the wait probe when the pool has no spare connection: $pool", async ({ pool }) => {
      vi.useFakeTimers();
      try {
        const db = makeDelayedReadDb([], pool);
        const pending = new InsightsRepository(
          db,
          "user-1",
          "UTC",
          makeSensorStore(),
        ).computeInsights(30, "2024-06-01");
        await vi.advanceTimersByTimeAsync(850);
        await pending;
        expect(db.execute).toHaveBeenCalledTimes(2);
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 800,
              databaseDurationMs: 800,
              postgresWaitCategory: "unavailable",
            },
          ],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not classify a raw database duration below threshold when rounded to threshold", async () => {
      vi.useFakeTimers();
      try {
        const db = makeDelayedReadDb([], undefined, 749.9);
        const pending = new InsightsRepository(
          db,
          "user-1",
          "UTC",
          makeSensorStore(),
        ).computeInsights(30, "2024-06-01");
        await vi.advanceTimersByTimeAsync(850);
        await pending;
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 800,
              databaseDurationMs: 750,
            },
          ],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not run the wait probe for a fast read after the threshold passes", async () => {
      vi.useFakeTimers();
      try {
        const db = makeDb([{ ...emptyNutritionAnchor, database_elapsed_ms: 12 }]);
        const pending = new InsightsRepository(
          db,
          "user-1",
          "UTC",
          makeSensorStore(),
        ).computeInsights(30, "2024-06-01");
        await vi.advanceTimersByTimeAsync(800);
        await pending;
        await vi.advanceTimersByTimeAsync(800);
        expect(db.execute).toHaveBeenCalledTimes(2);
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: expect.any(Number),
              databaseDurationMs: 12,
            },
          ],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("marks a still-pending wait probe unavailable without late logging", async () => {
      vi.useFakeTimers();
      let resolveProbe: (rows: unknown[]) => void = () => undefined;
      const pendingProbe = new Promise<unknown[]>((resolve) => {
        resolveProbe = resolve;
      });
      const db = makeDelayedReadDb(pendingProbe);
      try {
        const pending = new InsightsRepository(
          db,
          "user-1",
          "UTC",
          makeSensorStore(),
        ).computeInsights(30, "2024-06-01");
        await vi.advanceTimersByTimeAsync(850);
        await pending;
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 800,
              databaseDurationMs: 800,
              postgresWaitCategory: "unavailable",
            },
          ],
        ]);
        resolveProbe([
          { backend_pid: 42, transaction_start_us: "1760000000000000", wait_event_type: "Lock" },
        ]);
        await vi.advanceTimersByTimeAsync(0);
        expect(logger.info).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("captures a fixed sanitized error and marks a rejected wait probe unavailable", async () => {
      vi.useFakeTimers();
      const db = makeDelayedReadDb(() => Promise.reject(new Error("sensitive query payload")));
      try {
        const pending = new InsightsRepository(
          db,
          "user-1",
          "UTC",
          makeSensorStore(),
        ).computeInsights(30, "2024-06-01");
        await vi.advanceTimersByTimeAsync(850);
        await pending;
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          new Error("Unable to read PostgreSQL wait snapshot for nutrition read"),
        );
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "success",
              durationMs: 800,
              databaseDurationMs: 800,
              postgresWaitCategory: "unavailable",
            },
          ],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("logs a privacy-safe nutrition_read failure event and rethrows", async () => {
      const fixture = {
        dispatchOffsetMs: 4,
        checkoutMs: 9,
        heldMs: 12,
        idleCount: 0,
        waitingCount: 1,
      };
      vi.spyOn(performance, "now").mockReturnValueOnce(2000).mockReturnValueOnce(2013.4);
      try {
        const failure = new Error("nutrition read failed");
        const db = {
          $client: { idleCount: 1, waitingCount: 0 },
          execute: vi
            .fn()
            .mockResolvedValueOnce([])
            .mockImplementationOnce(async () => {
              activePostgresReadTiming.getStore()?.postgresReads.push(fixture);
              throw failure;
            }),
        };
        const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
        await expect(repo.computeInsights(90, "2024-06-01")).rejects.toBe(failure);
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "failure",
              durationMs: 13,
              ...fixture,
            },
          ],
        ]);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("adds only the associated PostgreSQL backend PID to a nutrition failure", async () => {
      vi.spyOn(performance, "now").mockReturnValueOnce(2000).mockReturnValueOnce(2013.4);
      try {
        const failure = new Error("nutrition read failed");
        getPostgresBackendPid.mockReturnValue(481);
        const db = {
          $client: { idleCount: 1, waitingCount: 0 },
          execute: vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(failure),
        };
        const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
        await expect(repo.computeInsights(90, "2024-06-01")).rejects.toBe(failure);
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "insights.nutrition_read",
            {
              event: "insights.nutrition_read",
              outcome: "failure",
              durationMs: 13,
              postgresBackendPid: 481,
            },
          ],
        ]);
        expect(getPostgresBackendPid).toHaveBeenCalledWith(failure);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("does not log nutrition_read for limited access", async () => {
      const db = makeDb();
      const repo = new InsightsRepository(db, "user-1", "UTC", makeSensorStore());
      const result = await repo.computeInsights(90, "2024-06-01", {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2024-05-25",
        endDateExclusive: "2024-06-01",
      });
      expect(result).toEqual([]);
      expect(vi.mocked(logger.info).mock.calls).toEqual([]);
    });
  });
});
