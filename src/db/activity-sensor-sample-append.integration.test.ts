import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createActivitySensorSampleSql,
  createDedupedActivitiesSql,
  createDedupedSensorSql,
  movedMemberId,
  oldGroupId,
  retainedMemberId,
  runDbtBatch,
  sampleRowSchema,
  seedSensorFixture,
  unrelatedGroupId,
  unrelatedMemberId,
  userId,
} from "./activity-payload-dbt-microbatch-test-helpers.ts";
import { createSensorScalarSampleSql } from "./activity-payload-dbt-source-test-helpers.ts";
import {
  groupId,
  seedSpecificActivityTypeFixture,
  testUserId,
} from "./deduped-activities-test-helpers.ts";

describe("activity sensor sample append reconciliation", () => {
  const database = `activity_sensor_append_${randomBytes(6).toString("hex")}`;
  let client: ReturnType<typeof createClient>;
  let artifactDirectory: string;

  beforeAll(async () => {
    const clickHouseUrl = process.env.CLICKHOUSE_URL?.trim();
    if (!clickHouseUrl) throw new Error("CLICKHOUSE_URL is required for sensor append tests");
    client = createClient({ url: clickHouseUrl });
    artifactDirectory = await mkdtemp(join(tmpdir(), "activity-sensor-append-"));
  });

  afterAll(async () => {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.close();
    await rm(artifactDirectory, { recursive: true, force: true });
  });

  it("publishes classification changes without rewriting historical sensor samples", async () => {
    await seedSpecificActivityTypeFixture(client, database);
    await client.command({ query: `DROP TABLE ${database}.deduped_activities SYNC` });
    await client.command({
      query: `RENAME TABLE ${database}.source_activity TO ${database}.activity`,
    });
    await client.command({ query: `DROP TABLE ${database}.deduped_sensor SYNC` });
    await client.command({ query: createDedupedSensorSql(database) });
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, provider_id,
         refresh_version, refreshed_at) VALUES
        ('${testUserId}', '2026-07-05 16:05:00', '2026-07-05', 'heart_rate', 120, 'whoop',
         1, '2026-07-05 17:02:00')`,
    });
    const readGroup = async () => {
      const result = await client.query({
        query: `SELECT canonical_type, toString(refresh_version) AS version,
          toString(refreshed_at) AS refreshed_at, toString(sensor_replay_at) AS sensor_replay_at,
          toTypeName(groups.sensor_replay_at) AS sensor_replay_type
          FROM ${database}.deduped_activities AS groups FINAL`,
        format: "JSONEachRow",
      });
      return z
        .tuple([
          z.object({
            canonical_type: z.string(),
            version: z.string(),
            refreshed_at: z.string(),
            sensor_replay_at: z.string().nullable(),
            sensor_replay_type: z.string(),
          }),
        ])
        .parse(await result.json())[0];
    };
    const readSamples = async () => {
      const result = await client.query({
        query: `SELECT * REPLACE(toString(refresh_version) AS refresh_version)
          FROM ${database}.activity_sensor_sample FINAL ORDER BY activity_id, recorded_at`,
        format: "JSONEachRow",
      });
      return result.json();
    };

    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_sensor_sample"],
      "2026-07-05",
      "2026-07-06",
    );
    const freshGroup = await readGroup();
    expect(freshGroup.sensor_replay_type).toBe("Nullable(DateTime64(9, 'UTC'))");
    expect(freshGroup.sensor_replay_at).toBe(freshGroup.refreshed_at);
    await client.command({
      query: `ALTER TABLE ${database}.deduped_activities
        UPDATE refreshed_at = '2026-07-05 17:03:00', sensor_replay_at = NULL
        WHERE 1 SETTINGS mutations_sync=2`,
    });
    const priorGroup = await readGroup();
    const published = await readSamples();
    expect(published).toEqual([expect.objectContaining({ activity_id: groupId, scalar: 120 })]);
    await client.command({ query: `TRUNCATE TABLE ${database}.activity_group_type` });
    await client.insert({
      table: `${database}.activity_group_type`,
      format: "JSONEachRow",
      values: [{ id: groupId, user_id: testUserId, canonical_type: "climbing", modality: null }],
    });

    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities"],
      "2026-07-05",
      "2026-07-06",
    );
    const reclassified = await readGroup();
    expect(priorGroup.canonical_type).toBe("cycling");
    expect(reclassified.canonical_type).toBe("climbing");
    expect(BigInt(reclassified.version)).toBeGreaterThan(BigInt(priorGroup.version));
    expect(reclassified.refreshed_at > priorGroup.refreshed_at).toBe(true);
    expect(reclassified.sensor_replay_at).toBe(priorGroup.refreshed_at);
    const replayDay = reclassified.refreshed_at.slice(0, 10);
    const replayEnd = new Date(Date.parse(replayDay) + 86_400_000).toISOString().slice(0, 10);
    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      replayDay,
      replayEnd,
    );
    expect(await readSamples()).toEqual(published);
    await client.command({ query: "SYSTEM FLUSH LOGS query_log, processors_profile_log" });
    const replayProfile = await client.query({
      query: `SELECT toUInt32(count()) AS stages, toUInt32(sum(input_rows)) AS keys
        FROM system.processors_profile_log
        WHERE name = 'MaterializingCTETransform'
          AND plan_step_description = 'Materializing CTE: activity_replay_keys'
          AND query_id = (
            SELECT query_id FROM system.query_log
            WHERE type = 'QueryFinish' AND query_kind = 'Insert'
              AND has(tables, '${database}.activity_sensor_sample')
              AND position(query, 'model.dofek_analytics.activity_sensor_sample') > 0
            ORDER BY event_time_microseconds DESC LIMIT 1
          )`,
      format: "JSONEachRow",
    });
    expect(await replayProfile.json()).toEqual([{ stages: 1, keys: 0 }]);
    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts", "deduped_activities", "activity_sensor_sample"],
      replayDay,
      replayEnd,
    );
    expect(await readGroup()).toEqual(reclassified);
    expect(await readSamples()).toEqual(published);
  }, 120_000);

  it("replays a seeded predecessor without moving published freshness backward", async () => {
    await seedSensorFixture(client, database);
    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-04",
      "2026-09-05",
    );
    const publishedFreshness = "2026-09-08 12:00:00.000000000";
    await client.command({
      query: `ALTER TABLE ${database}.activity_sensor_sample UPDATE refreshed_at = {publishedFreshness:DateTime64(9, 'UTC')}
        WHERE activity_id = '${oldGroupId}' SETTINGS mutations_sync=2`,
      query_params: { publishedFreshness },
    });
    await client.command({
      query: `ALTER TABLE ${database}.deduped_activities
        UPDATE sensor_replay_at = '2026-09-07 12:00:00', refreshed_at = '2026-09-09 12:00:00'
        WHERE activity_id = '${oldGroupId}' SETTINGS mutations_sync=2`,
    });
    const replay = () =>
      runDbtBatch(
        database,
        artifactDirectory,
        ["activity_sensor_sample"],
        "2026-09-07",
        "2026-09-08",
      );
    const readSample = async () => {
      const result = await client.query({
        query: `SELECT scalar, toString(refresh_version) AS version, toString(refreshed_at) AS refreshed_at
          FROM ${database}.activity_sensor_sample FINAL WHERE activity_id = '${oldGroupId}'`,
        format: "JSONEachRow",
      });
      return z
        .tuple([z.object({ scalar: z.number(), version: z.string(), refreshed_at: z.string() })])
        .parse(await result.json())[0];
    };
    const published = await readSample();
    expect(published).toMatchObject({ scalar: 100, refreshed_at: publishedFreshness });
    await replay();
    expect(await readSample()).toEqual(published);

    // This revision is outside the daily input window. Only the seeded group replay sees it.
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, source_activity_id,
         refresh_version, refreshed_at) VALUES
        ('${userId}', '2026-09-04 10:30:00', '2026-09-04', 'heart_rate', 130, '${movedMemberId}',
         2, '2026-09-04 12:00:00')`,
    });
    await replay();
    const updated = await readSample();
    expect(updated).toMatchObject({ scalar: 130, refreshed_at: publishedFreshness });
    expect(BigInt(updated.version)).toBeGreaterThan(BigInt(published.version));
    await replay();
    expect(await readSample()).toEqual(updated);
  }, 120_000);

  it("retains mergeable projected versions when a bounded sensor batch is replayed", async () => {
    await seedSensorFixture(client, database);
    const build = () =>
      runDbtBatch(
        database,
        artifactDirectory,
        ["activity_sensor_sample"],
        "2026-09-04",
        "2026-09-05",
      );
    await build();
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
          (user_id, recorded_at, recorded_date, channel, scalar, source_activity_id,
           refresh_version, is_deleted, refreshed_at) VALUES
          ('${userId}', toDateTime64('2026-09-04 10:30:00', 9, 'UTC'),
           toDate('2026-09-04'), 'heart_rate', 150, '${movedMemberId}', 2, 0,
           toDateTime64('2026-09-04 13:00:00', 9, 'UTC'))`,
    });
    await build();

    const parts = await client.query({
      query: `SELECT projections FROM system.parts
          WHERE database = '${database}' AND table = 'activity_sensor_sample' AND active`,
      format: "JSONEachRow",
    });
    const partRows = z
      .array(z.object({ projections: z.array(z.string()) }))
      .parse(await parts.json());
    expect(partRows.length).toBeGreaterThan(0);
    for (const part of partRows) {
      expect(part.projections).toContain("by_activity_source_refresh_version");
    }

    const current = await client.query({
      query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted
        FROM ${database}.activity_sensor_sample FINAL ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    expect(await current.json()).toEqual([{ activity_id: oldGroupId, scalar: 150, is_deleted: 0 }]);

    await client.command({
      query: `OPTIMIZE TABLE ${database}.activity_sensor_sample FINAL`,
    });
    const merged = await client.query({
      query: `SELECT toUInt32(count()) AS parts FROM system.parts
        WHERE database = '${database}' AND table = 'activity_sensor_sample' AND active`,
      format: "JSONEachRow",
    });
    expect(await merged.json()).toEqual([{ parts: 1 }]);
  }, 120_000);

  it("builds multiple historical daily batches and retracts a later deleted sample", async () => {
    await seedSensorFixture(client, database);
    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-04",
      "2026-09-06",
    );
    const historical = await client.query({
      query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted
        FROM ${database}.activity_sensor_sample FINAL ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    expect(await historical.json()).toEqual([
      { activity_id: oldGroupId, scalar: 100, is_deleted: 0 },
      { activity_id: unrelatedGroupId, scalar: 120, is_deleted: 0 },
    ]);

    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, source_activity_id,
         refresh_version, is_deleted, refreshed_at) VALUES
        ('${userId}', toDateTime64('2026-09-04 10:30:00', 9, 'UTC'), toDate('2026-09-04'),
         'heart_rate', 100, '${movedMemberId}', 2, 1,
         toDateTime64('2026-09-07 12:00:00', 9, 'UTC'))`,
    });
    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-07",
      "2026-09-08",
    );
    const retracted = await client.query({
      query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted
        FROM ${database}.activity_sensor_sample FINAL ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    expect(await retracted.json()).toEqual([
      { activity_id: oldGroupId, scalar: 100, is_deleted: 1 },
      { activity_id: unrelatedGroupId, scalar: 120, is_deleted: 0 },
    ]);
  }, 120_000);

  it("retracts and restores published samples after membership-only changes", async () => {
    await seedSensorFixture(client, database);
    const build = (start: string, end: string) =>
      runDbtBatch(database, artifactDirectory, ["activity_sensor_sample"], start, end);
    const sampleSchema = z.object({
      activity_id: z.string(),
      scalar: z.number(),
      is_deleted: z.union([z.literal(0), z.literal(1)]),
      version: z.string(),
      refreshed_at: z.string(),
    });
    const readSamples = async () => {
      const result = await client.query({
        query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted,
          toString(refresh_version) AS version, toString(refreshed_at) AS refreshed_at
          FROM ${database}.activity_sensor_sample FINAL`,
        format: "JSONEachRow",
      });
      return new Map(
        z
          .array(sampleSchema)
          .parse(await result.json())
          .map((row) => [row.activity_id, row]),
      );
    };
    const updateMembers = (day: string, version: number, activeMembers: readonly string[]) =>
      client.command({
        query: `INSERT INTO ${database}.deduped_activities VALUES
          ('${oldGroupId}', '${userId}', '2026-09-04 10:00:00',
           '2026-09-04 11:00:00', '2026-09-04 12:00:00',
           ['${movedMemberId}', '${retainedMemberId}'], {activeMembers:Array(UUID)},
           {version:UInt64}, 0, {refreshedAt:DateTime64(9, 'UTC')}, NULL, {refreshedAt:DateTime64(9, 'UTC')})`,
        query_params: { activeMembers, version, refreshedAt: `${day} 12:00:00` },
      });

    await build("2026-09-04", "2026-09-06");
    const initial = await readSamples();
    expect(initial.get(oldGroupId)).toMatchObject({ scalar: 100, is_deleted: 0 });
    expect(initial.get(unrelatedGroupId)).toMatchObject({ scalar: 120, is_deleted: 0 });

    await updateMembers("2026-09-07", 2, [retainedMemberId]);
    await build("2026-09-07", "2026-09-08");
    const removed = await readSamples();
    expect(removed.get(oldGroupId)).toMatchObject({
      scalar: 100,
      is_deleted: 1,
      refreshed_at: "2026-09-07 12:00:00.000000000",
    });
    expect(removed.get(unrelatedGroupId)).toEqual(initial.get(unrelatedGroupId));

    // Inlining batch_samples alone expands this replay to eight read steps.
    await client.command({ query: "SYSTEM FLUSH LOGS query_log, processors_profile_log" });
    const profileQuery = await client.query({
      query: `
        SELECT toUInt32(uniqExact(plan_step)) AS scanSteps
        FROM system.processors_profile_log
        WHERE plan_step_name = 'ReadFromMergeTree'
          AND plan_step_description IN ({table_name:String}, {deduped_table_name:String})
          AND startsWith(name, 'MergeTreeSelect')
          AND query_id = (
            SELECT query_id
            FROM system.query_log
            WHERE type = 'QueryFinish'
              AND has(tables, {table_name:String})
              AND query_kind = 'Insert'
              AND position(query, 'model.dofek_analytics.activity_sensor_sample') > 0
            ORDER BY event_time_microseconds DESC
            LIMIT 1
          )
      `,
      query_params: {
        table_name: `${database}.activity_sensor_sample`,
        deduped_table_name: `${database}.deduped_sensor`,
      },
      format: "JSONEachRow",
    });
    const [{ scanSteps }] = z
      .tuple([z.object({ scanSteps: z.number().int().positive() })])
      .parse(await profileQuery.json());
    expect(scanSteps).toBeLessThan(8);

    await updateMembers("2026-09-08", 3, [movedMemberId, retainedMemberId]);
    await build("2026-09-08", "2026-09-09");
    const restored = await readSamples();
    expect(restored.get(oldGroupId)).toMatchObject({
      scalar: 100,
      is_deleted: 0,
      refreshed_at: "2026-09-08 12:00:00.000000000",
    });
    expect(restored.get(unrelatedGroupId)).toEqual(initial.get(unrelatedGroupId));

    await build("2026-09-08", "2026-09-09");
    expect(await readSamples()).toEqual(restored);
  }, 120_000);

  it("keeps the bounded sensor version for unchanged groups sharing a replay key", async () => {
    await seedSensorFixture(client, database);
    const build = (start: string, end: string) =>
      runDbtBatch(database, artifactDirectory, ["activity_sensor_sample"], start, end);
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities VALUES
        ('${unrelatedGroupId}', '${userId}', '2026-09-04 10:00:00', '2026-09-04 11:00:00',
         '2026-09-04 12:00:00', [], [], 2, 0, '2026-09-04 12:00:00', NULL, NULL)`,
    });
    // Keep historical versions in distinct parts so dbt can read the earlier event window.
    await client.command({ query: `SYSTEM STOP MERGES ${database}.deduped_sensor` });
    const insertAmbientSample = (day: string, version: number, scalar: number, deleted: number) =>
      client.command({
        query: `INSERT INTO ${database}.deduped_sensor
          (user_id, recorded_at, recorded_date, channel, scalar, refresh_version, is_deleted, refreshed_at)
          VALUES ('${userId}', '2026-09-04 10:45:00', '2026-09-04',
            'power', {scalar:Float64}, {version:UInt64}, {deleted:UInt8},
            {refreshedAt:DateTime64(9, 'UTC')})`,
        query_params: { scalar, version, deleted, refreshedAt: `${day} 13:00:00` },
      });
    await insertAmbientSample("2026-09-04", 1, 100, 0);
    await build("2026-09-04", "2026-09-05");
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities VALUES
        ('${oldGroupId}', '${userId}', '2026-09-04 10:00:00', '2026-09-04 11:00:00',
         '2026-09-04 12:00:00', ['${movedMemberId}', '${retainedMemberId}'],
         ['${movedMemberId}', '${retainedMemberId}'], 2, 0, '2026-09-07 12:00:00', NULL, NULL)`,
    });
    await insertAmbientSample("2026-09-07", 2, 150, 0);
    await insertAmbientSample("2026-09-08", 3, 150, 1);

    await build("2026-09-07", "2026-09-08");
    const result = await client.query({
      query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted
        FROM ${database}.activity_sensor_sample FINAL WHERE channel = 'power' ORDER BY activity_id`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      { activity_id: oldGroupId, scalar: 100, is_deleted: 1 },
      { activity_id: unrelatedGroupId, scalar: 150, is_deleted: 0 },
    ]);
  }, 120_000);

  // Two groups share one unlinked daily sensor key. Both published rows carry a
  // null replay ID, so the stale-row join sees them as not distinct.
  it.each(["full", "scoped"] as const)(
    "tombstones every matching group sharing a daily sensor key (%s)",
    async (mode) => {
      await seedSensorFixture(client, database);
      // Move the unrelated group into the seeded old group's September 4 window
      // at a higher version, keeping its seeded membership.
      await client.command({
        query: `INSERT INTO ${database}.deduped_activities VALUES
          ('${unrelatedGroupId}', '${userId}', '2026-09-04 10:00:00', '2026-09-04 11:00:00',
           '2026-09-04 12:00:00', ['${unrelatedMemberId}'], ['${unrelatedMemberId}'], 2, 0,
           '2026-09-04 12:00:00', NULL, NULL)`,
      });
      const insertAmbientSample = (day: string, version: number, deleted: number) =>
        client.command({
          query: `INSERT INTO ${database}.deduped_sensor
            (user_id, recorded_at, recorded_date, channel, scalar, refresh_version, is_deleted, refreshed_at)
            VALUES ('${userId}', '2026-09-04 10:45:00', '2026-09-04',
              'power', 100, {version:UInt64}, {deleted:UInt8},
              {refreshedAt:DateTime64(9, 'UTC')})`,
          query_params: { version, deleted, refreshedAt: `${day} 13:00:00` },
        });
      const readPowerRows = async () => {
        const result = await client.query({
          query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted
            FROM ${database}.activity_sensor_sample FINAL
            WHERE channel = 'power' ORDER BY activity_id`,
          format: "JSONEachRow",
        });
        return z.array(sampleRowSchema).parse(await result.json());
      };

      await insertAmbientSample("2026-09-04", 1, 0);
      await runDbtBatch(
        database,
        artifactDirectory,
        ["activity_sensor_sample"],
        "2026-09-04",
        "2026-09-05",
      );
      expect(await readPowerRows()).toEqual([
        { activity_id: oldGroupId, scalar: 100, is_deleted: 0 },
        { activity_id: unrelatedGroupId, scalar: 100, is_deleted: 0 },
      ]);

      await insertAmbientSample("2026-09-07", 2, 1);
      const build = (activityIds?: readonly string[]) =>
        runDbtBatch(
          database,
          artifactDirectory,
          ["activity_sensor_sample"],
          "2026-09-07",
          "2026-09-08",
          activityIds,
        );

      if (mode === "full") {
        await build();
      } else {
        await build([oldGroupId]);
        expect(await readPowerRows()).toEqual([
          { activity_id: oldGroupId, scalar: 100, is_deleted: 1 },
          { activity_id: unrelatedGroupId, scalar: 100, is_deleted: 0 },
        ]);
        await build([unrelatedGroupId]);
      }
      expect(await readPowerRows()).toEqual([
        { activity_id: oldGroupId, scalar: 100, is_deleted: 1 },
        { activity_id: unrelatedGroupId, scalar: 100, is_deleted: 1 },
      ]);
    },
    120_000,
  );

  it("bounds same-user joins during unscoped stale sample reconciliation", async () => {
    const groupCount = 512;
    const samplesPerGroup = 128;
    const dailySamples = 67_000;
    const publishedSamples = groupCount * samplesPerGroup;
    const recordedDate = `toDate('2016-01-01') + toInt32(intDiv(number, ${samplesPerGroup}))`;
    const recordedAt = `toDateTime64(${recordedDate}, 9, 'UTC') + INTERVAL 10 HOUR
      + toIntervalSecond(number % ${samplesPerGroup})`;
    const priorFreshness = "toDateTime64('2026-09-06 12:00:00', 9, 'UTC')";
    const batchFreshness = "toDateTime64('2026-09-07 12:00:00', 9, 'UTC')";

    for (const query of [
      `DROP DATABASE IF EXISTS ${database} SYNC`,
      `CREATE DATABASE ${database}`,
      createDedupedActivitiesSql(database),
      createDedupedSensorSql(database),
      createSensorScalarSampleSql(database),
      createActivitySensorSampleSql(database),
      `INSERT INTO ${database}.deduped_activities
        SELECT reinterpretAsUUID(toUInt128(number + 10000)), toUUID('${userId}'),
          toDateTime64(toDate('2016-01-01') + toInt32(number), 6, 'UTC') + INTERVAL 10 HOUR AS started,
          started + INTERVAL 1 HOUR, ${priorFreshness}, [], [], 1, 0, ${priorFreshness}, NULL, NULL
        FROM numbers(${groupCount})`,
      `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, provider_id, refresh_version, is_deleted, refreshed_at)
        SELECT toUUID('${userId}'), ${recordedAt}, ${recordedDate}, 'power', 110 + number % 11,
          'synthetic', 2, toUInt8(number % 10 = 0), ${batchFreshness}
        FROM numbers(${dailySamples})`,
      `INSERT INTO ${database}.sensor_scalar_sample
        (id, user_id, recorded_at, recorded_date, channel, provider_id, measurement_kind, scalar,
          provider_priority, _peerdb_synced_at, _peerdb_is_deleted, _peerdb_version)
        SELECT reinterpretAsUUID(toUInt128(number * 3 + revision + 1000000)), toUUID('${userId}'),
          ${recordedAt}, ${recordedDate}, 'power', 'synthetic', 'measured', 110 + number % 11,
          revision, ${batchFreshness}, toUInt8(number % 10 = 0), 1
        FROM numbers(${dailySamples}) ARRAY JOIN [1, 2, 3] AS revision`,
      `INSERT INTO ${database}.activity_sensor_sample
        (activity_id, user_id, recorded_at, recorded_date, channel, scalar, provider_id,
          refresh_version, is_deleted, refreshed_at)
        SELECT reinterpretAsUUID(toUInt128(intDiv(number, ${samplesPerGroup}) + 10000)),
          toUUID('${userId}'), ${recordedAt}, ${recordedDate}, 'power', 100, 'synthetic',
          1, 0, ${priorFreshness}
        FROM numbers(${publishedSamples})`,
    ]) {
      await client.command({ query });
    }

    await runDbtBatch(
      database,
      artifactDirectory,
      ["activity_sensor_sample"],
      "2026-09-07",
      "2026-09-08",
    );

    const servingRows = await client.query({
      query: `SELECT toUInt32(count()) AS samples,
          toUInt32(countIf(is_deleted = 1 AND scalar = 100)) AS tombstones,
          toUInt32(countIf(is_deleted = 0 AND scalar BETWEEN 110 AND 120)) AS updated
        FROM ${database}.activity_sensor_sample FINAL`,
      format: "JSONEachRow",
    });
    expect(await servingRows.json()).toEqual([
      { samples: 65_536, tombstones: 6_554, updated: 58_982 },
    ]);

    const sampledKeys = await client.query({
      query: `SELECT toString(activity_id) AS activity_id, scalar, is_deleted
        FROM ${database}.activity_sensor_sample FINAL
        WHERE recorded_at IN (
          toDateTime64('2016-01-01 10:00:00', 9, 'UTC'),
          toDateTime64('2016-01-01 10:00:01', 9, 'UTC'),
          toDateTime64('2016-01-02 10:00:00', 9, 'UTC'),
          toDateTime64('2016-01-02 10:00:02', 9, 'UTC')
        )
        ORDER BY recorded_at`,
      format: "JSONEachRow",
    });
    expect(z.array(sampleRowSchema).parse(await sampledKeys.json())).toEqual([
      { activity_id: "00000000-0000-2710-0000-000000000000", scalar: 100, is_deleted: 1 },
      { activity_id: "00000000-0000-2710-0000-000000000000", scalar: 111, is_deleted: 0 },
      { activity_id: "00000000-0000-2711-0000-000000000000", scalar: 117, is_deleted: 0 },
      { activity_id: "00000000-0000-2711-0000-000000000000", scalar: 100, is_deleted: 1 },
    ]);

    await client.command({ query: "SYSTEM FLUSH LOGS query_log, processors_profile_log" });
    const profile = await client.query({
      query: `SELECT toUInt32(max(join_rows)) AS largestJoin
        FROM (
          SELECT sum(output_rows) AS join_rows
          FROM system.processors_profile_log
          WHERE name = 'JoiningTransform' AND query_id = (
            SELECT query_id
            FROM system.query_log
            WHERE type = 'QueryFinish' AND query_kind = 'Insert'
              AND has(tables, {table_name:String})
              AND position(query, 'model.dofek_analytics.activity_sensor_sample') > 0
            ORDER BY event_time_microseconds DESC LIMIT 1
          )
          GROUP BY plan_step
        )`,
      query_params: { table_name: `${database}.activity_sensor_sample` },
      format: "JSONEachRow",
    });
    const [{ largestJoin }] = z
      .tuple([z.object({ largestJoin: z.number().int().positive() })])
      .parse(await profile.json());
    // A keyed join visits sample rows, with headroom for intermediate join steps.
    expect(largestJoin).toBeLessThan(dailySamples * 4);
  }, 120_000);

  it("prunes daily sensor reads while preserving old keys and live windows", async () => {
    await seedSensorFixture(client, database);

    const build = (start: string, end: string, activityIds?: readonly string[]) =>
      runDbtBatch(database, artifactDirectory, ["activity_sensor_sample"], start, end, activityIds);

    await build("2026-09-04", "2026-09-05");

    // The move predates the replay batch, so the old key is reconciled through the daily input.
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities VALUES
        ('${oldGroupId}', '${userId}',
         toDateTime64('2026-09-06 23:59:00', 6, 'UTC'),
         toDateTime64('2026-09-07 00:02:00', 6, 'UTC'),
         toDateTime64('2026-09-06 12:00:00', 9, 'UTC'),
         ['${movedMemberId}', '${retainedMemberId}'],
         ['${movedMemberId}', '${retainedMemberId}'], 2, 0,
         toDateTime64('2026-09-06 12:00:00', 9, 'UTC'), NULL, NULL)`,
    });

    // The current window includes an ambient sample at each cross-midnight endpoint.
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, source_activity_id,
         refresh_version, is_deleted, refreshed_at) VALUES
        ('${userId}', toDateTime64('2026-09-04 10:30:00', 9, 'UTC'), toDate('2026-09-04'),
         'heart_rate', 100, '${movedMemberId}', 2, 0,
         toDateTime64('2026-09-08 12:00:00', 9, 'UTC')),
        ('${userId}', toDateTime64('2026-09-06 23:59:00', 9, 'UTC'), toDate('2026-09-06'),
         'heart_rate', 110, NULL, 2, 0,
         toDateTime64('2026-09-08 12:00:00', 9, 'UTC')),
        ('${userId}', toDateTime64('2026-09-07 00:02:00', 9, 'UTC'), toDate('2026-09-07'),
         'heart_rate', 115, NULL, 2, 0,
         toDateTime64('2026-09-08 12:00:00', 9, 'UTC'))`,
    });

    // Put unrelated dates for the same user in the daily batch.
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, recorded_date, channel, scalar, source_activity_id,
         refresh_version, is_deleted, refreshed_at)
        SELECT
          '${userId}',
          toDateTime64('2026-08-01 00:00:00', 9, 'UTC') + toIntervalSecond(number) AS sample_time,
          toDate(sample_time),
          'heart_rate',
          toUInt8(number % 200) + 40,
          '${unrelatedMemberId}',
          1, 0,
          toDateTime64('2026-09-08 12:00:00', 9, 'UTC')
        FROM numbers(131072)`,
    });

    const databaseClock = await client.query({
      query: "SELECT toString(now64(6, 'UTC')) AS replayStartedAt",
      format: "JSONEachRow",
    });
    const [{ replayStartedAt }] = z
      .tuple([z.object({ replayStartedAt: z.string() })])
      .parse(await databaseClock.json());
    await build("2026-09-08", "2026-09-09", [oldGroupId]);

    const samplesResult = await client.query({
      query: `SELECT toString(samples.activity_id) AS activity_id, scalar, is_deleted,
        toString(samples.recorded_at) AS recorded_at
        FROM ${database}.activity_sensor_sample AS samples FINAL
        WHERE samples.activity_id = toUUID('${oldGroupId}')
        ORDER BY samples.recorded_at`,
      format: "JSONEachRow",
    });
    const sampleRows = z
      .array(sampleRowSchema.extend({ recorded_at: z.string() }))
      .parse(await samplesResult.json());
    expect(sampleRows).toEqual([
      {
        activity_id: oldGroupId,
        scalar: 100,
        is_deleted: 1,
        recorded_at: "2026-09-04 10:30:00.000000000",
      },
      {
        activity_id: oldGroupId,
        scalar: 110,
        is_deleted: 0,
        recorded_at: "2026-09-06 23:59:00.000000000",
      },
      {
        activity_id: oldGroupId,
        scalar: 115,
        is_deleted: 0,
        recorded_at: "2026-09-07 00:02:00.000000000",
      },
    ]);

    await client.command({ query: "SYSTEM FLUSH LOGS query_log" });
    const queryLogResult = await client.query({
      query: `
        SELECT toUInt32(read_rows) AS readRows
        FROM system.query_log
        WHERE type = 'QueryFinish'
          AND query_kind = 'Insert'
          AND position(query, 'model.dofek_analytics.activity_sensor_sample') > 0
          AND has(tables, {table_name:String})
          AND query_start_time_microseconds >= {replay_started_at:DateTime64(6, 'UTC')}
        ORDER BY event_time_microseconds DESC
        LIMIT 1
      `,
      query_params: {
        table_name: `${database}.activity_sensor_sample`,
        replay_started_at: replayStartedAt,
      },
      format: "JSONEachRow",
    });
    const [{ readRows }] = z
      .tuple([z.object({ readRows: z.number().int().positive() })])
      .parse(await queryLogResult.json());

    expect(readRows).toBeLessThan(65_536);
  }, 120_000);
});
