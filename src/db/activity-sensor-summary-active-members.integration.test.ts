import { randomBytes } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { requireClickHouseUrl, requireClient } from "./deduped-activities-test-helpers.ts";
import { readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

type ClickHouseClient = ReturnType<typeof createClient>;

const user = "00000000-0000-0000-0000-000000000001";
const group = "00000000-0000-0000-0000-000000000200";
const memberA = "00000000-0000-0000-0000-000000000201";
const memberB = "00000000-0000-0000-0000-000000000202";
const database = `sensor_summary_active_${randomBytes(6).toString("hex")}`;
let client: ClickHouseClient | undefined;

function render(incremental: boolean): string {
  return renderDbtModelSql(readModelSql("activity_sensor_summary_rows.sql"), {
    isIncremental: incremental,
    activityRefreshScoped: false,
  })
    .replaceAll("{{ initial_lookback_days }}", "10000")
    .replaceAll("{{ var('activity_sensor_summary_batch_size', 100) }}", "100")
    .replaceAll("{{ this }}", `${database}.activity_sensor_summary_rows`)
    .replace(/\{\{ ref\('([^']+)'\) \}\}/g, `${database}.$1`)
    .concat("\nSETTINGS join_use_nulls = 1, max_threads = 1, enable_materialized_cte = 1");
}

async function canonicalRow(refreshVersion: number, activeMembers: string[]): Promise<void> {
  await requireClient(client).command({
    query: `INSERT INTO ${database}.deduped_activities (
      activity_id, user_id, canonical_type, started_at, refresh_version,
      member_activity_ids, active_member_activity_ids, is_deleted, refreshed_at
    ) VALUES (
      toUUID('${group}'), toUUID('${user}'), 'running',
      toDateTime64('2026-04-02 10:00:00', 6, 'UTC'), ${refreshVersion},
      [toUUID('${memberA}'), toUUID('${memberB}')],
      [${activeMembers.map((id) => `toUUID('${id}')`).join(", ")}],
      0, now64(9))`,
  });
}

const summaryRowSchema = z.object({
  avg_hr: z.number().nullable(),
  avg_power: z.number().nullable(),
  sample_count: z.number().nullable(),
  activity_source_refresh_version: z.number(),
  refresh_version: z.number(),
  is_deleted: z.number(),
});

async function readSummary(): Promise<z.infer<typeof summaryRowSchema>[]> {
  const result = await requireClient(client).query({
    query: `SELECT avg_hr, avg_power, sample_count, activity_source_refresh_version,
      refresh_version, is_deleted
      FROM ${database}.activity_sensor_summary_rows FINAL
      WHERE activity_id = toUUID('${group}') ORDER BY refresh_version`,
    format: "JSONEachRow",
  });
  return z.array(summaryRowSchema).parse(await result.json());
}

describe("activity sensor summary active membership", () => {
  beforeAll(async () => {
    client = createClient({ url: requireClickHouseUrl(), request_timeout: 120_000 });
    const statements = [
      `CREATE DATABASE ${database}`,
      `CREATE TABLE ${database}.deduped_activities (
        activity_id UUID, user_id UUID, canonical_type String,
        started_at DateTime64(6, 'UTC'), ended_at Nullable(DateTime64(6, 'UTC')),
        refresh_version UInt64, member_activity_ids Array(UUID),
        active_member_activity_ids Array(UUID) DEFAULT [],
        is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
      `CREATE TABLE ${database}.activity_sensor_sample (
        activity_id UUID, user_id UUID, recorded_at DateTime64(6, 'UTC'),
        recorded_date Date, channel String, scalar Nullable(Float32),
        provider_id Nullable(String), member_activity_id Nullable(UUID),
        device_id Nullable(String), source_external_id Nullable(String),
        source_type Nullable(String), source_metric_stream_id Nullable(UUID),
        measurement_kind LowCardinality(String) DEFAULT 'unknown',
        refresh_version UInt64, is_deleted UInt8,
        source_refreshed_at DateTime64(9, 'UTC'), refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version)
        ORDER BY (user_id, activity_id, channel, recorded_at)`,
      `CREATE TABLE ${database}.activity_sensor_summary_rows (
        activity_id UUID, user_id UUID,
        avg_hr Nullable(Float64), max_hr Nullable(Int16), min_hr Nullable(Int16),
        avg_power Nullable(Float64), max_power Nullable(Int16), avg_speed Nullable(Float64),
        max_speed Nullable(Float64), avg_cadence Nullable(Float64),
        elevation_gain_legacy Nullable(Float64), avg_left_balance Nullable(Float64),
        avg_left_torque_eff Nullable(Float64), avg_right_torque_eff Nullable(Float64),
        avg_left_pedal_smooth Nullable(Float64), avg_right_pedal_smooth Nullable(Float64),
        elevation_gain_m Nullable(Float64), elevation_loss_m Nullable(Float64),
        avg_stance_time Nullable(Float64), avg_vertical_osc Nullable(Float64),
        avg_ground_contact_time Nullable(Float64), avg_stride_length Nullable(Float64),
        sample_count Nullable(UInt64), hr_sample_count Nullable(UInt64),
        power_sample_count Nullable(UInt64), first_sample_at Nullable(DateTime64(6, 'UTC')),
        last_sample_at Nullable(DateTime64(6, 'UTC')),
        best_twenty_minute_power Nullable(Float64), smoothed_avg_power Nullable(Float64),
        climbing_elevation_gain_m Nullable(Float64), climbing_seconds Nullable(Int32),
        source_refresh_version UInt64,
        activity_source_refresh_version UInt64 DEFAULT 0,
        refresh_version UInt64, is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    ];
    for (const query of statements) await client.command({ query });
  }, 120_000);

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close();
    }
  });

  it("recomputes scalar facts from the surviving member and unlinked ambient samples", async () => {
    await canonicalRow(1, [memberA, memberB]);
    const sample = (
      recordedAt: string,
      memberId: string | null,
      scalar: number,
      sourceMetricStreamId: string,
    ) => `(
      toUUID('${group}'), toUUID('${user}'), toDateTime64('2026-04-02 ${recordedAt}', 6, 'UTC'),
      toDate('2026-04-02'), 'heart_rate', ${scalar},
      '${memberId === null ? "apple_health" : "whoop"}',
      ${memberId === null ? "CAST(NULL, 'Nullable(UUID)')" : `toUUID('${memberId}')`},
      CAST(NULL, 'Nullable(String)'), CAST(NULL, 'Nullable(String)'),
      CAST(NULL, 'Nullable(String)'), toUUID('${sourceMetricStreamId}'), 'unknown',
      1, 0, now64(9), now64(9))`;
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_sensor_sample (
        activity_id, user_id, recorded_at, recorded_date, channel, scalar,
        provider_id, member_activity_id, device_id, source_external_id,
        source_type, source_metric_stream_id, measurement_kind,
        refresh_version, is_deleted, source_refreshed_at, refreshed_at
      ) VALUES
        ${sample("10:00:00", memberA, 140, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")},
        ${sample("10:01:00", memberB, 180, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")},
        ${sample("10:02:00", null, 160, "cccccccc-cccc-4ccc-8ccc-cccccccccccc")}`,
    });
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_sensor_summary_rows ${render(false)}`,
    });
    expect((await readSummary()).at(-1)?.avg_hr).toBeCloseTo(160, 4);

    // B leaves the live active set; scalar samples are not rebuilt yet.
    await canonicalRow(2, [memberA]);
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_sensor_summary_rows ${render(true)}`,
    });

    const latest = (await readSummary()).at(-1);
    expect(latest?.is_deleted).toBe(0);
    expect(latest?.activity_source_refresh_version).toBe(2);
    expect(latest?.avg_hr).toBeCloseTo(150, 4);
  }, 120_000);
});
