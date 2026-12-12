import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createClickHouseClientFromEnv } from "../../../../src/db/clickhouse.ts";
import { createMigration } from "../../../../src/db/clickhouse-migrations/0111_daily_health_sensor.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import {
  buildDailyHealthMeasurement,
  createDailyHealthMeasurementTable,
} from "./daily-health-sensor-test-helpers.ts";
import { DailyMetricsRepository } from "./daily-metrics-repository.ts";
import { fetchDailyMetricsWithSpo2Cte } from "./daily-metrics-spo2-query.ts";

/** One physical scan of the health measurements must serve both daily health channels. */
describe("daily health measurement one-scan overlay", () => {
  const client = createClickHouseClientFromEnv();
  const database = `sensor_overlay_${randomUUID().replaceAll("-", "")}`;
  const userId = randomUUID();
  const parityUserId = randomUUID();
  const scanUserId = randomUUID();
  const weightedUserId = randomUUID();
  const futureUserId = randomUUID();

  let context: TestContext;

  const overlaySchema = z.object({
    date: z.string(),
    provider_id: z.string(),
    source_name: z.string().nullable(),
    spo2_avg: z.coerce.number().nullable(),
    skin_temp_c: z.coerce.number().nullable(),
  });
  type OverlayRow = z.infer<typeof overlaySchema>;

  interface Captured {
    query: string;
    params: Record<string, unknown>;
    rows: OverlayRow[];
    rowsRead: number;
    bytesRead: number;
  }

  async function overlay(
    input: { days: number | null; endDate: string; timezone: string },
    readerUserId = userId,
    table = "daily_health_measurement",
  ): Promise<Captured> {
    const captured: Captured = {
      query: "",
      params: {},
      rows: [],
      rowsRead: 0,
      bytesRead: 0,
    };
    const sensorStore: Pick<ActivitySensorStore, "query"> = {
      async query(schema, query, params) {
        captured.query = query;
        captured.params = params;
        const response = await client.query({
          query: query.replaceAll("analytics.daily_health_measurement", `${database}.${table}`),
          query_params: params,
          format: "JSON",
        });
        const body = await response.json<{
          data: unknown[];
          statistics: { rows_read: string | number; bytes_read: string | number };
        }>();
        captured.rowsRead = Number(body.statistics?.rows_read ?? 0);
        captured.bytesRead = Number(body.statistics?.bytes_read ?? 0);
        captured.rows = z.array(schema).parse(body.data);
        return captured.rows;
      },
    };
    await fetchDailyMetricsWithSpo2Cte({ sensorStore, userId: readerUserId, ...input });
    return captured;
  }

  async function mergeTreeReads(
    captured: Captured,
    table = "daily_health_measurement",
  ): Promise<number> {
    const explained = await client.query({
      query: `EXPLAIN indexes=1 ${captured.query.replaceAll("analytics.daily_health_measurement", `${database}.${table}`)}`,
      query_params: captured.params,
      format: "TabSeparated",
    });
    return (await explained.text()).split("\n").filter((line) => line.includes("ReadFromMergeTree"))
      .length;
  }

  beforeAll(async () => {
    context = await setupTestDatabase();
    await client.command({ query: `CREATE DATABASE ${database}` });
    await client.command({
      query: createMigration().statements[0].replaceAll("analytics.", `${database}.`),
    });
    await createDailyHealthMeasurementTable(client, database);
    // Isolated scratch table for the scan regression: exactly one source row
    // (one measured day) so one-pass reads 1 scan / 1 row deterministically
    // without sharing granules with the boundary/replay fixtures below.
    await client.command({
      query: `CREATE TABLE ${database}.daily_health_measurement_scan AS ${database}.daily_health_measurement`,
    });
    await client.command({
      query: `INSERT INTO ${database}.daily_health_measurement_scan
        SELECT toUUID('${scanUserId}'), toDate('2026-12-10'),
          [('spo2', 'apple_health', 'test-device', toDateTime64('2026-12-10 12:00:00', 6, 'UTC'), 97.0, 1),
           ('skin_temperature', 'whoop_ble', 'test-device', toDateTime64('2026-12-10 12:00:00', 6, 'UTC'), 32.0, 1)],
          [], 1, now64(9)`,
    });
    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${userId}'), 'whoop_ble', toDate(receipt),
          [(toUUID(identifier), toDateTime64('2026-03-29 15:28:11.430', 6, 'UTC'),
            'skin_temperature', 'delayed-replay', value)], now64(9), 1, now64(9)
        FROM values('receipt String, identifier String, value Float64',
          ('2026-10-30', '00000000-0000-4000-8000-000000000001', 32.18),
          ('2026-10-31', '00000000-0000-4000-8000-000000000002', 38))`,
    });
    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${userId}'), 'apple_health', toDate(moment, 'UTC'),
          groupArray((generateUUIDv4(), moment, 'spo2', 'date-edge', value)), now64(9), 2, now64(9)
        FROM (SELECT toDateTime64(label, 6, 'UTC') AS moment, value
          FROM values('label String, value Float64',
            ('2026-03-08 07:59:59.999999', 91), ('2026-03-08 08:00:00', 92),
            ('2026-03-09 06:59:59.999999', 96), ('2026-03-09 07:00:00', 97),
            ('2026-04-01 18:14:59.999999', 93), ('2026-04-01 18:15:00', 95),
            ('2026-04-02 18:14:59.999999', 97), ('2026-04-02 18:15:00', 98)))
        GROUP BY toDate(moment, 'UTC')`,
    });

    // A separate user keeps access/precedence assertions free of the scan fixture.
    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${parityUserId}'), provider, toDate(receipt),
          [(toUUID(id), toDateTime64(measurement, 6, 'UTC'), channel,
            CAST(device, 'Nullable(String)'), value)], now64(9), 1, now64(9)
        FROM values('provider String, receipt String, id String, measurement String, channel String, device String, value Float64',
          ('apple_health', '2026-03-29', '00000000-0000-4000-8000-000000000010', '2026-03-29 15:00:00', 'spo2', 'phone-a', 97),
          ('garmin', '2026-03-29', '00000000-0000-4000-8000-000000000011', '2026-03-29 15:00:00', 'spo2', 'watch-a', 93),
          ('apple_health', '2026-03-30', '00000000-0000-4000-8000-000000000012', '2026-03-30 00:00:00', 'spo2', 'phone-a', 91),
          ('apple_health', '2026-03-28', '00000000-0000-4000-8000-000000000013', '2026-03-28 12:00:00', 'spo2', 'phone-a', 89),
          ('whoop_ble', '2026-10-30', '00000000-0000-4000-8000-000000000001', '2026-03-29 15:28:11.430', 'skin_temperature', 'strap-a', 32.18),
          ('whoop_ble', '2026-10-31', '00000000-0000-4000-8000-000000000002', '2026-03-29 15:28:11.430', 'skin_temperature', 'strap-a', 38))`,
    });
    // Weighted case: three samples in one UTC minute bucket (30/32/34) plus
    // one in the next minute (40). Exact weighted mean is 34; averaging the
    // two bucket averages would give 36.
    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${weightedUserId}'), 'whoop_ble', toDate('2026-03-29'),
          groupArray((generateUUIDv4(), moment, 'skin_temperature', 'weighted-device', value)), now64(9), 1, now64(9)
        FROM (SELECT toDateTime64(label, 6, 'UTC') AS moment, value
          FROM values('label String, value Float64',
            ('2026-03-29 15:28:11', 30), ('2026-03-29 15:28:30', 32),
            ('2026-03-29 15:28:45', 34), ('2026-03-29 15:29:10', 40)))`,
    });
    // The fixture has more dirty user-days (9) than one bounded producer
    // batch (8), so drain it with repeated builds before reading.
    for (let attempt = 0; attempt < 3; attempt++) {
      await buildDailyHealthMeasurement(client, database);
    }
    await context.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name) VALUES (${parityUserId}, 'One-scan overlay parity') ON CONFLICT (id) DO NOTHING`,
    );
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name, user_id) VALUES
      ('apple_health', 'Apple Health', ${parityUserId}), ('garmin', 'Garmin', ${parityUserId}),
      ('whoop_ble', 'WHOOP BLE', ${parityUserId}) ON CONFLICT DO NOTHING`);
    await context.db.execute(sql`INSERT INTO fitness.provider_priority (provider_id, priority, recovery_priority) VALUES
      ('apple_health', 200, 200), ('garmin', 100, 100), ('whoop_ble', 200, 200)
      ON CONFLICT (provider_id) DO UPDATE SET priority = EXCLUDED.priority, recovery_priority = EXCLUDED.recovery_priority`);
    await context.db.execute(sql`INSERT INTO fitness.device_priority (provider_id, source_name_pattern, priority, recovery_priority) VALUES
      ('apple_health', 'phone%', 500, 500), ('apple_health', 'phone-a', 1, 1), ('whoop_ble', 'strap-a', 1, 1)`);
    await context.db.execute(sql`INSERT INTO fitness.daily_metrics (user_id, provider_id, date, source_name, spo2_avg, skin_temp_c, steps)
      VALUES (${parityUserId}, 'garmin', '2026-03-29', 'watch-a', 94, 35, 1234)`);
  }, 120_000);

  afterAll(async () => {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database}` });
    await client.close();
    await context?.cleanup();
  });

  it("reads the health measurements once for both channels on 90-day window", async () => {
    const captured = await overlay(
      { days: 90, endDate: "2026-12-10", timezone: "America/Los_Angeles" },
      scanUserId,
      "daily_health_measurement_scan",
    );
    // One physical scan proves both channels served in one pass.
    expect(await mergeTreeReads(captured, "daily_health_measurement_scan")).toBe(1);
    expect(captured.rowsRead).toBe(1);
  });

  it("reads the health measurements once for All history", async () => {
    const captured = await overlay({
      days: null,
      endDate: "2026-12-10",
      timezone: "America/Los_Angeles",
    });
    expect(await mergeTreeReads(captured)).toBe(1);
  });

  it("weights temperature samples by exact count, not by bucket average", async () => {
    const captured = await overlay(
      { days: 90, endDate: "2026-03-29", timezone: "UTC" },
      weightedUserId,
    );
    const row = captured.rows.find((candidate) => candidate.source_name === "weighted-device");
    expect(row?.skin_temp_c).toBeCloseTo(34, 6);
  });

  it("keeps the five-minute future cutoff for temperature only", async () => {
    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${futureUserId}'), 'whoop_ble', toDate(now64(6), 'UTC'),
          [(generateUUIDv4(), now64(6) + INTERVAL 4 MINUTE, 'skin_temperature', 'future-device', 30.0)], now64(9), 1, now64(9)
        UNION ALL SELECT toUUID('${futureUserId}'), 'whoop_ble', toDate(now64(6) + INTERVAL 1 DAY, 'UTC'),
          [(generateUUIDv4(), now64(6) + INTERVAL 10 MINUTE, 'skin_temperature', 'future-device', 50.0)], now64(9), 1, now64(9)
        UNION ALL SELECT toUUID('${futureUserId}'), 'apple_health', toDate(now64(6), 'UTC'),
          [(generateUUIDv4(), now64(6) + INTERVAL 10 MINUTE, 'spo2', 'future-device', 95.0)], now64(9), 1, now64(9)`,
    });
    await buildDailyHealthMeasurement(client, database);
    const endDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const captured = await overlay({ days: null, endDate, timezone: "UTC" }, futureUserId);
    const rows = captured.rows.filter((candidate) => candidate.source_name === "future-device");
    expect(rows.flatMap((row) => (row.skin_temp_c == null ? [] : [row.skin_temp_c]))).toEqual([30]);
    expect(rows.flatMap((row) => (row.spo2_avg == null ? [] : [row.spo2_avg]))).toEqual([95]);
  });

  it("keeps exact local-day boundaries, All history and delayed WHOOP replay", async () => {
    // DST: 90d ending March 8 still verifies the exact local closing boundary.
    const dst = await overlay({ days: 90, endDate: "2026-03-08", timezone: "America/Los_Angeles" });
    const dstRows = dst.rows.filter(
      (row) => row.source_name === "date-edge" && row.date === "2026-03-08",
    );
    expect(dstRows).toHaveLength(1);
    expect(dstRows[0].spo2_avg).toBeCloseTo(94, 6);

    // Kathmandu fractional offset at the opening boundary: 90d ending June 30 includes April 2.
    const kathmandu = await overlay({
      days: 90,
      endDate: "2026-06-30",
      timezone: "Asia/Kathmandu",
    });
    const kathmanduRows = kathmandu.rows.filter(
      (row) => row.source_name === "date-edge" && row.date === "2026-04-02",
    );
    expect(kathmanduRows).toHaveLength(1);
    expect(kathmanduRows[0].spo2_avg).toBeCloseTo(96, 6);

    // Delayed WHOOP replay: 90d ending March 29 includes the March 29 measurement.
    const replay = await overlay({ days: 90, endDate: "2026-03-29", timezone: "Asia/Kathmandu" });
    expect(
      replay.rows.find((row) => row.source_name === "delayed-replay")?.skin_temp_c,
    ).toBeCloseTo(32.18, 6);

    const all = await overlay({ days: null, endDate: "2026-03-29", timezone: "Asia/Kathmandu" });
    expect(all.rows.find((row) => row.source_name === "delayed-replay")?.skin_temp_c).toBeCloseTo(
      32.18,
      6,
    );

    // Wider finite window preserves the original two-scan results.
    const wider = await overlay({ days: 365, endDate: "2026-03-29", timezone: "Asia/Kathmandu" });
    expect(wider.rows.find((row) => row.source_name === "delayed-replay")?.skin_temp_c).toBeCloseTo(
      32.18,
      6,
    );

    const empty = await overlay({ days: 90, endDate: "2026-12-10", timezone: "UTC" }, randomUUID());
    expect(empty.rows).toEqual([]);
  });

  it("preserves full and limited PostgreSQL trends with source precedence", async () => {
    const store: Pick<ActivitySensorStore, "query"> = {
      async query(schema, query, params) {
        const response = await client.query({
          query: query.replaceAll("analytics.", `${database}.`),
          query_params: params,
          format: "JSONEachRow",
        });
        return z.array(schema).parse(await response.json());
      },
    };
    const full = await new DailyMetricsRepository(
      context.db,
      parityUserId,
      "Asia/Kathmandu",
      store,
      { kind: "full", paid: true, reason: "paid_grant" },
    ).getTrends(90, "2026-03-30");
    expect(full).toMatchObject({
      latest_spo2: 91,
      avg_spo2: (89 + 97 + 91) / 3,
      sample_count_spo2: 3,
      latest_skin_temp: 32.18,
    });

    const limited = await new DailyMetricsRepository(
      context.db,
      parityUserId,
      "Asia/Kathmandu",
      store,
      {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-03-29",
        endDateExclusive: "2026-03-30",
      },
    ).getTrends(90, "2026-03-30");
    expect(limited).toMatchObject({
      latest_spo2: 97,
      sample_count_spo2: 1,
      latest_date: "2026-03-29",
      latest_skin_temp: 32.18,
    });
    expect(limited?.metric_evidence?.skin_temperature?.sourceProviders).toContain("whoop_ble");
  });

  it("propagates a corrected and removed receipt one measured day at a time", async () => {
    const delayedUserId = randomUUID();
    const dayOne = "2026-12-01";
    const dayTwo = "2026-12-02";
    const sampleOne = "00000000-0000-4000-8000-000000000071";
    const sampleTwo = "00000000-0000-4000-8000-000000000072";
    const device = "delayed-device";
    const readOverlay = async () =>
      await overlay({ days: null, endDate: "2026-12-03", timezone: "UTC" }, delayedUserId);

    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${delayedUserId}'), 'whoop_ble', toDate('${dayOne}'),
          [(toUUID('${sampleOne}'), toDateTime64('${dayOne} 12:00:00', 6, 'UTC'),
            'skin_temperature', '${device}', 32.0),
           (toUUID('${sampleTwo}'), toDateTime64('${dayTwo} 12:00:00', 6, 'UTC'),
            'skin_temperature', '${device}', 33.0)], now64(9), 1, now64(9)`,
    });
    await buildDailyHealthMeasurement(client, database, 8);
    const baseline = await readOverlay();
    expect(baseline.rows.find((row) => row.date === dayOne)?.skin_temp_c).toBe(32);
    expect(baseline.rows.find((row) => row.date === dayTwo)?.skin_temp_c).toBe(33);

    await client.command({
      query: `INSERT INTO ${database}.daily_health_sensor
        SELECT toUUID('${delayedUserId}'), 'whoop_ble', toDate('${dayOne}'),
          [(toUUID('${sampleOne}'), toDateTime64('${dayOne} 12:00:00', 6, 'UTC'),
            'skin_temperature', '${device}', 34.0)], now64(9), 2, now64(9)`,
    });
    await buildDailyHealthMeasurement(client, database, 1);
    const pending = await readOverlay();
    expect(pending.rows.find((row) => row.date === dayOne)?.skin_temp_c).toBe(34);
    expect(pending.rows.find((row) => row.date === dayTwo)?.skin_temp_c).toBe(33);

    await buildDailyHealthMeasurement(client, database, 1);
    const completed = await readOverlay();
    expect(completed.rows.find((row) => row.date === dayOne)?.skin_temp_c).toBe(34);
    expect(completed.rows.find((row) => row.date === dayTwo)).toBeUndefined();
  });
});
