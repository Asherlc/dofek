import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { backfillActivityOverviewAvailability } from "../../../../src/db/activity-overview-availability-backfill.ts";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import {
  createClickHouseTestActivitySensorStore,
  executeClickHouseTestCommand,
  getClickHouseTestClient,
  rebuildClickHouseSensorAnalytics,
  seedClickHouseMetricStreamRows,
} from "../routers/clickhouse-integration-test-helpers.ts";
import { ActivitiesCalendarRepository } from "./activities-calendar-repository.ts";
import { ActivityOverviewRepository } from "./activity-overview-repository.ts";
import { ActivityRepository, type ActivitySensorStore } from "./activity-repository.ts";
import { TrainingRepository } from "./training-repository.ts";

const AUTHORIZED_RUN_ID = "11111111-1111-4111-8111-111111111111";
const AUTHORIZED_WALK_ID = "22222222-2222-4222-8222-222222222222";
const MEASURED_ZERO_RUN_ID = "77777777-7777-4777-8777-777777777777";
const PREVIOUS_WINDOW_START_ID = "99999999-9999-4999-8999-999999999999";
const CURRENT_WINDOW_START_ID = "88888888-8888-4888-8888-888888888888";
const UNAUTHORIZED_RIDE_ID = "33333333-3333-4333-8333-333333333333";
const BEFORE_LOCAL_ACCESS_ID = "44444444-4444-4444-8444-444444444444";
const BEFORE_LOCAL_END_ID = "55555555-5555-4555-8555-555555555555";
const BOUNDARY_USER_ID = "60606060-6060-4060-8060-606060606060";
const CANONICAL_USER_ID = "70707070-7070-4070-8070-707070707070";
const CANONICAL_PROVIDER_ID = "issue_2060_canonical";
const ALT_PROVIDER_ID = "issue_2060_canonical_alt";
const CH_RUN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CH_TIED_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CH_ALT_PROVIDER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CH_HIDDEN_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CH_ACTIVE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const LARGE_USER_ID = "90909090-9090-4090-8090-909090909090";
const LARGE_PROVIDER_ID = "issue_2060_large";
const LARGE_ACTIVITY_COUNT = 4_000;
const FENCE_USER_ID = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
const FENCE_PRIMARY_PROVIDER_ID = "issue_2060_fence_primary";
const FENCE_SECONDARY_PROVIDER_ID = "issue_2060_fence_secondary";
const FENCE_GROUP_ID = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1";
const FENCE_PRIMARY_MEMBER_ID = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const FENCE_SECONDARY_MEMBER_ID = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";
const LOCAL_RANGE_USER_ID = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
const LOCAL_RANGE_PROVIDER_ID = "issue_2060_local_range";
const LOCAL_RANGE_EARLY_ID = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const LOCAL_RANGE_INSIDE_ID = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const LOCAL_RANGE_MISMATCH_ID = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2";
const ACCESS_WINDOW: AccessWindow = {
  kind: "limited",
  paid: false,
  reason: "free_recent_week",
  startDate: "2026-03-10",
  endDateExclusive: "2026-03-17",
};
const FULL_ACCESS_WINDOW: AccessWindow = {
  kind: "full",
  paid: true,
  reason: "paid_grant",
};
const preservedBackfillFieldsSchema = z.array(
  z.object({
    centroid_lat: z.coerce.number(),
    centroid_lng: z.coerce.number(),
    sample_count: z.coerce.number(),
  }),
);
const activityProcessingFreshnessSchema = z.array(
  z.object({
    last_processed_at: z.string(),
  }),
);

describe("activity visibility consistency", () => {
  let testContext: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('issue_2060', 'Issue 2060', ${TEST_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name)
          VALUES (${BOUNDARY_USER_ID}, 'Issue 2060 Boundary User')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('issue_2060_boundary', 'Issue 2060 Boundary', ${BOUNDARY_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            id, group_id, provider_id, user_id, external_id, canonical_type, provider_type, started_at, ended_at, name
          ) VALUES
          (
            ${AUTHORIZED_RUN_ID}, ${AUTHORIZED_RUN_ID}, 'issue_2060', ${TEST_USER_ID}, 'authorized-run', 'running', 'running',
            '2026-03-15T10:00:00Z', '2026-03-15T10:45:00Z', 'Authorized Run'
          ),
          (
            ${AUTHORIZED_WALK_ID}, ${AUTHORIZED_WALK_ID}, 'issue_2060', ${TEST_USER_ID}, 'authorized-walk', 'walking', 'walking',
            '2026-03-16T10:00:00Z', '2026-03-16T10:30:00Z', 'Authorized Walk'
          ),
          (
            ${MEASURED_ZERO_RUN_ID}, ${MEASURED_ZERO_RUN_ID}, 'issue_2060', ${TEST_USER_ID}, 'measured-zero-run', 'running', 'running',
            '2026-03-14T10:00:00Z', '2026-03-14T10:15:00Z', 'Measured Zero Run'
          ),
          (
            ${PREVIOUS_WINDOW_START_ID}, ${PREVIOUS_WINDOW_START_ID}, 'issue_2060', ${TEST_USER_ID}, 'previous-window-start', 'running',
            'running',
            '2026-03-02T10:00:00Z', '2026-03-02T10:15:00Z', 'Previous Window Start'
          ),
          (
            ${CURRENT_WINDOW_START_ID}, ${CURRENT_WINDOW_START_ID}, 'issue_2060', ${TEST_USER_ID}, 'current-window-start', 'running',
            'running',
            '2026-03-09T10:00:00Z', '2026-03-09T10:15:00Z', 'Current Window Start'
          ),
          (
            ${UNAUTHORIZED_RIDE_ID}, ${UNAUTHORIZED_RIDE_ID}, 'issue_2060', ${TEST_USER_ID}, 'unauthorized-ride', 'cycling', 'cycling',
            '2026-02-15T10:00:00Z', '2026-02-15T11:30:00Z', 'Unauthorized Ride'
          ),
          (
            ${BEFORE_LOCAL_ACCESS_ID}, ${BEFORE_LOCAL_ACCESS_ID}, 'issue_2060_boundary', ${BOUNDARY_USER_ID},
            'before-local-access', 'running', 'running',
            '2026-03-10T06:30:00Z', '2026-03-10T06:45:00Z', 'Before Local Access'
          ),
          (
            ${BEFORE_LOCAL_END_ID}, ${BEFORE_LOCAL_END_ID}, 'issue_2060_boundary', ${BOUNDARY_USER_ID},
            'before-local-end', 'running', 'running',
            '2026-03-17T06:30:00Z', '2026-03-17T06:45:00Z', 'Before Local End'
          )`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name)
          VALUES (${CANONICAL_USER_ID}, 'Issue 2060 Canonical User')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES (${CANONICAL_PROVIDER_ID}, 'Issue 2060 Canonical', ${CANONICAL_USER_ID}),
                 (${ALT_PROVIDER_ID}, 'Issue 2060 Alternate', ${CANONICAL_USER_ID})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
            started_at, ended_at, name, deleted_at
          ) VALUES
          (
            ${CH_RUN_ID}, ${CH_RUN_ID}, ${CANONICAL_PROVIDER_ID}, ${CANONICAL_USER_ID},
            'canonical-run', 'cycling', 'road_cycling',
            '2026-04-02T10:00:00Z', '2026-04-02T11:00:00Z', 'Postgres Canonical Run', null
          ),
          (
            ${CH_TIED_ID}, ${CH_TIED_ID}, ${CANONICAL_PROVIDER_ID}, ${CANONICAL_USER_ID},
            'canonical-tied', 'running', 'road_running',
            '2026-04-02T10:00:00Z', '2026-04-02T10:30:00Z', 'Postgres Tied Ride', null
          ),
          (
            ${CH_ALT_PROVIDER_ID}, ${CH_ALT_PROVIDER_ID}, ${ALT_PROVIDER_ID}, ${CANONICAL_USER_ID},
            'canonical-alt', 'cycling', 'road_cycling',
            '2026-04-03T10:00:00Z', '2026-04-03T11:00:00Z', 'Postgres Alt Ride', null
          ),
          (
            ${CH_HIDDEN_ID}, ${CH_HIDDEN_ID}, ${CANONICAL_PROVIDER_ID}, ${CANONICAL_USER_ID},
            'canonical-hidden', 'running', 'running',
            '2026-04-05T10:00:00Z', '2026-04-05T11:00:00Z', 'Postgres Hidden Ride',
            '2026-04-06T00:00:00Z'
          ),
          (
            ${CH_ACTIVE_ID}, ${CH_ACTIVE_ID}, ${CANONICAL_PROVIDER_ID}, ${CANONICAL_USER_ID},
            'canonical-active', 'running', 'running',
            '2026-04-04T10:00:00Z', null, 'Postgres Active Run', null
          )`,
    );
    // Store creation already syncs the seeded PostgreSQL rows and rebuilds the
    // analytics model; an immediate second resync would double fixture cost.
    sensorStore = await createClickHouseTestActivitySensorStore(testContext);
    // The final running overview includes both run fixtures; keep both canonical
    // summaries measured so the assertion isolates the backfilled walking row.
    await seedClickHouseMetricStreamRows(testContext, [
      {
        activityId: AUTHORIZED_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-15T10:00:00Z",
        channel: "location",
        providerId: "issue_2060",
        sourceType: "api",
        point: "(-122.0,37.0)",
      },
      {
        activityId: AUTHORIZED_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-15T10:01:00Z",
        channel: "location",
        providerId: "issue_2060",
        sourceType: "api",
        point: "(-122.0,37.0)",
      },
      {
        activityId: AUTHORIZED_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-15T10:00:00Z",
        channel: "altitude",
        providerId: "issue_2060",
        sourceType: "api",
        scalar: 100,
      },
      {
        activityId: AUTHORIZED_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-15T10:01:00Z",
        channel: "altitude",
        providerId: "issue_2060",
        sourceType: "api",
        scalar: 100,
      },
      {
        activityId: MEASURED_ZERO_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-14T10:00:00Z",
        channel: "location",
        providerId: "issue_2060",
        sourceType: "api",
        point: "(-122.0,37.0)",
      },
      {
        activityId: MEASURED_ZERO_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-14T10:01:00Z",
        channel: "location",
        providerId: "issue_2060",
        sourceType: "api",
        point: "(-122.0,37.0)",
      },
      {
        activityId: MEASURED_ZERO_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-14T10:00:00Z",
        channel: "altitude",
        providerId: "issue_2060",
        sourceType: "api",
        scalar: 100,
      },
      {
        activityId: MEASURED_ZERO_RUN_ID,
        userId: TEST_USER_ID,
        recordedAt: "2026-03-14T10:01:00Z",
        channel: "altitude",
        providerId: "issue_2060",
        sourceType: "api",
        scalar: 100,
      },
    ]);
    // The PostgreSQL rows carry deliberately different display facts. Canonical serving
    // must read the ClickHouse values for the same stable group IDs. Reapply after each
    // analytics rebuild (which truncates the table) so the overrides survive fixture setup.
    const insertCanonicalOverrides = () =>
      executeClickHouseTestCommand(
        testContext,
        `INSERT INTO analytics.deduped_activities (
         activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
         local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
         refresh_version, is_deleted, refreshed_at
       ) VALUES
         (toUUID('${CH_RUN_ID}'), toUUID('${CANONICAL_USER_ID}'), 'running', 'trail_running',
           toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
           'ClickHouse Canonical Run 100%_', 'unknown', ['${CANONICAL_PROVIDER_ID}'], [toUUID('${CH_RUN_ID}')], [toUUID('${CH_RUN_ID}')],
           18446744073709551615, 0, now64(9)),
         (toUUID('${CH_TIED_ID}'), toUUID('${CANONICAL_USER_ID}'), 'cycling', 'road_cycling',
           toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 10:30:00', 6, 'UTC'),
           'ClickHouse Tied Ride', 'unknown', ['${CANONICAL_PROVIDER_ID}'], [toUUID('${CH_TIED_ID}')], [toUUID('${CH_TIED_ID}')],
           18446744073709551615, 0, now64(9)),
         (toUUID('${CH_ALT_PROVIDER_ID}'), toUUID('${CANONICAL_USER_ID}'), 'cycling', 'road_cycling',
           toDateTime64('2026-04-03 10:00:00', 6, 'UTC'), toDateTime64('2026-04-03 11:00:00', 6, 'UTC'),
           'ClickHouse Alt Ride', 'unknown', ['${ALT_PROVIDER_ID}'], [toUUID('${CH_ALT_PROVIDER_ID}')], [toUUID('${CH_ALT_PROVIDER_ID}')],
           18446744073709551615, 0, now64(9)),
         (toUUID('${CH_HIDDEN_ID}'), toUUID('${CANONICAL_USER_ID}'), 'running', 'running',
           toDateTime64('2026-04-05 10:00:00', 6, 'UTC'), toDateTime64('2026-04-05 11:00:00', 6, 'UTC'),
           'ClickHouse Stale Hidden Ride', 'unknown', ['${CANONICAL_PROVIDER_ID}'], [toUUID('${CH_HIDDEN_ID}')], [toUUID('${CH_HIDDEN_ID}')],
           18446744073709551615, 0, now64(9)),
         (toUUID('${CH_ACTIVE_ID}'), toUUID('${CANONICAL_USER_ID}'), 'running', 'running',
           toDateTime64('2026-04-04 10:00:00', 6, 'UTC'), null,
           'ClickHouse Active Run', 'unknown', ['${CANONICAL_PROVIDER_ID}'], [toUUID('${CH_ACTIVE_ID}')], [toUUID('${CH_ACTIVE_ID}')],
           18446744073709551615, 0, now64(9))`,
      );
    await insertCanonicalOverrides();
    // A later fixture rebuild truncates and repopulates the canonical table with the
    // real (lower) refresh_version. Reapply the overrides and verify they still win FINAL.
    await rebuildClickHouseSensorAnalytics(testContext);
    await insertCanonicalOverrides();
    const canonicalResult = await getClickHouseTestClient(testContext).query<{
      name: string;
      refresh_version: string;
    }>({
      query: `SELECT name, toString(refresh_version) AS refresh_version
              FROM analytics.deduped_activities FINAL
              WHERE activity_id = '${CH_RUN_ID}'`,
      format: "JSONEachRow",
    });
    const [canonicalRow] = await canonicalResult.json();
    expect(canonicalRow).toMatchObject({
      name: "ClickHouse Canonical Run 100%_",
      refresh_version: "18446744073709551615",
    });
  }, 60_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("keeps calendar, overview, detail, and training on the same authorized activities", async () => {
    const calendarRepository = new ActivitiesCalendarRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      ACCESS_WINDOW,
    );
    const overviewRepository = new ActivityOverviewRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      ACCESS_WINDOW,
    );
    const activityRepository = new ActivityRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      ACCESS_WINDOW,
      sensorStore,
    );
    const trainingRepository = new TrainingRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      ACCESS_WINDOW,
    );

    const calendar = await calendarRepository.getWeekList({
      weeks: 8,
      endDate: "2026-03-20",
    });
    const overview = await overviewRepository.getActivityOverview({
      weeks: 8,
      endDate: "2026-03-20",
    });
    const unavailableOverview = await overviewRepository.getActivityOverview({
      weeks: 8,
      endDate: "2026-03-20",
      activityType: "walking",
    });
    const training = await trainingRepository.getActivityStatsAndWeeklyVolume(null);
    const authorizedRun = calendar
      .flatMap((day) => day.activities)
      .find((activity) => activity.id === AUTHORIZED_RUN_ID);
    const processingFreshnessResult = await getClickHouseTestClient(testContext).query({
      query: `SELECT
          toString(
            greatest(
              activity.refreshed_at,
              coalesce(summary.refreshed_at, activity.refreshed_at)
            )
          ) AS last_processed_at
        FROM analytics.deduped_activities AS activity FINAL
        LEFT JOIN analytics.activity_summary AS summary
          ON summary.user_id = activity.user_id
         AND summary.activity_id = activity.activity_id
        WHERE activity.activity_id = {activityId:UUID}`,
      query_params: { activityId: AUTHORIZED_RUN_ID },
      format: "JSONEachRow",
    });
    const processingFreshness = activityProcessingFreshnessSchema.parse(
      await processingFreshnessResult.json(),
    );

    expect(calendar.flatMap((day) => day.activities.map((activity) => activity.id))).toEqual([
      AUTHORIZED_WALK_ID,
      AUTHORIZED_RUN_ID,
      MEASURED_ZERO_RUN_ID,
    ]);
    expect(authorizedRun?.source).toEqual({
      origin: {
        status: "resolved",
        memberActivityId: AUTHORIZED_RUN_ID,
        providerId: "issue_2060",
        sourceName: null,
      },
      primarySourceLabel: "issue_2060",
      sourceCount: 1,
      overlapSummary: null,
      tree: {
        primary: null,
        otherSources: [
          {
            id: "issue_2060:authorized-run:",
            providerId: "issue_2060",
            sourceName: null,
            label: "issue_2060",
            description: null,
            url: null,
            children: [],
          },
        ],
      },
    });
    expect(new Date(authorizedRun?.lastProcessedAt ?? "").getTime()).toBe(
      new Date(processingFreshness[0]?.last_processed_at ?? "").getTime(),
    );
    expect(overview).toEqual({
      activityCount: 3,
      totalMinutes: 90,
      totalDistanceMeters: 0,
      totalDistanceState: { status: "available" },
      totalElevationGainM: 0,
      totalElevationState: { status: "available" },
      activityTypes: ["running", "walking"],
      comparison: {
        periodLabel: "previous 8 weeks",
        activityCount: { magnitude: 3, trend: "higher" },
        totalMinutes: { magnitude: 90, trend: "higher" },
        totalDistanceMeters: {
          magnitude: 0,
          trend: "unchanged",
          state: { status: "available" },
        },
        totalElevationGainM: {
          magnitude: 0,
          trend: "unchanged",
          state: { status: "available" },
        },
      },
    });
    expect(unavailableOverview).toEqual({
      activityCount: 1,
      totalMinutes: 30,
      totalDistanceMeters: null,
      totalDistanceState: {
        status: "missing",
        reason: "Distance was not recorded for every activity.",
      },
      totalElevationGainM: null,
      totalElevationState: {
        status: "missing",
        reason: "Elevation gain was not recorded for every activity.",
      },
      activityTypes: ["running", "walking"],
      comparison: {
        periodLabel: "previous 8 weeks",
        activityCount: { magnitude: 1, trend: "higher" },
        totalMinutes: { magnitude: 30, trend: "higher" },
        totalDistanceMeters: {
          magnitude: null,
          trend: "unavailable",
          state: {
            status: "missing",
            reason: "Distance was not recorded for every activity.",
          },
        },
        totalElevationGainM: {
          magnitude: null,
          trend: "unavailable",
          state: {
            status: "missing",
            reason: "Elevation gain was not recorded for every activity.",
          },
        },
      },
    });
    await expect(activityRepository.findById(AUTHORIZED_RUN_ID)).resolves.toMatchObject({
      id: AUTHORIZED_RUN_ID,
      name: "Authorized Run",
    });
    await expect(activityRepository.findById(UNAUTHORIZED_RIDE_ID)).resolves.toBeNull();
    expect(training.activities.map((activity) => activity.id).sort()).toEqual(
      [AUTHORIZED_RUN_ID, AUTHORIZED_WALK_ID, MEASURED_ZERO_RUN_ID].sort(),
    );
    expect(training.weeklyVolume).toHaveLength(2);
    expect(training.weeklyVolume).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ canonical_type: "running", count: 2 }),
        expect.objectContaining({ canonical_type: "walking", count: 1 }),
      ]),
    );
  });

  it("does not leak unauthorized totals or types through an activity-type filter", async () => {
    const repository = new ActivitiesCalendarRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      ACCESS_WINDOW,
    );
    const overviewRepository = new ActivityOverviewRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      ACCESS_WINDOW,
    );

    await expect(
      overviewRepository.getActivityOverview({
        weeks: 8,
        endDate: "2026-03-20",
        activityType: "cycling",
      }),
    ).resolves.toEqual({
      activityCount: 0,
      totalMinutes: 0,
      totalDistanceMeters: 0,
      totalDistanceState: { status: "available" },
      totalElevationGainM: 0,
      totalElevationState: { status: "available" },
      activityTypes: ["running", "walking"],
      comparison: {
        periodLabel: "previous 8 weeks",
        activityCount: { magnitude: 0, trend: "unchanged" },
        totalMinutes: { magnitude: 0, trend: "unchanged" },
        totalDistanceMeters: {
          magnitude: 0,
          trend: "unchanged",
          state: { status: "available" },
        },
        totalElevationGainM: {
          magnitude: 0,
          trend: "unchanged",
          state: { status: "available" },
        },
      },
    });
    await expect(
      repository.getWeekList({
        weeks: 8,
        endDate: "2026-03-20",
        activityType: "cycling",
      }),
    ).resolves.toEqual([]);
  });

  it("bounds historical overview periods to equal-length half-open windows", async () => {
    const overviewRepository = new ActivityOverviewRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      FULL_ACCESS_WINDOW,
    );

    await expect(
      overviewRepository.getActivityOverview({ weeks: 1, endDate: "2026-03-15" }),
    ).resolves.toMatchObject({
      activityCount: 3,
      totalMinutes: 75,
      activityTypes: ["running"],
      comparison: {
        periodLabel: "previous 1 week",
        activityCount: { magnitude: 2, trend: "higher" },
        totalMinutes: { magnitude: 60, trend: "higher" },
      },
    });
  });

  it("interprets access-window boundaries in the user's timezone", async () => {
    const repository = new ActivityRepository(
      testContext.db,
      BOUNDARY_USER_ID,
      "America/Los_Angeles",
      ACCESS_WINDOW,
      sensorStore,
    );

    await expect(
      repository.resolveVisibleActivityIds([BEFORE_LOCAL_ACCESS_ID, BEFORE_LOCAL_END_ID]),
    ).resolves.toEqual(new Set([BEFORE_LOCAL_END_ID]));
    const visibleIds = await repository.listVisibleActivityIdsSince("2026-03-01");
    expect(visibleIds).toContain(BEFORE_LOCAL_END_ID);
    expect(visibleIds).not.toContain(BEFORE_LOCAL_ACCESS_ID);
  });

  it("backfills legacy unavailable zeros within an explicit range without changing measured zero", async () => {
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_location_summary_rows
SELECT * REPLACE(
  CAST(0, 'Nullable(Float64)') AS total_distance,
  CAST(12.34, 'Nullable(Float64)') AS centroid_lat,
  CAST(56.78, 'Nullable(Float64)') AS centroid_lng,
  refresh_version + 1 AS refresh_version,
  now64(9, 'UTC') AS refreshed_at
)
FROM analytics.activity_location_summary_rows FINAL
WHERE activity_id = '${AUTHORIZED_WALK_ID}'`,
    );
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_sensor_summary_rows
SELECT * REPLACE(
  CAST(0, 'Nullable(Float64)') AS elevation_gain_m,
  CAST(42, 'Nullable(UInt64)') AS sample_count,
  refresh_version + 1 AS refresh_version,
  now64(9, 'UTC') AS refreshed_at
)
FROM analytics.activity_sensor_summary_rows FINAL
WHERE activity_id = '${AUTHORIZED_WALK_ID}'`,
    );
    await executeClickHouseTestCommand(
      testContext,
      "TRUNCATE TABLE analytics.activity_summary_rows",
    );
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.activity_summary_rows (
        activity_id,
        user_id,
        canonical_type,
        name,
        started_at,
        ended_at,
        avg_hr,
        max_hr,
        min_hr,
        avg_power,
        max_power,
        avg_speed,
        max_speed,
        avg_cadence,
        elevation_gain_legacy,
        total_distance,
        centroid_lat,
        centroid_lng,
        avg_left_balance,
        avg_left_torque_eff,
        avg_right_torque_eff,
        avg_left_pedal_smooth,
        avg_right_pedal_smooth,
        elevation_gain_m,
        elevation_loss_m,
        avg_stance_time,
        avg_vertical_osc,
        avg_ground_contact_time,
        avg_stride_length,
        sample_count,
        hr_sample_count,
        power_sample_count,
        first_sample_at,
        last_sample_at,
        best_twenty_minute_power,
        smoothed_avg_power,
        climbing_elevation_gain_m,
        climbing_seconds,
        refreshed_at
      ) VALUES (
        toUUID('${AUTHORIZED_WALK_ID}'),
        toUUID('${TEST_USER_ID}'),
        'walking',
        'Authorized Walk',
        toDateTime64('2026-03-16 10:00:00', 6, 'UTC'),
        toDateTime64('2026-03-16 10:30:00', 6, 'UTC'),
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        CAST(0, 'Nullable(Float64)'),
        CAST(0, 'Nullable(Float64)'),
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        CAST(0, 'Nullable(Float64)'),
        CAST(0, 'Nullable(Float64)'),
        NULL,
        NULL,
        NULL,
        NULL,
        0,
        0,
        0,
        toDateTime64('2026-03-16 10:00:00', 6, 'UTC'),
        toDateTime64('2026-03-16 10:30:00', 6, 'UTC'),
        NULL,
        NULL,
        NULL,
        NULL,
        now64(9, 'UTC')
      )`,
    );

    const overviewRepository = new ActivityOverviewRepository(
      testContext.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      ACCESS_WINDOW,
    );
    await expect(
      overviewRepository.getActivityOverview({
        weeks: 8,
        endDate: "2026-03-20",
        activityType: "walking",
      }),
    ).resolves.toMatchObject({
      totalDistanceMeters: 0,
      totalElevationGainM: 0,
    });

    const client = getClickHouseTestClient(testContext);
    await expect(
      backfillActivityOverviewAvailability(client, {
        start: new Date("2026-03-15T10:00:00Z"),
        end: new Date("2026-03-16T10:00:00Z"),
        execute: false,
      }),
    ).resolves.toEqual({ distanceRows: 0, elevationRows: 0 });
    await expect(
      backfillActivityOverviewAvailability(client, {
        start: new Date("2026-03-16T10:00:00Z"),
        end: new Date("2026-03-17T10:00:00Z"),
        execute: false,
      }),
    ).resolves.toEqual({ distanceRows: 1, elevationRows: 1 });

    await expect(
      overviewRepository.getActivityOverview({
        weeks: 8,
        endDate: "2026-03-20",
        activityType: "walking",
      }),
    ).resolves.toMatchObject({
      totalDistanceMeters: 0,
      totalElevationGainM: 0,
    });

    const range = {
      start: new Date("2026-03-14T00:00:00Z"),
      end: new Date("2026-03-17T10:00:00Z"),
      execute: true,
    };
    await expect(backfillActivityOverviewAvailability(client, range)).resolves.toEqual({
      distanceRows: 1,
      elevationRows: 1,
    });
    await executeClickHouseTestCommand(
      testContext,
      "REBUILD TEST ANALYTICS TABLE analytics.activity_summary",
    );
    await expect(backfillActivityOverviewAvailability(client, range)).resolves.toEqual({
      distanceRows: 0,
      elevationRows: 0,
    });

    await expect(
      overviewRepository.getActivityOverview({
        weeks: 8,
        endDate: "2026-03-20",
        activityType: "walking",
      }),
    ).resolves.toMatchObject({
      totalDistanceMeters: null,
      totalElevationGainM: null,
    });
    const preservedFieldsResult = await client.query({
      query: `SELECT
  location.centroid_lat AS centroid_lat,
  location.centroid_lng AS centroid_lng,
  sensor.sample_count AS sample_count
FROM analytics.activity_location_summary_rows AS location FINAL
INNER JOIN analytics.activity_sensor_summary_rows AS sensor FINAL
  ON sensor.activity_id = location.activity_id
 AND sensor.user_id = location.user_id
WHERE location.activity_id = '${AUTHORIZED_WALK_ID}'`,
      format: "JSONEachRow",
    });
    expect(preservedBackfillFieldsSchema.parse(await preservedFieldsResult.json())).toEqual([
      {
        centroid_lat: 12.34,
        centroid_lng: 56.78,
        sample_count: 42,
      },
    ]);
    await expect(
      overviewRepository.getActivityOverview({
        weeks: 8,
        endDate: "2026-03-20",
        activityType: "running",
      }),
    ).resolves.toMatchObject({
      totalDistanceMeters: 0,
      totalElevationGainM: 0,
    });
  });

  it("serves canonical ClickHouse display facts for list, search, and range", async () => {
    const repository = new ActivityRepository(
      testContext.db,
      CANONICAL_USER_ID,
      "UTC",
      FULL_ACCESS_WINDOW,
      sensorStore,
    );
    const exactRange = { startDate: "2026-04-01", endDate: "2026-04-05" };
    const expectedRows = [
      [CH_ACTIVE_ID, "ClickHouse Active Run", "running"],
      [CH_ALT_PROVIDER_ID, "ClickHouse Alt Ride", "cycling"],
      [CH_TIED_ID, "ClickHouse Tied Ride", "cycling"],
      [CH_RUN_ID, "ClickHouse Canonical Run 100%_", "running"],
    ];
    const expectedIdNames = expectedRows.map(([id, name]) => [id, name]);

    const search = await repository.search({ ...exactRange, limit: 10 });
    expect(search.items.map(({ id, name, canonical_type }) => [id, name, canonical_type])).toEqual(
      expectedRows,
    );
    expect(search.totalCount).toBe(4);
    expect(search.nextCursor).toBeNull();
    // Rows without a summary must stay visible with null metrics, not be dropped.
    expect(search.items[0]).toMatchObject({ avg_hr: null, distance_meters: null, location: null });

    const range = await repository.listRange(exactRange.startDate, exactRange.endDate);
    expect(range.map(({ id, name, canonical_type }) => [id, name, canonical_type])).toEqual(
      expectedRows,
    );

    const list = await repository.list({ days: 5, endDate: "2026-04-06", limit: 2, offset: 0 });
    expect(list.totalCount).toBe(4);
    expect(list.items.map(({ id, name }) => [id, name])).toEqual(expectedIdNames.slice(0, 2));
    const secondPage = await repository.list({
      days: 5,
      endDate: "2026-04-06",
      limit: 2,
      offset: 2,
    });
    expect(secondPage.items.map(({ id, name }) => [id, name])).toEqual(expectedIdNames.slice(2));

    await expect(
      repository
        .search({ ...exactRange, query: "100%_", limit: 10 })
        .then(({ items }) => items.map(({ id }) => id)),
    ).resolves.toEqual([CH_RUN_ID]);
    await expect(
      repository
        .search({ ...exactRange, query: "%", limit: 10 })
        .then(({ items }) => items.map(({ id }) => id)),
    ).resolves.toEqual([CH_RUN_ID]);
    await expect(
      repository
        .search({ ...exactRange, provider: CANONICAL_PROVIDER_ID, limit: 10 })
        .then(({ items }) => items.map(({ id }) => id)),
    ).resolves.toEqual([CH_ACTIVE_ID, CH_TIED_ID, CH_RUN_ID]);

    const firstPage = await repository.search({ ...exactRange, limit: 1 });
    expect(firstPage.items.map(({ id }) => id)).toEqual([CH_ACTIVE_ID]);
    expect(firstPage.nextCursor).toBe(CH_ACTIVE_ID);
    await expect(
      repository
        .search({ ...exactRange, limit: 1, cursor: firstPage.nextCursor ?? undefined })
        .then(({ items }) => items.map(({ id }) => id)),
    ).resolves.toEqual([CH_ALT_PROVIDER_ID]);
    await expect(
      repository.search({
        ...exactRange,
        limit: 1,
        cursor: "01010101-0101-4101-8101-010101010101",
      }),
    ).rejects.toThrow("The cursor does not match this activity search");

    await expect(repository.countVisibleInWindow({ days: null })).resolves.toBe(4);
    await expect(
      repository.countVisibleInWindow({ days: null, requireEndedAt: true }),
    ).resolves.toBe(3);
    await expect(
      repository.countVisibleInWindow({ days: null, activityTypes: ["running"] }),
    ).resolves.toBe(2);
  });

  it("serves an unbounded history with more than 4,000 authorized IDs", async () => {
    await testContext.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name)
          VALUES (${LARGE_USER_ID}, 'Issue 2060 Large History User')
          ON CONFLICT (id) DO NOTHING`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES (${LARGE_PROVIDER_ID}, 'Issue 2060 Large History', ${LARGE_USER_ID})
          ON CONFLICT (id) DO NOTHING`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity (
            id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
            started_at, ended_at, name
          )
          SELECT
            ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
            ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
            ${LARGE_PROVIDER_ID}, ${LARGE_USER_ID}, 'large-' || n,
            'running', 'running',
            '2026-05-01T00:00:00Z'::timestamptz + make_interval(mins => n::int),
            '2026-05-01T00:30:00Z'::timestamptz + make_interval(mins => n::int),
            'Large Run ' || n
          FROM generate_series(1, ${LARGE_ACTIVITY_COUNT}::int) AS n
          ON CONFLICT (id) DO NOTHING`,
    );
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
         activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
         local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
         refresh_version, is_deleted, refreshed_at
       )
       SELECT
         toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(number + 1), 12, '0'))),
         toUUID('${LARGE_USER_ID}'), 'running', 'running',
         toDateTime64('2026-05-01 00:00:00', 6, 'UTC') + toIntervalMinute(number + 1),
         toDateTime64('2026-05-01 00:30:00', 6, 'UTC') + toIntervalMinute(number + 1),
         concat('ClickHouse Large Run ', toString(number + 1)),
         'unknown', ['${LARGE_PROVIDER_ID}'],
         [toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(number + 1), 12, '0')))],
         [toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(number + 1), 12, '0')))],
         18446744073709551615, 0, now64(9)
       FROM numbers(${LARGE_ACTIVITY_COUNT})`,
    );

    const repository = new ActivityRepository(
      testContext.db,
      LARGE_USER_ID,
      "UTC",
      FULL_ACCESS_WINDOW,
      sensorStore,
    );

    const list = await repository.list({ days: null, endDate: "2026-06-01", limit: 5, offset: 0 });
    expect(list.totalCount).toBe(LARGE_ACTIVITY_COUNT);
    expect(list.items).toHaveLength(5);
    expect(list.items.map(({ name }) => name)).toEqual([
      "ClickHouse Large Run 4000",
      "ClickHouse Large Run 3999",
      "ClickHouse Large Run 3998",
      "ClickHouse Large Run 3997",
      "ClickHouse Large Run 3996",
    ]);

    const search = await repository.search({
      startDate: "2026-05-01",
      endDate: "2026-06-01",
      limit: 3,
      compact: true,
    });
    expect(search.totalCount).toBe(LARGE_ACTIVITY_COUNT);
    expect(search.items.map(({ name }) => name)).toEqual([
      "ClickHouse Large Run 4000",
      "ClickHouse Large Run 3999",
      "ClickHouse Large Run 3998",
    ]);

    await expect(repository.countVisibleInWindow({ days: null })).resolves.toBe(
      LARGE_ACTIVITY_COUNT,
    );

    const range = await repository.listRange("2026-05-01", "2026-06-01");
    expect(range).toHaveLength(LARGE_ACTIVITY_COUNT);
    expect(range[0]).toMatchObject({
      id: "00000000-0000-4000-8000-000000004000",
      name: "ClickHouse Large Run 4000",
    });
  }, 120_000);

  it("omits a surviving group's stale source metadata after a member is erased", async () => {
    await testContext.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${FENCE_USER_ID}, 'Issue 2060 Fence User')`);
    await testContext.db.execute(sql`INSERT INTO fitness.provider (id, name, user_id) VALUES
      (${FENCE_PRIMARY_PROVIDER_ID}, 'Fence Primary', ${FENCE_USER_ID}),
      (${FENCE_SECONDARY_PROVIDER_ID}, 'Fence Secondary', ${FENCE_USER_ID})`);
    await testContext.db.execute(sql`INSERT INTO fitness.activity_group
      (id, user_id, anchor_activity_id)
      VALUES (${FENCE_GROUP_ID}, ${FENCE_USER_ID}, ${FENCE_PRIMARY_MEMBER_ID})`);
    await testContext.db.execute(sql`INSERT INTO fitness.activity (
      id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
      started_at, ended_at, name
    ) VALUES
      (${FENCE_PRIMARY_MEMBER_ID}, ${FENCE_GROUP_ID}, ${FENCE_PRIMARY_PROVIDER_ID}, ${FENCE_USER_ID},
        'fence-primary', 'running', 'running',
        '2026-04-02T10:00:00Z', '2026-04-02T11:00:00Z', 'Fence Primary Run'),
      (${FENCE_SECONDARY_MEMBER_ID}, ${FENCE_GROUP_ID}, ${FENCE_SECONDARY_PROVIDER_ID}, ${FENCE_USER_ID},
        'fence-secondary', 'running', 'running',
        '2026-04-02T10:05:00Z', '2026-04-02T11:05:00Z', 'Fence Secondary Run')`);
    // The projection still lists both members and carries the secondary source's title.
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
        local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
        refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${FENCE_GROUP_ID}'), toUUID('${FENCE_USER_ID}'), 'running', 'running',
        toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
        'Stale Secondary Title', 'unknown', ['${FENCE_SECONDARY_PROVIDER_ID}'],
        [toUUID('${FENCE_PRIMARY_MEMBER_ID}'), toUUID('${FENCE_SECONDARY_MEMBER_ID}')],
        [toUUID('${FENCE_PRIMARY_MEMBER_ID}'), toUUID('${FENCE_SECONDARY_MEMBER_ID}')],
        1, 0, now64(9))`,
    );
    // Erase one member while the group survives through the other source.
    await testContext.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = '2026-04-03T00:00:00Z'
          WHERE id = ${FENCE_SECONDARY_MEMBER_ID}`,
    );

    const repository = new ActivityRepository(
      testContext.db,
      FENCE_USER_ID,
      "UTC",
      FULL_ACCESS_WINDOW,
      sensorStore,
    );
    const range = { startDate: "2026-04-01", endDate: "2026-04-05", limit: 10 };
    await expect(repository.search({ ...range, query: "Stale" })).resolves.toMatchObject({
      totalCount: 0,
      items: [],
    });
    await expect(
      repository.search({ ...range, provider: FENCE_SECONDARY_PROVIDER_ID }),
    ).resolves.toMatchObject({ totalCount: 0, items: [] });

    // Refresh the projection to the current membership and the remaining source.
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
        local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
        refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${FENCE_GROUP_ID}'), toUUID('${FENCE_USER_ID}'), 'running', 'running',
        toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), toDateTime64('2026-04-02 11:00:00', 6, 'UTC'),
        'Current Primary Run', 'unknown', ['${FENCE_PRIMARY_PROVIDER_ID}'],
        [toUUID('${FENCE_PRIMARY_MEMBER_ID}')], [toUUID('${FENCE_PRIMARY_MEMBER_ID}')],
        2, 0, now64(9))`,
    );
    await expect(
      repository.search({ ...range, provider: FENCE_PRIMARY_PROVIDER_ID }),
    ).resolves.toMatchObject({
      totalCount: 1,
      items: [
        expect.objectContaining({
          id: FENCE_GROUP_ID,
          name: "Current Primary Run",
        }),
      ],
    });
  }, 60_000);

  it("applies exact account-local date ranges only to canonical facts", async () => {
    await testContext.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${LOCAL_RANGE_USER_ID}, 'Issue 2060 Local Range User')`);
    await testContext.db.execute(sql`INSERT INTO fitness.provider (id, name, user_id)
      VALUES (${LOCAL_RANGE_PROVIDER_ID}, 'Issue 2060 Local Range', ${LOCAL_RANGE_USER_ID})`);
    await testContext.db.execute(sql`INSERT INTO fitness.activity (
      id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
      started_at, ended_at, name
    ) VALUES
      (${LOCAL_RANGE_EARLY_ID}, ${LOCAL_RANGE_EARLY_ID}, ${LOCAL_RANGE_PROVIDER_ID}, ${LOCAL_RANGE_USER_ID},
        'local-early', 'running', 'running',
        '2026-04-03T06:30:00Z', '2026-04-03T07:00:00Z', 'Before Local Midnight'),
      (${LOCAL_RANGE_INSIDE_ID}, ${LOCAL_RANGE_INSIDE_ID}, ${LOCAL_RANGE_PROVIDER_ID}, ${LOCAL_RANGE_USER_ID},
        'local-inside', 'running', 'running',
        '2026-04-03T07:30:00Z', '2026-04-03T08:00:00Z', 'After Local Midnight')`);
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
        local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
        refresh_version, is_deleted, refreshed_at
      ) VALUES
        (toUUID('${LOCAL_RANGE_EARLY_ID}'), toUUID('${LOCAL_RANGE_USER_ID}'), 'running', 'running',
          toDateTime64('2026-04-03 06:30:00', 6, 'UTC'), toDateTime64('2026-04-03 07:00:00', 6, 'UTC'),
          'Before Local Midnight', 'unknown', ['${LOCAL_RANGE_PROVIDER_ID}'],
          [toUUID('${LOCAL_RANGE_EARLY_ID}')], [toUUID('${LOCAL_RANGE_EARLY_ID}')], 1, 0, now64(9)),
        (toUUID('${LOCAL_RANGE_INSIDE_ID}'), toUUID('${LOCAL_RANGE_USER_ID}'), 'running', 'running',
          toDateTime64('2026-04-03 07:30:00', 6, 'UTC'), toDateTime64('2026-04-03 08:00:00', 6, 'UTC'),
          'After Local Midnight', 'unknown', ['${LOCAL_RANGE_PROVIDER_ID}'],
          [toUUID('${LOCAL_RANGE_INSIDE_ID}')], [toUUID('${LOCAL_RANGE_INSIDE_ID}')], 1, 0, now64(9))`,
    );

    const repository = new ActivityRepository(
      testContext.db,
      LOCAL_RANGE_USER_ID,
      "America/Los_Angeles",
      FULL_ACCESS_WINDOW,
      sensorStore,
    );
    const result = await repository.search({
      startDate: "2026-04-03",
      endDate: "2026-04-03",
      limit: 10,
    });
    expect(result.totalCount).toBe(1);
    expect(result.items.map(({ id }) => id)).toEqual([LOCAL_RANGE_INSIDE_ID]);

    // The PostgreSQL source timestamp is just outside the requested local day,
    // while the canonical ClickHouse timestamp is just inside. Full entitlement
    // must let the canonical fact decide the range on both sides of midnight.
    await testContext.db.execute(sql`INSERT INTO fitness.activity (
      id, group_id, provider_id, user_id, external_id, canonical_type, provider_type,
      started_at, ended_at, name
    ) VALUES (
      ${LOCAL_RANGE_MISMATCH_ID}, ${LOCAL_RANGE_MISMATCH_ID}, ${LOCAL_RANGE_PROVIDER_ID},
      ${LOCAL_RANGE_USER_ID}, 'local-mismatch', 'running', 'running',
      '2026-04-03T06:30:00Z', '2026-04-03T07:00:00Z', 'Source Before Local Midnight')`);
    await executeClickHouseTestCommand(
      testContext,
      `INSERT INTO analytics.deduped_activities (
        activity_id, user_id, canonical_type, provider_type, started_at, ended_at, name,
        local_time_source, source_providers, member_activity_ids, active_member_activity_ids,
        refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${LOCAL_RANGE_MISMATCH_ID}'), toUUID('${LOCAL_RANGE_USER_ID}'), 'running', 'running',
        toDateTime64('2026-04-03 07:35:00', 6, 'UTC'), toDateTime64('2026-04-03 08:00:00', 6, 'UTC'),
        'Canonical After Local Midnight', 'unknown', ['${LOCAL_RANGE_PROVIDER_ID}'],
        [toUUID('${LOCAL_RANGE_MISMATCH_ID}')], [toUUID('${LOCAL_RANGE_MISMATCH_ID}')], 1, 0, now64(9))`,
    );

    const mismatched = await repository.search({
      startDate: "2026-04-03",
      endDate: "2026-04-03",
      limit: 10,
    });
    expect(mismatched.items.map(({ id }) => id).sort()).toEqual(
      [LOCAL_RANGE_INSIDE_ID, LOCAL_RANGE_MISMATCH_ID].sort(),
    );
    const previousDay = await repository.search({
      startDate: "2026-04-02",
      endDate: "2026-04-02",
      limit: 10,
    });
    expect(previousDay.items.map(({ id }) => id)).not.toContain(LOCAL_RANGE_MISMATCH_ID);
  }, 60_000);
});
