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
    // Fresh fixture rows have no planner statistics yet. ANALYZE matches the
    // benchmark setup so estimates reflect the seeded tables.
    await context.db.execute(sql`ANALYZE fitness.activity`);
    await context.db.execute(sql`ANALYZE fitness.activity_group`);
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  it("selects effort and bounds once per group instead of repeatedly scanning members per group", async () => {
    const rows = await executeWithSchema(
      context.db,
      z.object({ id: z.string(), perceived_exertion: z.number().nullable() }),
      sql`SELECT id, perceived_exertion FROM fitness.v_activity
        WHERE user_id = ${TEST_USER_ID}::uuid`,
    );
    expect(rows).toHaveLength(GROUP_COUNT);
    // The higher-priority whoop member's rating (7) must win every group; the
    // peloton member's 5 must never leak through the once-per-group selection.
    expect(new Set(rows.map((row) => row.perceived_exertion))).toEqual(new Set([7]));

    const [result] = z
      .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: explainNodeSchema })) }))
      .parse(
        await context.db.execute(
          sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT id, perceived_exertion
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
});
