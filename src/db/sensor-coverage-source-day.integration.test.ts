import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildAccountErasureFenceTableSql,
  buildIngestMetricStreamCreateTableSql,
  buildMotionSampleEvidenceTableSql,
  buildProviderDataGenerationTableSql,
} from "../metric-stream/clickhouse-table.ts";
import {
  requireClickHouseUrl,
  runDbtBatch,
  runStatements,
} from "./activity-payload-dbt-microbatch-test-helpers.ts";
import { createMigration as createMetricStreamDayChange } from "./clickhouse-migrations/0068_provider_metric_stream_daily_counts.ts";
import { createMigration as createSensorCoverageMigration } from "./clickhouse-migrations/0134_sensor_coverage_source_day.ts";

describe("sensor coverage source day dbt model", () => {
  const database = `sensor_coverage_${randomUUID().replaceAll("-", "")}`;
  const model = "sensor_coverage_source_day";
  const userId = randomUUID();
  const providerId = "apple_motion";
  const oldDay = "2020-03-12";
  const motionDay = "2021-07-01";
  const oldProcessingTime = "2026-12-01 22:00:00.000000123";
  const newProcessingTime = "2026-12-02 22:00:00.000000456";
  let client: ReturnType<typeof createClient>;
  let artifactDirectory: string;

  async function build() {
    await runDbtBatch(database, artifactDirectory, [model], "2026-12-01", "2026-12-03");
  }

  async function rows() {
    const result = await client.query({
      query: `SELECT user_id, provider_id, recorded_date,
          arraySort(source -> (source.channel, source.generation), sources) AS sources,
          source_changed_at, refresh_version, refreshed_at
        FROM ${database}.${model} FINAL ORDER BY recorded_date`,
      format: "JSONEachRow",
    });
    return result.json<Record<string, unknown>>();
  }

  beforeAll(async () => {
    client = createClient({ url: requireClickHouseUrl() });
    artifactDirectory = await mkdtemp(join(tmpdir(), "sensor-coverage-dbt-"));
    await runStatements(client, [
      `CREATE DATABASE ${database}`,
      ...[
        buildIngestMetricStreamCreateTableSql(),
        buildMotionSampleEvidenceTableSql(),
        buildProviderDataGenerationTableSql(),
        buildAccountErasureFenceTableSql(),
        ...createMetricStreamDayChange().statements,
        ...createSensorCoverageMigration().statements,
      ].map((statement) => statement.replaceAll(/\b(ingest|analytics)\./g, `${database}.`)),
    ]);
  });

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close();
    }
    if (artifactDirectory) await rm(artifactDirectory, { recursive: true, force: true });
  });

  it("keeps old source bounds by generation and replaces a fully deleted day", async () => {
    const heartRate = {
      user_id: userId,
      provider_id: providerId,
      channel: "heart_rate",
      recorded_at: `${oldDay} 07:01:00.000001`,
      generation: 4,
      scalar: 80,
      ingested_at: oldProcessingTime,
    };
    const laterOldGenerationRecording = `${oldDay} 07:03:00.000003`;
    const newerGenerationRecording = `${oldDay} 07:02:00.000002`;
    const correctedHeartRate = { ...heartRate, id: randomUUID(), device_id: "corrected" };
    const motion = {
      id: randomUUID(),
      user_id: userId,
      provider_id: providerId,
      channel: "imu",
      device_id: "whoop-serial",
      metadata: '{"motionDeviceType":"whoop"}',
      generation: 4,
      recorded_at: `${motionDay} 23:59:59.999999`,
      ingested_at: oldProcessingTime,
    };
    const rawMotion = {
      id: randomUUID(),
      user_id: userId,
      provider_id: providerId,
      channel: "gyroscope",
      device_id: "legacy-watch",
      metadata: '{"deviceType":"whoop","motionDeviceType":"unverified"}',
      generation: 4,
      vector: [1, 2, 3],
      recorded_at: `${oldDay} 09:15:00.000003`,
      ingested_at: oldProcessingTime,
    };
    const deletedMotion = { ...rawMotion, id: randomUUID(), channel: "accel" };
    const motionOnRawDay = {
      ...motion,
      id: randomUUID(),
      recorded_at: `${oldDay} 23:50:00.000004`,
    };
    await client.insert({
      table: `${database}.provider_data_generation`,
      format: "JSONEachRow",
      values: [{ user_id: userId, provider_id: providerId, generation: 4 }],
    });
    await client.insert({
      table: `${database}.metric_stream`,
      format: "JSONEachRow",
      values: [
        { ...heartRate, id: randomUUID() },
        { ...heartRate, id: randomUUID(), recorded_at: laterOldGenerationRecording },
        {
          ...heartRate,
          id: randomUUID(),
          generation: 5,
          recorded_at: newerGenerationRecording,
          ingested_at: newProcessingTime,
        },
        { ...heartRate, id: randomUUID(), device_id: "old-generation", generation: 3 },
        correctedHeartRate,
        { ...correctedHeartRate, scalar: 0, version: 1 },
        rawMotion,
        { ...rawMotion, id: randomUUID(), device_id: "empty-vector", vector: [] },
        deletedMotion,
        { ...deletedMotion, version: 1, is_deleted: 1 },
      ],
    });
    await client.insert({
      table: `${database}.motion_sample_evidence`,
      format: "JSONEachRow",
      values: [motion, motionOnRawDay],
    });

    await build();
    const initial = await rows();
    expect(initial).toEqual([
      expect.objectContaining({
        user_id: userId,
        provider_id: providerId,
        recorded_date: oldDay,
        sources: [
          {
            device_id: "legacy-watch",
            channel: "gyroscope",
            motion_device_type: "",
            generation: 4,
            first_recorded: rawMotion.recorded_at,
            last_recorded: rawMotion.recorded_at,
            first_processed: oldProcessingTime,
          },
          {
            device_id: null,
            channel: "heart_rate",
            motion_device_type: "",
            generation: 4,
            first_recorded: heartRate.recorded_at,
            last_recorded: laterOldGenerationRecording,
            first_processed: oldProcessingTime,
          },
          {
            device_id: null,
            channel: "heart_rate",
            motion_device_type: "",
            generation: 5,
            first_recorded: newerGenerationRecording,
            last_recorded: newerGenerationRecording,
            first_processed: newProcessingTime,
          },
          {
            device_id: "whoop-serial",
            channel: "imu",
            motion_device_type: "whoop",
            generation: 4,
            first_recorded: motionOnRawDay.recorded_at,
            last_recorded: motionOnRawDay.recorded_at,
            first_processed: oldProcessingTime,
          },
        ],
      }),
      expect.objectContaining({
        user_id: userId,
        provider_id: providerId,
        recorded_date: motionDay,
        sources: [
          {
            device_id: "whoop-serial",
            channel: "imu",
            motion_device_type: "whoop",
            generation: 4,
            first_recorded: motion.recorded_at,
            last_recorded: motion.recorded_at,
            first_processed: oldProcessingTime,
          },
        ],
      }),
    ]);

    await client.insert({
      table: `${database}.motion_sample_evidence`,
      format: "JSONEachRow",
      values: [{ ...motion, version: 1, is_deleted: 1, ingested_at: newProcessingTime }],
    });
    await build();
    const afterDeletion = await rows();
    expect(afterDeletion).toEqual([
      initial[0],
      expect.objectContaining({
        user_id: userId,
        provider_id: providerId,
        recorded_date: motionDay,
        sources: [],
      }),
    ]);
    expect(afterDeletion[1]?.source_changed_at).not.toBe(initial[1]?.source_changed_at);
    expect(afterDeletion[1]?.refresh_version).not.toBe(initial[1]?.refresh_version);

    await build();
    expect(await rows()).toEqual(afterDeletion);
  });

  it("builds an older missing source day while existing days fill the refresh batch", async () => {
    const owner = randomUUID();
    const existingDays = Array.from({ length: 32 }, (_, index) =>
      new Date(Date.UTC(2022, 0, index + 1)).toISOString().slice(0, 10),
    );
    const missingDay = "2020-01-01";
    const dayMarker = (recordedDate: string, changedAt: string) => ({
      user_id: owner,
      provider_id: providerId,
      recorded_date: recordedDate,
      changed_at: changedAt,
    });
    const markers = `${database}.metric_stream_day_change`;
    await client.insert({
      table: markers,
      format: "JSONEachRow",
      values: existingDays.map((date) => dayMarker(date, oldProcessingTime)),
    });
    await build();
    expect((await rows()).filter((row) => row.user_id === owner)).toHaveLength(32);

    await client.insert({
      table: markers,
      format: "JSONEachRow",
      values: [
        ...existingDays.map((date) => dayMarker(date, newProcessingTime)),
        dayMarker(missingDay, oldProcessingTime),
      ],
    });
    await build();

    const refreshed = (await rows()).filter((row) => row.user_id === owner);
    expect(refreshed).toContainEqual(expect.objectContaining({ recorded_date: missingDay }));
    expect(refreshed.filter((row) => row.source_changed_at === newProcessingTime)).toHaveLength(31);
  });
});
