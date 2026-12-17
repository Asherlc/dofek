import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { persistClimbingLogEntries } from "../../../../src/db/climbing-log-sync.ts";
import { activity } from "../../../../src/db/schema/activity.ts";
import { climb, climbingAttempt, climbingLogEntry } from "../../../../src/db/schema/climbing.ts";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { ensureProvider } from "../../../../src/db/tokens.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { Activity } from "../models/activity.ts";
import { activityRouter } from "../routers/activity.ts";
import { activitySensorRotationRouter } from "../routers/activity-sensor-rotation.ts";
import {
  createClickHouseTestActivitySensorReaderStore,
  getClickHouseTestClient,
} from "../routers/clickhouse-integration-test-helpers.ts";
import { ghostSessionsRouter } from "../routers/ghost-sessions.ts";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import { router } from "../trpc.ts";
import {
  ActivityRepository,
  type ActivitySensorStore,
  type ActivitySensorWindowRequests,
} from "./activity-repository.ts";

const wiringRouter = router({
  activity: activityRouter,
  activitySensorRotation: activitySensorRotationRouter,
  ghostSessions: ghostSessionsRouter,
});

describe("ActivityRepository detail source-tree evidence", () => {
  let context: TestContext;
  const groupId = "91000000-0000-4000-8000-000000000001";
  const recordingId = "91000000-0000-4000-8000-000000000002";
  const stravaId = "91000000-0000-4000-8000-000000000003";
  const stravaHealthId = "91000000-0000-4000-8000-000000000004";
  const garminHealthId = "91000000-0000-4000-8000-000000000005";
  const removedGroupId = "91000000-0000-4000-8000-000000000006";
  const removedId = "91000000-0000-4000-8000-000000000007";

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('garmin', 'Garmin'), ('strava', 'Strava'), ('apple_health', 'Apple Health')
      ON CONFLICT (id) DO NOTHING`);
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
        started_at, ended_at, source_name, raw, provider_absent_at)
      VALUES
      (${recordingId}, ${groupId}, ${TEST_USER_ID}, 'garmin', 'source-tree-recording', 'cycling', 'cycling',
        '2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z', 'Garmin Edge 530', '{}', NULL),
      (${stravaId}, ${groupId}, ${TEST_USER_ID}, 'strava', 'source-tree-strava', 'cycling', 'cycling',
        '2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z', 'Garmin Edge 530', '{}', NULL),
      (${stravaHealthId}, ${groupId}, ${TEST_USER_ID}, 'apple_health', 'source-tree-strava-health', 'cycling', 'cycling',
        '2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z', 'Strava', '{"sourceBundle":"com.strava.strava"}', NULL),
      (${garminHealthId}, ${groupId}, ${TEST_USER_ID}, 'apple_health', 'source-tree-garmin-health', 'cycling', 'cycling',
        '2026-10-01T10:00:00Z', '2026-10-01T11:00:00Z', 'Garmin Connect', '{"sourceBundle":"com.garmin.connect.mobile"}', NULL),
      (${removedId}, ${removedGroupId}, ${TEST_USER_ID}, 'strava', 'source-tree-removed', 'cycling', 'cycling',
        '2026-10-02T10:00:00Z', '2026-10-02T11:00:00Z', NULL, '{}', '2026-10-03T10:00:00Z')`);
  });
  afterAll(async () => {
    await context?.cleanup();
  });

  it("hydrates explicit branching ancestry and exact member source metadata from PostgreSQL", async () => {
    const row = await new ActivityRepository(context.db, TEST_USER_ID, "UTC").findById(groupId);
    expect(row?.origin_evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          upstreamMemberActivityId: recordingId,
          downstreamMemberActivityId: stravaId,
        }),
        expect.objectContaining({
          upstreamMemberActivityId: stravaId,
          downstreamMemberActivityId: stravaHealthId,
        }),
        expect.objectContaining({
          upstreamMemberActivityId: recordingId,
          downstreamMemberActivityId: garminHealthId,
        }),
      ]),
    );
    if (!row) throw new Error("Expected source-tree detail row");
    const detail = new Activity(row, (provider) => ({
      name: provider,
      activityUrl: (externalId) => `https://${provider}.example.test/activities/${externalId}`,
    })).toDetail();
    expect(detail.sourceTree).toMatchObject({
      primary: {
        id: recordingId,
        providerId: "garmin",
        sourceName: "Garmin Edge 530",
        label: "Garmin Edge 530",
        url: "https://garmin.example.test/activities/source-tree-recording",
        children: [
          { id: garminHealthId, providerId: "apple_health", sourceName: null, children: [] },
          {
            id: stravaId,
            providerId: "strava",
            url: "https://strava.example.test/activities/source-tree-strava",
            children: [
              { id: stravaHealthId, providerId: "apple_health", sourceName: null, children: [] },
            ],
          },
        ],
      },
      otherSources: [],
    });
  });

  it("returns explicit empty evidence for a fully removed source and suppresses its detail link", async () => {
    const row = await new ActivityRepository(context.db, TEST_USER_ID, "UTC").findById(
      removedGroupId,
    );
    expect(row?.origin_evidence).toEqual([]);
    if (!row) throw new Error("Expected removed detail row");
    const detail = new Activity(row, () => ({
      name: "Strava",
      activityUrl: () => "https://strava.example.test/removed",
    })).toDetail();
    expect(detail.sourceTree).toMatchObject({
      primary: null,
      otherSources: [
        {
          id: removedId,
          providerId: "strava",
          url: null,
          description: expect.stringContaining("Removed from provider"),
          children: [],
        },
      ],
    });
  });
});

describe("ActivityRepository FIT recovery provenance", () => {
  let context: TestContext;
  const otherUserId = "81000000-0000-4000-8000-000000000001";
  const recoveredGroupId = "81000000-0000-4000-8000-000000000010";
  const recoveredPrimaryId = "81000000-0000-4000-8000-000000000011";
  const recoveredSecondaryId = "81000000-0000-4000-8000-000000000012";
  const deletedGroupId = "81000000-0000-4000-8000-000000000020";
  const deletedPrimaryId = "81000000-0000-4000-8000-000000000021";
  const deletedSecondaryId = "81000000-0000-4000-8000-000000000022";
  const absentSecondaryId = "81000000-0000-4000-8000-000000000023";
  const cleanGroupId = "81000000-0000-4000-8000-000000000030";
  const cleanActivityId = "81000000-0000-4000-8000-000000000031";
  const otherGroupId = "81000000-0000-4000-8000-000000000040";
  const otherActivityId = "81000000-0000-4000-8000-000000000041";

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${otherUserId}, 'FIT Recovery Other User')`);
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('fit_recovery_test', 'FIT Recovery Test')`);
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
       started_at, ended_at, fit_recovery_error, raw, provider_absent_at, deleted_at)
      VALUES
      (${recoveredPrimaryId}, ${recoveredGroupId}, ${TEST_USER_ID}, 'fit_recovery_test', 'recovered-primary', 'cycling', 'cycling',
       '2026-10-10T10:00:00Z', '2026-10-10T11:00:00Z', NULL, '{}', NULL, NULL),
      (${recoveredSecondaryId}, ${recoveredGroupId}, ${TEST_USER_ID}, 'fit_recovery_test', 'recovered-secondary', 'cycling', 'cycling',
       '2026-10-10T10:00:00Z', '2026-10-10T11:00:00Z', 'native decode detail', '{}', NULL, NULL),
      (${deletedPrimaryId}, ${deletedGroupId}, ${TEST_USER_ID}, 'fit_recovery_test', 'deleted-primary', 'cycling', 'cycling',
       '2026-10-11T10:00:00Z', '2026-10-11T11:00:00Z', NULL, '{}', NULL, NULL),
      (${deletedSecondaryId}, ${deletedGroupId}, ${TEST_USER_ID}, 'fit_recovery_test', 'deleted-secondary', 'cycling', 'cycling',
       '2026-10-11T10:00:00Z', '2026-10-11T11:00:00Z', 'stale deleted marker', '{}', NULL, now()),
      (${absentSecondaryId}, ${deletedGroupId}, ${TEST_USER_ID}, 'fit_recovery_test', 'absent-secondary', 'cycling', 'cycling',
       '2026-10-11T10:00:00Z', '2026-10-11T11:00:00Z', 'provider absent marker', '{}', now(), NULL),
      (${cleanActivityId}, ${cleanGroupId}, ${TEST_USER_ID}, 'fit_recovery_test', 'clean', 'cycling', 'cycling',
       '2026-10-12T10:00:00Z', '2026-10-12T11:00:00Z', NULL, '{}', NULL, NULL),
      (${otherActivityId}, ${otherGroupId}, ${otherUserId}, 'fit_recovery_test', 'other-user', 'cycling', 'cycling',
       '2026-10-13T10:00:00Z', '2026-10-13T11:00:00Z', 'foreign marker', '{}', NULL, NULL)`);
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  it("shows a warning for a recovered secondary member but ignores deleted and foreign members", async () => {
    const repository = new ActivityRepository(context.db, TEST_USER_ID, "UTC");
    const recovered = await repository.findById(recoveredGroupId);
    const deleted = await repository.findById(deletedGroupId);
    const clean = await repository.findById(cleanGroupId);

    if (!recovered || !deleted || !clean) throw new Error("Expected activity detail rows");
    const detail = new Activity(recovered, () => undefined).toDetail();
    expect(detail.fitRecoveryWarning).toBe(
      "Some activity data could not be recovered from the original file. The available data was imported; this activity may be incomplete.",
    );
    expect(new Activity(deleted, () => undefined).toDetail().fitRecoveryWarning).toBeNull();
    expect(new Activity(clean, () => undefined).toDetail().fitRecoveryWarning).toBeNull();
    expect(await repository.findById(otherGroupId)).toBeNull();
  });
});

describe("ActivityRepository climbing log unlinking", () => {
  let context: TestContext;
  beforeAll(async () => {
    context = await setupTestDatabase();
    await ensureProvider(
      context.db,
      "climbing_log_delete",
      "Climbing log deletion",
      undefined,
      TEST_USER_ID,
    );
  });
  afterAll(async () => {
    await context.cleanup();
  });
  afterEach(async () => {
    await context.db
      .delete(climbingLogEntry)
      .where(eq(climbingLogEntry.providerId, "climbing_log_delete"));
    await context.db.delete(climb).where(eq(climb.providerId, "climbing_log_delete"));
    await context.db.delete(activity).where(eq(activity.providerId, "climbing_log_delete"));
  });
  async function seed(key: string) {
    const [parent] = await context.db
      .insert(activity)
      .values({
        userId: TEST_USER_ID,
        providerId: "climbing_log_delete",
        externalId: key,
        canonicalType: "hiking",
        providerType: "hike",
        startedAt: new Date("2026-10-01T12:00:00Z"),
      })
      .returning();
    if (!parent?.groupId) throw new Error("Expected activity group");
    const result = await persistClimbingLogEntries(context.db, {
      userId: TEST_USER_ID,
      providerId: "climbing_log_delete",
      entries: [
        {
          externalId: key,
          activityId: parent.id,
          climbedOn: "2026-10-01",
          discipline: "mountaineering",
          climb: { externalId: `summit:${key}`, kind: "summit" },
          attempts: [{ scope: "climb", sourceResult: "completed" }],
        },
      ],
    });
    const id = result.logEntryIds[0];
    if (!id) throw new Error("Expected log");
    const attempts = await context.db
      .select()
      .from(climbingAttempt)
      .where(eq(climbingAttempt.climbingLogEntryId, id));
    return { parent, id, attempts };
  }
  it.each(["single", "bulk"])(
    "unlinks logs without losing source dates or attempts on %s deletion",
    async (mode) => {
      const first = await seed(`delete:${mode}:one`);
      const second = await seed(`delete:${mode}:two`);
      await context.db.transaction(async (tx) => {
        const repo = new ActivityRepository(tx, TEST_USER_ID, "UTC");
        if (mode === "single") await repo.delete(first.parent.groupId ?? first.parent.id);
        else
          await repo.bulkDelete([
            first.parent.groupId ?? first.parent.id,
            second.parent.groupId ?? second.parent.id,
          ]);
      });
      expect(
        await context.db.select().from(climbingLogEntry).where(eq(climbingLogEntry.id, first.id)),
      ).toEqual([expect.objectContaining({ activityId: null, climbedOn: "2026-10-01" })]);
      expect(
        await context.db
          .select()
          .from(climbingAttempt)
          .where(eq(climbingAttempt.climbingLogEntryId, first.id)),
      ).toEqual(first.attempts);
      expect(
        (
          await context.db.select().from(climbingLogEntry).where(eq(climbingLogEntry.id, second.id))
        )[0]?.activityId,
      ).toBe(mode === "bulk" ? null : second.parent.id);
    },
  );
  it("rolls back the activity deletion and log unlink together", async () => {
    const fixture = await seed("rollback");
    await expect(
      context.db.transaction(async (tx) => {
        await new ActivityRepository(tx, TEST_USER_ID, "UTC").delete(
          fixture.parent.groupId ?? fixture.parent.id,
        );
        throw new Error("Rollback fixture");
      }),
    ).rejects.toThrow("Rollback fixture");
    expect(
      await context.db.select().from(climbingLogEntry).where(eq(climbingLogEntry.id, fixture.id)),
    ).toEqual([
      expect.objectContaining({ activityId: fixture.parent.id, climbedOn: "2026-10-01" }),
    ]);
    expect(
      (await context.db.select().from(activity).where(eq(activity.id, fixture.parent.id)))[0]
        ?.deletedAt,
    ).toBeNull();
  });
});

describe("ActivityRepository exact-range search", () => {
  let testContext: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('mcp_search_test', 'MCP Search Test', ${TEST_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            provider_id, user_id, external_id, canonical_type, provider_type, started_at, ended_at, name
          ) VALUES
          ('mcp_search_test', ${TEST_USER_ID}, 'before', 'cycling', 'cycling',
            '2026-05-09T22:59:59Z', '2026-05-09T23:59:59Z', 'Boundary Ride Before'),
          ('mcp_search_test', ${TEST_USER_ID}, 'first', 'cycling', 'cycling',
            '2026-05-10T00:00:00Z', '2026-05-10T01:00:00Z', 'Boundary Ride First'),
          ('mcp_search_test', ${TEST_USER_ID}, 'matching', 'cycling', 'cycling',
            '2026-05-18T23:00:00Z', '2026-05-18T23:30:00Z', 'Evening Ride'),
          ('mcp_search_test', ${TEST_USER_ID}, 'other', 'walking', 'walking',
            '2026-05-18T12:00:00Z', '2026-05-18T12:30:00Z', 'Lunch Walk'),
          ('mcp_search_test', ${TEST_USER_ID}, 'after', 'cycling', 'cycling',
            '2026-05-19T00:00:00Z', '2026-05-19T01:00:00Z', 'Boundary Ride After'),
          ('mcp_search_test', ${TEST_USER_ID}, 'percent-literal', 'running', 'running',
            '2026-06-01T08:00:00Z', '2026-06-01T09:00:00Z', '50% Effort'),
          ('mcp_search_test', ${TEST_USER_ID}, 'percent-other', 'running', 'running',
            '2026-06-01T10:00:00Z', '2026-06-01T11:00:00Z', '500 Effort'),
          ('mcp_search_test', ${TEST_USER_ID}, 'underscore-literal', 'running', 'running',
            '2026-06-01T12:00:00Z', '2026-06-01T13:00:00Z', 'Leg_day Run'),
          ('mcp_search_test', ${TEST_USER_ID}, 'underscore-other', 'running', 'running',
            '2026-06-01T14:00:00Z', '2026-06-01T15:00:00Z', 'Leg-day Run'),
          ('mcp_search_test', ${TEST_USER_ID}, 'backslash-literal', 'running', 'running',
            '2026-06-01T16:00:00Z', '2026-06-01T17:00:00Z', 'Trail\\Run'),
          ('mcp_search_test', ${TEST_USER_ID}, 'backslash-other', 'running', 'running',
            '2026-06-01T18:00:00Z', '2026-06-01T19:00:00Z', 'TrailRun')`,
    );
    // Exact-range serving reads canonical display facts from the final analytics
    // projection. Seed those rows directly into the reader fixture so the suite
    // exercises retrieval/pagination without rebuilding the whole model.
    const seededActivities = await executeWithSchema(
      testContext.db,
      z.object({
        group_id: z.string(),
        member_activity_ids: z.array(z.string()),
        canonical_type: z.string(),
        name: z.string().nullable(),
        started_at: z.string(),
        ended_at: z.string().nullable(),
      }),
      sql`SELECT a.group_id::text AS group_id,
              g.member_activity_ids::text[] AS member_activity_ids,
              a.canonical_type AS canonical_type, a.name AS name,
              a.started_at::text AS started_at, a.ended_at::text AS ended_at
          FROM fitness.activity a
          JOIN fitness.v_activity_group g
            ON g.id = a.group_id AND g.user_id = a.user_id
          WHERE a.provider_id = 'mcp_search_test'`,
    );
    sensorStore = await createClickHouseTestActivitySensorReaderStore(testContext);
    await getClickHouseTestClient(testContext).insert({
      table: "analytics.deduped_activities",
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
      values: seededActivities.map((row) => ({
        activity_id: row.group_id,
        user_id: TEST_USER_ID,
        canonical_type: row.canonical_type,
        provider_type: row.canonical_type,
        provider_id: "mcp_search_test",
        started_at: row.started_at,
        ended_at: row.ended_at,
        name: row.name,
        timezone: "UTC",
        local_time_source: "unknown",
        source_providers: ["mcp_search_test"],
        member_activity_ids: row.member_activity_ids,
        active_member_activity_ids: row.member_activity_ids,
      })),
    });
  }, 60_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("applies both inclusive date boundaries before filtering, counting, and limiting", async () => {
    const repository = new ActivityRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      undefined,
      sensorStore,
    );
    const rangeItems = await repository.listRange("2026-05-10", "2026-05-18");

    expect(rangeItems.map((item) => item.name)).toEqual([
      "Evening Ride",
      "Lunch Walk",
      "Boundary Ride First",
    ]);

    const result = await repository.search({
      startDate: "2026-05-10",
      endDate: "2026-05-18",
      query: "ride",
      limit: 1,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.name).toBe("Evening Ride");
    expect(result.totalCount).toBe(2);

    const walkingItems = await repository.listRange("2026-05-10", "2026-05-18", ["walking"]);
    expect(walkingItems.map((item) => item.name)).toEqual(["Lunch Walk"]);

    const allItems = await repository.listRange("2026-05-10", "2026-05-18", []);
    expect(allItems).toHaveLength(3);

    const emptyResult = await repository.search({
      startDate: "2027-05-10",
      endDate: "2027-05-18",
      limit: 1,
    });
    expect(emptyResult).toEqual({ items: [], totalCount: 0, nextCursor: null });
  });

  it.each([
    ["50%", "50% Effort"],
    ["Leg_day", "Leg_day Run"],
    ["Trail\\Run", "Trail\\Run"],
  ])("matches ILIKE metacharacters literally in %s", async (query, expectedName) => {
    const repository = new ActivityRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      undefined,
      sensorStore,
    );

    const result = await repository.search({
      startDate: "2026-06-01",
      endDate: "2026-06-01",
      query,
      limit: 10,
    });

    expect(result.items.map((item) => item.name)).toEqual([expectedName]);
    expect(result.totalCount).toBe(1);
  });
});

const RESOLUTION_GROUP_ID = "70000000-0000-4000-8000-000000000001";
const RESOLUTION_MEMBER_ID = "70000000-0000-4000-8000-000000000002";
const RESOLUTION_SECOND_MEMBER_ID = "70000000-0000-4000-8000-000000000003";
const RESOLUTION_ALIAS_ID = "70000000-0000-4000-8000-000000000004";
const OTHER_USER_ID = "70000000-0000-4000-8000-000000000005";
const OTHER_GROUP_ID = "70000000-0000-4000-8000-000000000006";
const OTHER_MEMBER_ID = "70000000-0000-4000-8000-000000000007";
const OTHER_ALIAS_ID = "70000000-0000-4000-8000-000000000008";
const ABSENT_DELETED_MEMBER_ID = "70000000-0000-4000-8000-000000000009";
const ABSENT_GROUP_ID = "70000000-0000-4000-8000-000000000010";
const ABSENT_GENERIC_MEMBER_ID = "70000000-0000-4000-8000-000000000011";
const ABSENT_UNREFINED_MEMBER_ID = "70000000-0000-4000-8000-000000000012";
const ABSENT_REFINED_MEMBER_ID = "70000000-0000-4000-8000-000000000013";
const ABSENT_WINNER_MEMBER_ID = "70000000-0000-4000-8000-000000000014";
const ABSENT_ALIAS_ID = "70000000-0000-4000-8000-000000000016";
const ABSENT_EXERCISE_ID = "70000000-0000-4000-8000-000000000017";
const ABSENT_INCOMPLETE_EXERCISE_ID = "70000000-0000-4000-8000-000000000018";

describe("ActivityRepository stable activity id resolution", () => {
  let testContext: TestContext;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('activity_resolution_test', 'Activity Resolution Test', ${TEST_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name)
          VALUES (${OTHER_USER_ID}, 'Activity Resolution Other User')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('activity_resolution_other', 'Activity Resolution Other', ${OTHER_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
            started_at, ended_at, name
          ) VALUES
          (
            ${RESOLUTION_MEMBER_ID}, ${RESOLUTION_GROUP_ID}, 'activity_resolution_test',
            ${TEST_USER_ID}, 'member-1', 'cycling', 'ride',
            '2026-08-01T10:00:00Z', '2026-08-01T11:00:00Z', 'Stable Group Ride'
          ),
          (
            ${RESOLUTION_SECOND_MEMBER_ID}, ${RESOLUTION_GROUP_ID}, 'activity_resolution_test',
            ${TEST_USER_ID}, 'member-2', 'cycling', 'cycling',
            '2026-08-01T10:00:00Z', '2026-08-01T11:00:00Z', 'Stable Group Ride'
          )`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_group (id, user_id, anchor_activity_id)
          VALUES (${RESOLUTION_ALIAS_ID}, ${TEST_USER_ID}, NULL)`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_group_alias (alias_id, group_id, user_id, reason)
          VALUES (${RESOLUTION_ALIAS_ID}, ${RESOLUTION_GROUP_ID}, ${TEST_USER_ID}, 'merge')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
            started_at, ended_at, name
          ) VALUES (
            ${OTHER_MEMBER_ID}, ${OTHER_GROUP_ID}, 'activity_resolution_other', ${OTHER_USER_ID},
            'other-member', 'running', 'running', '2026-08-02T10:00:00Z',
            '2026-08-02T11:00:00Z', 'Other User Run'
          )`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_group (id, user_id, anchor_activity_id)
          VALUES (${OTHER_ALIAS_ID}, ${OTHER_USER_ID}, NULL)`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_group_alias (alias_id, group_id, user_id, reason)
          VALUES (${OTHER_ALIAS_ID}, ${OTHER_GROUP_ID}, ${OTHER_USER_ID}, 'merge')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES
            ('activity_resolution_absent_generic', 'Absent Generic', ${TEST_USER_ID}),
            ('activity_resolution_absent_unrefined', 'Absent Unrefined', ${TEST_USER_ID}),
            ('activity_resolution_absent_refined', 'Absent Refined', ${TEST_USER_ID}),
            ('activity_resolution_absent_winner', 'Absent Winner', ${TEST_USER_ID}),
            ('activity_resolution_absent_deleted', 'Absent Deleted', ${TEST_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider_priority (provider_id, priority)
          VALUES
            ('activity_resolution_absent_generic', 90),
            ('activity_resolution_absent_unrefined', 0),
            ('activity_resolution_absent_refined', 20),
            ('activity_resolution_absent_winner', 90),
            ('activity_resolution_absent_deleted', 0)`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.device_priority (provider_id, source_name_pattern, priority)
          VALUES ('activity_resolution_absent_winner', 'Preferred%', 2)`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
            started_at, ended_at, name, source_name, provider_absent_at, deleted_at
          ) VALUES
          (
            ${ABSENT_DELETED_MEMBER_ID}, ${ABSENT_GROUP_ID},
            'activity_resolution_absent_deleted', ${TEST_USER_ID}, 'absent-deleted',
            'cycling', 'Outdoor Ride', '2026-08-03T10:00:00Z', '2026-08-03T11:00:00Z',
            'Deleted absent ride', 'Deleted Device', '2026-08-04T00:00:00Z',
            '2026-08-04T01:00:00Z'
          ),
          (
            ${ABSENT_GENERIC_MEMBER_ID}, ${ABSENT_GROUP_ID},
            'activity_resolution_absent_generic', ${TEST_USER_ID}, 'absent-generic',
            'other', 'other', '2026-08-03T10:00:00Z', '2026-08-03T11:00:00Z',
            'Generic absent activity', 'Generic Device', '2026-08-04T00:00:00Z', NULL
          ),
          (
            ${ABSENT_UNREFINED_MEMBER_ID}, ${ABSENT_GROUP_ID},
            'activity_resolution_absent_unrefined', ${TEST_USER_ID}, 'absent-unrefined',
            'cycling', ' Cycling ', '2026-08-03T10:00:00Z', '2026-08-03T11:00:00Z',
            'Unrefined absent ride', 'Unrefined Device', '2026-08-04T00:00:00Z', NULL
          ),
          (
            ${ABSENT_REFINED_MEMBER_ID}, ${ABSENT_GROUP_ID},
            'activity_resolution_absent_refined', ${TEST_USER_ID}, 'absent-refined',
            'cycling', 'Indoor Ride', '2026-08-03T10:00:00Z', '2026-08-03T11:00:00Z',
            'Provider-ranked absent ride', 'Standard Trainer', '2026-08-04T00:00:00Z', NULL
          ),
          (
            ${ABSENT_WINNER_MEMBER_ID}, ${ABSENT_GROUP_ID},
            'activity_resolution_absent_winner', ${TEST_USER_ID}, 'absent-winner',
            'cycling', 'Workout', '2026-08-03T10:00:00Z', '2026-08-03T11:00:00Z',
            'Preferred absent ride', 'Preferred Trainer', '2026-08-04T00:00:00Z', NULL
          )`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.exercise (id, name, muscle_groups, equipment)
          VALUES
            (${ABSENT_EXERCISE_ID}, 'Absent payload zero lift', ARRAY['legs']::text[], 'barbell'),
            (${ABSENT_INCOMPLETE_EXERCISE_ID}, 'Absent incomplete lift', ARRAY['legs']::text[], 'barbell')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.strength_set (
            activity_id, exercise_id, exercise_index, set_index, set_type,
            weight_kg, reps, duration_seconds, distance_meters
          ) VALUES
          (
            ${ABSENT_GENERIC_MEMBER_ID}, ${ABSENT_EXERCISE_ID}, 0, 0, 'working',
            0, 0, NULL, NULL
          ),
          (
            ${ABSENT_WINNER_MEMBER_ID}, ${ABSENT_EXERCISE_ID}, 0, 0, 'working',
            NULL, NULL, NULL, NULL
          ),
          (
            ${ABSENT_WINNER_MEMBER_ID}, ${ABSENT_INCOMPLETE_EXERCISE_ID}, 1, 0, 'working',
            NULL, NULL, NULL, NULL
          )`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_group (id, user_id, anchor_activity_id)
          VALUES (${ABSENT_ALIAS_ID}, ${TEST_USER_ID}, NULL)`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_group_alias (alias_id, group_id, user_id, reason)
          VALUES (${ABSENT_ALIAS_ID}, ${ABSENT_GROUP_ID}, ${TEST_USER_ID}, 'merge')`,
    );
  }, 60_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("returns a direct stable group without substitution metadata", async () => {
    const repository = new ActivityRepository(testContext.db, TEST_USER_ID, "UTC");

    const activity = await repository.findById(RESOLUTION_GROUP_ID);

    expect(activity).toMatchObject({ id: RESOLUTION_GROUP_ID, name: "Stable Group Ride" });
    expect(activity).not.toHaveProperty("resolved_from");
  });

  it("resolves a member id to its stable group and reports the requested id", async () => {
    const repository = new ActivityRepository(testContext.db, TEST_USER_ID, "UTC");

    await expect(repository.findById(RESOLUTION_MEMBER_ID)).resolves.toMatchObject({
      id: RESOLUTION_GROUP_ID,
      resolved_from: RESOLUTION_MEMBER_ID,
    });
  });

  it("resolves a merged historical alias to its retained stable group", async () => {
    const repository = new ActivityRepository(testContext.db, TEST_USER_ID, "UTC");

    await expect(repository.findById(RESOLUTION_ALIAS_ID)).resolves.toMatchObject({
      id: RESOLUTION_GROUP_ID,
      resolved_from: RESOLUTION_ALIAS_ID,
    });
  });

  it.each([OTHER_GROUP_ID, OTHER_MEMBER_ID, OTHER_ALIAS_ID])(
    "does not reveal a cross-user group, member, or alias (%s)",
    async (activityId) => {
      const repository = new ActivityRepository(testContext.db, TEST_USER_ID, "UTC");

      await expect(repository.findById(activityId)).resolves.toBeNull();
    },
  );

  it.each([
    ["missing", "70000000-0000-4000-8000-000000000099"],
    ["cross-user", OTHER_GROUP_ID],
  ])("returns the same NOT_FOUND from every sensor entry point for a %s id", async (_case, id) => {
    const sensorStore = makeMockSensorStore();
    const calls = [
      () =>
        new ActivityRepository(
          testContext.db,
          TEST_USER_ID,
          "UTC",
          undefined,
          sensorStore,
        ).getStream(id, 500),
      () =>
        new ActivityRepository(
          testContext.db,
          TEST_USER_ID,
          "UTC",
          undefined,
          sensorStore,
        ).getHrZones(id),
      () =>
        new ActivityRepository(
          testContext.db,
          TEST_USER_ID,
          "UTC",
          undefined,
          sensorStore,
        ).getPowerZones(id, 250),
      () =>
        new ActivityRepository(
          testContext.db,
          TEST_USER_ID,
          "UTC",
          undefined,
          sensorStore,
        ).getMetricSources(id, 2),
    ];

    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Activity not found",
      });
    }
  });

  it("returns null when no group, member, or alias matches", async () => {
    const repository = new ActivityRepository(testContext.db, TEST_USER_ID, "UTC");

    await expect(repository.findById("70000000-0000-4000-8000-000000000099")).resolves.toBeNull();
  });

  it("selects the same deterministic non-deleted fallback for an absent group, members, and alias", async () => {
    const requestedIds = [
      ABSENT_GROUP_ID,
      ABSENT_DELETED_MEMBER_ID,
      ABSENT_GENERIC_MEMBER_ID,
      ABSENT_UNREFINED_MEMBER_ID,
      ABSENT_REFINED_MEMBER_ID,
      ABSENT_WINNER_MEMBER_ID,
      ABSENT_ALIAS_ID,
    ];

    const activities = await Promise.all(
      requestedIds.map((activityId) =>
        new ActivityRepository(testContext.db, TEST_USER_ID, "UTC").findById(activityId),
      ),
    );

    expect(
      activities.map((activity) => ({
        canonical_type: activity?.canonical_type,
        id: activity?.id,
        name: activity?.name,
        provider_id: activity?.provider_id,
        raw_type: activity?.raw_type,
        resolved_from: activity?.resolved_from,
      })),
    ).toEqual([
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: undefined,
      },
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: ABSENT_DELETED_MEMBER_ID,
      },
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: ABSENT_GENERIC_MEMBER_ID,
      },
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: ABSENT_UNREFINED_MEMBER_ID,
      },
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: ABSENT_REFINED_MEMBER_ID,
      },
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: ABSENT_WINNER_MEMBER_ID,
      },
      {
        canonical_type: "other",
        id: ABSENT_GROUP_ID,
        name: "Generic absent activity",
        provider_id: "activity_resolution_absent_generic",
        raw_type: "other",
        resolved_from: ABSENT_ALIAS_ID,
      },
    ]);
  });

  describe("shared sensor window requests", () => {
    const limitedAccess: AccessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-01-01",
      endDateExclusive: "2026-02-01",
    };
    const missingId = "70000000-0000-4000-8000-000000000099";
    const otherMissingId = "70000000-0000-4000-8000-000000000098";

    function countingDatabase() {
      const counts = { execute: 0 };
      const db = {
        execute: (query: SQL) => {
          counts.execute += 1;
          return testContext.db.execute(query);
        },
      };
      return { db, counts };
    }

    function sharedRepository(
      db: ReturnType<typeof countingDatabase>["db"],
      requests?: ActivitySensorWindowRequests,
      accessWindow?: AccessWindow,
    ) {
      return new ActivityRepository(db, TEST_USER_ID, "UTC", accessWindow, undefined, requests);
    }

    function missingActivityCaller(requests: ActivitySensorWindowRequests) {
      return wiringRouter.createCaller({
        accountErasureRestoreLedger: {
          findIntent: async () => null,
          listIntentReferences: async () => [],
          listIntentsForIdentities: async () => [],
          recordIntent: async () => undefined,
        },
        db: testContext.db,
        sensorStore: makeMockSensorStore(),
        sensorWindowRequests: requests,
        userId: TEST_USER_ID,
        timezone: "UTC",
      });
    }

    it("reads four times unshared but once shared for identical concurrent consumers", async () => {
      const baseline = countingDatabase();
      const baselineResults = await Promise.all([
        sharedRepository(baseline.db).findSensorWindow(RESOLUTION_MEMBER_ID),
        sharedRepository(baseline.db).findSensorWindow(RESOLUTION_MEMBER_ID),
        sharedRepository(baseline.db).getActivityMemberIds(RESOLUTION_MEMBER_ID),
        sharedRepository(baseline.db).findSensorWindow(RESOLUTION_MEMBER_ID),
      ]);
      expect(baseline.counts.execute).toBe(8);

      const shared = countingDatabase();
      const requests: ActivitySensorWindowRequests = new Map();
      const sharedResults = await Promise.all([
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_MEMBER_ID),
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_MEMBER_ID),
        sharedRepository(shared.db, requests).getActivityMemberIds(RESOLUTION_MEMBER_ID),
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_MEMBER_ID),
      ]);

      expect(shared.counts.execute).toBe(2);
      expect(sharedResults[0]).toMatchObject({
        activityId: RESOLUTION_GROUP_ID,
        userId: TEST_USER_ID,
      });
      expect(sharedResults[0]?.memberActivityIds).toEqual(
        expect.arrayContaining([RESOLUTION_MEMBER_ID, RESOLUTION_SECOND_MEMBER_ID]),
      );
      expect(sharedResults[1]).toEqual(sharedResults[0]);
      expect(sharedResults[3]).toEqual(sharedResults[0]);
      expect(sharedResults[0]).toEqual(baselineResults[0]);
      expect(sharedResults[2]).toEqual(baselineResults[2]);
      expect(requests.size).toBe(0);

      await sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_MEMBER_ID);
      expect(shared.counts.execute).toBe(4);
      expect(requests.size).toBe(0);
    });

    it("keys by exact requested id so member, alias, and group reads stay separate but equal", async () => {
      const shared = countingDatabase();
      const requests: ActivitySensorWindowRequests = new Map();

      const results = await Promise.all([
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_GROUP_ID),
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_MEMBER_ID),
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_ALIAS_ID),
      ]);
      expect(shared.counts.execute).toBe(6);
      expect(results[0]?.activityId).toBe(RESOLUTION_GROUP_ID);
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
      expect(requests.size).toBe(0);
    });

    it("shares hidden cross-user and absent-group null results without leaking a window", async () => {
      const crossUser = countingDatabase();
      const crossUserRequests: ActivitySensorWindowRequests = new Map();
      await expect(
        Promise.all([
          sharedRepository(crossUser.db, crossUserRequests).findSensorWindow(OTHER_MEMBER_ID),
          sharedRepository(crossUser.db, crossUserRequests).findSensorWindow(OTHER_MEMBER_ID),
        ]),
      ).resolves.toEqual([null, null]);
      expect(crossUser.counts.execute).toBe(1);

      const absent = countingDatabase();
      const absentRequests: ActivitySensorWindowRequests = new Map();
      await expect(
        Promise.all([
          sharedRepository(absent.db, absentRequests).findSensorWindow(ABSENT_GROUP_ID),
          sharedRepository(absent.db, absentRequests).getActivityMemberIds(ABSENT_GROUP_ID),
        ]),
      ).resolves.toEqual([null, null]);
      expect(absent.counts.execute).toBe(2);
      expect(absentRequests.size).toBe(0);
    });

    it("does not share between full and limited access windows in one map", async () => {
      const shared = countingDatabase();
      const requests: ActivitySensorWindowRequests = new Map();

      const results = await Promise.all([
        sharedRepository(shared.db, requests).findSensorWindow(RESOLUTION_MEMBER_ID),
        sharedRepository(shared.db, requests, limitedAccess).findSensorWindow(RESOLUTION_MEMBER_ID),
      ]);
      expect(shared.counts.execute).toBe(4);
      expect(results[0]?.activityId).toBe(RESOLUTION_GROUP_ID);
      expect(results[1]).toBeNull();
      expect(requests.size).toBe(0);
    });

    it("shares one identity lookup across images, route, devices, and ghostSessions.get for a missing activity", async () => {
      const requests: ActivitySensorWindowRequests = new Map();
      const caller = missingActivityCaller(requests);
      const execute = vi.spyOn(testContext.db, "execute");
      try {
        const settled = await Promise.allSettled([
          caller.activity.images({ id: missingId }),
          caller.activity.route({ id: missingId }),
          caller.activitySensorRotation.devices({ id: missingId }),
          caller.ghostSessions.get({ activityId: missingId }),
        ]);

        expect(settled.map((result) => result.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
          "rejected",
        ]);
        for (const result of settled) {
          if (result.status === "rejected") {
            expect(result.reason).toMatchObject({ code: "NOT_FOUND" });
          }
        }
        expect(execute).toHaveBeenCalledTimes(1);
        expect(requests.size).toBe(0);
      } finally {
        execute.mockRestore();
      }
    });

    it("keeps distinct missing activity ids independent across images calls in one request", async () => {
      const requests: ActivitySensorWindowRequests = new Map();
      const caller = missingActivityCaller(requests);
      const execute = vi.spyOn(testContext.db, "execute");
      try {
        const settled = await Promise.allSettled([
          caller.activity.images({ id: missingId }),
          caller.activity.images({ id: otherMissingId }),
        ]);

        expect(settled.map((result) => result.status)).toEqual(["rejected", "rejected"]);
        for (const result of settled) {
          if (result.status === "rejected") {
            expect(result.reason).toMatchObject({ code: "NOT_FOUND" });
          }
        }
        expect(execute).toHaveBeenCalledTimes(2);
        expect(requests.size).toBe(0);
      } finally {
        execute.mockRestore();
      }
    });
  });
});
