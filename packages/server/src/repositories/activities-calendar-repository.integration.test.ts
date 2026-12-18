import { randomUUID } from "node:crypto";
import { formatDateTime } from "@dofek/format/format";
import { sql } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClickHouseClientFromEnv } from "../../../../src/db/clickhouse.ts";
import {
  buildActivitySummaryRowsTableSql,
  buildActivitySummaryViewSql,
} from "../../../../src/db/clickhouse-activity-summary.ts";
import { buildPostgresFitnessActivityRawTableStatement } from "../../../../src/db/clickhouse-raw-tables.ts";
import { persistClimbingLogEntries } from "../../../../src/db/climbing-log-sync.ts";
import { cyclingPowerSchemaStatements } from "../../../../src/db/cycling-power-schema.ts";
import { activity } from "../../../../src/db/schema/activity.ts";
import { TEST_USER_ID as userId } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { ensureProvider } from "../../../../src/db/tokens.ts";
import { buildAccountErasureFenceTableSql } from "../../../../src/metric-stream/clickhouse-table.ts";
import { createIntegrationMswFixture } from "../../../../src/test/early-msw-lifecycle.ts";
import { failOnUnhandledExternalRequest } from "../../../../src/test/msw.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import { routeMapPreview } from "../lib/map-preview.ts";
import { calendarRouter } from "../routers/calendar.ts";
import { buildTestAnalyticsTableStatement } from "../routers/clickhouse-integration-test-models.ts";
import { ActivitiesCalendarRepository } from "./activities-calendar-repository.ts";
import { ActivityOverviewRepository } from "./activity-overview-repository.ts";
import { ClickHouseActivitySensorStore } from "./clickhouse-activity-sensor-store.ts";
import { ClimbingActivityLogEntryRepository } from "./climbing-activity-log-entry-repository.ts";

async function createCalendarFixture(
  context: TestContext,
  activities: readonly (typeof activity.$inferSelect)[],
  recordedLocation?: { activityId: string; latitude: number; longitude: number },
  summaryVersions?: Array<{
    activity_id: string;
    total_distance: number;
    refresh_version: number;
    is_deleted: number;
  }>,
) {
  const client = createClickHouseClientFromEnv();
  const database = `calendar_test_${randomUUID().replaceAll("-", "")}`;
  const rewrite = (query: string) =>
    query.replace(/\b(analytics|postgres_fitness|ingest)\b/g, database);
  context.addCleanup(async () => {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.close?.();
  });
  await client.command({ query: `CREATE DATABASE ${database}` });
  await client.command({ query: rewrite(buildAccountErasureFenceTableSql()) });
  for (const statement of [
    buildPostgresFitnessActivityRawTableStatement(),
    buildTestAnalyticsTableStatement("analytics.deduped_activities"),
    buildTestAnalyticsTableStatement("analytics.activity_location_sample"),
    buildActivitySummaryRowsTableSql(),
    ...cyclingPowerSchemaStatements(),
    buildActivitySummaryViewSql(),
    "CREATE TABLE analytics.user_profile_current (id UUID,max_hr Nullable(Int32),resting_hr Nullable(Int32)) ENGINE=Memory",
    "CREATE TABLE analytics.activity_location_member_change (user_id UUID,member_activity_id UUID,changed_at DateTime64(9,'UTC')) ENGINE=Memory",
  ]) {
    await client.command({ query: rewrite(statement) });
  }
  if (!client.insert) throw new Error("ClickHouse calendar fixtures require inserts");
  const timestamp = (date: Date | null) =>
    date?.toISOString().replace("T", " ").replace("Z", "") ?? null;
  await client.insert({
    table: `${database}.activity`,
    format: "JSONEachRow",
    values: activities.map((row) => ({
      id: row.id,
      group_id: row.groupId,
      user_id: row.userId,
      provider_id: row.providerId,
      external_id: row.externalId,
      name: row.name,
      canonical_type: row.canonicalType,
      provider_type: row.providerType,
      modality: row.modality,
      started_at: timestamp(row.startedAt),
      ended_at: timestamp(row.endedAt),
      provider_absent_at: timestamp(row.providerAbsentAt),
    })),
  });
  await client.insert({
    table: `${database}.deduped_activities`,
    format: "JSONEachRow",
    values: activities
      .filter((row) => row.providerAbsentAt === null)
      .map((row) => ({
        activity_id: row.groupId,
        user_id: row.userId,
        provider_id: row.providerId,
        canonical_type: row.canonicalType,
        primary_canonical_type: row.canonicalType,
        provider_type: row.providerType,
        modality: row.modality,
        name: row.name,
        started_at: timestamp(row.startedAt),
        ended_at: timestamp(row.endedAt),
        local_time_source: "unknown",
        primary_activity_id: row.id,
        primary_provider_id: row.providerId,
        member_activity_ids: [row.id],
        source_external_ids: [
          {
            providerId: row.providerId,
            externalId: row.externalId ?? "",
            memberActivityId: row.id,
          },
        ],
        refreshed_at: "2026-10-02 16:00:00",
      })),
  });
  if (recordedLocation) {
    const row = activities.find((candidate) => candidate.id === recordedLocation.activityId);
    if (!row) throw new Error("Recorded location requires its fixture activity");
    await client.insert({
      table: `${database}.activity_summary_rows`,
      format: "JSONEachRow",
      values: [
        {
          activity_id: row.groupId,
          user_id: row.userId,
          canonical_type: row.canonicalType,
          started_at: timestamp(row.startedAt),
          ended_at: timestamp(row.endedAt),
          centroid_lat: recordedLocation.latitude,
          centroid_lng: recordedLocation.longitude,
          refresh_version: 1,
          is_deleted: 0,
          refreshed_at: "2026-10-02 16:00:00",
        },
      ],
    });
  }
  if (summaryVersions) {
    await client.command({
      query: rewrite(`INSERT INTO analytics.cycling_power_observation_rows (user_id, activity_id)
        SELECT toUUID('${userId}'), generateUUIDv4() FROM numbers(8192)`),
    });
    await client.insert({
      table: `${database}.activity_summary_rows`,
      format: "JSONEachRow",
      values: summaryVersions.map((version) => ({
        ...version,
        user_id: userId,
        refreshed_at: "2026-10-02 16:00:00",
      })),
    });
  }
  return new ClickHouseActivitySensorStore({
    command: (options) => client.command({ ...options, query: rewrite(options.query) }),
    query: (options) =>
      client.query({
        ...options,
        query: rewrite(options.query),
        ...(summaryVersions ? { clickhouse_settings: { max_rows_to_read: 1024 } } : {}),
      }),
  });
}

describe("Activities list source tree hydration", () => {
  let context: TestContext;
  let repository: ActivitiesCalendarRepository;
  let overviewRepository: ActivityOverviewRepository;
  const groupId = randomUUID();
  const climbingGroupId = randomUUID();
  const climbingMemberId = randomUUID();
  const pelotonMemberId = randomUUID();
  const ids = Array.from({ length: 5 }, () => randomUUID());
  const absentId = randomUUID();
  const staleGroupId = randomUUID();
  beforeAll(async () => {
    context = await setupTestDatabase();
    const providers = ["wahoo", "strava", "strava", "apple_health", "garmin"];
    for (const provider of new Set(providers)) {
      await ensureProvider(context.db, provider, provider, undefined, userId);
    }
    await ensureProvider(context.db, "kaya", "Kaya", undefined, userId);
    await ensureProvider(context.db, "peloton", "Peloton", undefined, userId);
    await context.db.insert(activity).values({
      id: climbingMemberId,
      groupId: climbingGroupId,
      userId,
      providerId: "kaya",
      externalId: "primary-type-climbing",
      canonicalType: "climbing",
      providerType: "rock_climbing",
      startedAt: new Date("2026-10-02T14:00:00Z"),
      endedAt: new Date("2026-10-02T14:30:00Z"),
    });
    await context.db.insert(activity).values({
      id: pelotonMemberId,
      groupId: climbingGroupId,
      userId,
      providerId: "peloton",
      externalId: "primary-type-cardio",
      canonicalType: "cardio",
      providerType: "cardio",
      startedAt: new Date("2026-10-02T14:00:00Z"),
      endedAt: new Date("2026-10-02T14:30:00Z"),
    });
    await context.db.insert(activity).values(
      providers.map((providerId, index) => ({
        id: ids[index],
        groupId,
        userId,
        providerId,
        externalId: `source-tree-${index}`,
        canonicalType: "cycling" as const,
        providerType: "cycling",
        startedAt: new Date("2026-10-02T12:00:00Z"),
        endedAt: new Date("2026-10-02T12:30:00Z"),
      })),
    );
    const client = createClickHouseClientFromEnv();
    const database = `source_tree_test_${randomUUID().replaceAll("-", "")}`;
    const rewrite = (query: string) =>
      query.replace(/\b(analytics|postgres_fitness|ingest)\b/g, database);
    context.addCleanup(async () => {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close?.();
    });
    await client.command({ query: `CREATE DATABASE ${database}` });
    await client.command({ query: rewrite(buildAccountErasureFenceTableSql()) });
    for (const table of ["deduped_activities", "activity_location_sample"]) {
      await client.command({
        query: rewrite(buildTestAnalyticsTableStatement(`analytics.${table}`)),
      });
    }
    await client.command({ query: rewrite(buildActivitySummaryRowsTableSql()) });
    for (const statement of cyclingPowerSchemaStatements())
      await client.command({ query: rewrite(statement) });
    await client.command({ query: rewrite(buildActivitySummaryViewSql()) });
    await client.command({
      query: `CREATE TABLE ${database}.activity
      (id UUID, group_id UUID, user_id UUID, provider_id String, external_id String,
       name Nullable(String), canonical_type String, modality Nullable(String),
       started_at DateTime64(6, 'UTC'), ended_at Nullable(DateTime64(6, 'UTC')),
       source_name Nullable(String), timezone Nullable(String), start_utc_offset_minutes Nullable(Int16),
       end_utc_offset_minutes Nullable(Int16), local_time_source String,
       provider_absent_at Nullable(DateTime64(6, 'UTC')), _peerdb_is_deleted UInt8)
      ENGINE=ReplacingMergeTree ORDER BY (user_id, id)`,
    });
    await client.command({
      query: `INSERT INTO ${database}.activity
      (id,group_id,user_id,provider_id,external_id,canonical_type,started_at,ended_at,source_name,local_time_source,provider_absent_at)
      VALUES ('${absentId}','${absentId}','${userId}','strava','removed-source-tree','cycling',
        '2026-10-02 12:00:00','2026-10-02 12:30:00','Garmin Edge 530','unknown','2026-10-03 12:00:00')`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.user_profile_current
      (id UUID, max_hr Nullable(Int32), resting_hr Nullable(Int32)) ENGINE=Memory`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.activity_location_member_change
      (user_id UUID, member_activity_id UUID, changed_at DateTime64(9, 'UTC')) ENGINE=Memory`,
    });
    const sourceMaps = providers
      .map(
        (provider, index) =>
          `map('providerId','${provider}','externalId','source-tree-${index}','memberActivityId','${ids[index]}')`,
      )
      .join(",");
    const evidence = [
      [0, 1],
      [1, 2],
      [0, 3],
    ]
      .map(
        ([upstream, downstream]) =>
          `map('upstreamMemberActivityId','${ids[upstream ?? 0]}','downstreamMemberActivityId','${ids[downstream ?? 0]}','field','external_id','value','fixture-reference')`,
      )
      .join(",");
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities
      (activity_id, user_id, provider_id, canonical_type, provider_type, started_at, ended_at,
       local_time_source, primary_activity_id, primary_provider_id, member_activity_ids,
       source_external_ids, origin_evidence, refreshed_at)
      VALUES ('${groupId}','${userId}','wahoo','cycling','cycling','2026-10-02 12:00:00','2026-10-02 12:30:00',
        'unknown','${ids[0]}','wahoo',[${ids.map((id) => `'${id}'`).join(",")}],
        [${sourceMaps}],[${evidence}],'2026-10-02 12:35:00')`,
    });
    const sensorStore = new ClickHouseActivitySensorStore({
      command: (options) => client.command({ ...options, query: rewrite(options.query) }),
      query: (options) => client.query({ ...options, query: rewrite(options.query) }),
    });
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities
        (activity_id, user_id, provider_id, canonical_type, primary_canonical_type,
         provider_type, name, started_at, ended_at, local_time_source,
         primary_activity_id, primary_provider_id, member_activity_ids, source_external_ids, refreshed_at)
        VALUES ('${climbingGroupId}','${userId}','peloton','climbing','cardio',
          'cardio','Kaya climbing','2026-10-02 14:00:00','2026-10-02 14:30:00','unknown',
          '${pelotonMemberId}','peloton',['${climbingMemberId}','${pelotonMemberId}'],
          [map('providerId','kaya','externalId','primary-type-climbing','memberActivityId','${climbingMemberId}'), map('providerId','peloton','externalId','primary-type-cardio','memberActivityId','${pelotonMemberId}')],
          '2026-10-02 14:35:00')`,
    });
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities
        (activity_id,user_id,provider_id,canonical_type,provider_type,started_at,ended_at,local_time_source)
        VALUES ('${staleGroupId}','${userId}','wahoo','cycling','cycling',
          '2026-10-02 15:00:00','2026-10-02 15:30:00','unknown')`,
    });
    repository = new ActivitiesCalendarRepository(context.db, userId, "UTC", sensorStore);
    overviewRepository = new ActivityOverviewRepository(context.db, userId, "UTC", sensorStore);
  });
  afterAll(async () => {
    await context.cleanup();
  });
  it("paginates visible active and hidden records before enrichment with stable boundaries", async () => {
    const input = { weeks: 1, endDate: "2026-10-02", includeProviderAbsent: true, pageSize: 1 };
    const pages = await Promise.all(
      [0, 1, 2].map((page) => repository.getPage({ ...input, page })),
    );
    expect(
      pages.map((page) => ({
        totalCount: page.totalCount,
        page: page.page,
        pageSize: page.pageSize,
      })),
    ).toEqual([0, 1, 2].map((page) => ({ totalCount: 3, page, pageSize: 1 })));
    const entries = pages.flatMap((page) => page.days.flatMap((day) => day.activities));
    expect(entries.map((entry) => entry.id)).toEqual([
      climbingGroupId,
      ...[groupId, absentId].sort(),
    ]);
    expect(entries.find((entry) => entry.id === absentId)?.isProviderAbsent).toBe(true);
    expect(await repository.getPage({ ...input, page: 9 })).toEqual(pages[2]);
    const active = await repository.getPage({
      ...input,
      page: 0,
      pageSize: 20,
      includeProviderAbsent: false,
    });
    expect(active.totalCount).toBe(2);
    expect(active.days.flatMap((day) => day.activities.map((entry) => entry.id))).toEqual([
      climbingGroupId,
      groupId,
    ]);
    const filtered = await repository.getPage({ ...input, activityType: "climbing", page: 0 });
    expect(filtered.totalCount).toBe(1);
    expect(filtered.days[0]?.activities[0]?.id).toBe(climbingGroupId);
    expect(await repository.getPage({ ...input, activityType: "running", page: 5 })).toEqual({
      days: [],
      totalCount: 0,
      page: 0,
      pageSize: 1,
    });
    expect(await overviewRepository.getActivityOverview(input)).toMatchObject({
      activityCount: 2,
      totalMinutes: 60,
    });

    const explicit = await repository.getPage({
      weeks: 1,
      startDate: "2026-10-02",
      endDate: "2026-10-02",
      dateOrder: "oldest",
      page: 0,
      pageSize: 20,
      includeProviderAbsent: false,
    });
    expect(explicit).toMatchObject({
      totalCount: 2,
      plannedWindow: { startDate: "2026-10-02", endDate: "2026-10-02" },
    });
    expect(explicit.days.map((day) => day.date)).toEqual(["2026-10-02"]);
    const outside = await repository.getPage({
      weeks: 1,
      startDate: "2026-09-01",
      endDate: "2026-09-07",
      page: 0,
      pageSize: 20,
    });
    expect(outside).toMatchObject({
      days: [],
      totalCount: 0,
      plannedWindow: { startDate: "2026-09-01", endDate: "2026-09-07" },
    });
  });
  it("filters cards and overview by group type while preserving origin provenance", async () => {
    const input = { weeks: 1, endDate: "2026-10-02", activityType: "climbing" };
    const days = await repository.getWeekList(input);
    expect(days.flatMap((day) => day.activities)).toEqual([
      expect.objectContaining({
        id: climbingGroupId,
        activityType: "climbing",
        primaryActivityType: "cardio",
        source: expect.objectContaining({
          tree: expect.objectContaining({
            primary: expect.objectContaining({
              id: pelotonMemberId,
              details: [{ label: "Recording type", value: "Cardio" }],
            }),
          }),
        }),
      }),
    ]);
    expect(await overviewRepository.getActivityOverview(input)).toMatchObject({
      activityCount: 1,
      totalMinutes: 30,
      activityTypes: ["climbing", "cycling"],
    });
    expect(
      (await repository.getWeekList({ ...input, activityType: "cycling" }))
        .flatMap((day) => day.activities)
        .map((entry) => entry.id),
    ).toEqual([groupId]);
    expect(await repository.getWeekList({ ...input, activityType: "cardio" })).toEqual([]);
    expect(
      await overviewRepository.getActivityOverview({ ...input, activityType: "cardio" }),
    ).toMatchObject({ activityCount: 0 });
  });
  it("hydrates stored evidence branches, duplicate provider records, and disconnected sources", async () => {
    const entries = (await repository.getWeekList({ weeks: 1, endDate: "2026-10-02" })).flatMap(
      (day) => day.activities,
    );
    const entry = entries.find((candidate) => candidate.id === groupId);
    expect(entry?.source.tree).toMatchObject({
      primary: {
        id: ids[0],
        children: [
          {
            id: ids[3],
            providerId: "apple_health",
            description: null,
            children: [],
          },
          { id: ids[1], providerId: "strava", children: [{ id: ids[2], providerId: "strava" }] },
        ],
      },
      otherSources: [{ id: ids[4], providerId: "garmin", description: null }],
    });
  });
  it("hydrates removed-record identity and recording-device attribution", async () => {
    const entries = (
      await repository.getWeekList({ weeks: 1, endDate: "2026-10-02", includeProviderAbsent: true })
    ).flatMap((day) => day.activities);
    expect(entries.find((entry) => entry.id === absentId)?.source.tree).toMatchObject({
      primary: {
        label: "Garmin Edge 530",
        description: null,
        children: [
          {
            id: absentId,
            providerId: "strava",
            label: "Strava",
            description: `Removed from provider ${formatDateTime("2026-10-03 12:00:00")}`,
            url: null,
          },
        ],
      },
      otherSources: [],
    });
  });
});

describe("Activities list climbing source GPS", () => {
  let context: TestContext;
  let repository: ActivitiesCalendarRepository;
  let sourceGroup: string;
  let recordedGroup: string;
  let unknownGroup: string;
  let sourceActivityId: string;
  beforeAll(async () => {
    context = await setupTestDatabase();
    await ensureProvider(context.db, "openbeta", "OpenBeta", undefined, userId);
    const rows = await context.db
      .insert(activity)
      .values(
        ["source", "recorded", "unknown"].map((name, index) => ({
          userId,
          providerId: "openbeta",
          externalId: name,
          name,
          canonicalType: "climbing" as const,
          providerType: "rock-climbing",
          startedAt: new Date(`2026-10-02T${12 + index}:00:00Z`),
          endedAt: new Date(`2026-10-02T${12 + index}:30:00Z`),
        })),
      )
      .returning();
    const source = rows.find((row) => row.name === "source");
    const recorded = rows.find((row) => row.name === "recorded");
    const unknown = rows.find((row) => row.name === "unknown");
    if (!source?.groupId || !recorded?.groupId || !unknown?.groupId)
      throw new Error("Expected activity groups");
    sourceGroup = source.groupId;
    sourceActivityId = source.id;
    recordedGroup = recorded.groupId;
    unknownGroup = unknown.groupId;
    await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "openbeta",
      entries: [
        {
          externalId: "source-log",
          activityId: source.id,
          attempts: [{ scope: "climb", ropeMethod: "lead" }],
          climb: {
            externalId: "area-route",
            name: "Area route",
            kind: "route",
            areas: [
              {
                externalId: "boulder-canyon",
                name: "Boulder Canyon",
                coordinates: { latitude: 40.007, longitude: -105.4 },
              },
            ],
          },
        },
        {
          externalId: "recorded-log",
          activityId: recorded.id,
          attempts: [{ scope: "climb", ropeMethod: "lead" }],
          climb: {
            externalId: "exact-route",
            name: "Exact route",
            kind: "route",
            coordinates: { latitude: 40.007, longitude: -105.4 },
          },
        },
      ],
    });
    const sensorStore = await createCalendarFixture(context, rows, {
      activityId: recorded.id,
      latitude: 37.8,
      longitude: -122.4,
    });
    repository = new ActivitiesCalendarRepository(context.db, userId, "UTC", sensorStore);
  });
  afterAll(async () => {
    await context.cleanup();
  });

  it("serves attached Area points through weekList while retaining recorded GPS and GPS-less activities", async () => {
    const days = await repository.getWeekList({ weeks: 1, endDate: "2026-10-02" });
    const entries = days.flatMap((day) => day.activities);
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.id === sourceGroup)?.location).toMatchObject({
      kind: "climbing_source",
      mapPreview: { routePath: null },
      sourcePoints: [
        {
          x: 512,
          y: 288,
          location: {
            scope: "area",
            name: "Boulder Canyon",
            providerId: "openbeta",
            coordinates: { latitude: 40.007, longitude: -105.4 },
          },
        },
      ],
    });
    expect(entries.find((entry) => entry.id === recordedGroup)?.location).toEqual({
      kind: "recorded_gps",
      centroidLat: 37.8,
      centroidLng: -122.4,
      mapPreview: routeMapPreview([{ lat: 37.8, lng: -122.4 }]),
    });
    expect(entries.find((entry) => entry.id === unknownGroup)?.location).toBeNull();
  });
  it("bounds cycling power reads when paginating visible summaries", async () => {
    const calendarActivities = await context.db
      .insert(activity)
      .values(
        ["live", "deleted"].map((kind, index) => ({
          userId,
          providerId: "openbeta",
          externalId: `calendar-${kind}`,
          name: `calendar-${kind}`,
          canonicalType: "cycling" as const,
          providerType: "cycling",
          startedAt: new Date(`2026-11-10T${10 + index}:00:00Z`),
          endedAt: new Date(`2026-11-10T${11 + index}:00:00Z`),
        })),
      )
      .returning();
    const liveActivity = calendarActivities[0];
    const deletedActivity = calendarActivities[1];
    if (!liveActivity?.groupId || !deletedActivity?.groupId) {
      throw new Error("Expected both calendar activity groups");
    }
    const liveGroupId = liveActivity.groupId;
    const deletedGroupId = deletedActivity.groupId;
    const sensorStore = await createCalendarFixture(context, calendarActivities, undefined, [
      { activity_id: liveGroupId, total_distance: 1000, refresh_version: 1, is_deleted: 0 },
      { activity_id: liveGroupId, total_distance: 2500, refresh_version: 2, is_deleted: 0 },
      { activity_id: deletedGroupId, total_distance: 3000, refresh_version: 1, is_deleted: 0 },
      { activity_id: deletedGroupId, total_distance: 4000, refresh_version: 2, is_deleted: 1 },
    ]);
    const page = await new ActivitiesCalendarRepository(
      context.db,
      userId,
      "UTC",
      sensorStore,
    ).getPage({
      weeks: 1,
      endDate: "2026-11-10",
      page: 0,
      pageSize: 20,
    });
    expect(page).toMatchObject({ page: 0, pageSize: 20 });
    const entries = page.days.flatMap((day) => day.activities);
    expect(page.totalCount).toBe(2);
    expect(entries.find(({ id }) => id === liveGroupId)).toMatchObject({
      distanceMeters: 2500,
    });
    expect(entries.find(({ id }) => id === deletedGroupId)).toMatchObject({
      distanceMeters: null,
    });
  });
  it("uses the saved grade preference for the same consolidated source graphs as detail", async () => {
    await ensureProvider(context.db, "mountain-project", "Mountain Project", undefined, userId);
    const [member] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "mountain-project",
        externalId: "preferred-member",
        groupId: sourceGroup,
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T12:00:00Z"),
      })
      .onConflictDoUpdate({
        target: [activity.userId, activity.providerId, activity.externalId],
        set: { groupId: sourceGroup },
      })
      .returning();
    if (!member) throw new Error("Expected member");
    for (const { providerId, activityId, externalId, french } of [
      {
        providerId: "openbeta",
        activityId: sourceActivityId,
        externalId: "source-log",
        french: "6a",
      },
      {
        providerId: "mountain-project",
        activityId: member.id,
        externalId: "preferred-log",
        french: "6b",
      },
    ]) {
      await persistClimbingLogEntries(context.db, {
        userId,
        providerId,
        entries: [
          {
            externalId,
            activityId,
            attempts: [{ scope: "climb", ropeMethod: "lead" }],
            climb: {
              externalId: "area-route",
              name: "Area route",
              kind: "route",
              publishedGrades: [
                { value: "5.10a", system: "yds" },
                { value: french, system: "french" },
              ],
              areas: [
                {
                  externalId: "boulder-canyon",
                  name: "Boulder Canyon",
                  coordinates: { latitude: 40.007, longitude: -105.4 },
                },
              ],
            },
          },
        ],
      });
    }
    await context.db.execute(sql`INSERT INTO fitness.user_settings (user_id,key,value)
      VALUES (${userId}::uuid,'climbingGradeSystems','{"boulder":"v_scale","route":"french"}'::jsonb)
      ON CONFLICT (user_id,key) DO UPDATE SET value=EXCLUDED.value`);
    const details = (
      await new ClimbingActivityLogEntryRepository(context.db, userId, "UTC", undefined, {
        boulder: "v_scale",
        route: "french",
      }).getActivityLogEntries(sourceGroup)
    ).map((entry) => entry.toDetail());
    expect(details).toHaveLength(2);
    const days = await repository.getWeekList({ weeks: 1, endDate: "2026-10-02" });
    const location = days
      .flatMap((day) => day.activities)
      .find((entry) => entry.id === sourceGroup)?.location;
    if (location?.kind !== "climbing_source") throw new Error("Expected climbing source thumbnail");
    expect(location.sourcePoints).toHaveLength(2);
    expect(location.sourcePoints.map((point) => point.location)).toEqual(
      expect.arrayContaining(details.map((entry) => entry.mapLocation)),
    );
  });
});

describe("Activities list cycling modality", () => {
  let context: TestContext;
  let repository: ActivitiesCalendarRepository;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await ensureProvider(context.db, "wahoo", "Wahoo", undefined, userId);
    const rows = await context.db
      .insert(activity)
      .values(
        [false, true].flatMap((isProviderAbsent) =>
          (["indoor", "virtual", "road", null] as const).map((modality, index) => ({
            userId,
            providerId: "wahoo",
            externalId: `cycling-${modality}-${isProviderAbsent}`,
            name: `cycling-${modality}-${isProviderAbsent}`,
            canonicalType: "cycling" as const,
            providerType: "cycling",
            modality,
            startedAt: new Date(`2026-10-02T${10 + index}:00:00Z`),
            endedAt: new Date(`2026-10-02T${10 + index}:30:00Z`),
            providerAbsentAt: isProviderAbsent ? new Date("2026-10-03T12:00:00Z") : null,
          })),
        ),
      )
      .returning();
    const sensorStore = await createCalendarFixture(context, rows);
    repository = new ActivitiesCalendarRepository(context.db, userId, "UTC", sensorStore);
  });

  afterAll(async () => {
    await context.cleanup();
  });

  it("preserves stored cycling modality through active and provider-absent week lists", async () => {
    const activeDays = await repository.getWeekList({ weeks: 1, endDate: "2026-10-02" });
    const activeEntries = activeDays
      .flatMap((day) => day.activities)
      .filter((entry) => entry.activityType === "cycling");
    expect(activeEntries).toHaveLength(4);
    expect(activeEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "cycling-indoor-false", modality: "indoor" }),
        expect.objectContaining({ name: "cycling-virtual-false", modality: "virtual" }),
        expect.objectContaining({ name: "cycling-road-false", modality: "road" }),
        expect.objectContaining({ name: "cycling-null-false", modality: null }),
      ]),
    );

    const allDays = await repository.getWeekList({
      weeks: 1,
      endDate: "2026-10-02",
      includeProviderAbsent: true,
    });
    const absentEntries = allDays
      .flatMap((day) => day.activities)
      .filter((entry) => entry.activityType === "cycling" && entry.isProviderAbsent);
    expect(absentEntries).toHaveLength(4);
    expect(absentEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "cycling-indoor-true", modality: "indoor" }),
        expect.objectContaining({ name: "cycling-virtual-true", modality: "virtual" }),
        expect.objectContaining({ name: "cycling-road-true", modality: "road" }),
        expect.objectContaining({ name: "cycling-null-true", modality: null }),
      ]),
    );
  });
});

describe("Point-only activity calendar visibility", () => {
  let context: TestContext;
  let sensorStore: ClickHouseActivitySensorStore;
  let pointGroupId: string;
  beforeAll(async () => {
    context = await setupTestDatabase();
    await ensureProvider(context.db, "kilter", "Kilter Board", undefined, userId);
    await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "kilter",
      entries: [
        {
          externalId: "single-point",
          activityObservation: { recordedAt: "2026-11-10T01:00:00Z" },
          attempts: [],
        },
      ],
    });
    const [unfinished] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "kilter",
        externalId: "unfinished",
        canonicalType: "cycling",
        providerType: "cycling",
        startedAt: new Date("2026-11-10T03:00:00Z"),
      })
      .returning();
    const points = await context.db
      .select()
      .from(activity)
      .where(sql`user_id=${userId} AND provider_type='climbing_log'`);
    const point = points[0];
    if (!point || !unfinished) throw new Error("Expected point and unfinished recording");
    pointGroupId = point.groupId;
    sensorStore = await createCalendarFixture(context, [point, unfinished]);
  });
  afterAll(async () => {
    await context?.cleanup();
  });
  it("shows one point with unknown duration across calendar, page and overview without exposing unfinished recordings", async () => {
    const input = { weeks: 1, endDate: "2026-11-10" };
    const repository = new ActivitiesCalendarRepository(context.db, userId, "UTC", sensorStore);
    const days = await repository.getWeekList(input);
    expect(
      days.flatMap((day) =>
        day.activities.map((entry) => ({
          id: entry.id,
          durationMin: entry.durationMin,
          endedAt: entry.endedAt,
          sourceCount: entry.source.sourceCount,
        })),
      ),
    ).toEqual([{ id: pointGroupId, durationMin: null, endedAt: null, sourceCount: 1 }]);
    const page = await repository.getPage({ ...input, page: 0, pageSize: 10 });
    expect(page.totalCount).toBe(1);
    expect(page.days).toEqual(days);
    const overview = await new ActivityOverviewRepository(
      context.db,
      userId,
      "UTC",
      sensorStore,
    ).getActivityOverview(input);
    expect(overview).toMatchObject({
      activityCount: 1,
      totalMinutes: 0,
      activityTypes: ["climbing"],
    });
  });
});

describe("Calendar measured duration precision", () => {
  let context: TestContext;
  let sensorStore: ClickHouseActivitySensorStore;
  let measuredActivityId: string;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await ensureProvider(context.db, "wahoo", "Wahoo", undefined, userId);
    const [measuredActivity] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "wahoo",
        externalId: "fractional-second-duration",
        canonicalType: "cycling",
        providerType: "cycling",
        startedAt: new Date("2026-03-01T10:00:00.490Z"),
        endedAt: new Date("2026-03-01T11:30:27.410Z"),
      })
      .returning();
    if (!measuredActivity) throw new Error("Expected the measured-duration fixture activity");
    measuredActivityId = measuredActivity.groupId;
    sensorStore = await createCalendarFixture(context, [measuredActivity]);
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  it("matches server detail duration at sub-second boundaries", async () => {
    const days = await new ActivitiesCalendarRepository(
      context.db,
      userId,
      "UTC",
      sensorStore,
    ).getWeekList({ weeks: 1, endDate: "2026-03-01" });
    const entry = days.flatMap((day) => day.activities).find(({ id }) => id === measuredActivityId);

    expect(entry?.durationMin).toBe(90.4);
  });
});

it("searches historical activity titles and rechecks current ownership, type, visibility and entitlement", async () => {
  const context = await setupTestDatabase();
  const external = createIntegrationMswFixture();
  context.addCleanup(async () => {
    external.deactivate();
    vi.unstubAllEnvs();
  });

  try {
    const otherUser = randomUUID();
    await context.db.execute(
      sql`INSERT INTO fitness.user_profile(id, name) VALUES (${otherUser}, 'Other search user')`,
    );
    await ensureProvider(context.db, "wahoo", "Wahoo", undefined, userId);
    const candidates = await context.db
      .insert(activity)
      .values(
        [
          { slug: "hidden", date: "2026-11-17" },
          { slug: "deleted", date: "2026-11-16" },
          { slug: "other", date: "2026-11-15", owner: otherUser },
          { slug: "wrong-type", date: "2026-11-14", type: "running" as const },
          { slug: "historical", date: "2021-05-14" },
          { slug: "recent", date: "2026-11-13" },
        ].map(({ slug, date, owner, type }) => ({
          userId: owner ?? userId,
          providerId: "wahoo",
          externalId: slug,
          name: "Golden Hill",
          canonicalType: type ?? ("cycling" as const),
          providerType: type ?? "cycling",
          startedAt: new Date(`${date}T12:00:00Z`),
          endedAt: new Date(`${date}T13:00:00Z`),
        })),
      )
      .returning();
    const sensorStore = await createCalendarFixture(context, candidates);
    await context.db.execute(sql`UPDATE fitness.activity SET provider_absent_at = now()
      WHERE user_id = ${userId} AND external_id = 'hidden'`);
    await context.db.execute(sql`UPDATE fitness.activity SET deleted_at = now()
      WHERE user_id = ${userId} AND external_id = 'deleted'`);

    vi.stubEnv("ACTIVITY_SEARCH_ENABLED", "true");
    vi.stubEnv("ACTIVITY_SEARCH_READ_URL", "https://reader:secret@search.example.test");
    vi.stubEnv("CREDENTIAL_ENCRYPTION_KEY_BASE64", Buffer.alloc(32, 1).toString("base64"));
    const indexPath = "https://search.example.test/dofek-activity-search-v1";
    external.activate({ onUnhandledFrame: failOnUnhandledExternalRequest });
    external.use(
      http.post(`${indexPath}/_mget`, () =>
        HttpResponse.json({ docs: [{ found: true, _source: { state: { ready: true } } }] }),
      ),
      http.post(`${indexPath}/_search`, async ({ request }) => {
        const query = z
          .object({
            size: z.number(),
            search_after: z.tuple([z.number(), z.number(), z.string()]).optional(),
            query: z.object({ bool: z.object({ filter: z.array(z.unknown()) }) }),
          })
          .parse(await request.json());
        expect(query.query.bool.filter).toEqual([
          { term: { userId } },
          { term: { activityType: "cycling" } },
        ]);
        const start = query.search_after
          ? candidates.findIndex(({ groupId }) => groupId === query.search_after?.[2]) + 1
          : 0;
        const hits = candidates
          .slice(start, start + query.size)
          .map(({ startedAt, groupId }, index) => ({
            sort: [candidates.length - start - index, startedAt.getTime(), groupId],
          }));
        return HttpResponse.json({ hits: { hits } });
      }),
    );
    const caller = (accessWindow?: AccessWindow) =>
      calendarRouter.createCaller({
        db: context.db,
        userId,
        timezone: "UTC",
        accessWindow,
        sensorStore,
        accountErasureRestoreLedger: {
          findIntent: async () => null,
          listIntentReferences: async () => [],
          listIntentsForIdentities: async () => [],
          recordIntent: async () => undefined,
        },
      });
    const input = { title: "golden hi", activityType: "cycling", pageSize: 1 };
    const first = await caller().searchActivities(input);
    expect(first.activities.map(({ date }) => date)).toEqual(["2021-05-14"]);
    expect(first.next).not.toBeNull();
    const second = await caller().searchActivities({ ...input, cursor: first.next });
    expect(second.activities.map(({ date }) => date)).toEqual(["2026-11-13"]);
    expect(second.next).toBeNull();
    const limited = await caller({
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-11-11",
      endDateExclusive: "2026-11-18",
    }).searchActivities(input);
    expect(limited.activities.map(({ date }) => date)).toEqual(["2026-11-13"]);
  } finally {
    await context.cleanup();
  }
});
