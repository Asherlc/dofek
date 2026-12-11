import { randomBytes } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import type { ClickHouseCommandClient } from "../clickhouse.ts";
import { buildPostgresFitnessRawTableStatements } from "../clickhouse-raw-tables.ts";
import {
  activityId,
  groupId,
  linkedActivityId,
  renderDedupedActivitiesSelectSql,
  requireClickHouseUrl,
  seedSpecificActivityTypeFixture,
  testUserId,
} from "../deduped-activities-test-helpers.ts";
import { activity, activityGroup } from "../schema/activity.ts";
import { userProfile } from "../schema/reference.ts";
import { setupTestDatabase } from "../test-helpers.ts";
import { ensureProvider } from "../tokens.ts";
import { createMigration as createPriorMigration } from "./0132_activity_measured_workout_view.ts";
import { createMigration as create0137Migration } from "./0137_activity_group_type.ts";
import { createMigration } from "./0139_confirmed_recording_activity_id.ts";

const stretchingGroupId = "00000000-0000-0000-0000-000000000505";
const stretchingActivityId = "00000000-0000-0000-0000-000000000606";
const yogaActivityId = "00000000-0000-0000-0000-000000000707";

it("replaces the activity group type bridge with the confirmed origin column and is retry-safe under concurrent runs", async () => {
  const database = `activity_group_type_0139_test_${randomBytes(6).toString("hex")}`;
  const client = createClient({ url: requireClickHouseUrl() });
  const context = await setupTestDatabase();
  context.addCleanup(async () => {
    try {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    } finally {
      await client.close();
    }
  });

  const run = async (query: string) => {
    await client.command({
      query: query
        .replaceAll("postgres_fitness.", `${database}.`)
        .replaceAll("analytics.", `${database}.`),
    });
  };
  const read = async (query: string) =>
    (await client.query({ query, format: "JSONEachRow" })).json();
  const refresh = () =>
    run(
      `INSERT INTO ${database}.deduped_activities ${renderDedupedActivitiesSelectSql(database, [groupId])}`,
    );
  const readPublished = () =>
    read(`SELECT activity_id, representative_activity_id, canonical_type, modality
      FROM ${database}.deduped_activities FINAL WHERE is_deleted = 0`);
  const readColumns = () =>
    read(`SELECT name FROM system.columns
      WHERE database = '${database}' AND table = 'activity_group_type' ORDER BY position`);
  const readNextColumns = () =>
    read(`SELECT name FROM system.columns
      WHERE database = '${database}' AND table = 'activity_group_type_next' ORDER BY position`);
  const sixColumns = [
    { name: "id" },
    { name: "user_id" },
    { name: "canonical_type" },
    { name: "modality" },
    { name: "confirmed_recording_activity_id" },
    { name: "manual_merge_canonical_type" },
  ];
  const fourColumns = [
    { name: "id" },
    { name: "user_id" },
    { name: "canonical_type" },
    { name: "modality" },
  ];

  try {
    await context.db
      .insert(userProfile)
      .values({ id: testUserId, name: "Confirmed origin bridge test" });
    await ensureProvider(context.db, "peloton", "Peloton");
    await ensureProvider(context.db, "whoop", "WHOOP");
    const shared = {
      groupId,
      userId: testUserId,
      startedAt: new Date("2026-07-05T16:00:00Z"),
      endedAt: new Date("2026-07-05T17:00:00Z"),
    };
    await context.db.insert(activity).values([
      {
        ...shared,
        id: activityId,
        providerId: "peloton",
        externalId: "peloton",
        canonicalType: "climbing",
        providerType: "climbing",
      },
      {
        ...shared,
        id: linkedActivityId,
        providerId: "whoop",
        externalId: "whoop",
        canonicalType: "cardio",
        providerType: "cardio",
      },
    ]);

    await ensureProvider(context.db, "synthetic-recorder", "Synthetic Recorder");
    await ensureProvider(context.db, "synthetic-importer", "Synthetic Importer");
    await context.db.insert(activity).values([
      {
        id: stretchingActivityId,
        groupId: stretchingGroupId,
        userId: testUserId,
        providerId: "synthetic-recorder",
        externalId: "confirmed-stretching",
        canonicalType: "stretching",
        providerType: "stretching",
        modality: "functional",
        startedAt: new Date("2026-10-05T08:00:00Z"),
        endedAt: new Date("2026-10-05T08:06:00Z"),
        name: "Confirmed Morning Stretch",
        sourceName: "Synthetic Recorder",
      },
      {
        id: yogaActivityId,
        groupId: stretchingGroupId,
        userId: testUserId,
        providerId: "synthetic-importer",
        externalId: "confirmed-yoga",
        canonicalType: "yoga",
        providerType: "yoga",
        modality: "mixed",
        startedAt: new Date("2026-10-05T08:01:10Z"),
        endedAt: new Date("2026-10-05T08:07:10Z"),
        name: "Synthetic Recorder - Morning Flow",
      },
    ]);
    await context.db
      .update(activityGroup)
      .set({
        confirmedRecordingActivityId: stretchingActivityId,
        manualMergeCanonicalType: "stretching",
      })
      .where(eq(activityGroup.id, stretchingGroupId));
    expect(
      await context.db
        .select({ confirmedRecordingActivityId: activityGroup.confirmedRecordingActivityId })
        .from(activityGroup)
        .where(eq(activityGroup.id, stretchingGroupId)),
    ).toEqual([{ confirmedRecordingActivityId: stretchingActivityId }]);

    await seedSpecificActivityTypeFixture(client, database, "cardio", "climbing");
    await run(`ALTER TABLE ${database}.activity_source_records UPDATE canonical_type = 'cardio'
      WHERE activity_id = '${linkedActivityId}' SETTINGS mutations_sync = 2`);
    await run(`DROP TABLE ${database}.activity_group_type SYNC`);
    for (const statement of buildPostgresFitnessRawTableStatements()) {
      await run(statement);
    }
    await run(`INSERT INTO ${database}.activity
      (id, group_id, user_id, provider_id, canonical_type, provider_type, name, started_at, ended_at, created_at)
      SELECT activity_id, group_id, user_id, provider_id, 'cardio', 'cardio', name, started_at, ended_at, started_at
      FROM ${database}.activity_source_records`);
    for (const statement of createPriorMigration().statements) {
      await run(statement);
    }

    const migration0137 = create0137Migration();
    if (!migration0137.run) throw new Error("Expected an executable 0137 migration");
    await migration0137.run({ command: ({ query }) => run(query) }, context.connectionString);
    expect(await readColumns()).toEqual([
      { name: "id" },
      { name: "user_id" },
      { name: "canonical_type" },
      { name: "modality" },
    ]);

    const migration = createMigration();
    if (!migration.run) throw new Error("Expected an executable 0139 migration");
    const mapQuery = (query: string) =>
      query
        .replaceAll("postgres_fitness.", `${database}.`)
        .replaceAll("'postgres_fitness'", `'${database}'`)
        .replaceAll("analytics.", `${database}.`);
    const migrationQueries: string[] = [];
    const mappedClient: ClickHouseCommandClient = {
      command: (options) => {
        migrationQueries.push(mapQuery(options.query));
        return run(options.query);
      },
      query: (options) => {
        migrationQueries.push(mapQuery(options.query));
        return client.query({ ...options, query: mapQuery(options.query) });
      },
    };
    // Missing staged row: preflight fails before EXCHANGE, leaving the
    // six-column stage unmapped under _next and the live table untouched.
    const missingRowClient: ClickHouseCommandClient = {
      command: mappedClient.command,
      query: (options) => {
        if (options.query.includes("activity_group_type_next WHERE id =")) {
          return Promise.resolve({ json: () => Promise.resolve([]) });
        }
        migrationQueries.push(mapQuery(options.query));
        return client.query({ ...options, query: mapQuery(options.query) });
      },
    };
    await expect(migration.run(missingRowClient, context.connectionString)).rejects.toThrowError(
      "0139 staged activity_group_type preflight did not return the bounded live owner/group sample",
    );
    expect(migrationQueries.filter((query) => query.includes("EXCHANGE TABLES"))).toHaveLength(0);
    expect(await readColumns()).toEqual(fourColumns);
    expect(await readNextColumns()).toEqual(sixColumns);
    migrationQueries.length = 0;

    await Promise.all([
      migration.run(mappedClient, context.connectionString),
      migration.run(mappedClient, context.connectionString),
    ]);
    expect(migrationQueries.filter((query) => query.includes("EXCHANGE TABLES"))).toHaveLength(1);
    expect(migrationQueries.filter((query) => query.includes("CREATE TABLE"))).toHaveLength(1);
    expect(migrationQueries).toEqual([
      expect.stringContaining("system.tables"),
      expect.stringContaining("DROP TABLE IF EXISTS"),
      expect.stringContaining("CREATE TABLE"),
      expect.stringContaining("activity_group_type LIMIT 1"),
      expect.stringContaining("manual_merge_canonical_type FROM"),
      expect.stringContaining("EXCHANGE TABLES"),
      expect.stringContaining("system.tables"),
    ]);
    expect(await readColumns()).toEqual(sixColumns);
    expect(await readNextColumns()).toEqual(fourColumns);
    expect(
      await read(
        `SELECT id, user_id, canonical_type, modality, confirmed_recording_activity_id, manual_merge_canonical_type
         FROM ${database}.activity_group_type WHERE id = '${stretchingGroupId}'`,
      ),
    ).toEqual([
      {
        id: stretchingGroupId,
        user_id: testUserId,
        canonical_type: "stretching",
        modality: "functional",
        confirmed_recording_activity_id: stretchingActivityId,
        manual_merge_canonical_type: "stretching",
      },
    ]);

    migrationQueries.length = 0;
    await migration.run(mappedClient, context.connectionString);
    expect(migrationQueries).toEqual([expect.stringContaining("system.tables")]);
    expect(await readNextColumns()).toEqual(fourColumns);
    expect(await readColumns()).toEqual(sixColumns);

    await refresh();
    expect(await readPublished()).toEqual([
      {
        activity_id: groupId,
        representative_activity_id: linkedActivityId,
        canonical_type: "climbing",
        modality: null,
      },
    ]);

    const group = and(eq(activity.userId, testUserId), eq(activity.groupId, groupId));
    await context.db.update(activity).set({ deletedAt: new Date() }).where(group);
    await refresh();
    expect(await readPublished()).toEqual([]);
  } finally {
    await context.cleanup();
  }
}, 180_000);
