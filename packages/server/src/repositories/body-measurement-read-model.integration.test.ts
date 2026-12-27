import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { readModelSql } from "../../../../src/db/read-model-sql-test-helpers.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import {
  createClickHouseTestActivitySensorStore,
  getClickHouseTestClient,
} from "../routers/clickhouse-integration-test-helpers.ts";

import { type BodyClickHouseStore, fetchLatestBodyMeasurement } from "./body-clickhouse.ts";

const rowCountSchema = z.array(
  z.object({
    count: z.coerce.number().int(),
    user_count: z.coerce.number().int(),
  }),
);
const lifecycleSchema = z.array(
  z.object({
    id: z.string(),
    is_deleted: z.coerce.number().int(),
  }),
);

function renderBodyMeasurementSql(isIncremental: boolean, targetTable?: string): string {
  const renderedSql = readModelSql("body_measurement.sql")
    .replace(/^\{\{ config\([\s\S]*?\n\) \}\}\s*/, "")
    .replace(
      /\{\{\s*source\('analytics',\s*'body_measurement_sample'\)\s*\}\}/g,
      "analytics.body_measurement_sample",
    )
    .replace(/\{\{\s*source\('postgres_fitness',\s*'([^']+)'\)\s*\}\}/g, "postgres_fitness.$1")
    .replace(
      /\{%\s*if is_incremental\(\)\s*%\}([\s\S]*?)(?:\{%\s*else\s*%\}([\s\S]*?))?\{%\s*endif\s*%\}/g,
      (_, incrementalSql: string, nonIncrementalSql: string | undefined) =>
        isIncremental ? incrementalSql : (nonIncrementalSql ?? ""),
    );

  if (!isIncremental) return renderedSql;
  if (!targetTable) throw new Error("Incremental body measurement SQL requires a target table");
  return renderedSql.replace(/\{\{\s*this\s*\}\}/g, targetTable);
}

describe("body measurement read model", () => {
  let testContext: TestContext;
  let store: BodyClickHouseStore;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    store = await createClickHouseTestActivitySensorStore(testContext);
  });

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("preserves transitive five-minute grouping without recursive graph expansion", async () => {
    const client = getClickHouseTestClient(testContext);
    const userId = randomUUID();
    const secondUserId = randomUUID();
    const rows = [
      {
        id: randomUUID(),
        providerId: "apple_health",
        recordedAt: "2026-07-20 00:00:00",
        userId,
      },
      {
        id: randomUUID(),
        providerId: "withings",
        recordedAt: "2026-07-20 00:04:00",
        userId,
      },
      {
        id: randomUUID(),
        providerId: "garmin",
        recordedAt: "2026-07-20 00:08:00",
        userId,
      },
      {
        id: randomUUID(),
        providerId: "polar",
        recordedAt: "2026-07-20 00:13:00",
        userId,
      },
      {
        id: randomUUID(),
        providerId: "apple_health",
        recordedAt: "2026-07-20 00:00:00",
        userId: secondUserId,
      },
    ];

    for (const [index, row] of rows.entries()) {
      await client.command({
        query: `INSERT INTO analytics.body_measurement_sample (
          id, provider_id, user_id, recorded_at, channel, external_id, device_id,
          source_type, scalar, _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version
        ) VALUES (
          {id:UUID}, {providerId:String}, {userId:UUID}, {recordedAt:DateTime64(6, 'UTC')},
          'body_weight', {externalId:String}, NULL, 'api', 80,
          now64(9), 0, {version:Int64}
        )`,
        query_params: {
          externalId: `measurement-${index}`,
          id: row.id,
          providerId: row.providerId,
          recordedAt: row.recordedAt,
          userId: row.userId,
          version: index + 1,
        },
      });
    }

    const result = await client.query({
      query: `SELECT
        count() AS count,
        uniqExact(user_id) AS user_count
      FROM (${renderBodyMeasurementSql(false)})
      WHERE user_id IN ({userId:UUID}, {secondUserId:UUID})`,
      query_params: { secondUserId, userId },
      format: "JSONEachRow",
    });

    expect(rowCountSchema.parse(await result.json())).toEqual([{ count: 3, user_count: 2 }]);
  });

  it("breaks equal priority ties deterministically by stable id ordering", async () => {
    const client = getClickHouseTestClient(testContext);
    const userId = randomUUID();
    // Exercise both source orderings across independent groups.
    await client.command({
      query: `INSERT INTO analytics.body_measurement_sample (
        id, provider_id, user_id, recorded_at, channel, external_id, device_id,
        source_type, scalar, _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version
      )
      SELECT
        generateUUIDv4(), 'test_provider', {userId:UUID},
        toDateTime('2026-07-20 00:00:00', 'UTC') + intDiv(number, 2) * 3600,
        'body_weight', toString(number), if(number % 2, 'A', 'B'), 'api',
        if(number % 2, 90, 80), now64(9), 0, 1
      FROM numbers(32)`,
      query_params: { userId },
    });

    const result = await client.query({
      query: `SELECT result.source_name, result.weight_kg
        FROM (${renderBodyMeasurementSql(false)}) AS result
        WHERE result.user_id = {userId:UUID}
        SETTINGS join_use_nulls = 1`,
      query_params: { userId },
      format: "JSONEachRow",
    });

    const rows = await result.json<unknown>();
    expect(rows).toHaveLength(16);
    for (const row of rows) {
      expect([
        { source_name: "A", weight_kg: 90 },
        { source_name: "B", weight_kg: 80 },
      ]).toContainEqual(row);
    }
  }, 180_000);

  it("attributes a combined reading to the scale supplying weight", async () => {
    const client = getClickHouseTestClient(testContext);
    const userId = randomUUID();
    const [fatId, weightId] = [randomUUID(), randomUUID()].sort();
    await client.command({
      query: `INSERT INTO analytics.body_measurement_sample (
        id, provider_id, user_id, recorded_at, channel, external_id, device_id,
        source_type, scalar, _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version
      ) VALUES
        ({fatId:UUID}, 'test_provider', {userId:UUID}, '2026-07-20 00:00:00', 'body_fat_percentage', '1', 'Scanner', 'api', 21, now64(9), 0, 1),
        ({weightId:UUID}, 'test_provider', {userId:UUID}, '2026-07-20 00:01:00', 'body_weight', '2', 'Scale', 'api', 80, now64(9), 0, 1)`,
      query_params: { userId, fatId, weightId },
    });
    const result = await client.query({
      query: `SELECT result.id, result.source_name, result.weight_kg, result.body_fat_pct
        FROM (${renderBodyMeasurementSql(false)}) AS result
        WHERE result.user_id = {userId:UUID}
        SETTINGS join_use_nulls = 1`,
      query_params: { userId },
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      { id: weightId, source_name: "Scale", weight_kg: 80, body_fat_pct: 21 },
    ]);
  });

  it("selects the latest accessible weight through the account-local end date", async () => {
    const client = getClickHouseTestClient(testContext);
    const userId = randomUUID();
    await client.command({
      query: `INSERT INTO analytics.v_body_measurement (id, user_id, recorded_at, weight_kg)
      SELECT generateUUIDv4(), {userId:UUID},
        toDateTime('2026-07-20 06:00:00', 'UTC') + number * 7200, 80 + number
      FROM numbers(2)`,
      query_params: { userId },
    });
    const latest = (startDate: string) =>
      fetchLatestBodyMeasurement(store, userId, "America/Los_Angeles", "2026-07-19", {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate,
        endDateExclusive: "2026-07-26",
      });
    expect(await latest("2026-07-19")).toMatchObject({ weight_kg: 80 });
    expect(await latest("2026-07-20")).toBeNull();
  });

  it("tombstones a previously materialized measurement when its source is deleted", async () => {
    const client = getClickHouseTestClient(testContext);
    const userId = randomUUID();
    const measurementId = randomUUID();
    const targetTable = `analytics.test_body_measurement_${randomUUID().replaceAll("-", "")}`;

    await client.command({
      query: `CREATE TABLE ${targetTable} (
        id UUID,
        provider_id String,
        user_id UUID,
        external_id String,
        recorded_at DateTime64(6, 'UTC'),
        created_at DateTime64(9, 'UTC'),
        weight_kg Nullable(Float32),
        body_fat_pct Nullable(Float32),
        muscle_mass_kg Nullable(Float32),
        bone_mass_kg Nullable(Float32),
        water_pct Nullable(Float32),
        bmi Nullable(Float32),
        height_cm Nullable(Float32),
        waist_circumference_cm Nullable(Float32),
        systolic_bp Nullable(Float32),
        diastolic_bp Nullable(Float32),
        heart_pulse Nullable(Float32),
        temperature_c Nullable(Float32),
        source_name Nullable(String),
        source_providers Array(String),
        source_refreshed_at DateTime64(9, 'UTC'),
        is_deleted UInt8,
        refresh_version UInt64,
        refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version)
      ORDER BY (user_id, id)`,
    });

    try {
      await client.command({
        query: `INSERT INTO ${targetTable} VALUES (
          {measurementId:UUID}, 'test_provider', {userId:UUID}, 'test_provider:deleted',
          '2026-07-20 00:00:00', '2026-07-20 00:00:00',
          80, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
          NULL, ['test_provider'], '2026-07-20 00:00:00', 0, 1, '2026-07-20 00:00:00'
        )`,
        query_params: { measurementId, userId },
      });
      await client.command({
        query: `INSERT INTO analytics.body_measurement_sample (
          id, provider_id, user_id, recorded_at, channel, external_id, device_id,
          source_type, scalar, _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version
        ) VALUES (
          {measurementId:UUID}, 'test_provider', {userId:UUID}, '2026-07-20 00:00:00',
          'body_weight', 'deleted', NULL, 'api', 80,
          '2026-07-21 00:00:00', 1, 2
        )`,
        query_params: { measurementId, userId },
      });

      const result = await client.query({
        query: `SELECT toString(result.id) AS id, result.is_deleted
          FROM (${renderBodyMeasurementSql(true, targetTable)}) AS result
          WHERE result.id = {measurementId:UUID}
          SETTINGS join_use_nulls = 1`,
        query_params: { measurementId },
        format: "JSONEachRow",
      });

      expect(lifecycleSchema.parse(await result.json())).toEqual([
        { id: measurementId, is_deleted: 1 },
      ]);
    } finally {
      await client.command({ query: `DROP TABLE IF EXISTS ${targetTable}` });
    }
  });
});
