import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import * as activityPayloadTest from "./activity-payload-dbt-microbatch-test-helpers.ts";
import { createSourceActivitySql } from "./activity-payload-dbt-source-test-helpers.ts";
import { readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

type ClickHouseClient = ReturnType<typeof createClient>;

const userId = "00000000-0000-0000-0000-000000001001";
const oldGroupId = "00000000-0000-0000-0000-000000001010";
const newGroupId = "00000000-0000-0000-0000-000000001011";
const unrelatedGroupId = "00000000-0000-0000-0000-000000001012";
const routeGroupId = "00000000-0000-0000-0000-000000001030";
const unrelatedRouteGroupId = "00000000-0000-0000-0000-000000001031";
const routeMemberId = "00000000-0000-0000-0000-000000001032";
const unrelatedRouteMemberId = "00000000-0000-0000-0000-000000001033";
const movedRouteGroupId = "00000000-0000-0000-0000-000000001034";
const tombstoneOnlyGroupId = "00000000-0000-0000-0000-000000001036";
const productionSliceGroupId = "00000000-0000-0000-0000-000000001038";
const productionSliceMemberId = "00000000-0000-0000-0000-000000001039";
const productionSliceProviderBMemberId = "00000000-0000-0000-0000-000000001048";
const productionSliceRemappedGroupId = "00000000-0000-0000-0000-000000001049";
const productionRestoreGroupId = "00000000-0000-0000-0000-000000001050";
const productionRestoreMemberId = "00000000-0000-0000-0000-000000001051";
const productionProvenanceGroupId = "00000000-0000-0000-0000-000000001053";
const productionProvenanceLowerMemberId = "00000000-0000-0000-0000-000000000001";
const providerAPointIds = [
  "00000000-0000-0000-0000-000000001040",
  "00000000-0000-0000-0000-000000001041",
  "00000000-0000-0000-0000-000000001042",
] as const;
const providerBPointIds = [
  "00000000-0000-0000-0000-000000001043",
  "00000000-0000-0000-0000-000000001044",
  "00000000-0000-0000-0000-000000001045",
  "00000000-0000-0000-0000-000000001046",
] as const;
const unrelatedPointId = "00000000-0000-0000-0000-000000001047";
const untrackedRouteMemberId = "00000000-0000-0000-0000-000000009999";
const scalarGroupA = "00000000-0000-0000-0000-000000001060";
const scalarMemberA = "00000000-0000-0000-0000-000000001062";
const scalarMemberB = "00000000-0000-0000-0000-000000001063";
const scalarPointA = "00000000-0000-0000-0000-000000001064";
const scalarPointB = "00000000-0000-0000-0000-000000001065";

const queryStatsSchema = z.array(
  z.object({
    query_duration_ms: z.coerce.number(),
    read_rows: z.coerce.number(),
  }),
);

describe("activity payload dbt batch reconciliation", () => {
  let client: ClickHouseClient;
  let artifactDirectory: string;
  const database = `activity_payload_batch_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    const clickHouseUrl = process.env.CLICKHOUSE_URL?.trim();
    if (!clickHouseUrl) {
      throw new Error("CLICKHOUSE_URL is required for activity payload integration tests");
    }
    client = createClient({ url: clickHouseUrl, request_timeout: 120_000 });
    await client.query({ query: "SELECT 1", format: "JSONEachRow" });
    artifactDirectory = await mkdtemp(join(tmpdir(), "activity-payload-dbt-"));
  }, 120_000);

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close();
    }
    if (artifactDirectory) {
      await rm(artifactDirectory, { recursive: true, force: true });
    }
  });

  it("reconciles only replayed sensor keys across dbt microbatches and group moves", async () => {
    await activityPayloadTest.seedSensorFixture(client, database);

    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample", "activity_sensor_summary_rows"],
      "2026-09-04",
      "2026-09-05",
    );
    await activityPayloadTest.expectSensorState(
      client,
      database,
      [{ activity_id: oldGroupId, scalar: 100, is_deleted: 0 }],
      [
        { activity_id: oldGroupId, avg_hr: 100, sample_count: 1, is_deleted: 0 },
        { activity_id: unrelatedGroupId, avg_hr: null, sample_count: 0, is_deleted: 1 },
      ],
    );

    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample", "activity_sensor_summary_rows"],
      "2026-09-05",
      "2026-09-06",
    );
    await activityPayloadTest.expectSensorState(
      client,
      database,
      [
        { activity_id: oldGroupId, scalar: 100, is_deleted: 0 },
        { activity_id: unrelatedGroupId, scalar: 120, is_deleted: 0 },
      ],
      [
        { activity_id: oldGroupId, avg_hr: 100, sample_count: 1, is_deleted: 0 },
        { activity_id: unrelatedGroupId, avg_hr: 120, sample_count: 1, is_deleted: 0 },
      ],
    );

    await activityPayloadTest.moveMemberAndReplaySensor(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample", "activity_sensor_summary_rows"],
      "2026-09-06",
      "2026-09-07",
    );
    await activityPayloadTest.expectSensorState(
      client,
      database,
      [
        { activity_id: oldGroupId, scalar: 100, is_deleted: 1 },
        { activity_id: newGroupId, scalar: 100, is_deleted: 0 },
        { activity_id: unrelatedGroupId, scalar: 120, is_deleted: 0 },
      ],
      [
        { activity_id: oldGroupId, avg_hr: null, sample_count: 0, is_deleted: 1 },
        { activity_id: newGroupId, avg_hr: 100, sample_count: 1, is_deleted: 0 },
        { activity_id: unrelatedGroupId, avg_hr: 120, sample_count: 1, is_deleted: 0 },
      ],
    );

    const compiledSql = await readFile(
      join(
        artifactDirectory,
        "run",
        "dofek_analytics",
        "models-0",
        "read_models",
        "activity_sensor_sample",
        "activity_sensor_sample_2026-09-06.sql",
      ),
      "utf8",
    );
    expect(compiledSql).toContain(
      "where refreshed_at >= toDateTime64('2026-09-06 00:00:00', 0, 'UTC')",
    );
    expect(compiledSql).toContain(
      "and refreshed_at < toDateTime64('2026-09-07 00:00:00', 0, 'UTC')",
    );
  }, 240_000);

  it("reconciles a group-only membership change during the scoped historical replay", async () => {
    await activityPayloadTest.seedSensorFixture(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample", "activity_sensor_summary_rows"],
      "2026-09-04",
      "2026-09-05",
    );

    await activityPayloadTest.moveMember(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample", "activity_sensor_summary_rows"],
      "2026-09-04",
      "2026-09-07",
      [oldGroupId, activityPayloadTest.movedMemberId],
    );

    await activityPayloadTest.expectSensorState(
      client,
      database,
      [
        { activity_id: oldGroupId, scalar: 100, is_deleted: 1 },
        { activity_id: newGroupId, scalar: 100, is_deleted: 0 },
      ],
      [
        { activity_id: oldGroupId, avg_hr: null, sample_count: 0, is_deleted: 1 },
        { activity_id: newGroupId, avg_hr: 100, sample_count: 1, is_deleted: 0 },
        { activity_id: unrelatedGroupId, avg_hr: null, sample_count: 0, is_deleted: 1 },
      ],
    );
  }, 240_000);

  it("maps the latest logical sensor version to activity membership once", async () => {
    await activityPayloadTest.seedSensorFixture(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-04",
      "2026-09-05",
    );
    await client.command({ query: `SYSTEM STOP MERGES ${database}.deduped_sensor` });
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, source_activity_id,
         refresh_version, is_deleted, refreshed_at) VALUES
        ('${userId}', toDateTime64('2026-09-04 10:30:00', 9, 'UTC'),
         toDate('2026-09-04'), 'heart_rate', 100,
         '${activityPayloadTest.movedMemberId}', 2, 0,
         toDateTime64('2026-09-04 13:00:00', 9, 'UTC'))`,
    });

    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-04",
      "2026-09-05",
    );

    await client.command({ query: "SYSTEM FLUSH LOGS" });
    const result = await client.query({
      query: `SELECT written_rows
        FROM system.query_log
        WHERE type = 'QueryFinish'
          AND query_kind = 'Insert'
          AND query ILIKE '%insert into \`${database}\`.\`activity_sensor_sample\`%'
        ORDER BY event_time_microseconds DESC
        LIMIT 1`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([{ written_rows: 1 }]);
  }, 120_000);

  it("preserves unrelated routes, switches providers, and remaps routes across groups", async () => {
    await activityPayloadTest.seedLocationFixture(client, database);

    await activityPayloadTest.insertLocationPoints(client, database, [
      [
        providerAPointIds[0],
        "provider-a",
        -122.3,
        37.8,
        "2026-09-03 10:10:00",
        "2026-09-03 12:00:00",
      ],
      [
        providerAPointIds[1],
        "provider-a",
        -122.29,
        37.81,
        "2026-09-03 10:20:00",
        "2026-09-03 12:00:00",
      ],
      [
        providerAPointIds[2],
        "provider-a",
        -122.28,
        37.82,
        "2026-09-03 10:30:00",
        "2026-09-03 12:00:00",
      ],
    ]);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample", "activity_location_summary_rows", "activity_stream_points"],
      "2026-09-03",
      "2026-09-04",
    );
    await activityPayloadTest.expectActiveLocationPointIds(
      client,
      database,
      routeGroupId,
      providerAPointIds,
    );
    await activityPayloadTest.expectLocationCentroid(
      client,
      database,
      routeGroupId,
      37.81,
      -122.29,
    );

    await activityPayloadTest.insertLocationPoints(client, database, [
      [
        unrelatedPointId,
        "provider-z",
        -121.9,
        37.4,
        "2026-09-04 10:10:00",
        "2026-09-04 12:00:00",
        unrelatedRouteMemberId,
      ],
    ]);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample", "activity_location_summary_rows"],
      "2026-09-04",
      "2026-09-05",
    );
    await activityPayloadTest.expectActiveLocationPointIds(
      client,
      database,
      routeGroupId,
      providerAPointIds,
    );
    await activityPayloadTest.expectLocationCentroid(
      client,
      database,
      routeGroupId,
      37.81,
      -122.29,
    );

    await activityPayloadTest.insertLocationPoints(client, database, [
      [
        providerBPointIds[0],
        "provider-b",
        -122.1,
        37.9,
        "2026-09-03 10:10:00",
        "2026-09-05 12:00:00",
      ],
      [
        providerBPointIds[1],
        "provider-b",
        -122.09,
        37.91,
        "2026-09-03 10:20:00",
        "2026-09-05 12:00:00",
      ],
    ]);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample", "activity_location_summary_rows"],
      "2026-09-05",
      "2026-09-06",
    );
    await activityPayloadTest.expectActiveLocationPointIds(
      client,
      database,
      routeGroupId,
      providerAPointIds,
    );
    await activityPayloadTest.expectLocationCentroid(
      client,
      database,
      routeGroupId,
      37.81,
      -122.29,
    );

    await activityPayloadTest.insertLocationPoints(client, database, [
      [
        providerBPointIds[2],
        "provider-b",
        -122.08,
        37.92,
        "2026-09-03 10:30:00",
        "2026-09-06 12:00:00",
      ],
      [
        providerBPointIds[3],
        "provider-b",
        -122.07,
        37.93,
        "2026-09-03 10:40:00",
        "2026-09-06 12:00:00",
      ],
    ]);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample", "activity_location_summary_rows", "activity_stream_points"],
      "2026-09-06",
      "2026-09-07",
    );

    const pointResult = await client.query({
      query: `SELECT toString(source_metric_stream_id) AS source_metric_stream_id, is_deleted
        FROM ${database}.activity_location_sample FINAL
        WHERE activity_id = toUUID('${routeGroupId}')
        ORDER BY source_metric_stream_id`,
      format: "JSONEachRow",
    });
    expect(await pointResult.json()).toEqual([
      ...providerAPointIds.map((source_metric_stream_id) => ({
        source_metric_stream_id,
        is_deleted: 1,
      })),
      ...providerBPointIds.map((source_metric_stream_id) => ({
        source_metric_stream_id,
        is_deleted: 0,
      })),
    ]);
    await activityPayloadTest.expectLocationCentroid(
      client,
      database,
      routeGroupId,
      37.915,
      -122.085,
    );
    const unchangedStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      unrelatedRouteGroupId,
    );

    await activityPayloadTest.moveRouteMember(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample", "activity_location_summary_rows"],
      "2026-09-07",
      "2026-09-08",
    );

    const compiledSql = await readFile(
      join(
        artifactDirectory,
        "run",
        "dofek_analytics",
        "models-0",
        "read_models",
        "activity_location_sample.sql",
      ),
      "utf8",
    );
    expect(compiledSql).toContain("affected_groups AS MATERIALIZED");
    expect(compiledSql).not.toContain("where ingested_at >= ");

    const movedPointResult = await client.query({
      query: `SELECT toString(activity_id) AS activity_id,
          toString(source_metric_stream_id) AS source_metric_stream_id,
          is_deleted
        FROM ${database}.activity_location_sample FINAL
        WHERE toString(source_metric_stream_id) IN (${providerBPointIds
          .map((id) => `'${id}'`)
          .join(",")})
        ORDER BY activity_id, source_metric_stream_id`,
      format: "JSONEachRow",
    });
    expect(await movedPointResult.json()).toEqual([
      ...providerBPointIds.map((source_metric_stream_id) => ({
        activity_id: routeGroupId,
        source_metric_stream_id,
        is_deleted: 1,
      })),
      ...providerBPointIds.map((source_metric_stream_id) => ({
        activity_id: movedRouteGroupId,
        source_metric_stream_id,
        is_deleted: 0,
      })),
    ]);
    const pairedRefreshResult = await client.query({
      query: `SELECT toString(source_metric_stream_id) AS source_metric_stream_id,
          toUInt32(count()) AS mapping_count,
          toUInt32(uniqExact(refresh_version)) AS refresh_clock_count
        FROM ${database}.activity_location_sample FINAL
        WHERE toString(source_metric_stream_id) IN (${providerBPointIds
          .map((id) => `'${id}'`)
          .join(",")})
        GROUP BY source_metric_stream_id
        ORDER BY source_metric_stream_id`,
      format: "JSONEachRow",
    });
    expect(await pairedRefreshResult.json()).toEqual(
      providerBPointIds.map((source_metric_stream_id) => ({
        source_metric_stream_id,
        mapping_count: 2,
        refresh_clock_count: 1,
      })),
    );
    await activityPayloadTest.expectHistoricalLocationMappingsNewerThanStream(client, database);
    await activityPayloadTest.expectActiveLocationPointIds(client, database, routeGroupId, []);
    await activityPayloadTest.expectActiveLocationPointIds(
      client,
      database,
      movedRouteGroupId,
      providerBPointIds,
    );
    await activityPayloadTest.expectNoActiveLocationSummary(client, database, routeGroupId);
    await activityPayloadTest.expectLocationCentroid(
      client,
      database,
      movedRouteGroupId,
      37.915,
      -122.085,
    );

    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    await activityPayloadTest.expectLocationStreamState(client, database, [
      { activity_id: routeGroupId, point_count: 0, is_deleted: 1 },
      { activity_id: movedRouteGroupId, point_count: 4, is_deleted: 0 },
    ]);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, unrelatedRouteGroupId),
    ).toBe(unchangedStreamVersion);

    const unchangedLocationVersion = await activityPayloadTest.getLocationSampleVersion(
      client,
      database,
      movedRouteGroupId,
    );
    await activityPayloadTest.setRouteGroupDeleted(client, database, true);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    await activityPayloadTest.expectLocationStreamState(client, database, [
      { activity_id: routeGroupId, point_count: 0, is_deleted: 1 },
      { activity_id: movedRouteGroupId, point_count: 0, is_deleted: 1 },
    ]);
    const deletedStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      movedRouteGroupId,
    );
    await activityPayloadTest.seedTombstoneOnlyCurrentGroup(client, database);
    const tombstoneOnlyPriorVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      tombstoneOnlyGroupId,
    );

    await activityPayloadTest.setRouteGroupDeleted(client, database, false);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    await activityPayloadTest.expectLocationStreamState(client, database, [
      { activity_id: routeGroupId, point_count: 0, is_deleted: 1 },
      { activity_id: movedRouteGroupId, point_count: 4, is_deleted: 0 },
    ]);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, movedRouteGroupId),
    ).not.toBe(deletedStreamVersion);
    expect(
      await activityPayloadTest.getLocationSampleVersion(client, database, movedRouteGroupId),
    ).toBe(unchangedLocationVersion);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, tombstoneOnlyGroupId),
    ).not.toBe(tombstoneOnlyPriorVersion);
    await activityPayloadTest.expectDeletedLocationStream(client, database, tombstoneOnlyGroupId);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, unrelatedRouteGroupId),
    ).toBe(unchangedStreamVersion);

    const processedTombstoneVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      tombstoneOnlyGroupId,
    );
    const processedTombstoneTransitionCount = await activityPayloadTest.getStreamTransitionCount(
      client,
      database,
      tombstoneOnlyGroupId,
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, tombstoneOnlyGroupId),
    ).toBe(processedTombstoneVersion);
    expect(
      await activityPayloadTest.getStreamTransitionCount(client, database, tombstoneOnlyGroupId),
    ).toBe(processedTombstoneTransitionCount);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, unrelatedRouteGroupId),
    ).toBe(unchangedStreamVersion);

    const priorOldGroupStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      routeGroupId,
    );
    const priorMovedGroupStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      movedRouteGroupId,
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
      [routeMemberId, routeGroupId],
    );
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, routeGroupId),
    ).not.toBe(priorOldGroupStreamVersion);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, movedRouteGroupId),
    ).not.toBe(priorMovedGroupStreamVersion);
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, unrelatedRouteGroupId),
    ).toBe(unchangedStreamVersion);
  }, 240_000);

  it("bounds incremental location reconciliation to affected member histories", async () => {
    await activityPayloadTest.seedLocationFixture(client, database);
    await activityPayloadTest.insertLocationPoints(client, database, [
      [
        providerAPointIds[0],
        "provider-a",
        -122.3,
        37.8,
        "2026-09-03 10:10:00",
        "2026-09-03 12:00:00",
      ],
    ]);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample"],
      "2026-09-03",
      "2026-09-04",
    );

    const unrelatedRowCount = 10_000;
    await client.command({
      query: `INSERT INTO ${database}.metric_stream
        (id, activity_id, user_id, recorded_at, provider_id, channel, point,
         ingested_at, version, is_deleted)
        SELECT generateUUIDv4(), toUUID('${untrackedRouteMemberId}'), toUUID('${userId}'),
          addMilliseconds(toDateTime64('2026-09-02 10:00:00', 9, 'UTC'), number),
          'provider-z', 'location', tuple(-121.9, 37.4),
          toDateTime64('2026-09-02 12:00:00', 9, 'UTC'), 1, 0
        FROM numbers(${unrelatedRowCount})`,
    });
    const startedAt = new Date().toISOString();
    await activityPayloadTest.insertLocationPoints(client, database, [
      [
        providerAPointIds[1],
        "provider-a",
        -122.29,
        37.81,
        "2026-09-03 10:20:00",
        "2026-09-05 12:00:00",
      ],
    ]);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_location_sample"],
      "2026-09-05",
      "2026-09-06",
    );
    await client.command({ query: "SYSTEM FLUSH LOGS" });

    const result = await client.query({
      query: `SELECT read_rows, query_duration_ms
        FROM system.query_log
        WHERE type = 'QueryFinish'
          AND query_kind = 'Insert'
          AND query_start_time_microseconds >= parseDateTime64BestEffort({startedAt:String})
          AND position(query, concat('insert into \`', {database:String},
            '\`.\`activity_location_sample\`')) > 0
        ORDER BY query_start_time_microseconds DESC
        LIMIT 1`,
      query_params: { database, startedAt },
      format: "JSONEachRow",
    });
    const [queryStats] = queryStatsSchema.parse(await result.json());

    expect(queryStats).toBeDefined();
    expect(queryStats?.read_rows).toBeLessThan(unrelatedRowCount * 4);
    await activityPayloadTest.expectActiveLocationPointIds(client, database, routeGroupId, [
      providerAPointIds[0],
      providerAPointIds[1],
    ]);
  }, 240_000);

  it("does not append payload-free tombstones across an unchanged production dependency slice", async () => {
    await activityPayloadTest.seedProductionLifecycleSliceFixture(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities"],
      "2026-09-07",
      "2026-09-08",
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    await activityPayloadTest.expectDeletedLocationStream(client, database, productionSliceGroupId);
    const initialProvenanceState = await activityPayloadTest.getDedupedActivityState(
      client,
      database,
      productionProvenanceGroupId,
    );
    expect(initialProvenanceState).toMatchObject({
      representative_activity_id: productionProvenanceLowerMemberId,
      notes: "code-unit-lower notes",
      raw: '{"source":"code-unit-lower"}',
    });
    const initialProvenanceHistory = await activityPayloadTest.getDedupedActivityHistory(
      client,
      database,
      productionProvenanceGroupId,
    );
    const initialProvenanceStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      productionProvenanceGroupId,
    );
    const initialProvenanceStreamTransitions = await activityPayloadTest.getStreamTransitionCount(
      client,
      database,
      productionProvenanceGroupId,
    );
    const initialActivityVersion = await activityPayloadTest.getDedupedActivityVersion(
      client,
      database,
      productionSliceGroupId,
    );
    const initialActivityHistory = await activityPayloadTest.getDedupedActivityHistory(
      client,
      database,
      productionSliceGroupId,
    );
    const initialStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      productionSliceGroupId,
    );
    const initialTransitionCount = await activityPayloadTest.getStreamTransitionCount(
      client,
      database,
      productionSliceGroupId,
    );

    await activityPayloadTest.rebuildEqualPriorityProvenanceInputs(client, database);
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );

    const rebuiltActivityVersion = await activityPayloadTest.getDedupedActivityVersion(
      client,
      database,
      productionSliceGroupId,
    );
    expect(
      await activityPayloadTest.getLocationStreamVersion(client, database, productionSliceGroupId),
      `unchanged deduped activity version moved from ${initialActivityVersion} to ${rebuiltActivityVersion}`,
    ).toBe(initialStreamVersion);
    expect(
      await activityPayloadTest.getStreamTransitionCount(client, database, productionSliceGroupId),
    ).toBe(initialTransitionCount);
    expect(rebuiltActivityVersion).toBe(initialActivityVersion);
    expect(
      await activityPayloadTest.getDedupedActivityHistory(client, database, productionSliceGroupId),
    ).toEqual(initialActivityHistory);
    expect(
      await activityPayloadTest.getDedupedActivityState(
        client,
        database,
        productionProvenanceGroupId,
      ),
    ).toEqual(initialProvenanceState);
    expect(
      await activityPayloadTest.getDedupedActivityHistory(
        client,
        database,
        productionProvenanceGroupId,
      ),
    ).toEqual(initialProvenanceHistory);
    expect(
      await activityPayloadTest.getLocationStreamVersion(
        client,
        database,
        productionProvenanceGroupId,
      ),
    ).toBe(initialProvenanceStreamVersion);
    expect(
      await activityPayloadTest.getStreamTransitionCount(
        client,
        database,
        productionProvenanceGroupId,
      ),
    ).toBe(initialProvenanceStreamTransitions);

    await activityPayloadTest.changeActivitySourceRecord(
      client,
      database,
      productionSliceProviderBMemberId,
      {
        priority: 5,
      },
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    const priorityActivityState = await activityPayloadTest.getDedupedActivityState(
      client,
      database,
      productionSliceGroupId,
    );
    expect(priorityActivityState.representative_activity_id).toBe(productionSliceProviderBMemberId);
    expect(BigInt(priorityActivityState.refresh_version)).toBeGreaterThan(
      BigInt(rebuiltActivityVersion),
    );

    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_date, recorded_at, channel, source_activity_id, refresh_version, is_deleted) VALUES
        ('${userId}', toDate('2026-09-07'), toDateTime64('2026-09-07 10:30:00', 9, 'UTC'), 'heart_rate',
         '${productionSliceMemberId}', 1, 0)`,
    });
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    const sensorActivityState = await activityPayloadTest.getDedupedActivityState(
      client,
      database,
      productionSliceGroupId,
    );
    expect(sensorActivityState.representative_activity_id).toBe(productionSliceMemberId);
    expect(BigInt(sensorActivityState.refresh_version)).toBeGreaterThan(
      BigInt(priorityActivityState.refresh_version),
    );

    const preRemapStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      productionSliceGroupId,
    );
    await activityPayloadTest.changeActivitySourceRecord(
      client,
      database,
      productionSliceProviderBMemberId,
      {
        groupId: productionSliceRemappedGroupId,
      },
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    const remappedActivityState = await activityPayloadTest.getDedupedActivityState(
      client,
      database,
      productionSliceGroupId,
    );
    expect(remappedActivityState.member_activity_ids).toEqual([productionSliceMemberId]);
    expect(BigInt(remappedActivityState.refresh_version)).toBeGreaterThan(
      BigInt(sensorActivityState.refresh_version),
    );
    expect(
      BigInt(
        await activityPayloadTest.getLocationStreamVersion(
          client,
          database,
          productionSliceGroupId,
        ),
      ),
    ).toBeGreaterThan(BigInt(preRemapStreamVersion));

    await activityPayloadTest.changeActivitySourceRecord(
      client,
      database,
      productionRestoreMemberId,
      {
        isDeleted: true,
      },
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    await activityPayloadTest.expectDeletedLocationStream(
      client,
      database,
      productionRestoreGroupId,
    );
    const deletedActivityVersion = await activityPayloadTest.getDedupedActivityVersion(
      client,
      database,
      productionRestoreGroupId,
    );
    const deletedStreamVersion = await activityPayloadTest.getLocationStreamVersion(
      client,
      database,
      productionRestoreGroupId,
    );

    await activityPayloadTest.changeActivitySourceRecord(
      client,
      database,
      productionRestoreMemberId,
      {
        isDeleted: false,
      },
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_stream_points"],
      "2026-09-07",
      "2026-09-08",
    );
    expect(
      BigInt(
        await activityPayloadTest.getDedupedActivityVersion(
          client,
          database,
          productionRestoreGroupId,
        ),
      ),
    ).toBeGreaterThan(BigInt(deletedActivityVersion));
    expect(
      BigInt(
        await activityPayloadTest.getLocationStreamVersion(
          client,
          database,
          productionRestoreGroupId,
        ),
      ),
    ).toBeGreaterThan(BigInt(deletedStreamVersion));
    await activityPayloadTest.expectActiveLocationStream(
      client,
      database,
      productionRestoreGroupId,
      1,
    );

    const scopedActivityHistory = await activityPayloadTest.getDedupedActivityHistory(
      client,
      database,
      productionSliceGroupId,
    );
    const unrelatedRestoreVersion = await activityPayloadTest.getDedupedActivityVersion(
      client,
      database,
      productionRestoreGroupId,
    );
    await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities"],
      "2026-09-07",
      "2026-09-08",
      [productionSliceMemberId],
    );
    expect(
      await activityPayloadTest.getDedupedActivityHistory(client, database, productionSliceGroupId),
    ).toEqual(scopedActivityHistory);
    expect(
      await activityPayloadTest.getDedupedActivityVersion(
        client,
        database,
        productionRestoreGroupId,
      ),
    ).toBe(unrelatedRestoreVersion);
  }, 240_000);

  it("keeps the global winner while a surviving member recovers after provider absence", async () => {
    const group = scalarGroupA;
    const aMember = scalarMemberA;
    const bMember = scalarMemberB;
    const aEvent = scalarPointA;
    const bEvent = scalarPointB;
    const recordedAt = "2026-09-04 10:00:00.000000000";
    const recordedDate = "2026-09-04";

    const renderSensor = () =>
      renderDbtModelSql(readModelSql("deduped_sensor.sql"), { isIncremental: false })
        .replaceAll("{{ ref('sensor_scalar_sample') }}", `${database}.sensor_scalar_sample`)
        .concat("\nSETTINGS max_threads = 1");
    const renderActivitySamples = () =>
      renderDbtModelSql(readModelSql("activity_sensor_sample.sql"), {
        isIncremental: false,
        activityRefreshScoped: false,
      })
        .replaceAll("{{ ref('deduped_sensor') }}", `${database}.deduped_sensor`)
        .replaceAll("{{ ref('deduped_activities') }}", `${database}.deduped_activities`)
        .replaceAll("{{ ref('sensor_scalar_sample') }}", `${database}.sensor_scalar_sample`)
        .concat("\nSETTINGS max_threads = 1, join_use_nulls = 1, max_rows_to_sort = 16");
    const rebuildActivitySamples = async () => {
      await client.command({
        query: `DROP TABLE IF EXISTS ${database}.activity_sensor_sample SYNC`,
      });
      await client.command({
        query: `CREATE TABLE ${database}.activity_sensor_sample
          ENGINE = ReplacingMergeTree(refresh_version)
          ORDER BY (user_id, activity_id, recorded_date, channel, recorded_at)
          AS ${renderActivitySamples()}`,
      });
    };
    const sampleRowSchema = z.object({
      activity_id_text: z.string(),
      scalar: z.number(),
      source_id: z.string(),
      member_id: z.string(),
    });
    const globalWinnerRowSchema = z.object({
      source_id: z.string(),
      source_activity_id: z.string(),
      scalar: z.number(),
    });
    const readSample = async () => {
      const result = await client.query({
        query: `SELECT toString(activity_id) AS activity_id_text, scalar,
          toString(source_metric_stream_id) AS source_id,
          toString(member_activity_id) AS member_id
          FROM ${database}.activity_sensor_sample FINAL
          WHERE activity_id = toUUID('${group}') AND is_deleted = 0`,
        format: "JSONEachRow",
      });
      return z.array(sampleRowSchema).parse(await result.json())[0];
    };

    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.command({ query: `CREATE DATABASE ${database}` });
    await client.command({ query: createSourceActivitySql(database) });
    await client.command({
      query: `CREATE TABLE ${database}.sensor_scalar_sample (
        id UUID,
        activity_id Nullable(UUID),
        member_activity_id Nullable(UUID),
        user_id UUID,
        recorded_at DateTime64(9, 'UTC'),
        recorded_date Date DEFAULT toDate(recorded_at),
        channel String,
        provider_id String,
        source_external_id Nullable(String),
        device_id Nullable(String),
        source_type Nullable(String),
        measurement_kind String,
        scalar Float64,
        provider_priority UInt16,
        _peerdb_synced_at DateTime64(9, 'UTC'),
        _peerdb_is_deleted UInt8,
        _peerdb_version Int64 DEFAULT 1
      ) ENGINE = ReplacingMergeTree(_peerdb_version)
        ORDER BY (user_id, channel, recorded_at, id)`,
    });
    await client.command({ query: activityPayloadTest.createDedupedActivitiesSql(database) });

    // One group, both members active. A and B share a recorded timestamp but
    // arrive in separate ingestion windows; B has the lower priority number.
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample (
        id, activity_id, member_activity_id, user_id, recorded_at, recorded_date, channel,
        provider_id, source_external_id, device_id, source_type, measurement_kind, scalar,
        provider_priority, _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version
      ) VALUES
        (toUUID('${aEvent}'), toUUID('${aMember}'), toUUID('${aMember}'), toUUID('${userId}'),
          toDateTime64('${recordedAt}', 9, 'UTC'), toDate('${recordedDate}'), 'heart_rate',
          'lower', 'event-a', NULL, NULL, 'direct', 130, 20,
          toDateTime64('2026-09-04 11:00:00', 9, 'UTC'), 0, 1),
        (toUUID('${bEvent}'), toUUID('${bMember}'), toUUID('${bMember}'), toUUID('${userId}'),
          toDateTime64('${recordedAt}', 9, 'UTC'), toDate('${recordedDate}'), 'heart_rate',
          'higher', 'event-b', NULL, NULL, 'direct', 180, 10,
          toDateTime64('2026-09-05 11:00:00', 9, 'UTC'), 0, 1)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_sensor
        ENGINE = ReplacingMergeTree(refresh_version)
        ORDER BY (user_id, channel, recorded_at) AS ${renderSensor()}`,
    });
    // Only the two candidates for the published key should reach the version sort.
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample (
        id, user_id, recorded_at, channel, provider_id, measurement_kind, scalar,
        provider_priority, _peerdb_synced_at, _peerdb_is_deleted
      )
      SELECT generateUUIDv4(), toUUID('${userId}'),
        toDateTime64('${recordedAt}', 9, 'UTC') + toIntervalSecond(number + 1),
        'heart_rate', 'lower', 'direct', 130, 20,
        toDateTime64('2026-09-04 11:00:00', 9, 'UTC'), 0
      FROM numbers(32)`,
    });
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities (
        activity_id, user_id, started_at, ended_at, source_synced_at,
        member_activity_ids, active_member_activity_ids, refresh_version, is_deleted,
        refreshed_at, provider_type
      ) VALUES (
        toUUID('${group}'), toUUID('${userId}'),
        toDateTime64('2026-09-04 09:00:00', 6, 'UTC'),
        toDateTime64('2026-09-04 11:00:00', 6, 'UTC'),
        toDateTime64('2026-09-04 12:00:00', 9, 'UTC'),
        [toUUID('${aMember}'), toUUID('${bMember}')],
        [toUUID('${aMember}'), toUUID('${bMember}')], 1, 0,
        toDateTime64('2026-09-04 12:00:00', 9, 'UTC'), 'running')`,
    });
    await rebuildActivitySamples();

    const globalWinner = await client.query({
      query: `SELECT toString(source_metric_stream_id) AS source_id,
        toString(source_activity_id) AS source_activity_id, scalar
        FROM ${database}.deduped_sensor FINAL
        WHERE user_id = toUUID('${userId}') AND channel = 'heart_rate'
          AND recorded_at = toDateTime64('${recordedAt}', 9, 'UTC') AND is_deleted = 0`,
      format: "JSONEachRow",
    });
    expect(z.array(globalWinnerRowSchema).parse(await globalWinner.json())).toEqual([
      { source_id: bEvent, source_activity_id: bMember, scalar: 180 },
    ]);
    expect(await readSample()).toMatchObject({
      activity_id_text: group,
      source_id: bEvent,
      member_id: bMember,
      scalar: 180,
    });

    // Membership-only change: B leaves the active set while both raw candidates
    // and B's provenance member remain on the canonical group at a later version.
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities (
        activity_id, user_id, started_at, ended_at, source_synced_at,
        member_activity_ids, active_member_activity_ids, refresh_version, is_deleted,
        refreshed_at, provider_type
      ) VALUES (
        toUUID('${group}'), toUUID('${userId}'),
        toDateTime64('2026-09-04 09:00:00', 6, 'UTC'),
        toDateTime64('2026-09-04 11:00:00', 6, 'UTC'),
        toDateTime64('2026-09-07 12:00:00', 9, 'UTC'),
        [toUUID('${aMember}'), toUUID('${bMember}')], [toUUID('${aMember}')], 2, 0,
        toDateTime64('2026-09-07 12:00:00', 9, 'UTC'), 'running')`,
    });
    const batchResult = await activityPayloadTest.runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-04",
      "2026-09-07",
      [group],
    );
    expect(batchResult.exitCode, batchResult.stderr || batchResult.stdout).toBe(0);

    const globalWinnerAfter = await client.query({
      query: `SELECT toString(source_metric_stream_id) AS source_id,
        toString(source_activity_id) AS source_activity_id, scalar
        FROM ${database}.deduped_sensor FINAL
        WHERE user_id = toUUID('${userId}') AND channel = 'heart_rate'
          AND recorded_at = toDateTime64('${recordedAt}', 9, 'UTC') AND is_deleted = 0`,
      format: "JSONEachRow",
    });
    expect(z.array(globalWinnerRowSchema).parse(await globalWinnerAfter.json())).toEqual([
      { source_id: bEvent, source_activity_id: bMember, scalar: 180 },
    ]);

    // The global winner is unchanged, but the incremental batch must already
    // expose A's surviving same-timestamp sample through the per-group fallback.
    expect(await readSample()).toMatchObject({
      activity_id_text: group,
      source_id: aEvent,
      member_id: aMember,
      scalar: 130,
    });

    // A full rebuild from the same inputs must agree with the incremental path.
    await rebuildActivitySamples();
    expect(await readSample()).toMatchObject({
      activity_id_text: group,
      source_id: aEvent,
      member_id: aMember,
      scalar: 130,
    });

    // A newer deleted version of A's raw sample must win during candidate
    // resolution. The superseded active version cannot qualify as a fallback.
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample (
        id, activity_id, member_activity_id, user_id, recorded_at, recorded_date, channel,
        provider_id, source_external_id, scalar, provider_priority,
        _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version
      ) VALUES (
        toUUID('${aEvent}'), toUUID('${aMember}'), toUUID('${aMember}'), toUUID('${userId}'),
        toDateTime64('${recordedAt}', 9, 'UTC'), toDate('${recordedDate}'), 'heart_rate',
        'lower', 'event-a', 130, 20,
        toDateTime64('2026-09-08 11:00:00', 9, 'UTC'), 1, 2)`,
    });
    await rebuildActivitySamples();
    expect(await readSample()).toBeUndefined();
  }, 240_000);
});
