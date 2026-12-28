import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import {
  createClickHouseTestSleepEpisodeStore,
  getClickHouseTestClient,
} from "../routers/clickhouse-integration-test-helpers.ts";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "../trpc-timing.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { listCanonicalSleepNights } from "./clickhouse-sleep-repository.ts";
import { LimitedActivitySensorStore } from "./limited-activity-sensor-store.ts";
import { listSleepEpisodes } from "./sleep-episode-analysis.ts";
import { SleepRepository } from "./sleep-repository.ts";

const boundaryEarly = "00000000-0000-4000-8000-000000008101";
const boundaryLate = "00000000-0000-4000-8000-000000008102";
const accessBefore = "00000000-0000-4000-8000-000000008103";
const accessInside = "00000000-0000-4000-8000-000000008104";
const sameEndPrimary = "00000000-0000-4000-8000-000000008105";
const sameEndAlternate = "00000000-0000-4000-8000-000000008106";
const devicePatternWinner = "00000000-0000-4000-8000-000000008107";
const devicePatternFallback = "00000000-0000-4000-8000-000000008108";
const providerFallbackWinner = "00000000-0000-4000-8000-000000008109";
const providerFallbackAlternate = "00000000-0000-4000-8000-000000008110";

const today = "2026-04-18";

/**
 * Real-engine regressions for chart authorization and range stability. The
 * reconciler must group whole overlap islands for chart callers, keep wake-date
 * callers on their own basis, apply account access on the UTC-06 chart day for
 * charts, and retain alternate members so Source Review shows the shorter record.
 */
describe("canonical sleep episode range and access stability", () => {
  let context: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`
      INSERT INTO fitness.provider (id, name)
      VALUES ('apple_health', 'Apple Health'), ('whoop', 'WHOOP')
      ON CONFLICT DO NOTHING
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.provider_priority (provider_id, priority, sleep_priority)
      VALUES ('whoop', 1, 1), ('apple_health', 2, 2)
      ON CONFLICT (provider_id) DO UPDATE SET sleep_priority = excluded.sleep_priority
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_session (
        id, provider_id, user_id, started_at, ended_at, duration_minutes, sleep_type
      ) VALUES
        (${boundaryEarly}, 'apple_health', ${TEST_USER_ID}, '2026-04-14T05:55:00Z', '2026-04-14T13:00:00Z', 425, 'sleep'),
        (${boundaryLate}, 'whoop', ${TEST_USER_ID}, '2026-04-14T06:05:00Z', '2026-04-14T13:00:00Z', 415, 'sleep'),
        (${accessBefore}, 'whoop', ${TEST_USER_ID}, '2026-04-09T23:00:00Z', '2026-04-10T07:00:00Z', 480, 'sleep'),
        (${accessInside}, 'whoop', ${TEST_USER_ID}, '2026-04-16T23:00:00Z', '2026-04-17T07:00:00Z', 480, 'sleep'),
        (${sameEndPrimary}, 'whoop', ${TEST_USER_ID}, '2026-04-12T22:00:00Z', '2026-04-13T06:00:00Z', 480, 'sleep'),
        (${sameEndAlternate}, 'apple_health', ${TEST_USER_ID}, '2026-04-13T00:30:00Z', '2026-04-13T06:00:00Z', 330, 'sleep')
    `);
    // The boundary-crossing in-bed member supplies onset evidence. A days:0
    // chart query must still see it even though its chart date is yesterday.
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_stage (session_id, stage, started_at, ended_at)
      VALUES (${boundaryEarly}, 'deep'::fitness.sleep_stage_name, '2026-04-14T06:00:00Z', '2026-04-14T06:30:00Z')
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.device_priority (provider_id, source_name_pattern, sleep_priority)
      VALUES
        ('apple_health', '%SyntheticDevice%', 4),
        ('apple_health', '%SyntheticDeviceLong%', 0)
      ON CONFLICT (provider_id, source_name_pattern)
      DO UPDATE SET sleep_priority = excluded.sleep_priority
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_session (
        id, provider_id, user_id, source_name, started_at, ended_at, duration_minutes, sleep_type
      ) VALUES
        (${devicePatternWinner}, 'apple_health', ${TEST_USER_ID}, 'SyntheticDeviceLong', '2026-04-20T22:00:00Z', '2026-04-21T06:00:00Z', 480, 'sleep'),
        (${devicePatternFallback}, 'whoop', ${TEST_USER_ID}, 'UnmatchedFallbackDevice', '2026-04-20T22:10:00Z', '2026-04-21T06:00:00Z', 470, 'sleep'),
        (${providerFallbackWinner}, 'whoop', ${TEST_USER_ID}, 'UnmatchedProviderFallback', '2026-04-22T22:00:00Z', '2026-04-23T06:00:00Z', 480, 'sleep'),
        (${providerFallbackAlternate}, 'apple_health', ${TEST_USER_ID}, 'UnmatchedProviderFallback', '2026-04-22T22:10:00Z', '2026-04-23T06:00:00Z', 470, 'sleep')
    `);
    sensorStore = await createClickHouseTestSleepEpisodeStore(context);
  }, 120_000);

  afterAll(async () => {
    await context?.cleanup();
  });

  it("authorizes chart callers by chart day, not wake date", async () => {
    const episodes = await listSleepEpisodes(sensorStore, {
      userId: TEST_USER_ID,
      startDate: null,
      endDate: today,
      profileTimezone: "UTC",
      dateBasis: "chart",
      access: { startDate: "2026-04-10", endDate: "2026-04-16", timezone: "UTC" },
    });

    const ids = episodes.map((episode) => episode.timing.selected_session_id);
    expect(ids).not.toContain(accessBefore);
    expect(ids).toContain(accessInside);
  });

  it("keeps stable identity and onset when a boundary-crossing pair is windowed", async () => {
    const allTime = await listSleepEpisodes(sensorStore, {
      userId: TEST_USER_ID,
      startDate: null,
      endDate: today,
      profileTimezone: "UTC",
      dateBasis: "chart",
    });
    const singleDay = await listSleepEpisodes(sensorStore, {
      userId: TEST_USER_ID,
      startDate: "2026-04-14",
      endDate: "2026-04-14",
      profileTimezone: "UTC",
      dateBasis: "chart",
    });

    const fromAllTime = allTime.find(
      (episode) => episode.timing.selected_session_id === boundaryLate,
    );
    const fromSingleDay = singleDay.find(
      (episode) => episode.timing.selected_session_id === boundaryLate,
    );
    expect(fromAllTime).toBeDefined();
    expect(fromSingleDay).toBeDefined();
    expect(fromSingleDay?.chartDate).toBe("2026-04-14");
    expect(fromSingleDay?.timing.sleep_onset).toEqual(fromAllTime?.timing.sleep_onset);
    expect(fromSingleDay?.timing.sleep_onset).toMatchObject({
      source_session_id: boundaryEarly,
      method: "first_asleep_stage",
    });
  });

  it("keeps an intersecting same-end alternate in Source Review", async () => {
    const nights = await listCanonicalSleepNights({
      sensorStore,
      userId: TEST_USER_ID,
      timezone: "UTC",
      endDate: today,
      days: null,
    });
    const night = nights.find((row) => row.date === "2026-04-12");

    expect(night?.selected_session_id).toBe(sameEndPrimary);
    expect(night?.overlapping_sessions.map((session) => session.session_id)).toContain(
      sameEndAlternate,
    );
    expect(
      night?.overlapping_sessions.find((session) => session.session_id === sameEndAlternate),
    ).toMatchObject({ provider_id: "apple_health", duration_minutes: 330 });
  });

  it("preserves sleep priority and provenance while correlating chart/control reads", async () => {
    const client = getClickHouseTestClient(context);
    const measuredStore = new LimitedActivitySensorStore(sensorStore);
    const chartState: ProcedureTiming = {
      path: "recovery.sleepAnalytics",
      timing: new TrpcTiming(),
      startedAt: Date.now(),
      isQuery: true,
    };
    const controlState: ProcedureTiming = {
      path: "sleep.stagesByDate",
      timing: new TrpcTiming(),
      startedAt: Date.now(),
      isQuery: true,
    };
    const [episodes, controlRows] = await Promise.all([
      activeProcedure.run(chartState, () =>
        listSleepEpisodes(measuredStore, {
          userId: TEST_USER_ID,
          startDate: "2026-04-20",
          endDate: "2026-04-23",
          profileTimezone: "UTC",
          dateBasis: "chart",
        }),
      ),
      activeProcedure.run(controlState, () =>
        measuredStore.query(z.object({ value: z.number() }), "SELECT 1 AS value"),
      ),
    ]);
    expect(controlRows).toEqual([{ value: 1 }]);
    expect(episodes.map((episode) => episode.timing.selected_session_id)).toEqual([
      devicePatternWinner,
      providerFallbackWinner,
    ]);
    expect(episodes[0]?.timing.source_session_ids).toEqual([
      devicePatternWinner,
      devicePatternFallback,
    ]);
    expect(episodes[1]?.timing.source_session_ids).toEqual([
      providerFallbackWinner,
      providerFallbackAlternate,
    ]);

    const chartQueryId = chartState.clickhouseReads?.[0]?.queryId;
    const controlQueryId = controlState.clickhouseReads?.[0]?.queryId;
    if (!chartQueryId) throw new Error("Timed chart read did not include its query ID");
    if (!controlQueryId) throw new Error("Timed control read did not include its query ID");
    expect(controlQueryId).not.toBe(chartQueryId);
    await client.command({ query: "SYSTEM FLUSH LOGS" });
    const queryLogSchema = z.object({
      query_id: z.string(),
      temporary_table_count: z.coerce.number().int().nonnegative(),
    });
    const queryLogs = await sensorStore.query(
      queryLogSchema,
      `SELECT query_id,
        arrayCount(table -> startsWith(table, '_temporary'), tables) AS temporary_table_count
      FROM system.query_log
      WHERE query_id IN ({chartId:String}, {controlId:String}) AND type = 'QueryFinish'`,
      { chartId: chartQueryId, controlId: controlQueryId },
    );
    expect(queryLogs).toHaveLength(2);
    const chartLog = queryLogs.find((row) => row.query_id === chartQueryId);
    const controlLog = queryLogs.find((row) => row.query_id === controlQueryId);
    expect(chartLog?.temporary_table_count).toBeGreaterThan(0);
    expect(chartLog?.temporary_table_count).toBeLessThanOrEqual(2);
    expect(controlLog?.temporary_table_count).toBe(0);
  });

  it.each(["chart", "wake"] as const)(
    "keeps access-scoped %s queries within the episode join budget and provider scope",
    async (dateBasis) => {
      let joinCount = 0;
      const measuredStore: Pick<ActivitySensorStore, "query"> = {
        async query(schema, query, params, options) {
          const plan = await sensorStore.query(
            z.object({ explain: z.string() }),
            `EXPLAIN PLAN ${query}`,
            params,
            options,
          );
          joinCount = plan.filter((row) => row.explain.includes("Join (JOIN ")).length;
          return sensorStore.query(schema, query, params, options);
        },
      };

      const episodes = await listSleepEpisodes(measuredStore, {
        userId: TEST_USER_ID,
        startDate: "2026-04-10",
        endDate: "2026-04-16",
        profileTimezone: "UTC",
        dateBasis,
        access: { startDate: "2026-04-10", endDate: "2026-04-16", timezone: "UTC" },
        providers: [dateBasis === "chart" ? "apple_health" : "whoop"],
      });
      const winnerId = dateBasis === "chart" ? boundaryEarly : boundaryLate;
      const alternateId = dateBasis === "chart" ? boundaryLate : boundaryEarly;
      const night = episodes.find((episode) => episode.timing.selected_session_id === winnerId);
      expect(night?.timing.selected_session_id).toBe(winnerId);
      if (dateBasis === "chart") {
        expect(night?.timing.sleep_onset).toMatchObject({
          source_session_id: boundaryEarly,
          method: "first_asleep_stage",
        });
      } else {
        expect(night?.timing.sleep_onset).toBeNull();
      }
      expect(night?.timing.source_session_ids).toContain(alternateId);

      expect(joinCount).toBeGreaterThan(0);
      expect(joinCount).toBeLessThanOrEqual(5);
    },
  );
});

/** Isolated account so the long transitive chain cannot change the fixtures above. */
describe("whole-island latest reconciliation", () => {
  const chainUser = "00000000-0000-4000-8200-000000000001";
  const chainOldest = "00000000-0000-4000-8300-000000000000";
  const chainSecond = "00000000-0000-4000-8300-000000000002";
  const chainInside = "00000000-0000-4000-8300-000000000024";
  const chainLast = "00000000-0000-4000-8300-000000000072";
  let context: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`
      INSERT INTO fitness.provider (id, name)
      VALUES ('apple_health', 'Apple Health'), ('whoop', 'WHOOP')
      ON CONFLICT DO NOTHING
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.provider_priority (provider_id, priority, sleep_priority)
      VALUES ('whoop', 1, 1), ('apple_health', 2, 2)
      ON CONFLICT (provider_id) DO UPDATE SET sleep_priority = excluded.sleep_priority
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.user_profile (id, name, email)
      VALUES (${chainUser}, 'Whole island user', 'whole-island@example.test')
      ON CONFLICT DO NOTHING
    `);
    // 73 hourly starts from Apr 11 08Z, each 14 hours long: every adjacent pair
    // overlaps by more than 80%, so early records carry membership and onset
    // forward into the requested window through a single overlap island.
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_session (
        id, provider_id, user_id, external_id, started_at, ended_at, duration_minutes, sleep_type
      )
      SELECT
        ('00000000-0000-4000-8300-' || lpad(n::text, 12, '0'))::uuid,
        CASE WHEN n = 72 THEN 'whoop' ELSE 'apple_health' END,
        ${chainUser},
        'transitive-' || n::text,
        timestamptz '2026-04-11 08:00:00+00' + make_interval(hours => n),
        timestamptz '2026-04-11 08:00:00+00' + make_interval(hours => n + 14),
        840,
        'sleep'
      FROM generate_series(0, 72) AS n
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_stage (id, session_id, stage, started_at, ended_at)
      VALUES (
        '00000000-0000-4000-8301-000000000000',
        ${chainOldest},
        'deep'::fitness.sleep_stage_name,
        '2026-04-11T08:30:00Z',
        '2026-04-11T09:00:00Z'
      )
    `);
    sensorStore = await createClickHouseTestSleepEpisodeStore(context);
  }, 120_000);

  afterAll(async () => {
    await context?.cleanup();
  });

  it("limits a whole-island chart to entitled chart days", async () => {
    const base = {
      userId: chainUser,
      startDate: null,
      endDate: "2026-04-18",
      profileTimezone: "UTC",
      dateBasis: "chart" as const,
    };
    const allTime = await listSleepEpisodes(sensorStore, base);
    const limited = await listSleepEpisodes(sensorStore, {
      ...base,
      access: { startDate: "2026-04-12", endDate: "2026-04-13", timezone: "UTC" },
    });

    expect(limited.length).toBeGreaterThan(0);
    const dates = limited.map((episode) => episode.chartDate);
    expect(dates.every((date) => date === "2026-04-12" || date === "2026-04-13")).toBe(true);
    expect(dates).not.toContain("2026-04-11");
    expect(dates).not.toContain("2026-04-14");
    expect(allTime.map((episode) => episode.chartDate)).toContain("2026-04-14");

    const memberIds = limited.flatMap((episode) => episode.timing.source_session_ids);
    expect(memberIds).toContain(chainInside);
    expect(memberIds).not.toContain(chainOldest);
    // The only staged chain member starts on Apr 11, outside the entitlement.
    expect(limited.every((episode) => episode.timing.sleep_onset === null)).toBe(true);
  });

  it("preserves wake-day authorization for non-chart readers", async () => {
    const access = { startDate: "2026-04-11", endDate: "2026-04-11", timezone: "UTC" };
    const base = {
      userId: chainUser,
      startDate: null,
      endDate: "2026-04-18",
      profileTimezone: "UTC",
    };
    const wake = await listSleepEpisodes(sensorStore, { ...base, access });
    const chart = await listSleepEpisodes(sensorStore, { ...base, dateBasis: "chart", access });

    expect(wake.length).toBeGreaterThan(0);
    expect(wake.every((episode) => episode.date === "2026-04-11")).toBe(true);
    const wakeIds = wake.flatMap((episode) => episode.timing.source_session_ids);
    expect(wakeIds).toContain(chainOldest);
    expect(wakeIds).not.toContain(chainSecond);
    expect(wake[0]?.timing.sleep_onset).toMatchObject({
      source_session_id: chainOldest,
      method: "first_asleep_stage",
    });

    // The chart day of a later chain member is still Apr 11, but its wake date
    // is Apr 12: only the chart reader may reconcile it into the same night.
    const chartIds = chart.flatMap((episode) => episode.timing.source_session_ids);
    expect(chart.every((episode) => episode.chartDate === "2026-04-11")).toBe(true);
    expect(chartIds).toContain(chainSecond);
    expect(chartIds.length).toBeGreaterThan(wakeIds.length);
  });

  // Defect 1: a single recent chart night drops the old onset evidence that
  // Latest keeps through the whole overlap island. The chart and Latest reads
  // must produce the same identity, onset source and source IDs.
  it("keeps a recent chart night identical to Latest across the whole overlap island", async () => {
    const repo = new SleepRepository(context.db, chainUser, "UTC", undefined, sensorStore);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-04-28T12:00:00.000Z"));
    try {
      const chart = await repo.list(0, "2026-04-14");
      const latest = await repo.getLatest();

      const fromChart = chart.find((night) => night.selected_session_id === chainLast);
      expect(fromChart).toBeDefined();
      expect(latest).not.toBeNull();
      expect(latest?.selected_session_id).toBe(chainLast);

      expect(fromChart?.date).toBe("2026-04-14");
      expect(fromChart?.date).toBe(latest?.date);
      expect(fromChart?.source_session_ids).toEqual(latest?.source_session_ids);
      expect(fromChart?.source_session_ids).toContain(chainOldest);
      expect(fromChart?.sleep_onset).toEqual(latest?.sleep_onset);
      expect(fromChart?.sleep_onset).toMatchObject({
        source_session_id: chainOldest,
        method: "first_asleep_stage",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // Defect 2: a chart range ending at the first chain day cuts the overlap
  // island at its upper edge and manufactures an old Apr 11 winner. Wider
  // All-Time history selects the later WHOOP member instead, leaving Apr 11
  // empty. Both the single-day and All-Time historical reads must agree.
  it.each([0, null] as const)(
    "does not manufacture a phantom Apr 11 winner at the %s-day upper edge",
    async (days) => {
      const repo = new SleepRepository(context.db, chainUser, "UTC", undefined, sensorStore);
      const wide = await repo.list(null, "2026-04-18");
      const atEdge = await repo.list(days, "2026-04-11");

      const wideApr11 = wide.filter((night) => night.date === "2026-04-11");
      const edgeApr11 = atEdge.filter((night) => night.date === "2026-04-11");
      expect(wideApr11).toEqual([]);
      expect(wide.map((night) => night.selected_session_id)).toContain(chainLast);
      expect(edgeApr11).toEqual(wideApr11);
    },
  );
});
