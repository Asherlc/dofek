import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import {
  createClickHouseTestSleepEpisodeStore,
  executeClickHouseTestCommand,
} from "../routers/clickhouse-integration-test-helpers.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { listSleepEpisodes } from "./sleep-episode-analysis.ts";

const foreignUser = "00000000-0000-4000-8000-000000007001";
const appleSession = "00000000-0000-4000-8000-000000007101";
const whoopSession = "00000000-0000-4000-8000-000000007102";
const polarSession = "00000000-0000-4000-8000-000000007103";
const bareSession = "00000000-0000-4000-8000-000000007104";
const foreignSession = "00000000-0000-4000-8000-000000007105";
const distantSession = "00000000-0000-4000-8000-000000007106";
const range = { startDate: "2026-04-10", endDate: "2026-04-14", profileTimezone: "UTC" };

describe("listSleepEpisodes sleep onset evidence", () => {
  let context: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    context = await setupTestDatabase();
    const clickhouse = (query: string) => executeClickHouseTestCommand(context, query);
    await context.db.execute(sql`
      INSERT INTO fitness.user_profile (id, name, email) VALUES
        (${foreignUser}, 'Other sleep user', 'other-sleep@example.test')
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.provider (id, name)
      VALUES ('apple_health', 'Apple Health'), ('polar', 'Polar'), ('whoop', 'WHOOP')
      ON CONFLICT DO NOTHING
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.provider_priority (provider_id, priority, sleep_priority)
      VALUES ('apple_health', 1, 1), ('whoop', 50, 50), ('polar', 90, 90)
      ON CONFLICT (provider_id) DO UPDATE SET sleep_priority = excluded.sleep_priority
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_session (
        id, provider_id, user_id, external_id, started_at, ended_at, duration_minutes, sleep_type
      ) VALUES
        (${appleSession}, 'apple_health', ${TEST_USER_ID}, 'in-bed-only', '2026-04-10T22:30:00Z', '2026-04-11T07:00:00Z', 510, 'sleep'),
        (${whoopSession}, 'whoop', ${TEST_USER_ID}, 'staged', '2026-04-10T23:20:00Z', '2026-04-11T06:50:00Z', 450, 'sleep'),
        (${polarSession}, 'polar', ${TEST_USER_ID}, 'detected', '2026-04-12T23:00:00Z', '2026-04-13T07:00:00Z', 460, 'sleep'),
        (${bareSession}, 'apple_health', ${TEST_USER_ID}, 'bare-start', '2026-04-14T23:00:00Z', NULL, NULL, 'sleep'),
        (${foreignSession}, 'whoop', ${foreignUser}, 'foreign-staged', '2026-04-10T23:05:00Z', '2026-04-11T07:05:00Z', 480, 'sleep'),
        (${distantSession}, 'whoop', ${TEST_USER_ID}, 'distant-staged', '2026-04-20T23:00:00Z', '2026-04-21T07:00:00Z', 480, 'sleep')
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.sleep_stage (id, session_id, stage, started_at, ended_at) VALUES
        ('00000000-0000-4000-8000-000000007111', ${whoopSession}, 'awake'::fitness.sleep_stage_name, '2026-04-10T23:00:00Z', '2026-04-10T23:10:00Z'),
        ('00000000-0000-4000-8000-000000007112', ${whoopSession}, 'deep'::fitness.sleep_stage_name, '2026-04-10T23:22:00Z', '2026-04-10T23:22:00Z'),
        ('00000000-0000-4000-8000-000000007113', ${whoopSession}, 'deep'::fitness.sleep_stage_name, '2026-04-10T23:35:00Z', '2026-04-10T23:50:00Z'),
        ('00000000-0000-4000-8000-000000007114', ${whoopSession}, 'light'::fitness.sleep_stage_name, '2026-04-10T23:50:00Z', '2026-04-11T00:30:00Z'),
        ('00000000-0000-4000-8000-000000007115', ${whoopSession}, 'rem'::fitness.sleep_stage_name, '2026-04-11T00:30:00Z', '2026-04-11T01:00:00Z'),
        ('00000000-0000-4000-8000-000000007116', ${whoopSession}, 'light'::fitness.sleep_stage_name, '2026-04-11T06:55:00Z', '2026-04-11T07:05:00Z'),
        ('00000000-0000-4000-8000-000000007117', ${foreignSession}, 'deep'::fitness.sleep_stage_name, '2026-04-10T23:15:00Z', '2026-04-10T23:30:00Z'),
        ('00000000-0000-4000-8000-000000007118', ${distantSession}, 'deep'::fitness.sleep_stage_name, '2026-04-20T23:10:00Z', '2026-04-20T23:30:00Z')
    `);
    sensorStore = await createClickHouseTestSleepEpisodeStore(context);
    // A deleted earlier stage must never supply evidence.
    await clickhouse(`
      INSERT INTO postgres_fitness.sleep_stage
        (id, session_id, stage, started_at, ended_at, created_at, _peerdb_is_deleted)
      VALUES (
        '00000000-0000-4000-8000-000000007119', '${whoopSession}', 'deep',
        '2026-04-10 23:25:00', '2026-04-10 23:30:00', '2026-04-10 23:30:00', 1
      )
    `);
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  async function episodes(input: Partial<typeof range> & { providers?: string[] } = {}) {
    return listSleepEpisodes(sensorStore, { userId: TEST_USER_ID, ...range, ...input });
  }

  it("uses the earliest recorded asleep stage of a non-Polar member without changing the in-bed summary winner", async () => {
    const byDate = new Map((await episodes()).map((episode) => [episode.date, episode]));

    expect(byDate.get("2026-04-11")?.timing.source_provider).toBe("apple_health");
    expect(byDate.get("2026-04-11")?.timing.sleep_onset).toEqual({
      timestamp: "2026-04-10T23:35:00Z",
      method: "first_asleep_stage",
      source_session_id: whoopSession,
      source_provider: "whoop",
      // WHOOP stores time asleep (time in bed minus wake), so stage evidence carries it.
      duration_minutes: 450,
    });
    expect(byDate.get("2026-04-13")?.timing.sleep_onset).toEqual({
      timestamp: "2026-04-12T23:00:00Z",
      method: "provider_detected",
      source_session_id: polarSession,
      source_provider: "polar",
      duration_minutes: 460,
    });
  });

  it("does not use another account's staged session as evidence", async () => {
    const episode = (await episodes()).find(({ date }) => date === "2026-04-11");
    expect(episode?.timing.sleep_onset).toMatchObject({
      timestamp: "2026-04-10T23:35:00Z",
      source_session_id: whoopSession,
    });
  });

  it("respects provider selection when choosing onset evidence", async () => {
    const episode = (await episodes({ providers: ["apple_health"] })).find(
      ({ date }) => date === "2026-04-11",
    );
    expect(episode?.timing.source_provider).toBe("apple_health");
    expect(episode?.timing.sleep_onset).toBeNull();
  });

  it("keeps evidence inside the requested date range", async () => {
    const result = await episodes();
    expect(result.map(({ date }) => date)).toEqual(["2026-04-11", "2026-04-13", "2026-04-14"]);
    expect(
      result.some(({ timing }) => timing.sleep_onset?.source_session_id === distantSession),
    ).toBe(false);
  });

  it("leaves onset null for a session with no end and no stages", async () => {
    const episode = (await episodes()).find(({ date }) => date === "2026-04-14");
    expect(episode?.timing.sleep_onset).toBeNull();
  });
});
