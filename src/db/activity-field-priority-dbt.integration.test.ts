import { randomUUID } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createActivityGroupTypeSql } from "./activity-payload-dbt-source-test-helpers.ts";
import { CLICKHOUSE_DEFAULT_SETTINGS } from "./clickhouse.ts";
import { buildActivitySensorSummaryRowsTableSql } from "./clickhouse-activity-sensor-summary-test-helpers.ts";
import { buildActivityStepCadenceRowsTableSql } from "./clickhouse-activity-step-cadence.ts";
import { buildActivitySummaryRowsTableSql } from "./clickhouse-activity-summary.ts";
import {
  buildPostgresFitnessActivityRawTableStatement,
  buildPostgresFitnessProviderFieldPriorityRawTableStatement,
} from "./clickhouse-raw-tables.ts";
import { readModelSql, renderDbtModelSql } from "./read-model-sql-test-helpers.ts";

const userId = "00000000-0000-0000-0000-000000000001";
const groupId = "30000000-0000-4000-8000-000000000100";
const whoopId = "30000000-0000-4000-8000-000000000101";
const appleId = "30000000-0000-4000-8000-000000000102";
const pelotonId = "30000000-0000-4000-8000-000000000103";
const kayaId = "30000000-0000-4000-8000-000000000104";
const kayaName = "Kaya climbing at Touchstone Great Western Power Company";

interface SourceFixture {
  id: string;
  groupId: string;
  providerId: string;
  canonicalType: string;
  providerType: string;
  name: string | null;
  notes?: string | null;
  priority: number;
  sourceName?: string;
  refreshVersion?: number;
}

describe("dbt merged activity field priorities", () => {
  // Keep fixtures inside dbt's initial lookback window.
  const fixtureDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const database = `activity_field_dbt_${randomUUID().replaceAll("-", "")}`;
  let client: ReturnType<typeof createClient>;

  const runIsolated = async (statement: string): Promise<void> => {
    await client.command({
      query: statement
        .replaceAll("analytics.", `${database}.`)
        .replaceAll("postgres_fitness.", `${database}.`),
    });
  };

  const renderModel = (file: string, incremental: boolean): string => {
    const countsSql =
      file === "deduped_activities.sql"
        ? renderDbtModelSql(readModelSql("activity_member_sensor_counts.sql"), {
            isIncremental: false,
            activityRefreshScoped: false,
          })
            .replaceAll("{{ this }}", `${database}.activity_member_sensor_counts`)
            .replace(/\{\{ ref\('([^']+)'\) \}\}/g, `${database}.$1`)
        : "";
    return renderDbtModelSql(readModelSql(file), {
      isIncremental: incremental,
      activityRefreshScoped: false,
    })
      .replaceAll("{{ initial_lookback_days }}", "120")
      .replaceAll("{{ this }}", `${database}.${file.replace(".sql", "")}`)
      .replace(/\{\{ ref\('([^']+)'\) \}\}/g, `${database}.$1`)
      .replace(`${database}.activity_member_sensor_counts FINAL`, () => `(${countsSql})`)
      .replaceAll("{{ source('postgres_fitness', 'activity') }}", `${database}.activity`)
      .replaceAll(
        "{{ source('activity_catalog', 'activity_group_type') }}",
        `${database}.activity_group_type`,
      )
      .replaceAll(
        "{{ source('postgres_fitness', 'provider_field_priority') }}",
        `${database}.provider_field_priority`,
      )
      .concat("\nSETTINGS join_use_nulls = 1, enable_materialized_cte = 1, max_threads = 1");
  };

  const insertGroupType = async (id: string, canonicalType: string): Promise<void> => {
    await client.insert({
      table: `${database}.activity_group_type`,
      format: "JSONEachRow",
      values: [{ id, user_id: userId, canonical_type: canonicalType, modality: null }],
    });
  };

  const insertSources = async (sources: SourceFixture[]): Promise<void> => {
    await client.insert({
      table: `${database}.activity_source_records`,
      format: "JSONEachRow",
      values: sources.map((source) => ({
        activity_id: source.id,
        group_id: source.groupId,
        provider_id: source.providerId,
        user_id: userId,
        external_id: source.id,
        canonical_type: source.canonicalType,
        provider_type: source.providerType,
        started_at: `${fixtureDate} 18:00:00`,
        ended_at: `${fixtureDate} 19:00:00`,
        source_name: source.sourceName ?? source.providerId,
        name: source.name,
        notes: source.notes ?? null,
        local_time_source: "unknown",
        raw: "{}",
        source_synced_at: `${fixtureDate} 20:00:00`,
        priority: source.priority,
        refresh_version: source.refreshVersion ?? 1,
        is_deleted: 0,
        refreshed_at: `${fixtureDate} 20:00:00`,
      })),
    });
  };

  const refreshDeduped = async (incremental: boolean): Promise<void> => {
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities ${renderModel("deduped_activities.sql", incremental)}`,
    });
  };

  const refreshSummary = async (incremental: boolean): Promise<void> => {
    await client.command({
      query: `INSERT INTO ${database}.activity_summary_rows ${renderModel("activity_summary_rows.sql", incremental)}`,
    });
  };

  const summaryName = async (id: string) => {
    const result = await client.query({
      query: `SELECT name FROM ${database}.activity_summary_rows FINAL
        WHERE activity_id = toUUID('${id}')`,
      format: "JSONEachRow",
    });
    return z.array(z.object({ name: z.string().nullable() })).parse(await result.json());
  };

  const mergedFields = async (id: string) => {
    const result = await client.query({
      query: `SELECT name, notes, provider_id, canonical_type
        FROM ${database}.deduped_activities FINAL
        WHERE activity_id = toUUID('${id}')`,
      format: "JSONEachRow",
    });
    return z
      .array(
        z.object({
          name: z.string().nullable(),
          notes: z.string().nullable(),
          provider_id: z.string(),
          canonical_type: z.string(),
        }),
      )
      .parse(await result.json());
  };

  beforeAll(async () => {
    const url = process.env.CLICKHOUSE_URL;
    if (!url) throw new Error("CLICKHOUSE_URL is required");
    client = createClient({ url, clickhouse_settings: CLICKHOUSE_DEFAULT_SETTINGS });
    await client.command({ query: `CREATE DATABASE ${database}` });
    await runIsolated(buildPostgresFitnessActivityRawTableStatement());
    await runIsolated(buildPostgresFitnessProviderFieldPriorityRawTableStatement());
    await runIsolated(createActivityGroupTypeSql(database));
    await insertGroupType(groupId, "climbing");
    await client.command({
      query: `CREATE TABLE ${database}.activity_source_records (
      activity_id UUID, group_id Nullable(UUID), provider_id Nullable(String),
      user_id Nullable(UUID), external_id Nullable(String), canonical_type Nullable(String),
      provider_type Nullable(String), modality Nullable(String),
      started_at Nullable(DateTime64(6, 'UTC')), ended_at Nullable(DateTime64(6, 'UTC')),
      source_name Nullable(String), name Nullable(String), notes Nullable(String),
      timezone Nullable(String), start_utc_offset_minutes Nullable(Int16),
      end_utc_offset_minutes Nullable(Int16), local_time_source LowCardinality(String),
      raw Nullable(String), source_synced_at Nullable(DateTime64(9, 'UTC')),
      priority Nullable(Int32), refresh_version UInt64, is_deleted UInt8,
      refreshed_at DateTime64(9, 'UTC'))
      ENGINE = ReplacingMergeTree(refresh_version) ORDER BY activity_id`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_sensor (
      user_id UUID, source_activity_id Nullable(UUID), channel String,
      recorded_at DateTime64(9, 'UTC'), recorded_date Date DEFAULT toDate(recorded_at), is_deleted UInt8, refresh_version UInt64)
      ENGINE = ReplacingMergeTree(refresh_version)
      ORDER BY (user_id, recorded_at, channel)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_activities (
      activity_id UUID, provider_id String, user_id UUID, primary_activity_id Nullable(UUID),
      canonical_type String, provider_type String, modality Nullable(String),
      started_at DateTime64(6, 'UTC'), ended_at Nullable(DateTime64(6, 'UTC')),
      source_name Nullable(String), name Nullable(String), notes Nullable(String),
      timezone Nullable(String), start_utc_offset_minutes Nullable(Int16),
      end_utc_offset_minutes Nullable(Int16), local_time_source LowCardinality(String),
      raw Nullable(String), source_synced_at DateTime64(9, 'UTC'),
      source_providers Array(String), source_external_ids Array(Map(String, String)),
      absent_source_external_ids Array(Map(String, String)), member_activity_ids Array(UUID),
      active_member_activity_ids Array(UUID) DEFAULT [],
  representative_activity_id UUID DEFAULT assumeNotNull(primary_activity_id),
  primary_provider_id Nullable(String),
  primary_source_name Nullable(String),
  origin_candidate_member_ids Array(UUID) DEFAULT member_activity_ids,
  origin_evidence Array(Map(String, String)),
      refresh_version UInt64, is_deleted UInt8, refreshed_at DateTime64(9, 'UTC'),
      primary_canonical_type Nullable(String), sensor_replay_at Nullable(DateTime64(9, 'UTC')))
      ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.deduped_activity_members (
      activity_id UUID, user_id UUID, member_activity_id UUID, is_deleted UInt8,
      refresh_version UInt64) ENGINE = ReplacingMergeTree(refresh_version)
      ORDER BY (user_id, member_activity_id)`,
    });
    await runIsolated(buildActivitySensorSummaryRowsTableSql());
    await client.command({
      query: `CREATE TABLE ${database}.activity_location_summary_rows (
      activity_id UUID, user_id UUID, total_distance Nullable(Float64),
      centroid_lat Nullable(Float64), centroid_lng Nullable(Float64),
      activity_source_refresh_version UInt64 DEFAULT 0,
      refresh_version UInt64, is_deleted UInt8, refreshed_at DateTime64(9, 'UTC'))
      ENGINE = ReplacingMergeTree(refresh_version) ORDER BY (user_id, activity_id)`,
    });
    await runIsolated(buildActivityStepCadenceRowsTableSql());
    await runIsolated(buildActivitySummaryRowsTableSql());
    await insertSources([
      {
        id: whoopId,
        groupId,
        providerId: "whoop",
        canonicalType: "climbing",
        providerType: "Rock Climbing",
        name: null,
        priority: 30,
      },
      {
        id: appleId,
        groupId,
        providerId: "apple_health",
        canonicalType: "climbing",
        providerType: "HKWorkoutActivityTypeClimbing",
        name: null,
        priority: 90,
      },
      {
        id: pelotonId,
        groupId,
        providerId: "peloton",
        canonicalType: "cardio",
        providerType: "Cardio",
        name: "41 min 58 sec Cardio: Climbing",
        notes: "Peloton note",
        priority: 20,
      },
      {
        id: kayaId,
        groupId,
        providerId: "kaya",
        canonicalType: "climbing",
        providerType: "rock_climbing",
        name: kayaName,
        notes: "Kaya note",
        priority: 100,
      },
    ]);
    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [
        {
          provider_id: "kaya",
          field_key: "activity.name",
          priority: 0,
          _peerdb_is_deleted: 0,
          _peerdb_version: 1,
        },
      ],
    });
  });

  it.each([
    {
      providerId: "strong-csv",
      sourceName: "Strong",
      canonicalType: "strength",
      name: "Push day",
      expected: "Push day",
    },
    {
      providerId: "apple_health",
      sourceName: "Strong",
      canonicalType: "strength",
      name: "Pull day",
      expected: "Pull day",
    },
    {
      providerId: "apple_health",
      sourceName: "Strong",
      canonicalType: "strength",
      name: null,
      expected: null,
    },
    {
      providerId: "apple_health",
      sourceName: "Strong",
      canonicalType: "strength",
      name: "",
      expected: null,
    },
    {
      providerId: "apple_health",
      sourceName: "Strong",
      canonicalType: "strength",
      name: "   ",
      expected: null,
    },
    {
      providerId: "apple_health",
      sourceName: "Strong",
      canonicalType: "cycling",
      name: "Strong ride",
      expected: "Strong ride",
    },
    {
      providerId: "apple_health",
      sourceName: "Other app",
      canonicalType: "strength",
      name: "Other title",
      expected: "Peloton title",
    },
  ])(
    "selects $expected for $providerId / $sourceName / $canonicalType / $name",
    async ({ providerId, sourceName, canonicalType, name, expected }) => {
      const id = randomUUID();
      await insertGroupType(id, canonicalType);
      await insertSources([
        {
          id: randomUUID(),
          groupId: id,
          providerId,
          canonicalType,
          providerType: canonicalType,
          priority: 100,
          sourceName,
          name,
          notes: "Strong note",
        },
        {
          id: randomUUID(),
          groupId: id,
          providerId: "peloton",
          canonicalType,
          providerType: canonicalType,
          priority: 20,
          name: "Peloton title",
          notes: "Peloton note",
        },
      ]);
      await refreshDeduped(true);
      const rows = await mergedFields(id);
      expect(rows[0]?.name).toBe(expected);
      expect(rows[0]?.notes).toBe("Peloton note");
      await refreshSummary(true);
      expect(await summaryName(id)).toEqual([{ name: expected }]);
    },
  );

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client?.close();
  });

  it("selects Kaya's name while keeping WHOOP canonical metadata and generic notes", async () => {
    await refreshDeduped(false);
    const result = await client.query({
      query: `SELECT name, notes, provider_id, canonical_type,
        arraySort(member_activity_ids) AS member_activity_ids
        FROM ${database}.deduped_activities FINAL
        WHERE activity_id = toUUID('${groupId}')`,
      format: "JSONEachRow",
    });
    const rows = z
      .array(
        z.object({
          name: z.string().nullable(),
          notes: z.string().nullable(),
          provider_id: z.string(),
          canonical_type: z.string(),
          member_activity_ids: z.array(z.string()),
        }),
      )
      .parse(await result.json());
    expect(rows).toEqual([
      {
        name: kayaName,
        notes: "Peloton note",
        provider_id: "whoop",
        canonical_type: "climbing",
        member_activity_ids: [whoopId, appleId, pelotonId, kayaId],
      },
    ]);
  });

  it.each([
    { providerId: "whoop", name: null, expectedName: "Peloton fallback" },
    { providerId: "whoop", name: "", expectedName: "Peloton fallback" },
    { providerId: "whoop", name: "   ", expectedName: "Peloton fallback" },
    { providerId: "kaya", name: null, expectedName: null },
    { providerId: "kaya", name: "", expectedName: null },
    { providerId: "kaya", name: "   ", expectedName: null },
  ])(
    "uses $expectedName for a blank $providerId title ($name)",
    async ({ providerId, name, expectedName }) => {
      const id = randomUUID();
      await insertGroupType(id, "climbing");
      await insertSources([
        {
          id: randomUUID(),
          groupId: id,
          providerId,
          canonicalType: "climbing",
          providerType: "rock_climbing",
          name,
          priority: 100,
        },
        {
          id: randomUUID(),
          groupId: id,
          providerId: "peloton",
          canonicalType: "cardio",
          providerType: "Cardio",
          name: "Peloton fallback",
          priority: 20,
        },
      ]);
      await refreshDeduped(true);
      expect(await mergedFields(id)).toEqual([
        {
          name: expectedName,
          notes: null,
          provider_id: providerId,
          canonical_type: "climbing",
        },
      ]);
    },
  );

  it("skips an empty device name when choosing among named providers", async () => {
    const id = randomUUID();
    await insertGroupType(id, "hiking");
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: "apple_health",
        canonicalType: "hiking",
        providerType: "24",
        sourceName: "Zepp",
        name: "",
        priority: 1,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "peloton",
        canonicalType: "hiking",
        providerType: "hiking",
        name: "232 min 26 sec Outdoor Hiking",
        priority: 20,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "strava",
        canonicalType: "hiking",
        providerType: "Hike",
        name: "Morning Hike",
        priority: 40,
      },
    ]);
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "232 min 26 sec Outdoor Hiking",
        notes: null,
        provider_id: "apple_health",
        canonical_type: "hiking",
      },
    ]);
  });

  it("returns null when every source name is blank", async () => {
    const id = randomUUID();
    await insertGroupType(id, "hiking");
    await insertSources(
      ["", "   ", null].map((name) => ({
        id: randomUUID(),
        groupId: id,
        providerId: "apple_health",
        canonicalType: "hiking",
        providerType: "24",
        name,
        priority: 1,
      })),
    );
    await refreshDeduped(true);
    expect((await mergedFields(id))[0]?.name).toBeNull();
  });

  it("selects notes independently through an arbitrary provider's 64-bit priority", async () => {
    const id = randomUUID();
    await insertGroupType(id, "climbing");
    const noteProvider = `note-${randomUUID()}`;
    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [
        {
          provider_id: noteProvider,
          field_key: "activity.notes",
          priority: -2147483649,
          _peerdb_is_deleted: 0,
          _peerdb_version: 1,
        },
      ],
    });
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: noteProvider,
        canonicalType: "climbing",
        providerType: "Rock Climbing",
        name: null,
        notes: "Route note",
        priority: 100,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "peloton",
        canonicalType: "cardio",
        providerType: "Cardio",
        name: "Peloton name",
        notes: "Peloton note",
        priority: 20,
      },
    ]);
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "Peloton name",
        notes: "Route note",
        provider_id: noteProvider,
        canonical_type: "climbing",
      },
    ]);
  });

  it("falls back to generic device priority without a field rule", async () => {
    const id = randomUUID();
    await insertGroupType(id, "cycling");
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: "apple_health",
        canonicalType: "cycling",
        providerType: "Cycling",
        name: "Device name",
        notes: "Device note",
        sourceName: "Wahoo TICKR X",
        priority: 5,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "peloton",
        canonicalType: "cardio",
        providerType: "Cardio",
        name: "Peloton name",
        notes: "Peloton note",
        priority: 20,
      },
    ]);
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "Device name",
        notes: "Device note",
        provider_id: "apple_health",
        canonical_type: "cycling",
      },
    ]);
  });

  it("lets the name rule beat generic device priority for that field only", async () => {
    const id = randomUUID();
    await insertGroupType(id, "climbing");
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: "apple_health",
        canonicalType: "climbing",
        providerType: "Rock Climbing",
        name: "Device name",
        notes: "Device note",
        sourceName: "Wahoo TICKR X",
        priority: 5,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "kaya",
        canonicalType: "climbing",
        providerType: "rock_climbing",
        name: "Kaya route",
        notes: "Kaya note",
        priority: 100,
      },
    ]);
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "Kaya route",
        notes: "Device note",
        provider_id: "apple_health",
        canonical_type: "climbing",
      },
    ]);
  });

  it("breaks equal field-priority ties by source activity ID", async () => {
    const id = randomUUID();
    await insertGroupType(id, "walking");
    const firstId = randomUUID();
    const secondId = randomUUID();
    const lowerId = firstId < secondId ? firstId : secondId;
    const higherId = firstId < secondId ? secondId : firstId;
    const providerA = `tie-a-${randomUUID()}`;
    const providerB = `tie-b-${randomUUID()}`;
    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [providerA, providerB].map((providerId) => ({
        provider_id: providerId,
        field_key: "activity.name",
        priority: 0,
        _peerdb_is_deleted: 0,
        _peerdb_version: 1,
      })),
    });
    await insertSources([
      {
        id: higherId,
        groupId: id,
        providerId: providerA,
        canonicalType: "walking",
        providerType: "Walking",
        name: "Higher ID",
        priority: 70,
      },
      {
        id: lowerId,
        groupId: id,
        providerId: providerB,
        canonicalType: "walking",
        providerType: "Walking",
        name: "Lower ID",
        priority: 80,
      },
    ]);
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "Lower ID",
        notes: null,
        provider_id: providerA,
        canonical_type: "walking",
      },
    ]);
  });

  it("keeps an unrelated group's generic name and canonical type", async () => {
    const id = randomUUID();
    await insertGroupType(id, "cycling");
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: "whoop",
        canonicalType: "cycling",
        providerType: "Cycling",
        name: null,
        priority: 30,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "peloton",
        canonicalType: "cardio",
        providerType: "Cardio",
        name: "Morning ride",
        priority: 20,
      },
    ]);
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "Morning ride",
        notes: null,
        provider_id: "whoop",
        canonical_type: "cycling",
      },
    ]);
  });

  it("ignores a tombstoned rule and restores generic priority", async () => {
    const id = randomUUID();
    await insertGroupType(id, "climbing");
    const provider = `deleted-${randomUUID()}`;
    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [
        {
          provider_id: provider,
          field_key: "activity.name",
          priority: 0,
          _peerdb_is_deleted: 0,
          _peerdb_version: 1,
        },
      ],
    });
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: provider,
        canonicalType: "climbing",
        providerType: "Rock Climbing",
        name: "Preferred name",
        priority: 100,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "peloton",
        canonicalType: "cardio",
        providerType: "Cardio",
        name: "Generic name",
        priority: 20,
      },
    ]);
    await refreshDeduped(true);
    expect((await mergedFields(id))[0]?.name).toBe("Preferred name");
    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [
        {
          provider_id: provider,
          field_key: "activity.name",
          priority: 0,
          _peerdb_is_deleted: 1,
          _peerdb_version: 2,
        },
      ],
    });
    await refreshDeduped(true);
    expect(await mergedFields(id)).toEqual([
      {
        name: "Generic name",
        notes: null,
        provider_id: provider,
        canonical_type: "climbing",
      },
    ]);
  });

  it("refreshes the merged row and summary when a field priority changes", async () => {
    const id = randomUUID();
    await insertGroupType(id, "climbing");
    const provider = `field-priority-${id}`;
    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [
        {
          provider_id: provider,
          field_key: "activity.name",
          priority: 10,
          _peerdb_is_deleted: 0,
          _peerdb_version: 1,
        },
      ],
    });
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: "whoop",
        canonicalType: "climbing",
        providerType: "Rock Climbing",
        name: null,
        priority: 30,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: "peloton",
        canonicalType: "cardio",
        providerType: "Cardio",
        name: "Peloton title",
        priority: 20,
      },
      {
        id: randomUUID(),
        groupId: id,
        providerId: provider,
        canonicalType: "climbing",
        providerType: "rock_climbing",
        name: "Preferred title",
        priority: 100,
      },
    ]);
    await refreshDeduped(true);
    await refreshSummary(false);
    expect((await mergedFields(id))[0]?.name).toBe("Preferred title");
    expect(await summaryName(id)).toEqual([{ name: "Preferred title" }]);

    await client.insert({
      table: `${database}.provider_field_priority`,
      format: "JSONEachRow",
      values: [
        {
          provider_id: provider,
          field_key: "activity.name",
          priority: 50,
          _peerdb_is_deleted: 0,
          _peerdb_version: 2,
        },
      ],
    });
    await refreshDeduped(true);
    expect((await mergedFields(id))[0]?.name).toBe("Peloton title");
    await refreshSummary(true);
    expect(await summaryName(id)).toEqual([{ name: "Peloton title" }]);
  });

  it("clears a previously materialized title when the primary source title becomes null", async () => {
    const id = randomUUID();
    await insertGroupType(id, "running");
    const source = {
      id: randomUUID(),
      groupId: id,
      providerId: "apple_health",
      canonicalType: "running",
      providerType: "HKWorkoutActivityTypeRunning",
      sourceName: "Asher’s Apple Watch",
      priority: 90,
    };
    await insertSources([{ ...source, name: "40 min 58 sec Walking" }]);
    await refreshDeduped(true);
    const canonicalVersionResult = await client.query({
      query: `SELECT toString(refresh_version) AS version FROM ${database}.deduped_activities FINAL
              WHERE activity_id = toUUID('${id}')`,
      format: "JSONEachRow",
    });
    const [canonicalVersionRow] = await canonicalVersionResult.json<{ version: string }>();
    const canonicalVersion = canonicalVersionRow?.version ?? "0";
    await client.insert({
      table: `${database}.activity_sensor_summary_rows`,
      format: "JSONEachRow",
      values: [
        {
          activity_id: id,
          user_id: userId,
          avg_hr: 128,
          max_hr: 167,
          sample_count: 30,
          source_refresh_version: 1,
          activity_source_refresh_version: canonicalVersion,
          refresh_version: 1,
          is_deleted: 0,
          refreshed_at: `${fixtureDate} 20:00:00`,
        },
      ],
    });
    await refreshSummary(false);
    expect(await summaryName(id)).toEqual([{ name: "40 min 58 sec Walking" }]);

    await insertSources([{ ...source, name: null, refreshVersion: 2 }]);
    await refreshDeduped(true);
    expect((await mergedFields(id))[0]?.name).toBeNull();
    const updatedVersionResult = await client.query({
      query: `SELECT toString(refresh_version) AS version FROM ${database}.deduped_activities FINAL
              WHERE activity_id = toUUID('${id}')`,
      format: "JSONEachRow",
    });
    const [updatedVersionRow] = await updatedVersionResult.json<{ version: string }>();
    const updatedVersion = updatedVersionRow?.version ?? canonicalVersion;
    await client.insert({
      table: `${database}.activity_sensor_summary_rows`,
      format: "JSONEachRow",
      values: [
        {
          activity_id: id,
          user_id: userId,
          avg_hr: 128,
          max_hr: 167,
          sample_count: 30,
          source_refresh_version: 1,
          activity_source_refresh_version: updatedVersion,
          refresh_version: 2,
          is_deleted: 0,
          refreshed_at: `${fixtureDate} 20:01:00`,
        },
      ],
    });
    await refreshSummary(true);

    const result = await client.query({
      query: `SELECT name, canonical_type, avg_hr, max_hr, sample_count, is_deleted
        FROM ${database}.activity_summary_rows FINAL
        WHERE activity_id = toUUID('${id}')`,
      format: "JSONEachRow",
    });
    const rows = z
      .array(
        z.object({
          name: z.string().nullable(),
          canonical_type: z.string().nullable(),
          avg_hr: z.number().nullable(),
          max_hr: z.number().nullable(),
          sample_count: z.coerce.number().nullable(),
          is_deleted: z.number(),
        }),
      )
      .parse(await result.json());
    expect(rows).toEqual([
      {
        name: null,
        canonical_type: "running",
        avg_hr: 128,
        max_hr: 167,
        sample_count: 30,
        is_deleted: 0,
      },
    ]);
  });

  it("retains the last title on a tombstone when current activity metadata is absent", async () => {
    const id = randomUUID();
    await insertGroupType(id, "running");
    await insertSources([
      {
        id: randomUUID(),
        groupId: id,
        providerId: "apple_health",
        canonicalType: "running",
        providerType: "HKWorkoutActivityTypeRunning",
        sourceName: "Asher’s Apple Watch",
        name: "Morning Run",
        priority: 90,
      },
    ]);
    await refreshDeduped(true);
    await refreshSummary(false);
    expect(await summaryName(id)).toEqual([{ name: "Morning Run" }]);

    await client.command({
      query: `INSERT INTO ${database}.deduped_activities
        SELECT * REPLACE (refresh_version + 1 AS refresh_version, 1 AS is_deleted)
        FROM ${database}.deduped_activities FINAL
        WHERE activity_id = toUUID('${id}')`,
    });
    await refreshSummary(true);

    const result = await client.query({
      query: `SELECT name, is_deleted FROM ${database}.activity_summary_rows FINAL
        WHERE activity_id = toUUID('${id}')`,
      format: "JSONEachRow",
    });
    const rows = z
      .array(z.object({ name: z.string().nullable(), is_deleted: z.number() }))
      .parse(await result.json());
    expect(rows).toEqual([{ name: "Morning Run", is_deleted: 1 }]);
  });
});
