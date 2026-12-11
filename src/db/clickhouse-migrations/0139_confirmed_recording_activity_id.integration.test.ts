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
import { activity } from "../schema/activity.ts";
import { userProfile } from "../schema/reference.ts";
import { setupTestDatabase } from "../test-helpers.ts";
import { ensureProvider } from "../tokens.ts";
import { createMigration as createPriorMigration } from "./0132_activity_measured_workout_view.ts";
import { createMigration as create0137Migration } from "./0137_activity_group_type.ts";
import { createMigration } from "./0139_confirmed_recording_activity_id.ts";

it("replaces the activity group type bridge with the confirmed origin column and is retry-safe", async () => {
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

    // Apply 0137 to establish the four-column bridge, then 0139 to replace it.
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
    await migration.run(mappedClient, context.connectionString);
    // Marker check, stage, bounded preflight including the new bridge column,
    // atomic exchange, then cleanup of the retired definition.
    expect(migrationQueries).toEqual([
      expect.stringContaining("system.tables"),
      expect.stringContaining("DROP TABLE IF EXISTS"),
      expect.stringContaining("CREATE TABLE"),
      expect.stringContaining("SELECT id, confirmed_recording_activity_id FROM"),
      expect.stringContaining("EXCHANGE TABLES"),
      expect.stringContaining("DROP TABLE IF EXISTS"),
    ]);
    expect(await readColumns()).toEqual([
      { name: "id" },
      { name: "user_id" },
      { name: "canonical_type" },
      { name: "modality" },
      { name: "confirmed_recording_activity_id" },
    ]);

    // Retry safety: the live table carries the migration marker, so a second
    // run returns immediately without disturbing the exchanged definition.
    // A leftover staged table (crash between exchange and cleanup) is dropped.
    await run(`CREATE TABLE ${database}.activity_group_type_next (id UUID) ENGINE = Memory`);
    migrationQueries.length = 0;
    await migration.run(mappedClient, context.connectionString);
    expect(migrationQueries).toEqual([
      expect.stringContaining("system.tables"),
      expect.stringContaining("DROP TABLE IF EXISTS"),
    ]);
    expect(
      await read(`SELECT name FROM system.tables
        WHERE database = '${database}' AND name = 'activity_group_type_next'`),
    ).toEqual([]);
    expect(await readColumns()).toEqual([
      { name: "id" },
      { name: "user_id" },
      { name: "canonical_type" },
      { name: "modality" },
      { name: "confirmed_recording_activity_id" },
    ]);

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
