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
import { createMigration } from "./0137_activity_group_type.ts";
import { createMigration as create0139Migration } from "./0139_confirmed_recording_activity_id.ts";

it("publishes the Postgres group classification through dbt and the legacy ClickHouse view", async () => {
  const database = `activity_group_type_test_${randomBytes(6).toString("hex")}`;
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
        .replaceAll("'postgres_fitness'", `'${database}'`)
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
  const readLegacy = () =>
    read(`SELECT id, canonical_type, modality, name FROM ${database}.v_activity`);

  try {
    await context.db
      .insert(userProfile)
      .values({ id: testUserId, name: "Group classification test" });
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
    expect(await readLegacy()).toEqual([
      { id: groupId, canonical_type: "cardio", modality: null, name: "Power Zone Ride" },
    ]);
    const migration = createMigration();
    if (!migration.run) throw new Error("Expected an executable activity group type migration");
    await migration.run({ command: ({ query }) => run(query) }, context.connectionString);
    // The current dbt model also reads the confirmed-origin column added by
    // 0139; production applies the migrations sequentially before analytics.
    const migration0139 = create0139Migration();
    if (!migration0139.run) throw new Error("Expected an executable 0139 migration");
    const mapQuery = (query: string) =>
      query
        .replaceAll("'postgres_fitness'", `'${database}'`)
        .replaceAll("postgres_fitness.", `${database}.`)
        .replaceAll("analytics.", `${database}.`);
    const mappedClient: ClickHouseCommandClient = {
      command: (options) => run(options.query),
      query: (options) => client.query({ ...options, query: mapQuery(options.query) }),
    };
    await migration0139.run(mappedClient, context.connectionString);
    // Pending compatibility row: raw CDC has the group but dbt has not published
    // classification yet. The row stays visible with NULL classification/modality
    // (not dropped) so legacy consumers keep membership/origin context.
    expect(await readLegacy()).toEqual([
      { id: groupId, canonical_type: null, modality: null, name: "Power Zone Ride" },
    ]);
    expect(
      await read(
        `SELECT activity_id, member_activity_id FROM ${database}.v_activity_members WHERE activity_id = '${groupId}' ORDER BY member_activity_id`,
      ),
    ).toEqual([
      { activity_id: groupId, member_activity_id: activityId },
      { activity_id: groupId, member_activity_id: linkedActivityId },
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
    expect(await readLegacy()).toEqual([
      { id: groupId, canonical_type: "climbing", modality: null, name: "Power Zone Ride" },
    ]);

    await context.db
      .update(activity)
      .set({ canonicalType: "running", modality: "trail" })
      .where(eq(activity.id, activityId));
    await refresh();
    expect(await readPublished()).toEqual([
      {
        activity_id: groupId,
        representative_activity_id: linkedActivityId,
        canonical_type: "running",
        modality: "trail",
      },
    ]);
    expect(await readLegacy()).toEqual([
      { id: groupId, canonical_type: "running", modality: "trail", name: "Power Zone Ride" },
    ]);

    const group = and(eq(activity.userId, testUserId), eq(activity.groupId, groupId));
    await context.db.update(activity).set({ deletedAt: new Date() }).where(group);
    await refresh();
    expect(await readPublished()).toEqual([]);
    expect(await readLegacy()).toEqual([]);
    expect(await read(`SELECT is_deleted FROM ${database}.deduped_activities FINAL`)).toEqual([
      { is_deleted: 1 },
    ]);

    await context.db.update(activity).set({ deletedAt: null }).where(group);
    await refresh();
    expect(await readPublished()).toEqual([
      {
        activity_id: groupId,
        representative_activity_id: linkedActivityId,
        canonical_type: "running",
        modality: "trail",
      },
    ]);
  } finally {
    await context.cleanup();
  }
}, 120_000);
