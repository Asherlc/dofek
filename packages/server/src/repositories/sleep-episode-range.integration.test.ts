import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createClickHouseTestSleepEpisodeStore } from "../routers/clickhouse-integration-test-helpers.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { listCanonicalSleepNights } from "./clickhouse-sleep-repository.ts";
import { listSleepEpisodes } from "./sleep-episode-analysis.ts";

const boundaryEarly = "00000000-0000-4000-8000-000000008101";
const boundaryLate = "00000000-0000-4000-8000-000000008102";
const accessBefore = "00000000-0000-4000-8000-000000008103";
const accessInside = "00000000-0000-4000-8000-000000008104";
const sameEndPrimary = "00000000-0000-4000-8000-000000008105";
const sameEndAlternate = "00000000-0000-4000-8000-000000008106";

const today = "2026-04-18";

/**
 * Real-engine regressions for chart authorization and range stability. The
 * reconciler must keep padded membership before grouping, apply account access
 * on the UTC-06 chart day for chart callers, and retain alternate members so
 * Source Review can still show the shorter record.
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
});

/** Isolated account so the long transitive chain cannot change the fixtures above. */
describe("whole-island latest reconciliation", () => {
  const chainUser = "00000000-0000-4000-8200-000000000001";
  const chainOldest = "00000000-0000-4000-8300-000000000000";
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

  it("retains transitive older members and onset while standard padding drops them", async () => {
    const base = {
      userId: chainUser,
      endDate: "2026-04-18",
      profileTimezone: "UTC",
      dateBasis: "chart" as const,
    };
    const whole = await listSleepEpisodes(sensorStore, {
      ...base,
      startDate: "2026-04-14",
      keepWholeIslands: true,
    });
    const allTime = await listSleepEpisodes(sensorStore, { ...base, startDate: null });
    const padded = await listSleepEpisodes(sensorStore, { ...base, startDate: "2026-04-14" });

    const fromWhole = whole.find((episode) => episode.timing.selected_session_id === chainLast);
    const fromAllTime = allTime.find((episode) => episode.timing.selected_session_id === chainLast);
    const fromPadded = padded.find((episode) => episode.timing.selected_session_id === chainLast);
    expect(fromWhole).toBeDefined();
    expect(fromAllTime).toBeDefined();
    expect(fromPadded).toBeDefined();

    expect(fromWhole?.timing.source_session_ids).toEqual(fromAllTime?.timing.source_session_ids);
    expect(fromWhole?.timing.source_session_ids).toContain(chainOldest);
    expect(fromWhole?.chartDate).toBe(fromAllTime?.chartDate);
    expect(fromWhole?.timing.sleep_onset).toEqual(fromAllTime?.timing.sleep_onset);
    expect(fromWhole?.timing.sleep_onset).toMatchObject({
      source_session_id: chainOldest,
      method: "first_asleep_stage",
    });

    expect(fromPadded?.timing.source_session_ids).not.toContain(chainOldest);
    expect(fromPadded?.timing.sleep_onset).toBeNull();
  });
});
