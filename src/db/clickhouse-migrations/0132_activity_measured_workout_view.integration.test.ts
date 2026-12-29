import { randomUUID } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLICKHOUSE_DEFAULT_SETTINGS } from "../clickhouse.ts";
import { buildPostgresFitnessRawTableStatements } from "../clickhouse-raw-tables.ts";
import { clickHouseMigrations } from "./registry.ts";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";

it("upgrades a stale activity view without fabricating workout ends", async () => {
  const url = process.env.CLICKHOUSE_URL;
  if (!url) throw new Error("CLICKHOUSE_URL is required");
  const client = createClient({ url, clickhouse_settings: CLICKHOUSE_DEFAULT_SETTINGS });
  const database = `activity_view_upgrade_${randomUUID().replaceAll("-", "")}`;
  const userId = randomUUID();
  const timedGroup = randomUUID();
  const incompleteGroup = randomUUID();
  const pointGroup = randomUUID();
  const timed = randomUUID();
  const conflicting = randomUUID();
  const earlyPoint = randomUUID();
  const latePoint = randomUUID();
  const incomplete = randomUUID();
  const standalonePoint = randomUUID();
  const mapDatabase = (query: string) =>
    query.replaceAll("postgres_fitness.", `${database}.`).replaceAll("analytics.", `${database}.`);
  const execute = (query: string) => client.command({ query: mapDatabase(query) });
  const read = async <T>(query: string, schema: z.ZodType<T>) => {
    const result = await client.query({ query: mapDatabase(query), format: "JSONEachRow" });
    return z.array(schema).parse(await result.json());
  };

  try {
    await execute(`CREATE DATABASE ${database}`);
    const sourceTables =
      /postgres_fitness\.(activity|provider_priority|provider_field_priority|device_priority) \(/;
    for (const query of buildPostgresFitnessRawTableStatements().filter((sql) =>
      sourceTables.test(sql),
    )) {
      await execute(query);
    }
    await execute(`CREATE TABLE analytics.deduped_activities (
      activity_id UUID, user_id UUID, primary_activity_id Nullable(UUID),
      primary_provider_id Nullable(String), primary_source_name Nullable(String),
      origin_candidate_member_ids Array(UUID), origin_evidence Array(Map(String, String)),
      member_activity_ids Array(UUID), name Nullable(String),
      primary_canonical_type Nullable(String), is_deleted UInt8
    ) ENGINE = ReplacingMergeTree ORDER BY (user_id, activity_id)`);
    await execute(`INSERT INTO postgres_fitness.activity
      (id, user_id, group_id, provider_id, canonical_type, provider_type, started_at, ended_at)
      VALUES
      ('${timed}', '${userId}', '${timedGroup}', 'whoop', 'climbing', 'rock_climbing', '2026-07-08 17:00:00', '2026-07-08 17:44:00'),
      ('${conflicting}', '${userId}', '${timedGroup}', 'peloton', 'cardio', 'Cardio', '2026-07-08 17:00:00', '2026-07-08 17:46:00'),
      ('${earlyPoint}', '${userId}', '${timedGroup}', 'boardsesh', 'climbing', 'climbing_log', '2026-07-08 16:55:00', NULL),
      ('${latePoint}', '${userId}', '${timedGroup}', 'boardsesh', 'climbing', 'climbing_log', '2026-07-08 17:49:00', NULL),
      ('${incomplete}', '${userId}', '${incompleteGroup}', 'whoop', 'running', 'running', '2026-07-08 18:30:00', NULL),
      ('${standalonePoint}', '${userId}', '${pointGroup}', 'boardsesh', 'climbing', 'climbing_log', '2026-07-08 19:00:00', NULL)`);
    await execute(`INSERT INTO analytics.deduped_activities
      (activity_id, user_id, primary_activity_id, primary_provider_id, primary_source_name, origin_candidate_member_ids, origin_evidence, member_activity_ids, name, primary_canonical_type)
      VALUES ('${timedGroup}', '${userId}', '${timed}', 'whoop', 'Workout watch', ['${timed}'],
        [map('upstreamMemberActivityId', '${timed}', 'downstreamMemberActivityId', '${conflicting}', 'field', 'source_name', 'value', 'whoop')],
        ['${timed}', '${conflicting}', '${earlyPoint}', '${latePoint}'], 'Recorded climb', 'climbing')`);

    await execute(`CREATE VIEW analytics.v_activity AS
      SELECT group_id AS id, user_id, min(activity.started_at) AS started_at,
        max(coalesce(activity.ended_at, activity.started_at + INTERVAL 12 HOUR)) AS ended_at,
        groupArray(activity.id) AS member_activity_ids
      FROM postgres_fitness.activity AS activity GROUP BY group_id, user_id`);
    await execute(`CREATE VIEW analytics.v_activity_members AS
      SELECT id AS activity_id, user_id, started_at, ended_at, arrayJoin(member_activity_ids) AS member_activity_id
      FROM analytics.v_activity`);
    const readBounds = async () => {
      const rows = await read(
        "SELECT id, started_at, ended_at FROM analytics.v_activity",
        z.object({ id: z.uuid(), started_at: z.string(), ended_at: z.string().nullable() }),
      );
      return Object.fromEntries(rows.map(({ id, ...bounds }) => [id, bounds]));
    };
    expect((await readBounds())[timedGroup]).toEqual({
      started_at: "2026-07-08 16:55:00.000000",
      ended_at: "2026-07-09 05:49:00.000000",
    });

    const migration = clickHouseMigrations("postgres://test").find(
      ({ id }) => id === "0132_activity_measured_workout_view",
    );
    if (!migration) throw new Error("Missing activity view migration");
    for (const query of migration.statements) {
      await runClickHouseMigrationStatement(client, mapDatabase(query));
    }

    const recordedBounds = {
      started_at: "2026-07-08 17:00:00.000000",
      ended_at: "2026-07-08 17:46:00.000000",
    };
    expect(await readBounds()).toEqual({
      [timedGroup]: recordedBounds,
      [incompleteGroup]: { started_at: "2026-07-08 18:30:00.000000", ended_at: null },
      [pointGroup]: { started_at: "2026-07-08 19:00:00.000000", ended_at: null },
    });
    expect(
      await read(
        `SELECT primary_activity_id, primary_provider_id, primary_source_name, name,
          primary_canonical_type, origin_candidate_member_ids, origin_evidence
        FROM analytics.v_activity WHERE id = '${timedGroup}'`,
        z.object({
          primary_activity_id: z.uuid(),
          primary_provider_id: z.string(),
          primary_source_name: z.string(),
          name: z.string(),
          primary_canonical_type: z.string(),
          origin_candidate_member_ids: z.array(z.uuid()),
          origin_evidence: z.array(z.record(z.string(), z.string())),
        }),
      ),
    ).toEqual([
      {
        primary_activity_id: timed,
        primary_provider_id: "whoop",
        primary_source_name: "Workout watch",
        name: "Recorded climb",
        primary_canonical_type: "climbing",
        origin_candidate_member_ids: [timed],
        origin_evidence: [
          {
            upstreamMemberActivityId: timed,
            downstreamMemberActivityId: conflicting,
            field: "source_name",
            value: "whoop",
          },
        ],
      },
    ]);
    const members = await read(
      `SELECT member.member_activity_id, member.started_at, member.ended_at, source.canonical_type
      FROM analytics.v_activity_members AS member
      INNER JOIN postgres_fitness.activity AS source
        ON source.id = member.member_activity_id AND source.user_id = member.user_id
      WHERE member.activity_id = '${timedGroup}'`,
      z.object({
        member_activity_id: z.uuid(),
        started_at: z.string(),
        ended_at: z.string().nullable(),
        canonical_type: z.string(),
      }),
    );
    expect(members).toHaveLength(4);
    expect(members).toEqual(
      expect.arrayContaining([
        { member_activity_id: timed, canonical_type: "climbing", ...recordedBounds },
        { member_activity_id: conflicting, canonical_type: "cardio", ...recordedBounds },
        { member_activity_id: earlyPoint, canonical_type: "climbing", ...recordedBounds },
        { member_activity_id: latePoint, canonical_type: "climbing", ...recordedBounds },
      ]),
    );
  } finally {
    await execute(`DROP DATABASE IF EXISTS ${database} SYNC`);
    await client.close();
  }
});
