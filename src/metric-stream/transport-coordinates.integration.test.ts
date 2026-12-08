import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { clickHouseMigrations } from "../db/clickhouse-migrations/registry.ts";
import {
  applyMetricStreamEventsToClickHouse,
  type ClickHouseMetricStreamInsertClient,
} from "./clickhouse-sink.ts";
import {
  buildAccountErasureFenceTableSql,
  buildIngestMetricStreamCreateTableSql,
  buildMetricStreamDeleteAcknowledgementTableSql,
  buildMetricStreamDeleteScopeTableSql,
  buildMotionSampleEvidenceTableSql,
  buildProviderDataGenerationTableSql,
  MOTION_SAMPLE_EVIDENCE_TABLE,
} from "./clickhouse-table.ts";
import { createMetricStreamDeletedEvent, createMetricStreamEvent } from "./events.ts";

const operationRevision = "1000000000000000";
const userId = "00000000-0000-4000-8000-000000000001";
// Rotated topic string as used in production R2 keys — the locator must use
// the full topic from the message batch (payload.batch.topic), not a base name.
const rotatedTopic = "metric-stream-v1-2026-12";
const largeOffset = "18446744073709551615"; // 2^64 - 1, max UInt64, > MAX_SAFE_INTEGER
const kafkaTimestampMs = "1780747200000"; // 2026-06-06T12:00:00.000Z

// Pre-0136 motion_sample_evidence shape: the original
// buildMotionSampleEvidenceTableSql without the kafka_* columns. Migration
// 0133 now builds the new shape, so it cannot supply this fixture alone.
function buildLegacyMotionSampleEvidenceSql(table: string): string {
  return `CREATE TABLE ${table} (
  id UUID,
  activity_id Nullable(UUID),
  user_id UUID,
  recorded_at DateTime64(6, 'UTC'),
  channel String,
  provider_id String,
  external_id Nullable(String),
  device_id Nullable(String),
  source_type Nullable(String),
  scalar Nullable(Float32),
  vector Array(Float32),
  point String,
  metadata String,
  ingested_at DateTime64(9) DEFAULT now(),
  is_deleted Int8 DEFAULT 0,
  version Int64 DEFAULT 0,
  generation UInt64 DEFAULT 0,
  CONSTRAINT narrow_motion_payload CHECK channel = 'imu' AND isNull(scalar)
    AND empty(vector) AND empty(point)
    AND metadata IN ('null', '{"motionDeviceType":"whoop"}', '{"motionDeviceType":"apple_watch"}', '{"motionDeviceType":"iphone"}')
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (user_id, provider_id, recorded_at, id)
SETTINGS deduplicate_merge_projection_mode = 'rebuild'`;
}

function createImuEvent(externalId: string) {
  return createMetricStreamEvent(
    {
      recordedAt: "2026-06-06T15:00:00.000Z",
      userId,
      providerId: "whoop",
      externalId,
      sourceType: "api",
      channel: "imu",
      metadata: { motionDeviceType: "whoop" },
    },
    operationRevision,
  );
}

describe("Kafka transport coordinates (real ClickHouse)", () => {
  const clickHouse = createClickHouseClientFromEnv();
  if (!clickHouse.insert) throw new Error("Expected ClickHouse insert client");
  const rawInsert = clickHouse.insert.bind(clickHouse);
  const testSchema = `transport_coords_${randomUUID().replaceAll("-", "")}`;
  const move = (query: string) => query.replaceAll("ingest.", `${testSchema}.`);
  const sink = {
    command: (options) => clickHouse.command({ ...options, query: move(options.query) }),
    query: (options) => clickHouse.query({ ...options, query: move(options.query) }),
    insert: (options) => rawInsert({ ...options, table: move(options.table) }),
  } satisfies ClickHouseMetricStreamInsertClient;

  beforeAll(async () => {
    await clickHouse.command({ query: `CREATE DATABASE ${testSchema}` });
    for (const ddl of [
      buildIngestMetricStreamCreateTableSql(),
      buildMotionSampleEvidenceTableSql(),
      buildAccountErasureFenceTableSql(),
      buildMetricStreamDeleteScopeTableSql(),
      buildMetricStreamDeleteAcknowledgementTableSql(),
      buildProviderDataGenerationTableSql(),
    ]) {
      await clickHouse.command({ query: move(ddl) });
    }
  }, 60_000);

  afterAll(async () => {
    await clickHouse.command({ query: `DROP DATABASE IF EXISTS ${testSchema} SYNC` });
    await clickHouse.close?.();
  });

  it("round-trips a max-UInt64 offset sent as a decimal string via JSONEachRow", async () => {
    const event = createImuEvent("imu-uint64-max");
    await applyMetricStreamEventsToClickHouse(sink, [event], {
      topic: rotatedTopic,
      partition: 7,
      eventOffsets: [largeOffset],
      eventTransports: [{ timestamp: kafkaTimestampMs }],
      heartbeat: async () => undefined,
    });

    const result = await sink.query({
      query: `SELECT kafka_topic, kafka_partition, toString(kafka_offset) AS kafka_offset,
          kafka_recorded_at
        FROM ${testSchema}.motion_sample_evidence
        FINAL
        WHERE external_id = {externalId:String}`,
      query_params: { externalId: "imu-uint64-max" },
      format: "JSONEachRow",
    });
    const rows = z
      .array(
        z.object({
          kafka_topic: z.string(),
          kafka_partition: z.number(),
          kafka_offset: z.string(),
          kafka_recorded_at: z.string(),
        }),
      )
      .parse(await result.json());
    expect(rows).toEqual([
      {
        kafka_topic: rotatedTopic,
        kafka_partition: 7,
        kafka_offset: largeOffset,
        // ClickHouse serializes DateTime64(6) as "YYYY-MM-DD HH:MM:SS.ffffff".
        kafka_recorded_at: "2026-06-06 12:00:00.000000",
      },
    ]);

    // The stored row must match the production R2 archive key grammar:
    // topic is the full rotated string, offset is inside the inclusive range.
    const { matchesMetricStreamArchiveKey, parseMetricStreamArchiveObjectKey } = await import(
      "./r2-replay.ts"
    );
    const key = parseMetricStreamArchiveObjectKey(
      `metric-stream/v1/date=2026-06-06/hour=12/${rotatedTopic}-7-18446744073709551600-18446744073709551615.jsonl.gz`,
    );
    const row = rows[0];
    if (!row) throw new Error("Expected exactly one motion sample evidence row");
    expect(
      matchesMetricStreamArchiveKey(key, {
        topic: row.kafka_topic,
        partition: row.kafka_partition,
        offset: BigInt(row.kafka_offset),
        // ClickHouse uses a space separator; normalize to ISO 8601 for Date.
        recordedAt: new Date(`${row.kafka_recorded_at.replace(" ", "T")}Z`),
      }),
    ).toBe(true);
  });

  it("preserves coordinates across a delete flush and leaves older receipts unlocated", async () => {
    const first = createImuEvent("first");
    const second = createImuEvent("second");
    const deletion = createMetricStreamDeletedEvent(
      { activityId: randomUUID() },
      operationRevision,
    );
    await applyMetricStreamEventsToClickHouse(sink, [first, deletion, second], {
      topic: rotatedTopic,
      partition: 7,
      eventOffsets: ["200", "201", "202"],
      eventTransports: [
        { timestamp: kafkaTimestampMs },
        { timestamp: kafkaTimestampMs },
        { timestamp: String(Number(kafkaTimestampMs) + 5000) },
      ],
      heartbeat: async () => undefined,
    });
    await applyMetricStreamEventsToClickHouse(sink, [createImuEvent("legacy")]);
    const result = await sink.query({
      query: `SELECT external_id, toString(kafka_offset) AS kafka_offset, kafka_recorded_at
        FROM ${MOTION_SAMPLE_EVIDENCE_TABLE} FINAL
        WHERE external_id IN ('first', 'second', 'legacy')
        ORDER BY external_id`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      {
        external_id: "first",
        kafka_offset: "200",
        kafka_recorded_at: "2026-06-06 12:00:00.000000",
      },
      { external_id: "legacy", kafka_offset: null, kafka_recorded_at: null },
      {
        external_id: "second",
        kafka_offset: "202",
        kafka_recorded_at: "2026-06-06 12:00:05.000000",
      },
    ]);
  });

  it("upgrades a pre-0136 motion evidence table twice without losing the legacy receipt", async () => {
    const legacyTable = `${testSchema}.motion_sample_evidence_pre0136`;
    const legacyId = "10000000-0000-4000-8000-000000000099";
    await clickHouse.command({ query: buildLegacyMotionSampleEvidenceSql(legacyTable) });
    await clickHouse.command({
      query: `INSERT INTO ${legacyTable} VALUES (
        '${legacyId}', NULL, '${userId}', '2026-06-06 15:00:00.000000', 'imu', 'whoop',
        'legacy-receipt', NULL, 'api', NULL, [], '', '{"motionDeviceType":"whoop"}',
        '2026-06-06 15:00:00.000000000', 0, 0, 0)`,
    });

    const migration = clickHouseMigrations("postgres://test").find(
      (candidate) => candidate.id === "0136_motion_sample_evidence_transport_coordinates",
    );
    const statement = migration?.statements[0];
    if (!statement) throw new Error("Expected the 0136 transport coordinates migration");
    const upgrade = statement.replaceAll(MOTION_SAMPLE_EVIDENCE_TABLE, legacyTable);
    await clickHouse.command({ query: upgrade });
    await clickHouse.command({ query: upgrade });

    const columns = await sink.query({
      query: `SELECT name, type FROM system.columns
        WHERE database = {database:String} AND table = {table:String}
          AND name IN ('kafka_topic', 'kafka_partition', 'kafka_offset', 'kafka_recorded_at')
        ORDER BY position`,
      query_params: { database: testSchema, table: "motion_sample_evidence_pre0136" },
      format: "JSONEachRow",
    });
    expect(await columns.json()).toEqual([
      { name: "kafka_topic", type: "Nullable(String)" },
      { name: "kafka_partition", type: "Nullable(Int32)" },
      { name: "kafka_offset", type: "Nullable(UInt64)" },
      { name: "kafka_recorded_at", type: "Nullable(DateTime64(6, 'UTC'))" },
    ]);

    const rows = await sink.query({
      query: `SELECT toString(id) AS id, external_id, channel, kafka_topic, kafka_partition,
          toString(kafka_offset) AS kafka_offset, kafka_recorded_at
        FROM ${legacyTable} FINAL`,
      format: "JSONEachRow",
    });
    expect(await rows.json()).toEqual([
      {
        id: legacyId,
        external_id: "legacy-receipt",
        channel: "imu",
        kafka_topic: null,
        kafka_partition: null,
        kafka_offset: null,
        kafka_recorded_at: null,
      },
    ]);
  });
});
