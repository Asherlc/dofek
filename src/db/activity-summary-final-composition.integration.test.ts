import { randomBytes } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireClickHouseUrl, requireClient } from "./deduped-activities-test-helpers.ts";
import { readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

type ClickHouseClient = ReturnType<typeof createClient>;

const user = "00000000-0000-0000-0000-000000000001";
const group = "00000000-0000-0000-0000-000000000400";
const member = "00000000-0000-0000-0000-000000000401";
const groupB = "00000000-0000-0000-0000-000000000500";
const memberB = "00000000-0000-0000-0000-000000000501";
const database = `summary_final_composition_${randomBytes(6).toString("hex")}`;
const canonicalRefreshedAt = "2026-06-01 10:00:00.000000000";
let client: ClickHouseClient | undefined;

function render(incremental: boolean, scopedIds?: readonly string[]): string {
  return renderDbtModelSql(readModelSql("activity_summary_rows.sql"), {
    isIncremental: incremental,
    activityRefreshScoped: scopedIds !== undefined,
    activityRefreshIds: scopedIds,
  })
    .replaceAll('{{ var("activity_refresh_user_id") }}', user)
    .replaceAll("{{ initial_lookback_days }}", "10000")
    .replaceAll("{{ this }}", `${database}.activity_summary_rows`)
    .replace(/\{\{ ref\('([^']+)'\) \}\}/g, `${database}.$1`)
    .replaceAll("{{ source('postgres_fitness', 'activity') }}", `${database}.source_activity`)
    .concat("\nSETTINGS join_use_nulls = 1, max_threads = 1");
}

async function canonicalRow(refreshVersion: number): Promise<void> {
  await requireClient(client).command({
    query: `INSERT INTO ${database}.deduped_activities (
      activity_id, user_id, canonical_type, provider_type, modality, name,
      started_at, ended_at, refresh_version, member_activity_ids,
      active_member_activity_ids, is_deleted, refreshed_at
    ) VALUES (
      toUUID('${group}'), toUUID('${user}'), 'running', 'running', NULL, 'Final Run',
      toDateTime64('2026-06-01 09:00:00', 6, 'UTC'), toDateTime64('2026-06-01 10:00:00', 6, 'UTC'),
      ${refreshVersion}, [toUUID('${member}')], [toUUID('${member}')], 0,
      toDateTime64('${canonicalRefreshedAt}', 9, 'UTC'))`,
  });
}

async function componentRow(sourceVersion: number): Promise<void> {
  await requireClient(client).command({
    query: `INSERT INTO ${database}.activity_sensor_summary_rows (
      activity_id, user_id, avg_hr, total_distance, source_refresh_version,
      activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
    ) VALUES (
      toUUID('${group}'), toUUID('${user}'), 151, 8000, ${sourceVersion}, ${sourceVersion},
      ${sourceVersion}, 0, now64(9))`,
  });
  await requireClient(client).command({
    query: `INSERT INTO ${database}.activity_location_summary_rows (
      activity_id, user_id, total_distance, centroid_lat, centroid_lng,
      activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
    ) VALUES (
      toUUID('${group}'), toUUID('${user}'), 8000, 3.5, 4.5, ${sourceVersion},
      ${sourceVersion}, 0, now64(9))`,
  });
}

async function readFinal(): Promise<Record<string, unknown> | undefined> {
  const result = await requireClient(client).query({
    query: `SELECT avg_hr, total_distance, centroid_lat, activity_source_refresh_version, is_deleted
      FROM ${database}.activity_summary_rows FINAL
      WHERE activity_id = toUUID('${group}') ORDER BY refresh_version DESC LIMIT 1`,
    format: "JSONEachRow",
  });
  return (await result.json<Record<string, unknown>>())[0];
}

async function rawFinalCount(): Promise<number> {
  const result = await requireClient(client).query({
    query: `SELECT count() AS n FROM ${database}.activity_summary_rows`,
    format: "JSONEachRow",
  });
  return Number((await result.json<{ n: number }>())[0]?.n ?? 0);
}

describe("activity summary final composition", () => {
  beforeAll(async () => {
    client = createClient({ url: requireClickHouseUrl(), request_timeout: 120_000 });
    const statements = [
      `CREATE DATABASE ${database}`,
      `CREATE TABLE ${database}.deduped_activities (
        activity_id UUID, user_id UUID, canonical_type String, provider_type Nullable(String),
        modality Nullable(String), name Nullable(String), started_at DateTime64(6, 'UTC'),
        ended_at Nullable(DateTime64(6, 'UTC')), refresh_version UInt64,
        member_activity_ids Array(UUID), active_member_activity_ids Array(UUID) DEFAULT [],
        is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
      `CREATE TABLE ${database}.deduped_activity_members (
        activity_id UUID, user_id UUID, member_activity_id UUID, is_deleted UInt8,
        refresh_version UInt64 DEFAULT 1
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, member_activity_id)`,
      `CREATE TABLE ${database}.source_activity (
        id UUID, group_id UUID, user_id UUID, provider_type String,
        started_at DateTime64(6, 'UTC'), ended_at Nullable(DateTime64(6, 'UTC')),
        _peerdb_synced_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(_peerdb_synced_at) ORDER BY id`,
      `CREATE TABLE ${database}.activity_sensor_summary_rows (
        activity_id UUID, user_id UUID, avg_hr Nullable(Float64), max_hr Nullable(Int16),
        min_hr Nullable(Int16), avg_power Nullable(Float64), max_power Nullable(Int16),
        avg_speed Nullable(Float64), max_speed Nullable(Float64), avg_cadence Nullable(Float64),
        cadence_basis String DEFAULT 'unknown', cadence_observed_seconds Nullable(Float64),
        cadence_coverage_percent Nullable(Float64), elevation_gain_legacy Nullable(Float64),
        total_distance Nullable(Float64), centroid_lat Nullable(Float64), centroid_lng Nullable(Float64),
        avg_left_balance Nullable(Float64), avg_left_torque_eff Nullable(Float64),
        avg_right_torque_eff Nullable(Float64), avg_left_pedal_smooth Nullable(Float64),
        avg_right_pedal_smooth Nullable(Float64), elevation_gain_m Nullable(Float64),
        elevation_loss_m Nullable(Float64), avg_stance_time Nullable(Float64),
        avg_vertical_osc Nullable(Float64), avg_ground_contact_time Nullable(Float64),
        avg_stride_length Nullable(Float64), sample_count Nullable(UInt64),
        hr_sample_count Nullable(UInt64), power_sample_count Nullable(UInt64),
        first_sample_at Nullable(DateTime64(6, 'UTC')), last_sample_at Nullable(DateTime64(6, 'UTC')),
        best_twenty_minute_power Nullable(Float64), smoothed_avg_power Nullable(Float64),
        climbing_elevation_gain_m Nullable(Float64), climbing_seconds Nullable(Int32),
        source_refresh_version UInt64, activity_source_refresh_version UInt64 DEFAULT 0,
        refresh_version UInt64, is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
      `CREATE TABLE ${database}.activity_location_summary_rows (
        activity_id UUID, user_id UUID, total_distance Nullable(Float64),
        centroid_lat Nullable(Float64), centroid_lng Nullable(Float64),
        activity_source_refresh_version UInt64 DEFAULT 0, refresh_version UInt64,
        is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
      `CREATE TABLE ${database}.activity_step_cadence_rows (
        activity_id UUID, user_id UUID, avg_cadence Nullable(Float64),
        observed_seconds Nullable(UInt64), coverage_fraction Nullable(Float64),
        activity_source_refreshed_at DateTime64(9, 'UTC'),
        refresh_version UInt64, is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
      `CREATE TABLE ${database}.activity_summary_rows (
        activity_id UUID, user_id UUID, canonical_type Nullable(String),
        provider_type Nullable(String), modality Nullable(String), name Nullable(String),
        started_at Nullable(DateTime64(6, 'UTC')), ended_at Nullable(DateTime64(6, 'UTC')),
        avg_hr Nullable(Float64), max_hr Nullable(Int16), min_hr Nullable(Int16),
        avg_power Nullable(Float64), max_power Nullable(Int16), avg_speed Nullable(Float64),
        max_speed Nullable(Float64), avg_cadence Nullable(Float64),
        cadence_basis String DEFAULT 'unknown', cadence_observed_seconds Nullable(Float64),
        cadence_coverage_percent Nullable(Float64), elevation_gain_legacy Nullable(Float64),
        total_distance Nullable(Float64), centroid_lat Nullable(Float64), centroid_lng Nullable(Float64),
        avg_left_balance Nullable(Float64), avg_left_torque_eff Nullable(Float64),
        avg_right_torque_eff Nullable(Float64), avg_left_pedal_smooth Nullable(Float64),
        avg_right_pedal_smooth Nullable(Float64), elevation_gain_m Nullable(Float64),
        elevation_loss_m Nullable(Float64), avg_stance_time Nullable(Float64),
        avg_vertical_osc Nullable(Float64), avg_ground_contact_time Nullable(Float64),
        avg_stride_length Nullable(Float64), sample_count Nullable(UInt64),
        hr_sample_count Nullable(UInt64), power_sample_count Nullable(UInt64),
        first_sample_at Nullable(DateTime64(6, 'UTC')), last_sample_at Nullable(DateTime64(6, 'UTC')),
        best_twenty_minute_power Nullable(Float64), smoothed_avg_power Nullable(Float64),
        climbing_elevation_gain_m Nullable(Float64), climbing_seconds Nullable(Int32),
        activity_source_refresh_version UInt64 DEFAULT 0, refresh_version UInt64,
        is_deleted UInt8, refreshed_at DateTime64(9, 'UTC')
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    ];
    for (const query of statements) await client.command({ query });
    // Physical row-count assertions must not race a background replacement merge.
    await client.command({
      query: `SYSTEM STOP MERGES ${database}.activity_summary_rows`,
    });
  }, 120_000);

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close();
    }
  });

  it("withholds stale independent components and restores version-matched ones", async () => {
    await canonicalRow(1);
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(false)}`,
    });

    // A new canonical row exists while the component projections still carry
    // the old version: their values must not be published on the fresh row.
    await canonicalRow(2);
    await componentRow(1);
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_step_cadence_rows VALUES (
        toUUID('${group}'), toUUID('${user}'), 70, 60, 0.8,
        toDateTime64('2026-06-01 09:00:00', 9, 'UTC'), 1, 0, now64(9))`,
    });
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    const stale = await readFinal();
    expect(stale?.activity_source_refresh_version).toBe(2);
    expect(stale?.avg_hr).toBeNull();
    expect(stale?.total_distance).toBeNull();
    expect(stale?.centroid_lat).toBeNull();

    // An unchanged append must be a no-op while the current final still has
    // the stale component versions physically present.
    const countAfterStale = await rawFinalCount();
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    expect(await rawFinalCount()).toBe(countAfterStale);

    // Components catch up to the canonical version and restored_at stamp.
    await componentRow(2);
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_step_cadence_rows VALUES (
        toUUID('${group}'), toUUID('${user}'), 70, 60, 0.8,
        toDateTime64('${canonicalRefreshedAt}', 9, 'UTC'), 2, 0, now64(9))`,
    });
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    const restored = await readFinal();
    expect(restored?.activity_source_refresh_version).toBe(2);
    expect(restored?.avg_hr).toBe(151);
    expect(restored?.total_distance).toBe(8000);
    expect(restored?.centroid_lat).toBe(3.5);

    // An older physically retained component cannot dirty the current final.
    const countAfterRestore = await rawFinalCount();
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_sensor_summary_rows (
        activity_id, user_id, avg_hr, total_distance, source_refresh_version,
        activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${group}'), toUUID('${user}'), 999, 1, 1, 1, 1, 0,
        toDateTime64('2026-01-01 00:00:00', 9, 'UTC'))`,
    });
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_location_summary_rows (
        activity_id, user_id, total_distance, centroid_lat, centroid_lng,
        activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
      ) VALUES (
        toUUID('${group}'), toUUID('${user}'), 1, 9.5, 9.5, 1, 1, 0,
        toDateTime64('2026-01-01 00:00:00', 9, 'UTC'))`,
    });
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    expect(await rawFinalCount()).toBe(countAfterRestore);
    expect((await readFinal())?.avg_hr).toBe(151);
  }, 120_000);

  it("separates component propagation from canonical version mismatch", async () => {
    for (const table of [
      "deduped_activities",
      "activity_sensor_summary_rows",
      "activity_location_summary_rows",
      "activity_step_cadence_rows",
      "activity_summary_rows",
    ])
      await requireClient(client).command({
        query: `TRUNCATE TABLE ${database}.${table}`,
      });

    const publishCanonical = async (
      groupId: string,
      memberId: string,
      version: number,
      clockSql: string,
    ) => {
      await requireClient(client).command({
        query: `INSERT INTO ${database}.deduped_activities (
          activity_id, user_id, canonical_type, provider_type, modality, name,
          started_at, ended_at, refresh_version, member_activity_ids,
          active_member_activity_ids, is_deleted, refreshed_at
        ) VALUES (
          toUUID('${groupId}'), toUUID('${user}'), 'running', 'running', NULL, 'Group ${groupId}',
          toDateTime64('2026-06-01 08:00:00', 6, 'UTC'), toDateTime64('2026-06-01 09:00:00', 6, 'UTC'),
          ${version}, [toUUID('${memberId}')], [toUUID('${memberId}')], 0, ${clockSql})`,
      });
    };
    const publishComponents = async (
      groupId: string,
      componentVersion: number,
      refreshVersion: number,
      avgHr: number,
      clockSql: string,
    ) => {
      await requireClient(client).command({
        query: `INSERT INTO ${database}.activity_sensor_summary_rows (
          activity_id, user_id, avg_hr, total_distance, source_refresh_version,
          activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
        ) VALUES (
          toUUID('${groupId}'), toUUID('${user}'), ${avgHr}, 8000, ${componentVersion},
          ${componentVersion}, ${refreshVersion}, 0, ${clockSql})`,
      });
      await requireClient(client).command({
        query: `INSERT INTO ${database}.activity_location_summary_rows (
          activity_id, user_id, total_distance, centroid_lat, centroid_lng,
          activity_source_refresh_version, refresh_version, is_deleted, refreshed_at
        ) VALUES (
          toUUID('${groupId}'), toUUID('${user}'), 8000, 3.5, 4.5, ${componentVersion},
          ${refreshVersion}, 0, ${clockSql})`,
      });
    };
    const readFinalFor = async (groupId: string) => {
      const result = await requireClient(client).query({
        query: `SELECT avg_hr, centroid_lat, activity_source_refresh_version,
          toString(refreshed_at) AS final_clock
          FROM ${database}.activity_summary_rows FINAL
          WHERE activity_id = toUUID('${groupId}') ORDER BY refresh_version DESC LIMIT 1`,
        format: "JSONEachRow",
      });
      return (
        await result.json<{
          avg_hr: number | null;
          centroid_lat: number | null;
          activity_source_refresh_version: number;
          final_clock: string;
        }>()
      )[0];
    };
    const componentClock = async (groupId: string): Promise<string> => {
      const result = await requireClient(client).query({
        query: `SELECT toString(refreshed_at) AS clock
          FROM ${database}.activity_sensor_summary_rows FINAL
          WHERE activity_id = toUUID('${groupId}')`,
        format: "JSONEachRow",
      });
      const [row] = await result.json<{ clock: string }>();
      if (!row) throw new Error(`Missing component clock for ${groupId}`);
      return row.clock;
    };

    // B v1 and A v1 publish; A's scoped publish raises the global clock.
    await publishCanonical(groupB, memberB, 1, "toDateTime64('2026-06-01 08:00:00', 9, 'UTC')");
    await publishComponents(groupB, 1, 1, 140, "now64(9)");
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(false)}`,
    });
    expect((await readFinalFor(groupB))?.avg_hr).toBe(140);

    await publishCanonical(group, member, 1, "toDateTime64('2026-06-02 08:00:00', 9, 'UTC')");
    await publishComponents(group, 1, 2, 142, "now64(9)");
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true, [group])}`,
    });

    const countBeforeBRefresh = await rawFinalCount();
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    expect(await rawFinalCount()).toBe(countBeforeBRefresh);

    // B v1 -> v2 recovery: the component clock is later than B's own final clock.
    const bV1FinalClock = (await readFinalFor(groupB))?.final_clock;
    if (!bV1FinalClock) throw new Error("Missing B v1 final clock");
    await publishCanonical(groupB, memberB, 2, "toDateTime64('2026-06-01 10:00:00', 9, 'UTC')");
    await publishComponents(
      groupB,
      2,
      3,
      175,
      `toDateTime64('${bV1FinalClock}', 9, 'UTC') + INTERVAL 1 MICROSECOND`,
    );
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    expect(await readFinalFor(groupB)).toMatchObject({
      activity_source_refresh_version: 2,
      avg_hr: 175,
    });

    // Canonical v3 arrives while components are still v2: v3 final exists with
    // measurements withheld, driven by canonical-version evidence alone.
    const bV2FinalClock = (await readFinalFor(groupB))?.final_clock;
    if (!bV2FinalClock) throw new Error("Missing B v2 final clock");
    await publishCanonical(groupB, memberB, 3, "toDateTime64('2026-06-01 11:00:00', 9, 'UTC')");
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    const v3Withheld = await readFinalFor(groupB);
    expect(v3Withheld).toMatchObject({ activity_source_refresh_version: 3 });
    expect(v3Withheld?.avg_hr).toBeNull();
    expect(v3Withheld?.centroid_lat).toBeNull();

    const countAfterV3 = await rawFinalCount();
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    expect(await rawFinalCount()).toBe(countAfterV3);

    // Compatible v3 components publish after B's v3 final, then a scope-only A
    // publish advances the global clock beyond those components.
    const bV3FinalClock = v3Withheld?.final_clock;
    if (!bV3FinalClock) throw new Error("Missing B v3 final clock");
    const bV3ComponentClockSql = `toDateTime64('${bV3FinalClock}', 9, 'UTC') + INTERVAL 1 MICROSECOND`;
    await publishComponents(groupB, 3, 4, 190, bV3ComponentClockSql);
    const bComponentClock = await componentClock(groupB);

    await publishCanonical(
      group,
      member,
      2,
      `toDateTime64('${bComponentClock}', 9, 'UTC') + INTERVAL 1 MICROSECOND`,
    );
    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true, [group])}`,
    });

    const aFinalClock = (
      await requireClient(client)
        .query({
          query: `SELECT toString(refreshed_at) AS clock
          FROM ${database}.activity_summary_rows FINAL
          WHERE activity_id = toUUID('${group}') ORDER BY refresh_version DESC LIMIT 1`,
          format: "JSONEachRow",
        })
        .then((result) => result.json<{ clock: string }>())
    )[0]?.clock;
    if (!aFinalClock) throw new Error("Missing A final clock");
    const ordering = await requireClient(client).query({
      query: `SELECT
        toDateTime64('${bV3FinalClock}', 9, 'UTC')
          < toDateTime64('${bComponentClock}', 9, 'UTC') AS b_final_before_component,
        toDateTime64('${bComponentClock}', 9, 'UTC')
          < toDateTime64('${aFinalClock}', 9, 'UTC') AS component_before_a_final`,
      format: "JSONEachRow",
    });
    expect(await ordering.json()).toEqual([
      { b_final_before_component: 1, component_before_a_final: 1 },
    ]);

    await requireClient(client).command({
      query: `INSERT INTO ${database}.activity_summary_rows ${render(true)}`,
    });
    expect(await readFinalFor(groupB)).toMatchObject({
      activity_source_refresh_version: 3,
      avg_hr: 190,
      centroid_lat: 3.5,
    });
  }, 120_000);
});
