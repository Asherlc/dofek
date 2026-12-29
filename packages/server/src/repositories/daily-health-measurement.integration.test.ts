import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigration } from "../../../../src/db/clickhouse-migrations/0111_daily_health_sensor.ts";
import {
  buildDailyHealthMeasurement,
  createDailyHealthMeasurementTable,
} from "./daily-health-sensor-test-helpers.ts";

type SampleTuple = [string, string, string, string | null, number];
type MeasurementRow = {
  channel: string;
  provider_id: string;
  source_name: string | null;
  measured_at: string;
  value_sum: number;
  sample_count: number;
};

const sampleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function formatUtcMicroseconds(date: Date): string {
  return `${date.toISOString().replace("T", " ").replace("Z", "")}000`;
}

// Future temperature samples two days ahead, both inside one UTC minute.
const futureBaseMs = Math.floor(Date.now() / 60_000) * 60_000 + 2 * 86_400_000;
const futureTemp1 = formatUtcMicroseconds(new Date(futureBaseMs + 12_000));
const futureTemp2 = formatUtcMicroseconds(new Date(futureBaseMs + 47_000));

describe("daily health measurement model", () => {
  if (!process.env.CLICKHOUSE_URL) throw new Error("CLICKHOUSE_URL is required");
  const clickHouseUrl = new URL(process.env.CLICKHOUSE_URL);
  const client = createClient({ url: process.env.CLICKHOUSE_URL, max_open_connections: 1 });
  const database = `health_meas_${randomUUID().replaceAll("-", "")}`;
  const userId = randomUUID();

  beforeAll(async () => {
    await client.command({ query: `CREATE DATABASE ${database}` });
    for (const statement of createMigration().statements) {
      await client.command({ query: statement.replaceAll("analytics.", `${database}.`) });
    }
    await createDailyHealthMeasurementTable(client, database);
  });
  afterAll(async () => {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database}` });
    await client.close();
  });

  async function insertReceipt(
    targetDatabase: string,
    receipt: {
      userId: string;
      providerId: string;
      recordedDate: string;
      refreshVersion: number;
      samples: SampleTuple[];
    },
  ) {
    await client.insert({
      table: `${targetDatabase}.daily_health_sensor`,
      format: "JSONEachRow",
      values: [
        {
          user_id: receipt.userId,
          provider_id: receipt.providerId,
          recorded_date: receipt.recordedDate,
          samples: receipt.samples.map(([id, measured_at, channel, source_name, value]) => ({
            id,
            measured_at,
            channel,
            source_name,
            value,
          })),
          source_changed_at: "2026-10-20 00:00:00.000000000",
          refresh_version: receipt.refreshVersion,
          refreshed_at: "2026-10-20 00:00:00.000000000",
        },
      ],
    });
  }

  async function measurements(targetDatabase: string, user: string, date: string) {
    const result = await client.query({
      query: `SELECT measurement.channel AS channel,
        measurement.provider_id AS provider_id,
        measurement.source_name AS source_name,
        toString(measurement.measured_at) AS measured_at,
        measurement.value_sum AS value_sum,
        measurement.sample_count AS sample_count
        FROM ${targetDatabase}.daily_health_measurement FINAL
        ARRAY JOIN measurements AS measurement
        WHERE user_id = {userId:UUID} AND measured_date = toDate({date:String})
        ORDER BY channel, provider_id, ifNull(source_name, ''), measured_at`,
      query_params: { userId: user, date },
      format: "JSONEachRow",
    });
    return result.json<MeasurementRow>();
  }

  async function contributors(targetDatabase: string, user: string, date: string) {
    const result = await client.query({
      query: `SELECT contributor_versions FROM ${targetDatabase}.daily_health_measurement FINAL
        WHERE user_id = {userId:UUID} AND measured_date = toDate({date:String})`,
      query_params: { userId: user, date },
      format: "JSONEachRow",
    });
    const rows = await result.json<{
      contributor_versions: {
        provider_id: string;
        recorded_date: string;
        refresh_version: number;
      }[];
    }>();
    return (
      rows[0]?.contributor_versions.map(
        (contributor) =>
          [
            contributor.provider_id,
            contributor.recorded_date,
            contributor.refresh_version,
          ] as const,
      ) ?? null
    );
  }

  async function physicalRowCount(targetDatabase: string, user: string, date: string) {
    const result = await client.query({
      query: `SELECT count() AS count FROM ${targetDatabase}.daily_health_measurement
        WHERE user_id = {userId:UUID} AND measured_date = toDate({date:String})`,
      query_params: { userId: user, date },
      format: "JSONEachRow",
    });
    return Number((await result.json<{ count: string }>())[0]?.count);
  }

  async function dailyAverages(
    targetDatabase: string,
    source: "upstream" | "measurement",
    user: string,
    date: string,
  ) {
    const query =
      source === "upstream"
        ? `WITH deduped AS (
            SELECT sample.channel AS channel, sample.measured_at AS measured_at,
              if(sample.channel = 'skin_temperature', 'whoop_ble', sensor.provider_id) AS provider_id,
              sample.source_name AS source_name, argMin(sample.value, sample.id) AS scalar
            FROM ${targetDatabase}.daily_health_sensor AS sensor FINAL
            ARRAY JOIN sensor.samples AS sample
            WHERE sensor.user_id = {userId:UUID} AND toDate(sample.measured_at) = toDate({date:String})
            GROUP BY channel, measured_at, provider_id, source_name)
          SELECT channel, provider_id, source_name, avg(scalar) AS avg_value, count() AS n
          FROM deduped
          WHERE channel = 'spo2' OR measured_at <= now64(3) + INTERVAL 5 MINUTE
          GROUP BY channel, provider_id, source_name`
        : `SELECT measurement.channel AS channel, measurement.provider_id AS provider_id,
            measurement.source_name AS source_name,
            sum(measurement.value_sum) / sum(measurement.sample_count) AS avg_value,
            sum(measurement.sample_count) AS n
          FROM ${targetDatabase}.daily_health_measurement FINAL
          ARRAY JOIN measurements AS measurement
          WHERE user_id = {userId:UUID} AND measured_date = toDate({date:String})
            AND (measurement.channel = 'spo2' OR measurement.measured_at <= now64(3) + INTERVAL 5 MINUTE)
          GROUP BY channel, provider_id, source_name`;
    const result = await client.query({
      query,
      query_params: { userId: user, date },
      format: "JSONEachRow",
    });
    const rows = await result.json<{
      channel: string;
      provider_id: string;
      source_name: string | null;
      avg_value: number;
      n: number;
    }>();
    return rows.sort((a, b) =>
      `${a.channel}|${a.provider_id}|${a.source_name ?? ""}`.localeCompare(
        `${b.channel}|${b.provider_id}|${b.source_name ?? ""}`,
      ),
    );
  }

  it("dedupes overlapping receipts exactly, buckets past temperature to the UTC minute, and keeps future temperature exact", async () => {
    await insertReceipt(database, {
      userId,
      providerId: "apple_health",
      recordedDate: "2026-10-20",
      refreshVersion: 100,
      samples: [
        [sampleId(1), "2026-10-20 07:00:00.123456", "spo2", null, 97],
        [sampleId(2), "2026-10-20 07:00:00.123456", "spo2", null, 50],
        [sampleId(3), "2026-10-20 07:01:00.000000", "spo2", "watch-a", 99],
      ],
    });
    await insertReceipt(database, {
      userId,
      providerId: "garmin",
      recordedDate: "2026-10-20",
      refreshVersion: 101,
      samples: [
        [sampleId(4), "2026-10-20 07:00:00.123456", "spo2", null, 88],
        [sampleId(5), "2026-10-20 08:00:00.000000", "spo2", null, 90],
      ],
    });
    await insertReceipt(database, {
      userId,
      providerId: "whoop_ble",
      recordedDate: "2026-10-19",
      refreshVersion: 102,
      samples: [
        [sampleId(6), "2026-10-20 06:00:12.345678", "skin_temperature", "strap-a", 32],
        [sampleId(7), "2026-10-20 06:00:12.345678", "skin_temperature", "strap-a", 40],
        [sampleId(8), "2026-10-20 06:00:47.999999", "skin_temperature", "strap-a", 34],
        [sampleId(9), futureTemp1, "skin_temperature", "strap-a", 36],
        [sampleId(10), futureTemp2, "skin_temperature", "strap-a", 38],
      ],
    });
    await insertReceipt(database, {
      userId,
      providerId: "whoop_ble",
      recordedDate: "2026-10-20",
      refreshVersion: 103,
      samples: [[sampleId(11), "2026-10-20 09:00:00.000000", "spo2", null, 96]],
    });
    // Delayed replay of the 06:00:12.345678 temperature frame in a later receipt.
    await insertReceipt(database, {
      userId,
      providerId: "whoop_ble",
      recordedDate: "2026-10-21",
      refreshVersion: 104,
      samples: [
        [sampleId(6), "2026-10-20 06:00:12.345678", "skin_temperature", "strap-a", 32],
        [sampleId(12), "2026-10-20 06:00:12.345678", "skin_temperature", "strap-a", 41],
      ],
    });

    await buildDailyHealthMeasurement(client, database);

    expect(await measurements(database, userId, "2026-10-20")).toEqual([
      {
        channel: "skin_temperature",
        provider_id: "whoop_ble",
        source_name: "strap-a",
        measured_at: "2026-10-20 06:00:00.000000",
        value_sum: 66,
        sample_count: 2,
      },
      {
        channel: "spo2",
        provider_id: "apple_health",
        source_name: null,
        measured_at: "2026-10-20 07:00:00.123456",
        value_sum: 97,
        sample_count: 1,
      },
      {
        channel: "spo2",
        provider_id: "apple_health",
        source_name: "watch-a",
        measured_at: "2026-10-20 07:01:00.000000",
        value_sum: 99,
        sample_count: 1,
      },
      {
        channel: "spo2",
        provider_id: "garmin",
        source_name: null,
        measured_at: "2026-10-20 07:00:00.123456",
        value_sum: 88,
        sample_count: 1,
      },
      {
        channel: "spo2",
        provider_id: "garmin",
        source_name: null,
        measured_at: "2026-10-20 08:00:00.000000",
        value_sum: 90,
        sample_count: 1,
      },
      {
        channel: "spo2",
        provider_id: "whoop_ble",
        source_name: null,
        measured_at: "2026-10-20 09:00:00.000000",
        value_sum: 96,
        sample_count: 1,
      },
    ]);
    expect(await contributors(database, userId, "2026-10-20")).toEqual([
      ["apple_health", "2026-10-20", 100],
      ["garmin", "2026-10-20", 101],
      ["whoop_ble", "2026-10-19", 102],
      ["whoop_ble", "2026-10-20", 103],
      ["whoop_ble", "2026-10-21", 104],
    ]);

    // Future temperature samples keep their exact timestamps on their own measured date.
    const futureDate = futureTemp1.slice(0, 10);
    expect(await measurements(database, userId, futureDate)).toEqual([
      {
        channel: "skin_temperature",
        provider_id: "whoop_ble",
        source_name: "strap-a",
        measured_at: futureTemp1,
        value_sum: 36,
        sample_count: 1,
      },
      {
        channel: "skin_temperature",
        provider_id: "whoop_ble",
        source_name: "strap-a",
        measured_at: futureTemp2,
        value_sum: 38,
        sample_count: 1,
      },
    ]);
    expect(await contributors(database, userId, futureDate)).toEqual([
      ["whoop_ble", "2026-10-19", 102],
    ]);

    const upstream = await dailyAverages(database, "upstream", userId, "2026-10-20");
    const produced = await dailyAverages(database, "measurement", userId, "2026-10-20");
    expect(produced).toHaveLength(upstream.length);
    for (const [index, row] of upstream.entries()) {
      expect(produced[index]).toMatchObject({
        channel: row.channel,
        provider_id: row.provider_id,
        source_name: row.source_name,
        n: row.n,
      });
      expect(produced[index]?.avg_value).toBeCloseTo(row.avg_value, 9);
    }

    const physicalBefore = await physicalRowCount(database, userId, "2026-10-20");
    await buildDailyHealthMeasurement(client, database);
    expect(await physicalRowCount(database, userId, "2026-10-20")).toBe(physicalBefore);
  });

  it("replaces corrected receipt versions and clears removed samples without touching other contributors", async () => {
    await insertReceipt(database, {
      userId,
      providerId: "garmin",
      recordedDate: "2026-10-20",
      refreshVersion: 105,
      samples: [[sampleId(4), "2026-10-20 07:00:00.123456", "spo2", null, 91]],
    });
    await insertReceipt(database, {
      userId,
      providerId: "whoop_ble",
      recordedDate: "2026-10-20",
      refreshVersion: 106,
      samples: [],
    });

    await buildDailyHealthMeasurement(client, database);

    const rows = await measurements(database, userId, "2026-10-20");
    expect(rows.filter((row) => row.provider_id === "garmin")).toEqual([
      {
        channel: "spo2",
        provider_id: "garmin",
        source_name: null,
        measured_at: "2026-10-20 07:00:00.123456",
        value_sum: 91,
        sample_count: 1,
      },
    ]);
    expect(rows.some((row) => row.channel === "spo2" && row.provider_id === "whoop_ble")).toBe(
      false,
    );
    expect(await contributors(database, userId, "2026-10-20")).toEqual([
      ["apple_health", "2026-10-20", 100],
      ["garmin", "2026-10-20", 105],
      ["whoop_ble", "2026-10-19", 102],
      ["whoop_ble", "2026-10-21", 104],
    ]);
  });

  it("emits one empty replacement when a measured day disappears, then stays clean", async () => {
    await insertReceipt(database, {
      userId,
      providerId: "apple_health",
      recordedDate: "2026-10-21",
      refreshVersion: 107,
      samples: [[sampleId(20), "2026-10-21 10:00:00.000000", "spo2", null, 95]],
    });
    await buildDailyHealthMeasurement(client, database);
    expect(await measurements(database, userId, "2026-10-21")).toHaveLength(1);

    await insertReceipt(database, {
      userId,
      providerId: "apple_health",
      recordedDate: "2026-10-21",
      refreshVersion: 108,
      samples: [],
    });
    await buildDailyHealthMeasurement(client, database);
    expect(await measurements(database, userId, "2026-10-21")).toEqual([]);
    expect(await contributors(database, userId, "2026-10-21")).toEqual([]);

    const physicalBefore = await physicalRowCount(database, userId, "2026-10-21");
    await buildDailyHealthMeasurement(client, database);
    expect(await physicalRowCount(database, userId, "2026-10-21")).toBe(physicalBefore);
  });

  it("bounds each build to the batch size and drains remaining days on later builds", async () => {
    const batchDatabase = `health_meas_batch_${randomUUID().replaceAll("-", "")}`;
    const batchUser = randomUUID();
    try {
      await client.command({ query: `CREATE DATABASE ${batchDatabase}` });
      for (const statement of createMigration().statements) {
        await client.command({
          query: statement.replaceAll("analytics.", `${batchDatabase}.`),
        });
      }
      await createDailyHealthMeasurementTable(client, batchDatabase);
      for (let day = 1; day <= 10; day += 1) {
        const date = `2026-09-${String(day).padStart(2, "0")}`;
        await insertReceipt(batchDatabase, {
          userId: batchUser,
          providerId: "garmin",
          recordedDate: date,
          refreshVersion: 200 + day,
          samples: [[sampleId(100 + day), `${date} 08:00:00.000000`, "spo2", null, 90 + day]],
        });
      }
      const finalCount = async (targetDatabase: string, user: string) => {
        const result = await client.query({
          query: `SELECT count() AS count FROM ${targetDatabase}.daily_health_measurement FINAL
            WHERE user_id = {userId:UUID}`,
          query_params: { userId: user },
          format: "JSONEachRow",
        });
        return Number((await result.json<{ count: string }>())[0]?.count);
      };

      // Explicit 8-day test scope via the model var; production defaults to 32.
      await buildDailyHealthMeasurement(client, batchDatabase, 8);
      expect(await finalCount(batchDatabase, batchUser)).toBe(8);
      await buildDailyHealthMeasurement(client, batchDatabase, 8);
      expect(await finalCount(batchDatabase, batchUser)).toBe(10);
      const physical = async () => {
        const result = await client.query({
          query: `SELECT count() AS count FROM ${batchDatabase}.daily_health_measurement`,
          format: "JSONEachRow",
        });
        return Number((await result.json<{ count: string }>())[0]?.count);
      };
      expect(await physical()).toBe(10);
      await buildDailyHealthMeasurement(client, batchDatabase, 8);
      expect(await physical()).toBe(10);
    } finally {
      await client.command({ query: `DROP DATABASE IF EXISTS ${batchDatabase}` });
    }
  });

  it("builds through native dbt initial and incremental passes in bounded batches", async () => {
    const dbtDatabase = `health_meas_dbt_${randomUUID().replaceAll("-", "")}`;
    const dbtUser = randomUUID();
    try {
      await client.command({ query: `CREATE DATABASE ${dbtDatabase}` });
      for (const statement of createMigration().statements) {
        await client.command({ query: statement.replaceAll("analytics.", `${dbtDatabase}.`) });
      }
      for (const [index, date] of ["2026-08-01", "2026-08-02", "2026-08-03"].entries()) {
        await insertReceipt(dbtDatabase, {
          userId: dbtUser,
          providerId: "garmin",
          recordedDate: date,
          refreshVersion: 300 + index,
          samples: [[sampleId(200 + index), `${date} 08:00:00.000000`, "spo2", null, 95]],
        });
      }
      const runDbt = () =>
        promisify(execFile)(
          "uv",
          [
            "run",
            "--project",
            "analytics",
            "dbt",
            "run",
            "--project-dir",
            "analytics",
            "--profiles-dir",
            "analytics",
            "--target",
            "dev",
            "--target-path",
            `target/${dbtDatabase}`,
            "--select",
            "daily_health_measurement",
            "--vars",
            '{"health_measurement_day_batch_size":2}',
          ],
          {
            env: {
              ...process.env,
              UV_PROJECT_ENVIRONMENT: "../.venv-analytics",
              DBT_CLICKHOUSE_SCHEMA: dbtDatabase,
              DBT_CLICKHOUSE_HOST: clickHouseUrl.hostname,
              DBT_CLICKHOUSE_PORT: clickHouseUrl.port,
              DBT_CLICKHOUSE_USER: decodeURIComponent(clickHouseUrl.username),
              DBT_CLICKHOUSE_PASSWORD: decodeURIComponent(clickHouseUrl.password),
              DBT_ANALYTICS_SOURCE_SCHEMA: dbtDatabase,
              DBT_INGEST_SOURCE_SCHEMA: dbtDatabase,
              DBT_POSTGRES_FITNESS_SOURCE_SCHEMA: dbtDatabase,
            },
          },
        );
      const physicalCount = async () => {
        const result = await client.query({
          query: `SELECT count() AS count FROM ${dbtDatabase}.daily_health_measurement`,
          format: "JSONEachRow",
        });
        return Number((await result.json<{ count: string }>())[0]?.count);
      };

      await runDbt();
      expect(await physicalCount()).toBe(2);
      await runDbt();
      expect(await physicalCount()).toBe(3);
      await runDbt();
      expect(await physicalCount()).toBe(3);
    } finally {
      await client.command({ query: `DROP DATABASE IF EXISTS ${dbtDatabase}` });
    }
  }, 180_000);
});
