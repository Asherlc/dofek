import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "./schema/core.ts";
import { setupTestDatabase, type TestContext } from "./test-helpers.ts";
import { executeWithSchema } from "./typed-sql.ts";

interface ExplainNode {
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  Plans?: ExplainNode[];
}

const explainNodeSchema: z.ZodType<ExplainNode> = z.lazy(() =>
  z.object({
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Rows Removed by Filter": z.number().optional(),
    "Rows Removed by Join Filter": z.number().optional(),
    Plans: z.array(explainNodeSchema).optional(),
  }),
);

const GROUP_COUNT = 600;

// Seeded groups are enough for the old per-group lateral/scalar selections to
// scan the ranked-member set again once per group. Assert on the worst single
// node's plan work, not wall-clock time, so the check stays stable on slow CI
// and is not diluted by unrelated planner noise across many legit nodes.
const MAX_SINGLE_NODE_WORK = 100_000;

describe("fitness.v_activity per-group work", () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('whoop', 'WHOOP'), ('peloton', 'Peloton')
      ON CONFLICT (id) DO NOTHING`);
    // Pin the effort winner deterministically: whoop (7) outranks peloton (5).
    await context.db.execute(sql`INSERT INTO fitness.provider_field_priority
        (provider_id, field_key, priority)
      VALUES ('whoop', 'activity.perceived_exertion', 10),
        ('peloton', 'activity.perceived_exertion', 20)
      ON CONFLICT (provider_id, field_key) DO UPDATE SET priority = excluded.priority`);
    await context.db.execute(sql`INSERT INTO fitness.activity_group (id, user_id)
      SELECT md5('v-activity-perf-group-' || fixture)::uuid, ${TEST_USER_ID}::uuid
      FROM generate_series(1, ${GROUP_COUNT}) AS fixture`);
    await context.db.execute(sql`INSERT INTO fitness.activity (
      id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
      started_at, ended_at, name, perceived_exertion, raw
    ) SELECT
      md5('v-activity-perf-whoop-' || fixture)::uuid,
      md5('v-activity-perf-group-' || fixture)::uuid,
      ${TEST_USER_ID}::uuid, 'whoop', 'perf-whoop-' || fixture, 'cardio', 'Cardio',
      '2026-09-01T10:00:00Z'::timestamptz, '2026-09-01T11:00:00Z'::timestamptz,
      'Perf workout', 7, '{"sourceName":"WHOOP"}'::jsonb
      FROM generate_series(1, ${GROUP_COUNT}) AS fixture`);
    await context.db.execute(sql`INSERT INTO fitness.activity (
      id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
      started_at, ended_at, name, perceived_exertion, raw
    ) SELECT
      md5('v-activity-perf-peloton-' || fixture)::uuid,
      md5('v-activity-perf-group-' || fixture)::uuid,
      ${TEST_USER_ID}::uuid, 'peloton', 'perf-peloton-' || fixture, 'cardio', 'Cardio',
      '2026-09-01T10:00:00Z'::timestamptz, '2026-09-01T11:00:00Z'::timestamptz,
      NULL, 5, '{"sourceName":"Peloton","workoutEffort":3}'::jsonb
      FROM generate_series(1, ${GROUP_COUNT}) AS fixture`);
    // Turn three of the two-provider groups into eligible recorder/importer
    // pairs in place, using the same names, source and times as the activity
    // origin fixture so inferred groups have real candidates.
    await context.db.execute(sql`UPDATE fitness.activity AS a
      SET
        canonical_type = CASE WHEN a.provider_id = 'whoop' THEN 'stretching' ELSE 'yoga' END::fitness.canonical_activity_type,
        provider_type = CASE WHEN a.provider_id = 'whoop' THEN 'stretching' ELSE 'yoga' END,
        name = CASE WHEN a.provider_id = 'whoop' THEN 'Original Morning Stretch' ELSE 'Synthetic Recorder - Morning Flow' END,
        source_name = CASE WHEN a.provider_id = 'whoop' THEN 'Synthetic Recorder' ELSE null END,
        raw = CASE WHEN a.provider_id = 'whoop'
          THEN '{"sourceBundle":"com.synthetic.recorder","sourceName":"Synthetic Recorder"}'::jsonb
          ELSE '{}'::jsonb END,
        started_at = a.started_at + CASE WHEN a.provider_id = 'whoop' THEN interval '0' ELSE interval '70 seconds' END,
        ended_at = a.started_at + interval '360 seconds'
          + CASE WHEN a.provider_id = 'whoop' THEN interval '0' ELSE interval '70 seconds' END
      WHERE a.group_id IN (
        SELECT md5('v-activity-perf-group-' || fixture)::uuid FROM generate_series(1, 3) AS fixture
      )`);
    // Fresh fixture rows have no planner statistics yet. ANALYZE matches the
    // benchmark setup so estimates reflect the seeded tables.
    await context.db.execute(sql`ANALYZE fitness.activity`);
    await context.db.execute(sql`ANALYZE fitness.activity_group`);
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  it("selects effort and bounds once per group without repeatedly scanning members", async () => {
    const rows = await executeWithSchema(
      context.db,
      z.object({
        id: z.string(),
        started_at: z.string(),
        perceived_exertion: z.number().nullable(),
      }),
      sql`SELECT id, started_at::text AS started_at, perceived_exertion FROM fitness.v_activity
        WHERE user_id = ${TEST_USER_ID}::uuid`,
    );
    expect(rows).toHaveLength(GROUP_COUNT);
    // The higher-priority whoop member's rating (7) must win every group; the
    // peloton member's 5 must never leak through the once-per-group selection.
    expect(new Set(rows.map((row) => row.perceived_exertion))).toEqual(new Set([7]));

    // The three updated groups must really form inferred pairs, so the plan
    // below exercises the inferred-origin path rather than an empty candidate set.
    const [matchCount] = z.array(z.object({ matches: z.number() })).parse(
      await context.db.execute(sql`SELECT count(*)::int AS matches
        FROM fitness.v_activity_group
        WHERE user_id = ${TEST_USER_ID}::uuid
          AND inferred_recording_activity_id IS NOT NULL`),
    );
    expect(matchCount?.matches).toBe(3);

    const [result] = z
      .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: explainNodeSchema })) }))
      .parse(
        await context.db.execute(
          sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT id, started_at, perceived_exertion
            FROM fitness.v_activity WHERE user_id = ${TEST_USER_ID}::uuid`,
        ),
      );
    const plan = result?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("PostgreSQL did not return an execution plan");

    // All three counters are per-loop, so scale each by Actual Loops;
    // tolerate absence of the Rows Removed counters on nodes that never
    // discard rows. Including discarded rows catches correlated scans/joins
    // that touch almost every ranked row per group while returning almost
    // none.
    let worstNodeWork = 0;
    const visit = (node: ExplainNode): void => {
      const nodeWork =
        node["Actual Rows"] * node["Actual Loops"] +
        (node["Rows Removed by Filter"] ?? 0) * node["Actual Loops"] +
        (node["Rows Removed by Join Filter"] ?? 0) * node["Actual Loops"];
      worstNodeWork = Math.max(worstNodeWork, nodeWork);
      for (const child of node.Plans ?? []) visit(child);
    };
    visit(plan);
    expect(worstNodeWork).toBeLessThan(MAX_SINGLE_NODE_WORK);
  });

  // Isolated from the per-group work check above: its own database, cleaned
  // up in finally, so it neither depends on nor disturbs that test's groups
  // regardless of execution order. Both members share one provider and its
  // priority, so the lowest activity ID must win the conflicting raw key and
  // come first in source_external_ids, matching the name, notes, effort, and
  // representative tie-breaks.
  it("breaks same-provider raw and external-ID ties by ascending activity ID", async () => {
    const tieContext = await setupTestDatabase();
    try {
      const tieGroupCount = 120;
      await tieContext.db.execute(sql`INSERT INTO fitness.provider (id, name)
        VALUES ('whoop', 'WHOOP')
        ON CONFLICT (id) DO NOTHING`);
      await tieContext.db.execute(sql`INSERT INTO fitness.activity_group (id, user_id)
        SELECT ('20000000-0000-4000-8000-' || lpad(fixture::text, 12, '0'))::uuid,
          ${TEST_USER_ID}::uuid
        FROM generate_series(1, ${tieGroupCount}) AS fixture
        ON CONFLICT DO NOTHING`);
      // Insert the higher-ID members first (id_offset 1 before id_offset 0) so
      // insertion order disagrees with ascending activity ID.
      await tieContext.db.execute(sql`INSERT INTO fitness.activity (
        id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
        started_at, ended_at, raw
      ) SELECT
        ('20000000-0000-4000-8000-' || lpad((1000 + fixture * 2 + member.id_offset)::text, 12, '0'))::uuid,
        ('20000000-0000-4000-8000-' || lpad(fixture::text, 12, '0'))::uuid,
        ${TEST_USER_ID}::uuid, 'whoop', 'tie-' || member.label || '-' || fixture, 'cardio', 'Cardio',
        '2026-09-02T10:00:00Z'::timestamptz, '2026-09-02T11:00:00Z'::timestamptz,
        jsonb_build_object('tieMarker', member.label || '-' || fixture)
        FROM (VALUES ('high', 1), ('low', 0)) AS member(label, id_offset)
        CROSS JOIN generate_series(1, ${tieGroupCount}) AS fixture
        ORDER BY member.id_offset DESC
        ON CONFLICT DO NOTHING`);

      const rows = await executeWithSchema(
        tieContext.db,
        z.object({
          id: z.string(),
          tie_marker: z.string(),
          first_external_id: z.string(),
          second_external_id: z.string(),
        }),
        sql`SELECT id,
            raw ->> 'tieMarker' AS tie_marker,
            source_external_ids -> 0 ->> 'externalId' AS first_external_id,
            source_external_ids -> 1 ->> 'externalId' AS second_external_id
          FROM fitness.v_activity
          WHERE id IN (
            SELECT ('20000000-0000-4000-8000-' || lpad(fixture::text, 12, '0'))::uuid
            FROM generate_series(1, ${tieGroupCount}) AS fixture
          )`,
      );
      expect(rows).toHaveLength(tieGroupCount);
      for (const row of rows) {
        const fixture = Number.parseInt(row.id.slice(-12), 10);
        expect(row.tie_marker).toBe(`low-${fixture}`);
        expect(row.first_external_id).toBe(`tie-low-${fixture}`);
        expect(row.second_external_id).toBe(`tie-high-${fixture}`);
      }
    } finally {
      await tieContext.cleanup();
    }
  });
});
