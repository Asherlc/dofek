import { randomBytes } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildActivitySensorSummaryRowsTableSql } from "./clickhouse-activity-sensor-summary-test-helpers.ts";
import { buildActivityStepCadenceRowsTableSql } from "./clickhouse-activity-step-cadence.ts";
import { buildActivitySummaryRowsTableSql } from "./clickhouse-activity-summary.ts";
import { readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

const canonicalActivityId = "00000000-0000-0000-0000-000000000111";
const memberActivityId = "00000000-0000-0000-0000-000000000222";
const missingMetricActivityId = "00000000-0000-0000-0000-000000000333";
const zeroMetricActivityId = "00000000-0000-0000-0000-000000000444";
const testUserId = "00000000-0000-0000-0000-000000000001";

type ClickHouseClient = ReturnType<typeof createClient>;

interface ActivitySummaryRow {
  activity_id: string;
  canonical_type: string;
  avg_hr: number | null;
  is_deleted: number;
  name: string | null;
  total_distance: number | null;
}

interface ActivityMetricPresenceRow {
  activity_id: string;
  elevation_gain_m: number | null;
  elevation_loss_m: number | null;
  total_distance: number | null;
}

const clickHouseUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const canonicalLifecycleRowsSchema = z.array(
  z.object({ activity_id: clickHouseUuidSchema, is_deleted: z.coerce.number().int() }),
);

describe("activity_summary_rows canonical activity ids", () => {
  let client: ClickHouseClient | undefined;
  const targetSchema = `analytics_activity_summary_test_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    client = createClient({
      url: requireClickHouseUrl(),
      request_timeout: 120_000,
    });
    await waitForClickHouse(client);
  }, 120_000);

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${targetSchema} SYNC` });
      await client.close();
    }
  });

  it("rekeys raw member summary changes to the canonical activity", async () => {
    const activeClient = requireClient(client);
    await seedDuplicateActivitySummaryFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows
${renderActivitySummaryRowsSelectSql(targetSchema)}`,
    });

    const visibleRowsResult = await activeClient.query({
      query: `SELECT
          toString(activity_id) AS activity_id,
          coalesce(canonical_type, '') AS canonical_type,
          name,
          avg_hr,
          total_distance,
          is_deleted
        FROM ${targetSchema}.activity_summary_rows FINAL
        WHERE is_deleted = 0
        ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    const visibleRows = await visibleRowsResult.json<ActivitySummaryRow>();

    expect(visibleRows).toEqual([
      {
        activity_id: canonicalActivityId,
        canonical_type: "cycling",
        avg_hr: 150,
        is_deleted: 0,
        name: "Lunch Mountain Bike Ride",
        total_distance: 25000,
      },
    ]);

    const rowStateResult = await activeClient.query({
      query: `SELECT
          toString(activity_id) AS activity_id,
          coalesce(canonical_type, '') AS canonical_type,
          name,
          avg_hr,
          total_distance,
          is_deleted
        FROM ${targetSchema}.activity_summary_rows FINAL
        ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    const rowStates = await rowStateResult.json<ActivitySummaryRow>();

    expect(
      rowStates.map((row) => ({ activityId: row.activity_id, deleted: row.is_deleted })),
    ).toEqual([
      { activityId: canonicalActivityId, deleted: 0 },
      { activityId: memberActivityId, deleted: 1 },
    ]);
  }, 180_000);

  it("advances activity freshness when a late sensor summary changes", async () => {
    const activeClient = requireClient(client);
    await seedDuplicateActivitySummaryFixture(activeClient, targetSchema);
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows ${renderActivitySummaryRowsSelectSql(targetSchema)}`,
    });
    const before = await activeClient.query({
      query: `SELECT toString(refreshed_at) AS refreshed_at FROM ${targetSchema}.activity_summary_rows FINAL WHERE activity_id=toUUID('${canonicalActivityId}')`,
      format: "JSONEachRow",
    });
    const previous = await before.json<{ refreshed_at: string }>();
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_sensor_summary_rows SELECT * REPLACE(toNullable(toFloat64(175)) AS avg_hr,toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,now64(9) AS refreshed_at) FROM ${targetSchema}.activity_sensor_summary_rows FINAL WHERE activity_id=toUUID('${canonicalActivityId}')`,
    });
    const after = await activeClient.query({
      query: renderActivitySummaryRowsSelectSql(targetSchema),
      format: "JSONEachRow",
    });
    const changed = await after.json<{
      activity_id: string;
      avg_hr: number;
      refreshed_at: string;
    }>();
    expect(changed.find((row) => row.activity_id === canonicalActivityId)).toMatchObject({
      avg_hr: 175,
    });
    expect(changed.find((row) => row.activity_id === canonicalActivityId)?.refreshed_at).not.toBe(
      previous[0]?.refreshed_at,
    );
  });

  it("refreshes the canonical summary when only the dedupe mapping changed", async () => {
    const activeClient = requireClient(client);
    await seedDedupeMappingRefreshFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows
${renderActivitySummaryRowsSelectSql(targetSchema)}`,
    });

    const visibleRowsResult = await activeClient.query({
      query: `SELECT
          toString(activity_id) AS activity_id,
          coalesce(canonical_type, '') AS canonical_type,
          name,
          avg_hr,
          total_distance,
          is_deleted
        FROM ${targetSchema}.activity_summary_rows FINAL
        WHERE is_deleted = 0
        ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    const visibleRows = await visibleRowsResult.json<ActivitySummaryRow>();

    expect(visibleRows).toEqual([
      {
        activity_id: canonicalActivityId,
        canonical_type: "cycling",
        avg_hr: 150,
        is_deleted: 0,
        name: "Lunch Mountain Bike Ride",
        total_distance: 25000,
      },
    ]);
  }, 180_000);

  it("clears a stale summary end time when the current activity end becomes unknown", async () => {
    const activeClient = requireClient(client);
    await seedDedupeMappingRefreshFixture(activeClient, targetSchema);
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows ${renderActivitySummaryRowsSelectSql(targetSchema)}`,
    });
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.deduped_activities MODIFY COLUMN ended_at Nullable(DateTime64(6, 'UTC'))`,
    });
    await activeClient.command({
      query: `ALTER TABLE ${targetSchema}.deduped_activities UPDATE ended_at = NULL WHERE 1 SETTINGS mutations_sync = 2`,
    });
    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows ${renderActivitySummaryRowsSelectSql(targetSchema, [canonicalActivityId])}`,
    });
    const result = await activeClient.query({
      query: `SELECT ended_at, is_deleted FROM ${targetSchema}.activity_summary_rows FINAL
      WHERE activity_id = '${canonicalActivityId}'`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([{ ended_at: null, is_deleted: 0 }]);
  });

  it("maps a scoped member refresh to its canonical summary", async () => {
    const activeClient = requireClient(client);
    await seedDedupeMappingRefreshFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows
${renderActivitySummaryRowsSelectSql(targetSchema, [memberActivityId])}`,
    });

    const result = await activeClient.query({
      query: `SELECT toString(activity_id) AS activity_id, is_deleted
        FROM ${targetSchema}.activity_summary_rows FINAL
        WHERE is_deleted = 0
        ORDER BY activity_id`,
      format: "JSONEachRow",
    });

    expect(canonicalLifecycleRowsSchema.parse(await result.json<unknown>())).toEqual([
      { activity_id: canonicalActivityId, is_deleted: 0 },
    ]);
  }, 180_000);

  it("preserves missing measurements as NULL and recorded zeros as zero", async () => {
    const activeClient = requireClient(client);
    await seedMetricPresenceFixture(activeClient, targetSchema);

    await activeClient.command({
      query: `INSERT INTO ${targetSchema}.activity_summary_rows
${renderActivitySummaryRowsSelectSql(targetSchema)}`,
    });

    const result = await activeClient.query({
      query: `SELECT
          toString(activity_id) AS activity_id,
          total_distance,
          elevation_gain_m,
          elevation_loss_m
        FROM ${targetSchema}.activity_summary_rows FINAL
        WHERE is_deleted = 0
        ORDER BY activity_id`,
      format: "JSONEachRow",
    });

    expect(await result.json<ActivityMetricPresenceRow>()).toEqual([
      {
        activity_id: missingMetricActivityId,
        total_distance: null,
        elevation_gain_m: null,
        elevation_loss_m: null,
      },
      {
        activity_id: zeroMetricActivityId,
        total_distance: 0,
        elevation_gain_m: 0,
        elevation_loss_m: 0,
      },
    ]);
  }, 180_000);
});

function requireClickHouseUrl(): string {
  const url = process.env.CLICKHOUSE_URL?.trim();
  if (!url) {
    throw new Error("CLICKHOUSE_URL is required for activity summary integration tests");
  }
  return url;
}

function requireClient(client: ClickHouseClient | undefined): ClickHouseClient {
  if (!client) {
    throw new Error("ClickHouse client was not initialized");
  }
  return client;
}

async function waitForClickHouse(client: ClickHouseClient): Promise<void> {
  let lastError: unknown;
  for (let attemptIndex = 0; attemptIndex < 60; attemptIndex += 1) {
    try {
      await client.query({ query: "SELECT 1", format: "JSONEachRow" });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolveAfterDelay) => setTimeout(resolveAfterDelay, 1_000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("ClickHouse did not become ready");
}

function renderActivitySummaryRowsSelectSql(
  targetSchema: string,
  scopedActivityIds?: readonly string[],
): string {
  return renderDbtModelSql(readModelSql("activity_summary_rows.sql"), {
    isIncremental: true,
    activityRefreshScoped: scopedActivityIds != null,
    activityRefreshIds: scopedActivityIds,
  })
    .replaceAll('{{ var("activity_refresh_user_id") }}', testUserId)
    .replace(/{{ initial_lookback_days }}/g, "120")
    .replaceAll(
      "{{ ref('activity_step_cadence_rows') }}",
      `${targetSchema}.activity_step_cadence_rows`,
    )
    .replace(/{{ this }}/g, `${targetSchema}.activity_summary_rows`)
    .replace(/{{ ref\('deduped_activities'\) }}/g, `${targetSchema}.deduped_activities`)
    .replace(/{{ ref\('deduped_activity_members'\) }}/g, `${targetSchema}.deduped_activity_members`)
    .replace(
      /{{ ref\('activity_sensor_summary_rows'\) }}/g,
      `${targetSchema}.activity_sensor_summary_rows`,
    )
    .replace(
      /{{ ref\('activity_location_summary_rows'\) }}/g,
      `${targetSchema}.activity_location_summary_rows`,
    )
    .replace(/{{ source\('postgres_fitness', 'activity'\) }}/g, `${targetSchema}.source_activity`)
    .concat("\nSETTINGS join_use_nulls = 1, max_threads = 1");
}

async function runStatements(client: ClickHouseClient, statements: string[]): Promise<void> {
  for (const statement of statements) {
    await client.command({ query: statement });
  }
}

async function seedDuplicateActivitySummaryFixture(
  client: ClickHouseClient,
  targetSchema: string,
): Promise<void> {
  await runStatements(client, [
    `DROP DATABASE IF EXISTS ${targetSchema} SYNC`,
    `CREATE DATABASE ${targetSchema}`,
    createActivityTableSql(targetSchema),
    createDedupedActivitiesTableSql(targetSchema),
    createDedupedActivityMembersTableSql(targetSchema),
    createActivitySensorSummaryRowsTableSql(targetSchema),
    createActivityLocationSummaryRowsTableSql(targetSchema),
    buildActivityStepCadenceRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    buildActivitySummaryRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    insertChangedRawMemberActivitySql(targetSchema),
    insertDedupedActivitiesSql(targetSchema),
    insertDedupedActivityMembersSql(targetSchema),
    insertCanonicalSensorSummarySql(targetSchema),
    insertDirtyRawMemberSensorSummarySql(targetSchema),
    insertCanonicalLocationSummarySql(targetSchema),
    insertStaleRawActivitySummarySql(targetSchema),
  ]);
}

async function seedDedupeMappingRefreshFixture(
  client: ClickHouseClient,
  targetSchema: string,
): Promise<void> {
  await runStatements(client, [
    `DROP DATABASE IF EXISTS ${targetSchema} SYNC`,
    `CREATE DATABASE ${targetSchema}`,
    createActivityTableSql(targetSchema),
    createDedupedActivitiesTableSql(targetSchema),
    createDedupedActivityMembersTableSql(targetSchema),
    createActivitySensorSummaryRowsTableSql(targetSchema),
    createActivityLocationSummaryRowsTableSql(targetSchema),
    buildActivityStepCadenceRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    buildActivitySummaryRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    insertUnchangedRawMemberActivitySql(targetSchema),
    insertDedupedActivitiesSql(targetSchema),
    insertDedupedActivityMembersSql(targetSchema),
    insertCanonicalSensorSummarySql(targetSchema),
    insertCanonicalLocationSummarySql(targetSchema),
    insertStaleRawActivitySummarySql(targetSchema),
  ]);
}

async function seedMetricPresenceFixture(
  client: ClickHouseClient,
  targetSchema: string,
): Promise<void> {
  // The empty-target read model backfills only activities started within its
  // initial lookback (rendered here as 120 days), so keep these dates recent.
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const missingMetricDate = new Date(now - 2 * dayMs).toISOString().slice(0, 10);
  const zeroMetricDate = new Date(now - 1 * dayMs).toISOString().slice(0, 10);
  await runStatements(client, [
    `DROP DATABASE IF EXISTS ${targetSchema} SYNC`,
    `CREATE DATABASE ${targetSchema}`,
    createActivityTableSql(targetSchema),
    createDedupedActivitiesTableSql(targetSchema),
    createDedupedActivityMembersTableSql(targetSchema),
    createActivitySensorSummaryRowsTableSql(targetSchema),
    createActivityLocationSummaryRowsTableSql(targetSchema),
    buildActivityStepCadenceRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    buildActivitySummaryRowsTableSql().replaceAll("analytics.", `${targetSchema}.`),
    insertMetricPresenceActivitiesSql(targetSchema, missingMetricDate, zeroMetricDate),
    insertMetricPresenceSensorSummarySql(targetSchema, missingMetricDate, zeroMetricDate),
    insertMetricPresenceLocationSummarySql(targetSchema, missingMetricDate, zeroMetricDate),
  ]);
}

function createActivityTableSql(targetSchema: string): string {
  return `CREATE TABLE ${targetSchema}.source_activity (
  id UUID,
  group_id UUID,
  user_id UUID,
  provider_type String,
  started_at DateTime64(6, 'UTC'),
  ended_at Nullable(DateTime64(6, 'UTC')),
  _peerdb_synced_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(_peerdb_synced_at)
ORDER BY id`;
}

function createDedupedActivitiesTableSql(targetSchema: string): string {
  return `CREATE TABLE ${targetSchema}.deduped_activities (
  activity_id UUID,
  provider_id String,
  user_id UUID,
  primary_activity_id UUID,
  canonical_type String,
  provider_type String,
  modality Nullable(String),
  name Nullable(String),
  started_at DateTime64(6, 'UTC'),
  ended_at Nullable(DateTime64(6, 'UTC')),
  source_name Nullable(String),
  notes Nullable(String),
  timezone Nullable(String),
  raw Nullable(String),
  source_synced_at DateTime64(9, 'UTC'),
  source_providers Array(String),
  source_external_ids Array(Map(String, String)),
  absent_source_external_ids Array(Map(String, String)),
  member_activity_ids Array(UUID),
  refresh_version UInt64,
  is_deleted UInt8,
  refreshed_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, activity_id)`;
}

function createDedupedActivityMembersTableSql(targetSchema: string): string {
  return `CREATE TABLE ${targetSchema}.deduped_activity_members (
  activity_id UUID,
  user_id UUID,
  started_at DateTime64(6, 'UTC'),
  ended_at Nullable(DateTime64(6, 'UTC')),
  source_synced_at DateTime64(9, 'UTC'),
  member_activity_id UUID,
  refresh_version UInt64,
  is_deleted UInt8,
  refreshed_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, member_activity_id)`;
}

function createActivitySensorSummaryRowsTableSql(targetSchema: string): string {
  return buildActivitySensorSummaryRowsTableSql().replace(
    "analytics.activity_sensor_summary_rows",
    `${targetSchema}.activity_sensor_summary_rows`,
  );
}

function createActivityLocationSummaryRowsTableSql(targetSchema: string): string {
  return `CREATE TABLE ${targetSchema}.activity_location_summary_rows (
  activity_id UUID,
  user_id UUID,
  total_distance Nullable(Float64),
  centroid_lat Nullable(Float64),
  centroid_lng Nullable(Float64),
  activity_source_refresh_version UInt64 DEFAULT 0,
  refresh_version UInt64,
  is_deleted UInt8,
  refreshed_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, activity_id)`;
}

function insertChangedRawMemberActivitySql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.source_activity VALUES
  ('${memberActivityId}', '${canonicalActivityId}', '${testUserId}', 'cycling', toDateTime64('2026-05-31 18:08:51', 6, 'UTC'), toDateTime64('2026-05-31 19:42:38', 6, 'UTC'), toDateTime64('2026-06-01 00:10:00', 9, 'UTC'))`;
}

function insertUnchangedRawMemberActivitySql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.source_activity VALUES
  ('${memberActivityId}', '${canonicalActivityId}', '${testUserId}', 'cycling', toDateTime64('2026-05-31 18:08:51', 6, 'UTC'), toDateTime64('2026-05-31 19:42:38', 6, 'UTC'), toDateTime64('2026-05-31 23:30:00', 9, 'UTC'))`;
}

function insertDedupedActivitiesSql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.deduped_activities VALUES
  ('${canonicalActivityId}', 'garmin', '${testUserId}', '${canonicalActivityId}', 'cycling', 'mountain_biking', 'mountain', 'Lunch Mountain Bike Ride', toDateTime64('2026-05-31 18:08:51', 6, 'UTC'), toDateTime64('2026-05-31 19:42:38', 6, 'UTC'), 'Garmin Edge', NULL, 'America/Los_Angeles', NULL, toDateTime64('2026-06-01 00:10:00', 9, 'UTC'), ['garmin', 'wahoo'], [], [], ['${canonicalActivityId}', '${memberActivityId}'], 400, 0, toDateTime64('2026-06-01 00:10:00', 9, 'UTC'))`;
}

function insertDedupedActivityMembersSql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.deduped_activity_members VALUES
  ('${canonicalActivityId}', '${testUserId}', toDateTime64('2026-05-31 18:08:51', 6, 'UTC'), toDateTime64('2026-05-31 19:42:38', 6, 'UTC'), toDateTime64('2026-06-01 00:10:00', 9, 'UTC'), '${canonicalActivityId}', 400, 0, toDateTime64('2026-06-01 00:10:00', 9, 'UTC')),
  ('${canonicalActivityId}', '${testUserId}', toDateTime64('2026-05-31 18:08:51', 6, 'UTC'), toDateTime64('2026-05-31 19:42:38', 6, 'UTC'), toDateTime64('2026-06-01 00:10:00', 9, 'UTC'), '${memberActivityId}', 400, 0, toDateTime64('2026-06-01 00:10:00', 9, 'UTC'))`;
}

function insertCanonicalSensorSummarySql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.activity_sensor_summary_rows
    (activity_id,user_id,avg_hr,max_hr,min_hr,avg_power,max_power,avg_speed,max_speed,avg_cadence,elevation_gain_m,elevation_loss_m,sample_count,hr_sample_count,power_sample_count,first_sample_at,last_sample_at,source_refresh_version,activity_source_refresh_version,refresh_version,is_deleted,refreshed_at) VALUES
    ('${canonicalActivityId}','${testUserId}',150,180,90,220,500,8,16,85,100,40,1200,1200,600,toDateTime64('2026-05-31 18:08:51',6,'UTC'),toDateTime64('2026-05-31 19:42:38',6,'UTC'),200,400,200,0,toDateTime64('2026-05-31 23:30:00',9,'UTC'))`;
}

function insertDirtyRawMemberSensorSummarySql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.activity_sensor_summary_rows
    (activity_id,user_id,sample_count,hr_sample_count,power_sample_count,source_refresh_version,activity_source_refresh_version,refresh_version,is_deleted,refreshed_at) VALUES
    ('${memberActivityId}','${testUserId}',0,0,0,300,400,300,0,toDateTime64('2026-06-01 00:10:00',9,'UTC'))`;
}

function insertCanonicalLocationSummarySql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.activity_location_summary_rows VALUES
  ('${canonicalActivityId}', '${testUserId}', 25000.0, 37.1, -122.1, 400, 200, 0, toDateTime64('2026-05-31 23:30:00', 9, 'UTC'))`;
}

function insertStaleRawActivitySummarySql(targetSchema: string): string {
  return `INSERT INTO ${targetSchema}.activity_summary_rows
  (activity_id,user_id,canonical_type,started_at,ended_at,sample_count,hr_sample_count,power_sample_count,refresh_version,is_deleted,refreshed_at) VALUES
  ('${memberActivityId}', '${testUserId}', 'cycling', toDateTime64('2026-05-31 18:08:51', 6, 'UTC'), toDateTime64('2026-05-31 19:42:38', 6, 'UTC'), 0, 0, 0, 100, 0, toDateTime64('2026-06-01 00:00:00', 9, 'UTC'))`;
}

function insertMetricPresenceActivitiesSql(
  targetSchema: string,
  missingMetricDate: string,
  zeroMetricDate: string,
): string {
  return `INSERT INTO ${targetSchema}.deduped_activities VALUES
  ('${missingMetricActivityId}', 'garmin', '${testUserId}', '${missingMetricActivityId}', 'running', 'running', NULL, 'Missing route data', toDateTime64('${missingMetricDate} 08:00:00', 6, 'UTC'), toDateTime64('${missingMetricDate} 09:00:00', 6, 'UTC'), 'Garmin', NULL, 'UTC', NULL, toDateTime64('${missingMetricDate} 09:00:00', 9, 'UTC'), ['garmin'], [], [], [], 100, 0, toDateTime64('${missingMetricDate} 09:00:00', 9, 'UTC')),
  ('${zeroMetricActivityId}', 'garmin', '${testUserId}', '${zeroMetricActivityId}', 'running', 'running', NULL, 'Recorded zero data', toDateTime64('${zeroMetricDate} 08:00:00', 6, 'UTC'), toDateTime64('${zeroMetricDate} 09:00:00', 6, 'UTC'), 'Garmin', NULL, 'UTC', NULL, toDateTime64('${zeroMetricDate} 09:00:00', 9, 'UTC'), ['garmin'], [], [], [], 100, 0, toDateTime64('${zeroMetricDate} 09:00:00', 9, 'UTC'))`;
}

function insertMetricPresenceSensorSummarySql(
  targetSchema: string,
  missingMetricDate: string,
  zeroMetricDate: string,
): string {
  return `INSERT INTO ${targetSchema}.activity_sensor_summary_rows
  (activity_id, user_id, elevation_gain_m, elevation_loss_m, activity_source_refresh_version, refresh_version, is_deleted, refreshed_at)
VALUES
  ('${missingMetricActivityId}', '${testUserId}', NULL, NULL, 100, 100, 0, toDateTime64('${missingMetricDate} 09:00:00', 9, 'UTC')),
  ('${zeroMetricActivityId}', '${testUserId}', 0, 0, 100, 100, 0, toDateTime64('${zeroMetricDate} 09:00:00', 9, 'UTC'))`;
}

function insertMetricPresenceLocationSummarySql(
  targetSchema: string,
  missingMetricDate: string,
  zeroMetricDate: string,
): string {
  return `INSERT INTO ${targetSchema}.activity_location_summary_rows
  (activity_id, user_id, total_distance, centroid_lat, centroid_lng, activity_source_refresh_version, refresh_version, is_deleted, refreshed_at)
VALUES
  ('${missingMetricActivityId}', '${testUserId}', NULL, 37.1, -122.1, 100, 100, 0, toDateTime64('${missingMetricDate} 09:00:00', 9, 'UTC')),
  ('${zeroMetricActivityId}', '${testUserId}', 0, 37.1, -122.1, 100, 100, 0, toDateTime64('${zeroMetricDate} 09:00:00', 9, 'UTC'))`;
}
