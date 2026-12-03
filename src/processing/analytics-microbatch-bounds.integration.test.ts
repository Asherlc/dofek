import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { GenericContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildSensorMotionSampleTableSql } from "../db/clickhouse-motion-sample.ts";
import { buildPostgresFitnessRawTableStatements } from "../db/clickhouse-raw-tables.ts";
import { buildIngestMetricStreamCreateTableSql } from "../metric-stream/clickhouse-table.ts";
import { resolveAnalyticsMicrobatchBounds } from "./analytics-microbatch-bounds.ts";

const clickHouseImage =
  "clickhouse/clickhouse-server:26.6.1.1193-alpine@sha256:1904267fde1d8b794c9e5fda1b5a4bffd9b2e5b3d1057d5911161257125956f3";
const microbatchModels = [
  "sensor_scalar_sample",
  "deduped_sensor",
  "activity_sensor_sample",
  "sensor_motion_sample",
] as const;
const batchEventSchema = z.object({
  info: z.object({
    code: z.literal("Q045"),
  }),
  data: z.object({
    batch_index: z.number().int().positive(),
    total_batches: z.number().int().positive(),
    node_info: z.object({
      node_name: z.string(),
    }),
  }),
});

interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runProcess(
  command: string,
  argumentsList: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argumentsList, {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({ exitCode: exitCode ?? 1, stdout, stderr });
    });
  });
}

describe("analytics microbatch bounds", () => {
  let clickHouseUrl: string;
  let container: Awaited<ReturnType<GenericContainer["start"]>> | undefined;

  beforeAll(async () => {
    container = await new GenericContainer(clickHouseImage)
      .withEnvironment({
        CLICKHOUSE_DB: "default",
        CLICKHOUSE_USER: "default",
        CLICKHOUSE_PASSWORD: "health",
        CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1",
      })
      .withExposedPorts(8123)
      .start();
    clickHouseUrl = `http://default:health@${container.getHost()}:${container.getMappedPort(8123)}`;

    const clickHouse = createClient({ url: clickHouseUrl });
    try {
      for (let attempt = 0; attempt < 60; attempt++) {
        const ping = await clickHouse.ping();
        if (ping.success) {
          break;
        }
        if (attempt === 59) {
          throw new Error("ClickHouse did not become ready in time", { cause: ping.error });
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await clickHouse.command({ query: "CREATE DATABASE ingest" });
      await clickHouse.command({ query: "CREATE DATABASE postgres_fitness" });
      await clickHouse.command({ query: "CREATE DATABASE analytics" });
      await clickHouse.command({ query: buildIngestMetricStreamCreateTableSql() });
      await clickHouse.command({ query: buildSensorMotionSampleTableSql() });
      for (const statement of buildPostgresFitnessRawTableStatements()) {
        await clickHouse.command({ query: statement });
      }
      await clickHouse.command({
        query: `CREATE TABLE analytics.deduped_activities (
  activity_id UUID,
  user_id UUID,
  provider_type Nullable(String),
  started_at DateTime64(6, 'UTC'),
  ended_at Nullable(DateTime64(6, 'UTC')),
  member_activity_ids Array(UUID),
  active_member_activity_ids Array(UUID) DEFAULT [],
  source_synced_at DateTime64(9, 'UTC'),
  is_deleted UInt8,
  refresh_version UInt64,
  refreshed_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, activity_id)`,
      });
      await clickHouse.command({
        query: `CREATE TABLE analytics.activity_sensor_sample (
  activity_id UUID,
  user_id UUID,
  recorded_at DateTime64(9, 'UTC'),
  recorded_date Date,
  channel String,
  scalar Nullable(Float64),
  provider_id Nullable(String),
  member_activity_id Nullable(UUID),
  device_id Nullable(String),
  source_external_id Nullable(String),
  source_type Nullable(String),
  source_metric_stream_id Nullable(UUID),
  measurement_kind LowCardinality(String) DEFAULT 'unknown',
  is_deleted UInt8,
  refresh_version UInt64,
  refreshed_at DateTime64(9, 'UTC')
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, activity_id, recorded_date, channel, recorded_at)`,
      });
      await clickHouse.command({
        query: `CREATE TABLE analytics.activity_summary_rows (
  activity_id UUID,
  user_id UUID,
  activity_source_refresh_version UInt64 DEFAULT 0,
  refresh_version UInt64,
  is_deleted UInt8
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, activity_id)`,
      });
      await clickHouse.command({
        query: `CREATE TABLE analytics.deduped_activity_members (
  activity_id UUID,
  user_id UUID,
  started_at DateTime64(6, 'UTC'),
  ended_at Nullable(DateTime64(6, 'UTC')),
  source_synced_at DateTime64(9, 'UTC'),
  member_activity_id UUID,
  is_deleted UInt8,
  refresh_version UInt64
)
ENGINE = ReplacingMergeTree(refresh_version)
ORDER BY (user_id, member_activity_id)`,
      });
    } finally {
      await clickHouse.close();
    }
  }, 180_000);

  afterAll(async () => {
    if (container) {
      await container.stop();
    }
  });

  it("schedules bounded batches and projects motion ingested after its recording date", async () => {
    const artifactDirectory = await mkdtemp(join(tmpdir(), "dofek-empty-microbatch-"));
    const clickHouse = createClient({ url: clickHouseUrl });
    try {
      const sampleId = "00000000-0000-4000-8000-000000000038";
      await clickHouse.command({
        query: `INSERT INTO ingest.metric_stream
          (id, user_id, recorded_at, channel, provider_id, device_id, vector, ingested_at, version)
          VALUES ({sampleId:UUID}, '00000000-0000-4000-8000-000000000009',
            now() - INTERVAL 2 DAY, 'imu', 'apple_motion', 'test-watch',
            [0, 0.5, 1, 1.5, 2, 3], now(), 1)`,
        query_params: { sampleId },
      });
      const microbatchBounds = await resolveAnalyticsMicrobatchBounds(clickHouse);
      const dbtResult = await runProcess(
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
          "--threads",
          "1",
          "--log-format",
          "json",
          "--no-use-colors",
          "--target-path",
          artifactDirectory,
          "--log-path",
          artifactDirectory,
          "--vars",
          JSON.stringify(microbatchBounds),
          "--select",
          microbatchModels.join(" "),
        ],
        {
          ...process.env,
          DBT_TARGET: "dev",
          DBT_CLICKHOUSE_HOST: new URL(clickHouseUrl).hostname,
          DBT_CLICKHOUSE_PORT: new URL(clickHouseUrl).port,
          DBT_CLICKHOUSE_USER: "default",
          DBT_CLICKHOUSE_PASSWORD: "health",
          UV_PROJECT_ENVIRONMENT: "../.venv-analytics",
        },
      );

      expect(dbtResult.exitCode, dbtResult.stderr || dbtResult.stdout).toBe(0);
      const batchEvents = dbtResult.stdout.split("\n").flatMap((line) => {
        try {
          const result = batchEventSchema.safeParse(JSON.parse(line));
          return result.success ? [result.data.data] : [];
        } catch {
          return [];
        }
      });

      // activity_sensor_sample keeps a one-day lookback, so its bounded build
      // covers the previous and current day while the sensor sources cover one.
      expect(batchEvents).toHaveLength(microbatchModels.length + 2);

      const batchesByName = new Map<string, typeof batchEvents>();
      for (const event of batchEvents) {
        const existing = batchesByName.get(event.node_info.node_name) ?? [];
        batchesByName.set(event.node_info.node_name, [...existing, event]);
      }
      expect(batchesByName.get("sensor_scalar_sample")).toEqual([
        expect.objectContaining({ batch_index: 1, total_batches: 1 }),
      ]);
      expect(batchesByName.get("deduped_sensor")).toEqual([
        expect.objectContaining({ batch_index: 1, total_batches: 1 }),
      ]);
      expect(
        batchesByName
          .get("activity_sensor_sample")
          ?.map((event) => [event.batch_index, event.total_batches]),
      ).toEqual([
        [1, 2],
        [2, 2],
      ]);
      const motion = await clickHouse.query({
        query: `SELECT device_id, vector FROM analytics.sensor_motion_sample FINAL
          WHERE id = {sampleId:UUID} AND _peerdb_is_deleted = 0`,
        query_params: { sampleId },
        format: "JSONEachRow",
      });
      expect(await motion.json()).toEqual([
        { device_id: "test-watch", vector: [0, 0.5, 1, 1.5, 2, 3] },
      ]);
    } finally {
      await Promise.all([
        clickHouse.close(),
        rm(artifactDirectory, { recursive: true, force: true }),
      ]);
    }
  }, 180_000);
});
