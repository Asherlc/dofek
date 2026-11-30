import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { renderDbtModelSql } from "../../../src/db/read-model-sql-test-helpers.ts";
import {
  activityPerformanceId,
  activityPerformanceUserId,
} from "./activity-performance-test-helpers.ts";

const foreignUserId = "00000000-0000-4000-8000-000000000002";
const countSchema = z.coerce.number();

const rowSchema = z.object({
  activity_id: z.string(),
  member_activity_id: z.string().nullable(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  status: z.string(),
  covered_seconds: countSchema,
  bpm_seconds: z.array(z.tuple([z.number(), countSchema])),
  is_deleted: z.number(),
  source_sensor_version: countSchema,
  source_activity_version: z.coerce.string(),
  source_member_version: z.coerce.string(),
  refresh_version: z.coerce.string(),
  sensor_provider_id: z.string().nullable(),
  sensor_device_id: z.string().nullable(),
  sensor_member_activity_id: z.string().nullable(),
});

type Row = z.infer<typeof rowSchema>;

interface GroupOptions {
  index: number;
  members: readonly number[];
  primary?: number;
  representative?: number;
}

interface SourceOptions {
  provider?: string;
  providerType?: string;
  raw?: string | null;
  startedAt: string;
  endedAt: string | null;
  sourceSyncedAt?: string;
  deleted?: boolean;
  version?: number;
}

interface StreamOptions {
  groupIndex: number;
  provider: string;
  startedAt: string;
  device?: string;
  member?: number;
  priority: number;
  bpm: number;
  count?: number;
  stepSeconds?: number;
  offsetMicroseconds?: number;
  estimated?: boolean;
  userId?: string;
  streamKey: number;
}

const groups: readonly GroupOptions[] = [
  { index: 41, members: [1041] },
  { index: 42, members: [1042] },
  { index: 43, members: [1043] },
  { index: 44, members: [1044] },
  { index: 45, members: [1045] },
  { index: 46, members: [1046] },
  { index: 47, members: [1047] },
  { index: 48, members: [1048] },
  { index: 49, members: [1049] },
  { index: 50, members: [1050] },
  { index: 51, members: [1051, 3051] },
  { index: 52, members: [1052, 3052], primary: 1052, representative: 3052 },
  { index: 53, members: [1053, 3053] },
  { index: 54, members: [1054, 3054] },
  { index: 55, members: [1055] },
  { index: 56, members: [1056] },
  { index: 57, members: [1057] },
];

function hourFor(index: number): number {
  return 8 + index - 41;
}

function startFor(index: number): string {
  return `2026-09-01 ${String(hourFor(index)).padStart(2, "0")}:00:00`;
}

function endFor(index: number): string {
  return `2026-09-01 ${String(hourFor(index)).padStart(2, "0")}:30:00`;
}

function secondFor(index: number, second: number): string {
  return `2026-09-01 ${String(hourFor(index)).padStart(2, "0")}:${String(
    Math.floor(second / 60),
  ).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}`;
}

function sqlNull(value: string | null | undefined): string {
  return value === null || value === undefined ? "CAST(NULL, 'Nullable(String)')" : `'${value}'`;
}

function uuidNull(value: string | null | undefined): string {
  return value === null || value === undefined
    ? "CAST(NULL, 'Nullable(UUID)')"
    : `toUUID('${value}')`;
}

function sessionRaw(start: string, elapsed: number): string {
  return JSON.stringify({
    session: { start_time: `${start.replace(" ", "T")}Z`, total_elapsed_time: elapsed },
  });
}

function source(memberIndex: number, options: SourceOptions) {
  return {
    user_id: activityPerformanceUserId,
    activity_id: activityPerformanceId(memberIndex),
    provider_id: options.provider ?? "fit-file",
    provider_type: options.providerType ?? null,
    raw: options.raw === undefined ? sessionRaw(options.startedAt, 1800) : options.raw,
    started_at: options.startedAt,
    ended_at: options.endedAt,
    source_synced_at:
      options.sourceSyncedAt ??
      `${(options.endedAt ?? options.startedAt).slice(0, -1)}.001`,
    refresh_version: options.version ?? 1,
    is_deleted: options.deleted ? 1 : 0,
  };
}

function sampleId(groupIndex: number, streamKey: number, offset: number): string {
  const numeric = groupIndex * 1_000_000 + streamKey * 10_000 + offset;
  return `00000000-0000-4000-8000-${String(numeric).padStart(12, "0")}`;
}

describe("activity_heart_rate_coverage", () => {
  const database = `hr_coverage_${randomUUID().replaceAll("-", "")}`;
  const url = process.env.CLICKHOUSE_URL;
  if (!url) throw new Error("CLICKHOUSE_URL is required");
  const client = createClient({ url });
  let modelSql: string;

  beforeAll(async () => {
    await client.command({ query: `CREATE DATABASE ${database}` });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_activities (
        user_id UUID, activity_id UUID, canonical_type String DEFAULT 'running', provider_type Nullable(String),
        primary_activity_id Nullable(UUID), representative_activity_id Nullable(UUID),
        started_at DateTime64(6, 'UTC'), ended_at Nullable(DateTime64(6, 'UTC')),
        member_activity_ids Array(UUID), refresh_version UInt64 DEFAULT 1, is_deleted UInt8
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_activity_members (
        user_id UUID, activity_id UUID, member_activity_id UUID,
        refresh_version UInt64, is_deleted UInt8
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, member_activity_id)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.activity_source_records (
        user_id UUID, activity_id UUID, provider_id String, provider_type Nullable(String), raw Nullable(String),
        started_at DateTime64(6, 'UTC'), ended_at Nullable(DateTime64(6, 'UTC')),
        source_synced_at Nullable(DateTime64(9, 'UTC')), refresh_version UInt64, is_deleted UInt8
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY activity_id`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.activity_sensor_sample (
        user_id UUID, activity_id UUID, refresh_version UInt64, is_deleted UInt8
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_sensor (
        user_id UUID, recorded_date Date, channel String, refresh_version UInt64
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, channel, recorded_date)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.sensor_scalar_sample (
        id UUID, user_id UUID, recorded_at DateTime64(6, 'UTC'), channel String,
        recorded_date Date DEFAULT toDate(recorded_at), scalar Nullable(Float64),
        provider_id String, provider_priority Int32, member_activity_id Nullable(UUID),
        activity_id Nullable(UUID), device_id Nullable(String), source_external_id Nullable(String),
        source_type Nullable(String), measurement_kind Nullable(String),
        _peerdb_is_deleted UInt8, _peerdb_synced_at DateTime64(9, 'UTC'), _peerdb_version Int64
      ) ENGINE = ReplacingMergeTree(_peerdb_version)
      ORDER BY (user_id, channel, recorded_date, recorded_at, provider_id, id)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.activity_heart_rate_coverage (
        user_id UUID, activity_id UUID, member_activity_id Nullable(UUID),
        started_at Nullable(DateTime64(6, 'UTC')), ended_at Nullable(DateTime64(6, 'UTC')),
        status String, covered_seconds UInt64, bpm_seconds Array(Tuple(Float64, UInt64)),
        is_deleted UInt8, source_sensor_version UInt64, refresh_version UInt64,
        source_activity_version UInt64, source_member_version UInt64,
        sensor_provider_id Nullable(String), sensor_device_id Nullable(String),
        sensor_member_activity_id Nullable(UUID)
      ) ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    });
    const sourceSql = await readFile(
      new URL("./activity_heart_rate_coverage.sql", import.meta.url),
      "utf8",
    );
    modelSql = renderDbtModelSql(sourceSql, { isIncremental: true })
      .replaceAll(/\{\{ ref\('([a-z_]+)'\) \}\}/g, `${database}.$1`)
      .replaceAll("{{ this }}", `${database}.activity_heart_rate_coverage`);
    await seed();
    await build();
  });

  afterAll(async () => {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.close();
  });

  async function build() {
    await client.command({
      query: `INSERT INTO ${database}.activity_heart_rate_coverage ${modelSql}
        SETTINGS max_threads = 1, join_use_nulls = 1, enable_materialized_cte = 1`,
    });
  }

  async function rows(): Promise<Row[]> {
    const result = await client.query({
      query: `SELECT * FROM ${database}.activity_heart_rate_coverage FINAL ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    return z.array(rowSchema).parse(await result.json());
  }

  function row(activityIndex: number, all: readonly Row[]): Row {
    const found = all.find(({ activity_id }) => activity_id === activityPerformanceId(activityIndex));
    if (!found) throw new Error(`Missing coverage row for group ${activityIndex}`);
    return found;
  }

  async function insertStream(options: StreamOptions) {
    const {
      groupIndex,
      provider,
      startedAt,
      device,
      member,
      priority,
      bpm,
      count = 1800,
      stepSeconds = 1,
      offsetMicroseconds = 0,
      estimated = false,
      userId = activityPerformanceUserId,
      streamKey,
    } = options;
    const linkedMember = member === undefined ? null : activityPerformanceId(member);
    const baseNumeric = groupIndex * 1_000_000 + streamKey * 10_000;
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample
        SELECT
          toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(${baseNumeric} + number), 12, '0'))),
          toUUID('${userId}'),
          addMicroseconds(toDateTime64('${startedAt}', 6, 'UTC'),
            number * ${stepSeconds} * 1000000 + ${offsetMicroseconds}),
          'heart_rate',
          toDate('${startedAt.slice(0, 10)}'),
          toFloat64(${bpm}),
          '${provider}',
          ${priority},
          ${uuidNull(linkedMember)},
          ${uuidNull(linkedMember)},
          ${sqlNull(device)},
          CAST(NULL, 'Nullable(String)'),
          '${member === undefined ? "ambient" : "file"}',
          '${estimated ? "estimated" : "direct"}',
          0,
          toDateTime64('${startedAt}', 9, 'UTC'),
          toInt64(10)
        FROM numbers(${count})`,
    });
  }

  async function seed() {
    await client.insert({
      table: `${database}.deduped_activities`,
      format: "JSONEachRow",
      values: groups.map(({ index, members, primary, representative }) => ({
        user_id: activityPerformanceUserId,
        activity_id: activityPerformanceId(index),
        canonical_type: "running",
        primary_activity_id: primary ? activityPerformanceId(primary) : null,
        representative_activity_id: representative ? activityPerformanceId(representative) : null,
        started_at: startFor(index),
        ended_at: endFor(index),
        member_activity_ids: members.map((member) => activityPerformanceId(member)),
        refresh_version: 1,
        is_deleted: 0,
      })),
    });
    await client.insert({
      table: `${database}.deduped_activity_members`,
      format: "JSONEachRow",
      values: groups.flatMap(({ index, members }) =>
        members.map((member) => ({
          user_id: activityPerformanceUserId,
          activity_id: activityPerformanceId(index),
          member_activity_id: activityPerformanceId(member),
          refresh_version: 1,
          is_deleted: 0,
        })),
      ),
    });
    await client.insert({
      table: `${database}.activity_source_records`,
      format: "JSONEachRow",
      values: [
        ...groups.map(({ index }) => {
          const options = { startedAt: startFor(index), endedAt: endFor(index) };
          if (index === 50) return source(1050, { ...options, endedAt: null });
          if (index === 57) return source(1057, { ...options, providerType: "climbing_log" });
          if (index === 46) {
            return source(1046, {
              ...options,
              raw: sessionRaw(options.startedAt, 1800.5),
              endedAt: `${options.endedAt}.500`,
              sourceSyncedAt: `${options.endedAt}.501`,
            });
          }
          return source(index + 1000, options);
        }),
        source(1051, { startedAt: startFor(51), endedAt: endFor(51) }),
        source(3051, { startedAt: startFor(52), endedAt: endFor(52), sourceSyncedAt: `${endFor(52)}.001` }),
        source(1052, { startedAt: startFor(52), endedAt: endFor(52) }),
        source(3052, { startedAt: startFor(53), endedAt: endFor(53), sourceSyncedAt: `${endFor(53)}.001` }),
        source(1053, { startedAt: startFor(53), endedAt: endFor(53) }),
        source(3053, { startedAt: startFor(53), endedAt: endFor(53), sourceSyncedAt: `${endFor(53)}.001` }),
        source(1054, { startedAt: startFor(54), endedAt: endFor(54) }),
        source(3054, { startedAt: startFor(54), endedAt: endFor(54) }),
      ],
    });
    await client.insert({
      table: `${database}.activity_sensor_sample`,
      format: "JSONEachRow",
      values: groups.map(({ index }) => ({
        user_id: activityPerformanceUserId,
        activity_id: activityPerformanceId(index),
        refresh_version: 10,
        is_deleted: 0,
      })),
    });
    await client.insert({
      table: `${database}.deduped_sensor`,
      format: "JSONEachRow",
      values: groups.map(({ index }) => ({
        user_id: activityPerformanceUserId,
        recorded_date: startFor(index).slice(0, 10),
        channel: "heart_rate",
        refresh_version: 10,
      })),
    });

    await insertStream({ groupIndex: 41, streamKey: 1, provider: "whoop_ble", startedAt: startFor(41), device: "ble-1", priority: 500, bpm: 130 });
    await insertStream({ groupIndex: 41, streamKey: 2, provider: "fit-file", startedAt: startFor(41), member: 1041, priority: 1, bpm: 140, count: 1 });
    await insertStream({ groupIndex: 42, streamKey: 1, provider: "garmin", startedAt: startFor(42), member: 1042, priority: 100, bpm: 125 });
    await insertStream({ groupIndex: 43, streamKey: 1, provider: "apple-health", startedAt: startFor(43), device: "device-even", priority: 200, bpm: 120, count: 900, stepSeconds: 2 });
    await insertStream({ groupIndex: 43, streamKey: 2, provider: "apple-health", startedAt: startFor(43), device: "device-odd", priority: 200, bpm: 122, count: 900, stepSeconds: 2, offsetMicroseconds: 1_000_000 });
    await insertStream({ groupIndex: 44, streamKey: 1, provider: "oura", startedAt: startFor(44), device: "ring-1", priority: 90, bpm: 128, estimated: true });
    await insertStream({ groupIndex: 45, streamKey: 1, provider: "apple-health", startedAt: startFor(45), device: "conflict-1", priority: 200, bpm: 130 });
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample VALUES (
        toUUID('${sampleId(45, 1, 9_000)}'), toUUID('${activityPerformanceUserId}'),
        toDateTime64('${secondFor(45, 120)}', 6, 'UTC'), 'heart_rate', toDate('2026-09-01'),
        200, 'apple-health', 200, CAST(NULL, 'Nullable(UUID)'), CAST(NULL, 'Nullable(UUID)'), 'conflict-1',
        CAST(NULL, 'Nullable(String)'), 'ambient', 'direct', 0,
        toDateTime64('${startFor(45)}', 9, 'UTC'), toInt64(10))`,
    });
    await insertStream({ groupIndex: 46, streamKey: 1, provider: "apple-health", startedAt: startFor(46), device: "ble-frac", priority: 500, bpm: 132 });
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample VALUES
        (toUUID('${sampleId(46, 1, 9_001)}'), toUUID('${activityPerformanceUserId}'),
          toDateTime64('${endFor(46)}.500', 6, 'UTC'), 'heart_rate', toDate('2026-09-01'),
          132, 'apple-health', 500, CAST(NULL, 'Nullable(UUID)'), CAST(NULL, 'Nullable(UUID)'), 'ble-frac',
          CAST(NULL, 'Nullable(String)'), 'ambient', 'direct', 0,
          toDateTime64('${startFor(46)}', 9, 'UTC'), toInt64(10)),
        (toUUID('${sampleId(46, 1, 9_002)}'), toUUID('${activityPerformanceUserId}'),
          toDateTime64('${endFor(46)}', 6, 'UTC'), 'heart_rate', toDate('2026-09-01'),
          132, 'apple-health', 500, CAST(NULL, 'Nullable(UUID)'), CAST(NULL, 'Nullable(UUID)'), 'ble-frac',
          CAST(NULL, 'Nullable(String)'), 'ambient', 'direct', 0,
          toDateTime64('${startFor(46)}', 9, 'UTC'), toInt64(10))`,
    });
    await insertStream({ groupIndex: 47, streamKey: 1, provider: "apple-health", startedAt: startFor(47), device: "ble-47", priority: 500, bpm: 130 });
    await insertStream({ groupIndex: 48, streamKey: 1, provider: "apple-health", startedAt: startFor(48), device: "ble-48", priority: 500, bpm: 134 });
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample
        SELECT toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(${48 * 1_000_000 + 20_000}
          + toUInt64((toUnixTimestamp64Micro(recorded_at)
            - toUnixTimestamp64Micro(toDateTime64('${startFor(48)}', 6, 'UTC'))) / 1000000)), 12, '0'))),
          user_id, recorded_at, channel, recorded_date, scalar, provider_id, provider_priority,
          member_activity_id, activity_id, device_id, source_external_id, source_type,
          measurement_kind, _peerdb_is_deleted, _peerdb_synced_at, _peerdb_version
        FROM ${database}.sensor_scalar_sample FINAL
        WHERE user_id = toUUID('${activityPerformanceUserId}') AND device_id = 'ble-48'`,
    });
    await insertStream({ groupIndex: 49, streamKey: 1, provider: "apple-health", startedAt: startFor(49), device: "ble-49", priority: 500, bpm: 130 });
    await insertStream({ groupIndex: 55, streamKey: 1, provider: "apple-health", startedAt: startFor(55), device: "foreign-1", priority: 1, bpm: 130, userId: foreignUserId });
    await insertStream({ groupIndex: 56, streamKey: 1, provider: "whoop_ble", startedAt: startFor(56), device: "ble-56", priority: 500, bpm: 131, count: 1799 });
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample VALUES (
        toUUID('${sampleId(56, 1, 9_000)}'), toUUID('${activityPerformanceUserId}'),
        addMicroseconds(toDateTime64('${secondFor(56, 1798)}', 6, 'UTC'), 500000),
        'heart_rate', toDate('2026-09-01'), 131, 'whoop_ble', 500,
        CAST(NULL, 'Nullable(UUID)'), CAST(NULL, 'Nullable(UUID)'), 'ble-56',
        CAST(NULL, 'Nullable(String)'), 'ambient', 'direct', 0,
        toDateTime64('${startFor(56)}', 9, 'UTC'), toInt64(10))`,
    });
  }

  it("scores a complete standalone BLE stream despite a sparse overlapping higher-priority source", async () => {
    expect(row(41, await rows())).toMatchObject({
      member_activity_id: activityPerformanceId(1041),
      started_at: `${startFor(41)}.000000`,
      ended_at: `${endFor(41)}.000000`,
      status: "complete",
      covered_seconds: 1800,
      bpm_seconds: [[130, 1800]],
      is_deleted: 0,
      source_sensor_version: 10,
      sensor_provider_id: "whoop_ble",
      sensor_device_id: "ble-1",
      sensor_member_activity_id: null,
    });
  });

  it("scores a generic attached full recording and keeps its source-member provenance", async () => {
    expect(row(42, await rows())).toMatchObject({
      status: "complete",
      covered_seconds: 1800,
      bpm_seconds: [[125, 1800]],
      sensor_provider_id: "garmin",
      sensor_device_id: null,
      sensor_member_activity_id: activityPerformanceId(1042),
    });
  });

  it("withholds partial, estimated, and conflicting evidence without stitching streams", async () => {
    const all = await rows();
    expect(row(43, all)).toMatchObject({ status: "incomplete_heart_rate", bpm_seconds: [] });
    expect(row(44, all)).toMatchObject({ status: "no_heart_rate", bpm_seconds: [] });
    expect(row(45, all)).toMatchObject({
      status: "incomplete_heart_rate",
      covered_seconds: 1800,
      bpm_seconds: [],
    });
  });

  it("counts complete workout-relative seconds and excludes the finish instant", async () => {
    expect(row(46, await rows())).toMatchObject({
      status: "complete",
      ended_at: `${endFor(46)}.500000`,
      covered_seconds: 1800,
      bpm_seconds: [[132, 1800]],
      sensor_device_id: "ble-frac",
    });
  });

  it("collapses identical duplicate copies into one measured grid", async () => {
    expect(row(48, await rows())).toMatchObject({
      status: "complete",
      covered_seconds: 1800,
      bpm_seconds: [[134, 1800]],
    });
  });

  it("invalidates a surviving sample deletion and tombstones a removed workout source", async () => {
    await client.command({
      query: `INSERT INTO ${database}.sensor_scalar_sample
        SELECT * REPLACE (toInt64(11) AS _peerdb_version, toUInt8(1) AS _peerdb_is_deleted)
        FROM ${database}.sensor_scalar_sample FINAL
        WHERE id = toUUID('${sampleId(47, 1, 120)}')`,
    });
    await client.insert({
      table: `${database}.deduped_sensor`,
      format: "JSONEachRow",
      values: [{ user_id: activityPerformanceUserId, recorded_date: startFor(47).slice(0, 10), channel: "heart_rate", refresh_version: 11 }],
    });
    await build();
    expect(row(47, await rows())).toMatchObject({
      status: "incomplete_heart_rate",
      covered_seconds: 1799,
      bpm_seconds: [],
      source_sensor_version: 11,
      sensor_provider_id: null,
    });
    await client.insert({
      table: `${database}.activity_source_records`,
      format: "JSONEachRow",
      values: [{ ...source(1049, { startedAt: startFor(49), endedAt: endFor(49) }), refresh_version: 3, is_deleted: 1 }],
    });
    await build();
    expect(row(49, await rows())).toMatchObject({ is_deleted: 1, bpm_seconds: [], status: "deleted" });
  });

  it("ranks a usable primary, then identical bounds by stable member order, without combining members", async () => {
    const all = await rows();
    expect(row(51, all)).toMatchObject({ status: "ambiguous_bounds", member_activity_id: null });
    expect(row(52, all)).toMatchObject({ status: "no_heart_rate", member_activity_id: activityPerformanceId(1052) });
    expect(row(53, all)).toMatchObject({ status: "no_heart_rate", member_activity_id: activityPerformanceId(1053) });
    expect(row(54, all)).toMatchObject({ status: "no_heart_rate", member_activity_id: activityPerformanceId(1054) });
  });

  it("withholds workouts without bounds and samples owned by another account", async () => {
    const all = await rows();
    expect(row(50, all)).toMatchObject({ status: "no_workout_bounds", is_deleted: 0, bpm_seconds: [] });
    expect(row(57, all)).toMatchObject({ status: "no_workout_bounds", is_deleted: 0, bpm_seconds: [] });
    expect(row(55, all)).toMatchObject({ status: "no_heart_rate", bpm_seconds: [] });
  });

  it("keeps an extra distinct timestamp in another bucket from filling a missing second", async () => {
    expect(row(56, await rows())).toMatchObject({
      status: "incomplete_heart_rate",
      covered_seconds: 1799,
      bpm_seconds: [],
      sensor_provider_id: null,
    });
  });

  it("emits no rows on a second clean pass", async () => {
    const before = await rows();
    const pending = await client.query({
      query: `SELECT count() AS pending FROM (${modelSql}) SETTINGS max_threads = 1, join_use_nulls = 1, enable_materialized_cte = 1`,
      format: "JSONEachRow",
    });
    const [{ pending: pendingCount }] = z
      .array(z.object({ pending: z.coerce.number() }))
      .parse(await pending.json());
    expect(pendingCount).toBe(0);
    await build();
    const after = await rows();
    expect(after).toHaveLength(before.length);
    expect(after.map(({ refresh_version }) => refresh_version)).toEqual(
      before.map(({ refresh_version }) => refresh_version),
    );
  });
});
