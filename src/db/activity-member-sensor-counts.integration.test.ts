import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createDedupedSensorSql,
  runDbtBatch,
} from "./activity-payload-dbt-microbatch-test-helpers.ts";
import { createActivitySourceRecordsSql } from "./activity-payload-dbt-source-test-helpers.ts";
import { requireClickHouseUrl } from "./deduped-activities-test-helpers.ts";

const userId = "00000000-0000-4000-8000-000000000001";
const otherUserId = "00000000-0000-4000-8000-000000000002";
const activityA = "00000000-0000-4000-8000-000000000101";
const activityB = "00000000-0000-4000-8000-000000000102";
const activityC = "00000000-0000-4000-8000-000000000103";
const climbingActivity = "00000000-0000-4000-8000-000000000104";

const countsSchema = z.array(
  z.object({
    activityId: z.string(),
    sensorSampleCount: z.coerce.number(),
    hasElevation: z.coerce.number(),
    windowEndedAt: z.string(),
    refreshVersion: z.string(),
    isDeleted: z.coerce.number(),
  }),
);

describe("activity member sensor counts", () => {
  const database = `activity_member_sensor_counts_test_${randomBytes(6).toString("hex")}`;
  const artifactDirectory = join(
    tmpdir(),
    `activity-member-sensor-counts-${randomBytes(6).toString("hex")}`,
  );
  let client: ReturnType<typeof createClient>;

  const runCounts = (activityIds?: readonly string[], refreshUserId?: string) =>
    runDbtBatch(
      database,
      artifactDirectory,
      ["activity_member_sensor_counts"],
      "2026-01-01",
      "2026-01-03",
      activityIds,
      undefined,
      refreshUserId,
    );

  const insertMember = async (
    activityId: string,
    memberUserId: string,
    providerType: string,
    startedAt: string,
    endedAt: string | null,
    refreshVersion: number,
    isDeleted = 0,
  ) => {
    await client.command({
      query: `INSERT INTO ${database}.activity_source_records
        (activity_id, user_id, provider_type, started_at, ended_at, refresh_version, is_deleted, refreshed_at)
        VALUES ('${activityId}', '${memberUserId}', '${providerType}',
          toDateTime64('${startedAt}', 6, 'UTC'),
          ${endedAt === null ? "NULL" : `toDateTime64('${endedAt}', 6, 'UTC')`},
          ${refreshVersion}, ${isDeleted}, toDateTime64('2026-01-01 00:00:00', 9, 'UTC'))`,
    });
  };

  const insertSample = async (
    sampleUserId: string,
    activityId: string,
    recordedAt: string,
    channel: string,
    refreshVersion: number,
    isDeleted = 0,
  ) => {
    await client.command({
      query: `INSERT INTO ${database}.deduped_sensor
        (user_id, recorded_at, channel, source_activity_id, is_deleted, refresh_version, refreshed_at)
        VALUES ('${sampleUserId}', toDateTime64('${recordedAt}', 9, 'UTC'), '${channel}',
          toUUID('${activityId}'), ${isDeleted}, ${refreshVersion},
          toDateTime64('2026-01-01 00:00:00', 9, 'UTC'))`,
    });
  };

  const readCounts = async () => {
    const result = await client.query({
      query: `SELECT toString(activity_id) AS activityId,
          toString(sensor_sample_count) AS sensorSampleCount,
          toString(has_elevation) AS hasElevation,
          toString(window_ended_at) AS windowEndedAt,
          toString(refresh_version) AS refreshVersion, is_deleted AS isDeleted
        FROM ${database}.activity_member_sensor_counts FINAL`,
      format: "JSONEachRow",
    });
    return countsSchema.parse(await result.json());
  };

  const totalRows = async () => {
    const result = await client.query({
      query: `SELECT count() AS n FROM ${database}.activity_member_sensor_counts`,
      format: "JSONEachRow",
    });
    const rows = z.array(z.object({ n: z.coerce.number() })).parse(await result.json());
    return rows[0]?.n ?? 0;
  };

  beforeAll(async () => {
    client = createClient({ url: requireClickHouseUrl(), request_timeout: 120_000 });
    await client.command({ query: `CREATE DATABASE ${database}` });
    await client.command({ query: createActivitySourceRecordsSql(database) });
    await client.command({ query: createDedupedSensorSql(database) });
    await insertMember(
      activityA,
      userId,
      "cycling",
      "2026-01-01 10:00:00",
      "2026-01-01 12:00:00",
      1,
    );
    await insertMember(
      activityB,
      userId,
      "cycling",
      "2026-01-01 10:00:00",
      "2026-01-01 11:00:00",
      1,
    );
    await insertMember(
      activityC,
      otherUserId,
      "cycling",
      "2026-01-01 10:00:00",
      "2026-01-01 11:00:00",
      1,
    );
    await insertMember(
      climbingActivity,
      userId,
      "climbing_log",
      "2026-01-01 10:00:00",
      "2026-01-01 11:00:00",
      1,
    );
    await insertSample(userId, activityA, "2026-01-01 10:30:00", "heart_rate", 1);
    await insertSample(userId, activityA, "2026-01-01 10:45:00", "altitude", 1);
    await insertSample(userId, activityA, "2026-01-01 12:00:00", "heart_rate", 1);
    await insertSample(userId, activityA, "2026-01-01 12:00:01", "heart_rate", 1);
    await insertSample(userId, climbingActivity, "2026-01-01 10:32:00", "heart_rate", 1);
    await insertSample(otherUserId, activityC, "2026-01-01 10:15:00", "heart_rate", 1);
    await insertSample(otherUserId, activityC, "2026-01-01 10:20:00", "heart_rate", 1);
  });

  afterAll(async () => {
    await rm(artifactDirectory, { recursive: true, force: true });
    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.close();
  });

  it("materializes counts, skips clean members, and follows dirty evidence", async () => {
    await runCounts();
    const initial = await readCounts();
    expect(initial).toHaveLength(3);
    const byActivity = new Map(initial.map((row) => [row.activityId, row]));
    expect(byActivity.get(activityA)).toMatchObject({
      sensorSampleCount: 3,
      hasElevation: 1,
      isDeleted: 0,
    });
    expect(byActivity.get(activityB)).toMatchObject({ sensorSampleCount: 0, hasElevation: 0 });
    expect(byActivity.get(activityC)).toMatchObject({ sensorSampleCount: 2, hasElevation: 0 });
    expect(byActivity.has(climbingActivity)).toBe(false);
    const initialRows = await totalRows();
    const initialA = byActivity.get(activityA);
    const initialC = byActivity.get(activityC);

    await runCounts();
    expect(await totalRows()).toBe(initialRows);
    expect(
      new Map((await readCounts()).map((r) => [r.activityId, r])).get(activityA)?.refreshVersion,
    ).toBe(initialA?.refreshVersion);

    await insertSample(userId, activityA, "2026-01-01 11:30:00", "heart_rate", 2);
    await runCounts();
    const afterSample = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterSample.get(activityA)).toMatchObject({ sensorSampleCount: 4, hasElevation: 1 });
    // A and B overlap the same Jan 1 heart_rate day, so both signatures change even though
    // the 11:30 sample only matches A. Assert latest counts only: merges make physical
    // row counts after an insert non-deterministic.
    expect(afterSample.get(activityB)).toMatchObject({
      sensorSampleCount: 0,
      hasElevation: 0,
      isDeleted: 0,
    });
    expect(BigInt(afterSample.get(activityA)?.refreshVersion ?? "0")).toBeGreaterThan(
      BigInt(initialA?.refreshVersion ?? "0"),
    );
    expect(afterSample.get(activityC)?.refreshVersion).toBe(initialC?.refreshVersion);

    await insertMember(
      activityB,
      userId,
      "cycling",
      "2026-01-01 10:00:00",
      "2026-01-02 01:00:00",
      2,
    );
    await insertSample(userId, activityB, "2026-01-02 00:30:00", "altitude", 1);
    await runCounts();
    const afterReassign = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterReassign.get(activityB)).toMatchObject({ sensorSampleCount: 1, hasElevation: 1 });
    expect(afterReassign.get(activityB)?.windowEndedAt).toContain("2026-01-02");

    await insertMember(
      activityB,
      userId,
      "cycling",
      "2026-01-01 10:00:00",
      "2026-01-02 01:00:00",
      3,
      1,
    );
    await runCounts();
    const afterRemoval = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterRemoval.get(activityB)).toMatchObject({
      sensorSampleCount: 0,
      hasElevation: 0,
      isDeleted: 1,
    });

    await insertSample(userId, activityA, "2026-01-01 10:45:00", "altitude", 3, 1);
    await runCounts();
    const afterCorrection = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterCorrection.get(activityA)).toMatchObject({
      sensorSampleCount: 3,
      hasElevation: 0,
    });

    const versionBeforeScope = afterCorrection.get(activityC)?.refreshVersion;
    await insertSample(userId, activityA, "2026-01-01 11:45:00", "heart_rate", 4);
    await insertSample(otherUserId, activityC, "2026-01-01 10:25:00", "heart_rate", 2);
    await runCounts([activityA], userId);
    const afterScope = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterScope.get(activityA)?.sensorSampleCount).toBe(4);
    expect(afterScope.get(activityC)).toMatchObject({ sensorSampleCount: 2 });
    expect(afterScope.get(activityC)?.refreshVersion).toBe(versionBeforeScope);

    await runCounts();
    const afterCatchUp = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterCatchUp.get(activityC)?.sensorSampleCount).toBe(3);

    // Revive the removed member: a higher-version live source record must replace the
    // tombstone with a fresh count over its Jan 1-Jan 2 window (Jan 2 altitude sample).
    await insertMember(
      activityB,
      userId,
      "cycling",
      "2026-01-01 10:00:00",
      "2026-01-02 01:00:00",
      4,
      0,
    );
    await runCounts();
    const afterRevive = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterRevive.get(activityB)).toMatchObject({
      sensorSampleCount: 1,
      hasElevation: 1,
      isDeleted: 0,
    });
    expect(afterRevive.get(activityB)?.windowEndedAt).toContain("2026-01-02");

    // Reassign one existing sample key to the other active member at a higher version:
    // same (user_id, channel, recorded_date, recorded_at) as A's 12:00 heart_rate sample
    // (v1), now v5 pointing at B. FINAL keeps v5, so A's count drops and B's rises.
    await insertSample(userId, activityB, "2026-01-01 12:00:00", "heart_rate", 5);
    await runCounts();
    const afterReassignment = new Map((await readCounts()).map((r) => [r.activityId, r]));
    expect(afterReassignment.get(activityA)).toMatchObject({
      sensorSampleCount: 3,
      hasElevation: 0,
      isDeleted: 0,
    });
    expect(afterReassignment.get(activityB)).toMatchObject({
      sensorSampleCount: 2,
      hasElevation: 1,
      isDeleted: 0,
    });
  }, 240_000);
});
