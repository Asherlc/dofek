import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import { SleepRepository } from "./sleep-repository.ts";

describe("SleepRepository", () => {
  function makeRepository({
    postgresRows = [],
    clickHouseRows = [],
  }: {
    postgresRows?: Record<string, unknown>[];
    clickHouseRows?: Record<string, unknown>[];
  } = {}) {
    const execute = vi.fn().mockResolvedValue(postgresRows);
    const sensorStore = makeMockSensorStore(
      clickHouseRows.map((row) => ({ staging_available: false, ...row })),
    );
    const repo = new SleepRepository(
      { execute },
      "user-1",
      "America/New_York",
      { kind: "full", paid: true, reason: "paid_grant" },
      sensorStore,
    );
    return { repo, execute, sensorStore };
  }

  describe("list", () => {
    it("returns empty array when no data", async () => {
      const { repo } = makeRepository();
      expect(await repo.list(30, "2026-03-28")).toEqual([]);
    });

    it("returns parsed sleep rows from ClickHouse", async () => {
      const { repo, execute, sensorStore } = makeRepository({
        clickHouseRows: [
          {
            date: "2026-03-27",
            started_at: "2026-03-27T23:30:00",
            ended_at: "2026-03-28T06:30:00Z",
            duration_minutes: "420",
            deep_minutes: "90",
            rem_minutes: "110",
            light_minutes: "180",
            awake_minutes: "40",
            efficiency_pct: "91",
          },
        ],
      });
      const result = await repo.list(30, "2026-03-28");
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(
        expect.objectContaining({
          started_at: "2026-03-27T23:30:00",
          duration_minutes: 420,
          deep_minutes: 90,
          rem_minutes: 110,
          light_minutes: 180,
          awake_minutes: 40,
          efficiency_pct: 91,
        }),
      );
      expect(execute).not.toHaveBeenCalled();
      const queryText = vi.mocked(sensorStore.query).mock.calls[0]?.[1] ?? "";
      expect(queryText).toContain("postgres_fitness.sleep_session FINAL");
      expect(queryText).toContain("sleep_onset");
      expect(queryText).not.toContain("analytics.daily_sleep");
    });

    it("handles nullable fields", async () => {
      const { repo } = makeRepository({
        clickHouseRows: [
          {
            date: "2026-03-27",
            started_at: "2026-03-27T23:30:00",
            ended_at: null,
            duration_minutes: null,
            deep_minutes: null,
            rem_minutes: null,
            light_minutes: null,
            awake_minutes: null,
            efficiency_pct: null,
          },
        ],
      });
      const result = await repo.list(30, "2026-03-28");
      expect(result[0]?.duration_minutes).toBeNull();
      expect(result[0]?.deep_minutes).toBeNull();
      expect(result[0]?.efficiency_pct).toBeNull();
    });

    it("does not use Postgres for deduped sleep rows", async () => {
      const { repo, execute, sensorStore } = makeRepository();
      await repo.list(30, "2026-03-28");
      expect(execute).not.toHaveBeenCalled();
      expect(sensorStore.query).toHaveBeenCalledOnce();
    });

    it("converts an exact inclusive range to the ClickHouse day window", async () => {
      const { repo, sensorStore } = makeRepository();

      await repo.listRange("2026-03-20", "2026-03-28");

      expect(vi.mocked(sensorStore.query).mock.calls[0]?.[2]).toMatchObject({
        startDate: "2026-03-20",
        endDate: "2026-03-28",
      });
    });
  });

  describe("getStages", () => {
    it.each([
      ["2026-11-15T23:30:00Z", "2026-11-16T00:30:30Z", 3630],
      ["2026-11-01T01:59:45-07:00", "2026-11-01T01:00:00-08:00", 15],
    ])("supplies elapsed seconds for %s to %s", async (started_at, ended_at, expected) => {
      const { repo } = makeRepository({
        postgresRows: [{ stage: "awake", started_at, ended_at, stage_unspecified: false }],
      });
      const result = await repo.getStages("00000000-0000-0000-0000-000000000001");
      expect(result[0]).toMatchObject({ duration_seconds: expected });
    });

    it("returns empty array when no data", async () => {
      const { repo } = makeRepository();
      expect(await repo.getStages("00000000-0000-0000-0000-000000000001")).toEqual([]);
    });

    it("returns parsed stage rows", async () => {
      const { repo } = makeRepository({
        postgresRows: [
          {
            stage: "deep",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T00:15:00Z",
            stage_unspecified: false,
          },
          {
            stage: "rem",
            started_at: "2026-03-28T00:15:00Z",
            ended_at: "2026-03-28T01:00:00Z",
            stage_unspecified: false,
          },
        ],
      });
      const result = await repo.getStages("00000000-0000-0000-0000-000000000001");
      expect(result).toHaveLength(2);
      expect(result[0]?.stage).toBe("deep");
      expect(result[1]?.stage).toBe("rem");
    });

    it("calls execute once", async () => {
      const { repo, execute } = makeRepository();
      await repo.getStages("00000000-0000-0000-0000-000000000001");
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe("getLatestStages", () => {
    it("returns empty array when no data", async () => {
      const { repo } = makeRepository();
      expect(await repo.getLatestStages()).toEqual([]);
    });

    it("returns parsed stage rows", async () => {
      const { repo, execute, sensorStore } = makeRepository({
        postgresRows: [
          {
            stage: "light",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T00:00:00Z",
            stage_unspecified: false,
          },
        ],
        clickHouseRows: [
          {
            date: "2026-03-27",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T07:30:00Z",
            duration_minutes: 480,
            deep_minutes: 100,
            rem_minutes: 120,
            light_minutes: 200,
            awake_minutes: 60,
            efficiency_pct: 88,
          },
        ],
      });
      const result = await repo.getLatestStages();
      expect(result).toHaveLength(1);
      expect(result[0]?.stage).toBe("light");
      // getLatestStages reuses getLatest. These March rows predate the current
      // two-week window, so getLatest falls back to the all-time canonical read.
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledOnce();
    });

    it("reads the canonical latest window from the episode reconciler before raw stages", async () => {
      const { repo, execute, sensorStore } = makeRepository();
      await repo.getLatestStages();
      expect(execute).not.toHaveBeenCalled();
      const queryText = vi.mocked(sensorStore.query).mock.calls[0]?.[1] ?? "";
      expect(queryText).toContain("postgres_fitness.sleep_session FINAL");
      expect(queryText).not.toContain("analytics.daily_sleep");
      expect(queryText).not.toContain("fitness.v_sleep");
    });
  });

  describe("getStagesByDate", () => {
    it("uses the latest recorded night when no date is supplied", async () => {
      const { repo, sensorStore } = makeRepository({
        clickHouseRows: [
          {
            date: "2026-03-27",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T07:30:00Z",
          },
        ],
        postgresRows: [
          {
            stage: "deep",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T00:15:00Z",
            stage_unspecified: false,
          },
        ],
      });

      await expect(repo.getStagesByDate()).resolves.toEqual({
        date: "2026-03-27",
        stages: [
          {
            stage: "deep",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T00:15:00Z",
            duration_seconds: 2700,
            stage_unspecified: false,
          },
        ],
      });
      const queryText = vi.mocked(sensorStore.query).mock.calls[0]?.[1] ?? "";
      expect(queryText).toContain("postgres_fitness.sleep_session FINAL");
      expect(queryText).not.toContain("analytics.daily_sleep");
    });

    it("looks up only the requested sleep date and returns no prior night when missing", async () => {
      const { repo, sensorStore, execute } = makeRepository();

      await expect(repo.getStagesByDate("2026-03-26")).resolves.toEqual({
        date: "2026-03-26",
        stages: [],
      });
      expect(vi.mocked(sensorStore.query).mock.calls[0]?.[2]).toMatchObject({
        startDate: "2026-03-26",
        endDate: "2026-03-26",
      });
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe("getLatest", () => {
    it("returns null when no data", async () => {
      const { repo } = makeRepository();
      expect(await repo.getLatest()).toBeNull();
    });

    it("returns the single latest sleep row from ClickHouse", async () => {
      const { repo, execute, sensorStore } = makeRepository({
        clickHouseRows: [
          {
            date: "2026-03-27",
            started_at: "2026-03-27T23:30:00Z",
            ended_at: "2026-03-28T07:30:00Z",
            duration_minutes: "480",
            deep_minutes: "100",
            rem_minutes: "120",
            light_minutes: "200",
            awake_minutes: "60",
            efficiency_pct: "88",
          },
        ],
      });
      const result = await repo.getLatest();
      expect(result).toEqual(
        expect.objectContaining({
          started_at: "2026-03-27T23:30:00Z",
          duration_minutes: 480,
          deep_minutes: 100,
          rem_minutes: 120,
          light_minutes: 200,
          awake_minutes: 60,
          efficiency_pct: 88,
        }),
      );
      expect(execute).not.toHaveBeenCalled();
      const queryText = vi.mocked(sensorStore.query).mock.calls[0]?.[1] ?? "";
      expect(queryText).toContain("postgres_fitness.sleep_session FINAL");
      expect(queryText).not.toContain("analytics.daily_sleep");
      expect(queryText).not.toContain("fitness.v_sleep");
    });

    it("does not use Postgres for latest deduped sleep", async () => {
      const { repo, execute, sensorStore } = makeRepository();
      await repo.getLatest();
      expect(execute).not.toHaveBeenCalled();
      // No recent rows: the bounded whole-island read is followed by the all-time fallback.
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
    });

    it("returns first row (rows[0]) not second row when multiple rows exist", async () => {
      const { repo } = makeRepository({
        clickHouseRows: [
          {
            date: "2026-03-28",
            started_at: "2026-03-28T12:00:00Z",
            ended_at: "2026-03-28T20:20:00Z",
            duration_minutes: "500",
            deep_minutes: "110",
            rem_minutes: "130",
            light_minutes: "210",
            awake_minutes: "50",
            efficiency_pct: "92",
          },
          {
            date: "2026-03-27",
            started_at: "2026-03-27T12:00:00Z",
            ended_at: "2026-03-27T18:40:00Z",
            duration_minutes: "400",
            deep_minutes: "80",
            rem_minutes: "100",
            light_minutes: "180",
            awake_minutes: "40",
            efficiency_pct: "85",
          },
        ],
      });
      const result = await repo.getLatest();
      expect(result?.duration_minutes).toBe(500);
      expect(result?.duration_minutes).not.toBe(400);
    });
  });

  describe("getLatest whole-island window", () => {
    const currentUtcInstant = "2026-11-28T14:37:00.000Z";
    const endDate = "2026-11-28";
    const twoWeekStart = "2026-11-14";
    const recentNight = {
      date: "2026-11-27",
      started_at: "2026-11-27T23:00:00Z",
      ended_at: "2026-11-28T07:00:00Z",
      duration_minutes: 480,
    };
    const historicalNight = {
      date: "2026-09-01",
      started_at: "2026-09-01T23:00:00Z",
      ended_at: "2026-09-02T07:00:00Z",
      duration_minutes: 430,
    };

    function makeBatchedRepository(batches: Record<string, unknown>[][]) {
      const execute = vi.fn().mockResolvedValue([]);
      const sensorStore = makeMockSensorStore(
        batches.map((batch) => batch.map((row) => ({ staging_available: false, ...row }))),
      );
      const repo = new SleepRepository(
        { execute },
        "user-1",
        "America/New_York",
        { kind: "full", paid: true, reason: "paid_grant" },
        sensorStore,
      );
      return { repo, execute, sensorStore };
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(currentUtcInstant));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("reads the current UTC day once through the bounded whole-island window", async () => {
      const { repo, execute, sensorStore } = makeBatchedRepository([[recentNight]]);

      const latest = await repo.getLatest();

      expect(latest?.date).toBe("2026-11-27");
      expect(execute).not.toHaveBeenCalled();
      expect(sensorStore.query).toHaveBeenCalledOnce();
      const [schema, sqlText, params] = vi.mocked(sensorStore.query).mock.calls[0] ?? [];
      expect(schema).toBeDefined();
      expect(params).toMatchObject({ startDate: twoWeekStart, endDate });
      const sql = String(sqlText);
      expect(sql).toContain("ifNull(started_at >= (");
      expect(sql).toContain("started_at <= addHours(toDateTime({startDate:String}, 'UTC'), 6)");
    });

    it("falls back to all time only when the recent whole-island window is empty", async () => {
      const { repo, sensorStore } = makeBatchedRepository([[], [historicalNight]]);

      const latest = await repo.getLatest();

      expect(latest?.date).toBe("2026-09-01");
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
      const calls = vi.mocked(sensorStore.query).mock.calls;
      expect(calls[0]?.[2]).toMatchObject({ startDate: twoWeekStart, endDate });
      expect(calls[1]?.[2]).toMatchObject({ endDate });
      expect(calls[1]?.[2]).not.toHaveProperty("startDate");
      expect(String(calls[1]?.[1])).not.toContain("ifNull(started_at >= (");
    });

    it("returns null after both the recent and all-time windows are empty", async () => {
      const { repo, sensorStore } = makeBatchedRepository([[], []]);

      expect(await repo.getLatest()).toBeNull();
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
    });
  });

  describe("canonical latest", () => {
    const canonicalRows = [
      {
        date: "2026-03-27",
        started_at: "2026-03-27T23:30:00Z",
        ended_at: "2026-03-28T07:30:00Z",
        duration_minutes: 420,
      },
      {
        date: "2026-03-28",
        started_at: "2026-03-28T23:30:00Z",
        ended_at: "2026-03-29T07:30:00Z",
        duration_minutes: 480,
      },
    ];

    it("derives the latest sleep from the canonical list through today's UTC chart date", async () => {
      const { repo, sensorStore, execute } = makeRepository({ clickHouseRows: canonicalRows });

      const latest = await repo.getLatest();

      expect(latest?.date).toBe("2026-03-28");
      expect(execute).not.toHaveBeenCalled();
      // The frozen March rows fall outside today's two-week window, so the
      // whole-island read is followed by the all-time fallback.
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
      const [schema, sqlText, params] = vi.mocked(sensorStore.query).mock.calls[0] ?? [];
      expect(schema).toBeDefined();
      expect(String(sqlText)).not.toContain("analytics.daily_sleep");
      expect(params).toMatchObject({
        endDate: new Date().toISOString().slice(0, 10),
      });
    });

    it("reuses getLatest for default stage reads", async () => {
      const { repo, sensorStore } = makeRepository({
        clickHouseRows: canonicalRows,
        postgresRows: [
          {
            stage: "deep",
            started_at: "2026-03-28T23:30:00Z",
            ended_at: "2026-03-29T00:15:00Z",
            stage_unspecified: false,
          },
        ],
      });

      await expect(repo.getLatestStages()).resolves.toHaveLength(1);
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
      const queryText = String(vi.mocked(sensorStore.query).mock.calls[0]?.[1]);
      expect(queryText).not.toContain("analytics.daily_sleep");
    });

    it("scopes the raw overlapping-stage fallback to permitted chart days", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const sensorStore = makeMockSensorStore([
        {
          date: "2026-03-27",
          started_at: "2026-03-27T23:30:00Z",
          ended_at: "2026-03-28T07:30:00Z",
          duration_minutes: 420,
          staging_available: false,
        },
      ]);
      const repo = new SleepRepository(
        { execute },
        "user-1",
        "UTC",
        {
          kind: "limited",
          startDate: "2026-03-27",
          endDateExclusive: "2026-03-29",
        },
        sensorStore,
      );

      const dialect = new PgDialect();
      const compiled = () => {
        const firstCall = vi.mocked(execute).mock.calls[0];
        if (!firstCall) throw new Error("Expected a sleep stage query");
        return dialect.sqlToQuery(firstCall[0]);
      };

      await repo.getStages("00000000-0000-0000-0000-000000000001");
      expect(compiled().sql).not.toContain("- INTERVAL '6 hours'");

      vi.mocked(execute).mockClear();
      await repo.getStagesByDate("2026-03-27");
      const fallback = compiled();
      expect(fallback.sql).toContain("- INTERVAL '6 hours'");
      expect(fallback.params).toEqual(expect.arrayContaining(["2026-03-27", "2026-03-29"]));
    });
  });
});
