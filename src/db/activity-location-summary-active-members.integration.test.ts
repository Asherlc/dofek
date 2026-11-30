import { randomBytes } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { requireClickHouseUrl, requireClient } from "./deduped-activities-test-helpers.ts";
import { readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

type ClickHouseClient = ReturnType<typeof createClient>;

const user = "00000000-0000-0000-0000-000000000001";
const group = "00000000-0000-0000-0000-000000000100";
const memberA = "00000000-0000-0000-0000-000000000201";
const memberB = "00000000-0000-0000-0000-000000000202";
const database = `location_summary_active_${randomBytes(6).toString("hex")}`;
let client: ClickHouseClient | undefined;

function render(incremental: boolean): string {
  return renderDbtModelSql(readModelSql("activity_location_summary_rows.sql"), {
    isIncremental: incremental,
    activityRefreshScoped: false,
  })
    .replaceAll("{{ initial_lookback_days }}", "10000")
    .replaceAll("{{ this }}", `${database}.activity_location_summary_rows`)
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
  activity_id_text: z.string(),
  centroid_lat: z.number().nullable(),
  centroid_lng: z.number().nullable(),
  activity_source_refresh_version: z.number(),
  refresh_version: z.number(),
  is_deleted: z.number(),
});

async function readSummary(): Promise<z.infer<typeof summaryRowSchema>[]> {
  const result = await requireClient(client).query({
    query: `SELECT toString(activity_id) AS activity_id_text, centroid_lat, centroid_lng,
      activity_source_refresh_version, refresh_version, is_deleted
      FROM ${database}.activity_location_summary_rows FINAL
      WHERE activity_id = toUUID('${group}') ORDER BY refresh_version`,
    format: "JSONEachRow",
  });
  return z.array(summaryRowSchema).parse(await result.json());
}

describe("activity location summary active membership", () => {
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
      `CREATE TABLE ${database}.activity_location_sample (
        activity_id UUID, user_id UUID, recorded_at DateTime64(9, 'UTC'),
        recorded_date Date, source_metric_stream_id UUID, member_activity_id Nullable(UUID),
        lat Nullable(Float32), lng Nullable(Float32), refresh_version UInt64,
        is_deleted UInt8, source_refreshed_at DateTime64(9, 'UTC'),
        refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version)
        ORDER BY (user_id, activity_id, source_metric_stream_id)`,
      `CREATE TABLE ${database}.activity_location_summary_rows (
        activity_id UUID, user_id UUID, total_distance Nullable(Float64),
        centroid_lat Nullable(Float64), centroid_lng Nullable(Float64),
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

  it("recomputes the summary from only active members when the canonical version changes", async () => {
    await canonicalRow(1, [memberA, memberB]);
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_location_sample (
        activity_id, user_id, recorded_at, recorded_date, source_metric_stream_id,
        member_activity_id, lat, lng, refresh_version, is_deleted, source_refreshed_at, refreshed_at
      ) VALUES
        (toUUID('${group}'), toUUID('${user}'), toDateTime64('2026-04-02 10:00:00', 9, 'UTC'),
          toDate('2026-04-02'), toUUID('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
          toUUID('${memberA}'), 10.5, 20.5, 1, 0, now64(9), now64(9)),
        (toUUID('${group}'), toUUID('${user}'), toDateTime64('2026-04-02 11:00:00', 9, 'UTC'),
          toDate('2026-04-02'), toUUID('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
          toUUID('${memberB}'), 30.5, 40.5, 1, 0, now64(9), now64(9))`,
    });
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_location_summary_rows ${render(false)}`,
    });
    const initial = (await readSummary()).at(-1);
    expect(initial?.centroid_lat).toBeCloseTo(20.5, 4);
    expect(initial?.centroid_lng).toBeCloseTo(30.5, 4);

    // Canonical membership changes; the location-sample rebuild is deliberately
    // delayed, so both stale A and B points are still in the projection.
    await canonicalRow(2, [memberA]);
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_location_summary_rows ${render(true)}`,
    });

    const rows = await readSummary();
    const latest = rows.at(-1);
    expect(latest?.is_deleted).toBe(0);
    expect(latest?.activity_source_refresh_version).toBe(2);
    expect(latest?.centroid_lat).toBeCloseTo(10.5, 4);
    expect(latest?.centroid_lng).toBeCloseTo(20.5, 4);
  }, 120_000);
});
