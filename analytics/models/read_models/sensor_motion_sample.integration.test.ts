import { randomUUID } from "node:crypto";
import { createClickHouseClientFromEnv } from "../../../src/db/clickhouse.ts";
import { buildSensorMotionSampleTableSql } from "../../../src/db/clickhouse-motion-sample.ts";
import { readModelSql, renderDbtModelSql } from "../../../src/db/read-model-sql-test-helpers.ts";
import { buildIngestMetricStreamCreateTableSql } from "../../../src/metric-stream/clickhouse-table.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const userId = "00000000-0000-4000-8000-000000000009";
const activityId = "00000000-0000-4000-8000-000000000019";

interface SourceRow {
  id?: string;
  user_id?: string;
  activity_id?: string | null;
  provider_id?: string;
  external_id?: string | null;
  device_id?: string | null;
  source_type?: string | null;
  channel?: string;
  vector?: number[];
  metadata?: string;
  recorded_at?: string;
  ingested_at?: string;
  version?: number;
  is_deleted?: number;
}

const sourceRow = (overrides: SourceRow = {}): SourceRow => ({
  id: randomUUID(),
  user_id: userId,
  activity_id: activityId,
  provider_id: "whoop",
  external_id: "stream-1",
  device_id: "whoop-device-1",
  source_type: "ble",
  channel: "imu",
  vector: [0, 0.5, 1, 1.5, 2, 3],
  metadata: "{}",
  recorded_at: "2026-09-01 12:00:00.000000",
  ingested_at: "2026-09-01 12:00:01.000000000",
  version: 1,
  is_deleted: 0,
  ...overrides,
});

describe("sensor motion sample projection", () => {
  const database = `sensor_motion_${randomUUID().replaceAll("-", "")}`;
  const client = createClickHouseClientFromEnv();
  let projectionSql: string;

  const seed = async (rows: SourceRow[]): Promise<void> => {
    await client.insert({
      table: `${database}.metric_stream_freshness`,
      format: "JSONEachRow",
      values: rows.map((row) => ({
        scalar: null,
        point: "",
        generation: 0,
        ...row,
      })),
    });
  };

  const project = async (): Promise<void> => {
    await client.command({
      query: `INSERT INTO ${database}.sensor_motion_sample ${projectionSql}`,
    });
  };

  const read = async (): Promise<Record<string, unknown>[]> => {
    const result = await client.query({
      query: `SELECT
        id, activity_id, member_activity_id, user_id, recorded_at, recorded_date, channel,
        provider_id, device_id, source_external_id, source_type, vector, metadata,
        _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version, refresh_version
        FROM ${database}.sensor_motion_sample FINAL ORDER BY id, device_id`,
      format: "JSONEachRow",
    });
    return result.json<Record<string, unknown>>();
  };

  beforeAll(async () => {
    projectionSql = renderDbtModelSql(readModelSql("sensor_motion_sample.sql"), {
      isIncremental: false,
    }).replaceAll(
      "{{ source('ingest', 'metric_stream_freshness') }}",
      `${database}.metric_stream_freshness`,
    );
    const statements = [
      `CREATE DATABASE ${database}`,
      buildIngestMetricStreamCreateTableSql().replaceAll(
        "ingest.metric_stream",
        `${database}.metric_stream_freshness`,
      ),
      buildSensorMotionSampleTableSql().replaceAll("analytics.", `${database}.`),
    ];
    for (const query of statements) await client.command({ query });
  });

  beforeEach(async () => {
    await client.command({ query: `TRUNCATE TABLE ${database}.metric_stream_freshness SYNC` });
    await client.command({ query: `TRUNCATE TABLE ${database}.sensor_motion_sample SYNC` });
  });

  afterAll(async () => {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.close();
  });

  it("preserves the raw vector with device, source and activity provenance", async () => {
    await seed([
      sourceRow({
        id: "00000000-0000-4000-8000-000000000029",
        external_id: "whoop:stream:1",
        source_type: "ble",
      }),
    ]);
    await project();

    expect(await read()).toEqual([
      expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000029",
        activity_id: activityId,
        member_activity_id: activityId,
        user_id: userId,
        channel: "imu",
        provider_id: "whoop",
        device_id: "whoop-device-1",
        source_external_id: "whoop:stream:1",
        source_type: "ble",
        vector: [0, 0.5, 1, 1.5, 2, 3],
        metadata: "{}",
        _peerdb_is_deleted: 0,
        _peerdb_version: 1,
        refresh_version: 1,
      }),
    ]);
  });

  it("keeps simultaneous devices independent", async () => {
    const firstId = "00000000-0000-4000-8000-000000000031";
    const secondId = "00000000-0000-4000-8000-000000000032";
    await seed([
      sourceRow({ id: firstId, device_id: "device-a", vector: [1, 0, 0, 0, 0, 0] }),
      sourceRow({
        id: secondId,
        device_id: "device-b",
        external_id: "whoop:stream:2",
        vector: [0, 1, 0, 0, 0, 0],
      }),
    ]);
    await project();

    expect((await read()).map((row) => [row.device_id, row.vector])).toEqual([
      ["device-a", [1, 0, 0, 0, 0, 0]],
      ["device-b", [0, 1, 0, 0, 0, 0]],
    ]);
  });

  it("preserves a null device identity distinctly from real devices", async () => {
    await seed([
      sourceRow({
        id: "00000000-0000-4000-8000-000000000033",
        device_id: null,
        provider_id: "apple",
        external_id: "hk:imu:1",
        source_type: "api",
        vector: [0, 0, 1, 0, 0, 0],
      }),
      sourceRow({ id: "00000000-0000-4000-8000-000000000034", device_id: "device-a" }),
    ]);
    await project();

    const rows = await read();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.device_id === null)).toMatchObject({
      source_external_id: "hk:imu:1",
      source_type: "api",
      vector: [0, 0, 1, 0, 0, 0],
    });
    expect(rows.find((row) => row.device_id === "device-a")).toMatchObject({
      source_external_id: "stream-1",
    });
  });

  it("chooses the latest revision before applying deletion or validity filtering", async () => {
    const deletedId = "00000000-0000-4000-8000-000000000035";
    const revisedId = "00000000-0000-4000-8000-000000000036";
    await seed([
      sourceRow({ id: deletedId, vector: [1, 1, 1, 1, 1, 1] }),
      sourceRow({
        id: deletedId,
        vector: [2, 2, 2, 2, 2, 2],
        version: 2,
        is_deleted: 1,
        ingested_at: "2026-09-01 12:00:02.000000000",
      }),
      sourceRow({ id: revisedId, vector: [3, 3, 3, 3, 3, 3] }),
      sourceRow({
        id: revisedId,
        vector: [4, 4, 4, 4, 4, 4],
        version: 2,
        ingested_at: "2026-09-01 12:00:02.000000000",
      }),
    ]);
    await project();

    expect(await read()).toEqual([
      expect.objectContaining({ id: deletedId, vector: [2, 2, 2, 2, 2, 2], _peerdb_is_deleted: 1 }),
      expect.objectContaining({ id: revisedId, vector: [4, 4, 4, 4, 4, 4], _peerdb_is_deleted: 0 }),
    ]);
  });

  it("preserves a malformed latest vector instead of falling back to an older valid one", async () => {
    const id = "00000000-0000-4000-8000-000000000037";
    await seed([
      sourceRow({ id, vector: [0, 0, 1, 0, 0, 0] }),
      sourceRow({
        id,
        vector: [1, 2],
        version: 2,
        ingested_at: "2026-09-01 12:00:02.000000000",
      }),
    ]);
    await project();

    expect(await read()).toEqual([expect.objectContaining({ id, vector: [1, 2] })]);
  });

  it("uses the newer ingestion timestamp to resolve equivalent versions", async () => {
    const id = randomUUID();
    await seed([
      sourceRow({ id, vector: [0, 0, 1, 0, 0, 0] }),
      sourceRow({
        id,
        activity_id: null,
        vector: [0, 1, 0, 0, 0, 0],
        ingested_at: "2026-09-01 12:00:02.000000000",
      }),
    ]);
    await project();
    expect(await read()).toEqual([expect.objectContaining({ id, vector: [0, 1, 0, 0, 0, 0] })]);
  });

  it("replaces an earlier batch row when a later batch delivers a newer version", async () => {
    const id = "00000000-0000-4000-8000-000000000038";
    await seed([sourceRow({ id, vector: [1, 1, 1, 1, 1, 1] })]);
    await project();
    expect(await read()).toEqual([expect.objectContaining({ id, vector: [1, 1, 1, 1, 1, 1] })]);

    await seed([
      sourceRow({
        id,
        vector: [9, 9, 9, 9, 9, 9],
        version: 2,
        ingested_at: "2026-09-02 12:00:01.000000000",
      }),
    ]);
    await project();

    expect(await read()).toEqual([
      expect.objectContaining({ id, vector: [9, 9, 9, 9, 9, 9], _peerdb_version: 2 }),
    ]);
  });
});
