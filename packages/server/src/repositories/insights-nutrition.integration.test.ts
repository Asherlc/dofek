import { type SQL, sql } from "drizzle-orm";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import {
  createTestBarrier,
  setupTestDatabase,
  type TestContext,
} from "../../../../src/db/test-helpers.ts";
import { nutritionRowSchema } from "../insights/schemas.ts";
import { logger } from "../logger.ts";
import { InsightsRepository } from "./insights-repository.ts";

const OTHER_USER_ID = "00000000-0000-4000-8000-000000002060";
const RECURSIVE_USER_ID = "00000000-0000-4000-8000-000000002061";
const zone = "UTC";
const endDate = "2026-03-10";
// dateWindowStartPredicate uses `date > endDate - days`, so a 20-day window
// ending 2026-03-10 starts at 2026-02-19.
const days = 20;
const OTHER_ACCOUNT_ENTRIES = 400;
// The bounded read touches ~6 owned entries. It may scan the 400 unrelated
// entries (and their nutrients) a few times, but must not reprocess them
// through repeated global scans (the pre-fix views exceed 20,000).
const MAX_PROCESSED_SCAN_ROWS = 12_000;

interface ExplainNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: ExplainNode[];
}

const explainNodeSchema: z.ZodType<ExplainNode> = z.lazy(() =>
  z.object({
    "Node Type": z.string(),
    "Relation Name": z.string().optional(),
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Rows Removed by Filter": z.number().optional(),
    Plans: z.array(explainNodeSchema).optional(),
  }),
);

async function explain(db: TestContext["db"], query: SQL): Promise<ExplainNode> {
  const [result] = z
    .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: explainNodeSchema })) }))
    .parse(await db.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`));
  const plan = result?.["QUERY PLAN"][0]?.Plan;
  if (!plan) throw new Error("PostgreSQL did not return an execution plan");
  return plan;
}

async function explainNutritionDaily(db: TestContext["db"], userId: string): Promise<ExplainNode> {
  return explain(
    db,
    sql`SELECT date, calories, protein_g, carbs_g, fat_g, fiber_g, water_ml
      FROM fitness.v_nutrition_daily
      WHERE user_id = ${userId}
        AND resolution_status = 'available'
        AND date > ${endDate}::date - ${days}::int
        AND date <= ${endDate}::date
      ORDER BY date ASC`,
  );
}

describe("InsightsRepository nutrition read", () => {
  let context: TestContext;
  let repository: InsightsRepository;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`
      INSERT INTO fitness.user_profile (id, name, email)
      VALUES (${OTHER_USER_ID}, 'Other Insights user', 'insights-nutrition-other@example.com')
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.provider (id, name)
      VALUES
        ('insights-itemized', 'Insights Itemized'),
        ('insights-aggregate', 'Insights Aggregate')
      ON CONFLICT (id) DO NOTHING
    `);

    // Owned entries: one before the window, two labels for one
    // meal-aggregate source key on the window start, a conflicting pair of
    // meal-aggregate accounts, the window end (inclusive), and one day after.
    await context.db.execute(sql`
      WITH fixture(entry_key, provider_id, date, nutrition_grain, source_name, source_account_key, calories, protein_g) AS (
        VALUES
          ('before', 'insights-itemized', DATE '2026-02-18', 'itemized', NULL, NULL, 777, 77),
          ('first', 'insights-aggregate', DATE '2026-02-19', 'meal_aggregate', 'First name', 'insights-account-a', 400, 20),
          ('renamed', 'insights-aggregate', DATE '2026-02-19', 'meal_aggregate', 'New name', 'insights-account-a', 600, 20),
          ('conflict-a', 'insights-aggregate', DATE '2026-02-20', 'meal_aggregate', NULL, 'insights-account-a', 500, 20),
          ('conflict-b', 'insights-aggregate', DATE '2026-02-20', 'meal_aggregate', NULL, 'insights-account-b', 600, 30),
          ('end', 'insights-itemized', DATE '2026-03-10', 'itemized', NULL, NULL, 250, 10),
          ('after', 'insights-itemized', DATE '2026-03-11', 'itemized', NULL, NULL, 888, 88)
      ),
      inserted AS (
        INSERT INTO fitness.food_entry (user_id, provider_id, external_id, date, nutrition_grain, source_name, confirmed, source_account_key)
        SELECT ${TEST_USER_ID}::uuid, provider_id, entry_key, date, nutrition_grain::fitness.nutrition_entry_grain, source_name, true, source_account_key
        FROM fixture
        RETURNING id, external_id
      )
      INSERT INTO fitness.food_entry_nutrient (food_entry_id, nutrient_id, amount)
      SELECT inserted.id, nutrient.nutrient_id, nutrient.amount
      FROM inserted
      JOIN fixture ON fixture.entry_key = inserted.external_id
      CROSS JOIN LATERAL (VALUES ('calories', fixture.calories), ('protein', fixture.protein_g)) AS nutrient(nutrient_id, amount)
    `);

    // Unrelated account in the same window; its totals must never leak into
    // the requesting account's read, and its rows dominate the work bound.
    await context.db.execute(sql`
      WITH added AS (
        INSERT INTO fitness.food_entry (user_id, provider_id, date, nutrition_grain, confirmed)
        SELECT ${OTHER_USER_ID}::uuid, 'insights-itemized',
          DATE '2026-02-19' + (entry % ${days}), 'itemized', true
        FROM generate_series(1, ${OTHER_ACCOUNT_ENTRIES}) AS entry(id)
        RETURNING id
      )
      INSERT INTO fitness.food_entry_nutrient (food_entry_id, nutrient_id, amount)
      SELECT added.id, fixture.nutrient_id, fixture.amount
      FROM added
      CROSS JOIN (VALUES ('calories', 9999), ('protein', 99), ('fat', 9)) AS fixture(nutrient_id, amount)
    `);
    await context.db.execute(sql`ANALYZE fitness.food_entry`);
    await context.db.execute(sql`ANALYZE fitness.food_entry_nutrient`);

    repository = new InsightsRepository(context.db, TEST_USER_ID, zone, {
      query: async () => [],
    });
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  it("returns only the requesting account's available nutrition inside the effective window", async () => {
    const execute = vi.spyOn(context.db, "execute");
    try {
      await repository.computeInsights(days, endDate);

      const queries = await Promise.all(execute.mock.results.map(({ value }) => value));
      const nutrition = queries
        .flat()
        .filter((row) => "calories" in row)
        .map((row) => nutritionRowSchema.parse(row));

      expect(
        nutrition.map(({ date, calories, protein_g }) => ({ date, calories, protein_g })),
      ).toEqual([
        { date: "2026-02-19", calories: 1000, protein_g: 40 },
        { date: "2026-03-10", calories: 250, protein_g: 10 },
      ]);
    } finally {
      execute.mockRestore();
    }

    // Two labels for one meal-aggregate source key contribute together; the
    // conflicting pair the next day stays unavailable with no contributors.
    const labels = ["First name (via Insights Aggregate)", "New name (via Insights Aggregate)"];
    expect(
      z
        .array(
          z.object({
            date: z.string(),
            resolution_status: z.string(),
            source_providers: z.array(z.string()),
            contributing_providers: z.array(z.string()),
            excluded_providers: z.array(z.string()),
            source_labels: z.array(z.string()),
            contributing_source_labels: z.array(z.string()),
            excluded_source_labels: z.array(z.string()),
            contributing_source_keys: z.array(z.string()),
          }),
        )
        .parse(
          await context.db.execute(sql`
            SELECT date::text AS date, resolution_status, source_providers,
              contributing_providers, excluded_providers, source_labels,
              contributing_source_labels, excluded_source_labels,
              contributing_source_keys
            FROM fitness.v_nutrition_daily_resolution
            WHERE user_id = ${TEST_USER_ID}
              AND date IN (DATE '2026-02-19', DATE '2026-02-20')
            ORDER BY date
          `),
        ),
    ).toEqual([
      {
        date: "2026-02-19",
        resolution_status: "available",
        source_providers: ["insights-aggregate"],
        contributing_providers: ["insights-aggregate"],
        excluded_providers: [],
        source_labels: labels,
        contributing_source_labels: labels,
        excluded_source_labels: [],
        contributing_source_keys: ["insights-aggregate:account:insights-account-a"],
      },
      {
        date: "2026-02-20",
        resolution_status: "source_conflict",
        source_providers: ["insights-aggregate"],
        contributing_providers: [],
        excluded_providers: ["insights-aggregate"],
        source_labels: ["Insights Aggregate"],
        contributing_source_labels: [],
        excluded_source_labels: ["Insights Aggregate"],
        contributing_source_keys: [],
      },
    ]);
  });

  it("prunes effective nutrient scans when projecting explicit nutrition grain", async () => {
    const plan = await explain(
      context.db,
      sql`
        SELECT effective_grain
        FROM fitness.v_nutrition_entry_classification
        WHERE user_id = ${TEST_USER_ID} AND confirmed
      `,
    );
    expect(plan["Actual Rows"]).toBeGreaterThan(0);

    let nutrientScanLoops = 0;
    const visit = (node: ExplainNode): void => {
      if (node["Relation Name"] === "food_entry_nutrient") {
        nutrientScanLoops += node["Actual Loops"];
      }
      for (const child of node.Plans ?? []) visit(child);
    };
    visit(plan);
    expect(nutrientScanLoops).toBe(0);
  });

  it("reports a matched wait category for a nutrition read blocked on a real table lock", async () => {
    const acquired = createTestBarrier();
    const release = createTestBarrier();
    const holder = context.db.transaction(async (transaction) => {
      await transaction.execute(sql`LOCK TABLE fitness.food_entry IN ACCESS EXCLUSIVE MODE`);
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const info = vi.spyOn(logger, "info");
    const execute = vi.spyOn(context.db, "execute");
    const pending = repository.computeInsights(days, endDate);
    try {
      await expect.poll(() => execute.mock.results.length).toBeGreaterThanOrEqual(3);
      const snapshot = await execute.mock.results[2]?.value;
      expect(snapshot).toEqual(
        expect.arrayContaining([expect.objectContaining({ wait_event_type: "Lock" })]),
      );
      release.resolve();
      await pending;
      expect(info).toHaveBeenCalledWith(
        "insights.nutrition_read",
        expect.objectContaining({
          postgresWaitCategory: "lock",
          dispatchOffsetMs: expect.any(Number),
          checkoutMs: expect.any(Number),
          heldMs: expect.any(Number),
          idleCount: expect.any(Number),
          waitingCount: expect.any(Number),
        }),
      );
    } finally {
      release.resolve();
      await holder;
      execute.mockRestore();
      info.mockRestore();
    }
  });

  it("records queued checkout timing when the test pool is fully checked out", async () => {
    const pool = context.db.$client;
    const clients: PoolClient[] = [];
    const info = vi.spyOn(logger, "info");
    try {
      let pending: ReturnType<typeof repository.computeInsights>;
      try {
        for (let index = 0; index < pool.options.max; index += 1) {
          clients.push(await pool.connect());
        }
        pending = repository.computeInsights(days, endDate);
        await expect.poll(() => pool.waitingCount).toBe(2);
      } finally {
        for (const client of clients) client.release();
      }
      await pending;
      expect(info).toHaveBeenCalledWith(
        "insights.nutrition_read",
        expect.objectContaining({
          dispatchOffsetMs: expect.any(Number),
          checkoutMs: expect.any(Number),
          heldMs: expect.any(Number),
          idleCount: 0,
          waitingCount: 1,
        }),
      );
    } finally {
      info.mockRestore();
    }
  });

  it("preserves exact nutrient counts for explicit-grain entries", async () => {
    const explicitCounts = z.array(z.object({ nutrient_count: z.number() })).parse(
      await context.db.execute(sql`
        SELECT nutrient_count
        FROM fitness.v_nutrition_entry_classification
        WHERE user_id = ${TEST_USER_ID} AND provider_id = 'insights-itemized'
        ORDER BY date
      `),
    );
    expect(explicitCounts.map(({ nutrient_count }) => nutrient_count)).toEqual([2, 2, 2]);
  });

  it.each([
    { label: "populated", endDate, days },
    { label: "empty", endDate: "2026-02-17", days },
  ])(
    "logs real PostgreSQL database timing for $label nutrition reads",
    async ({ endDate: readEndDate, days: readDays }) => {
      const info = vi.spyOn(logger, "info");
      const execute = vi.spyOn(context.db, "execute");
      try {
        await repository.computeInsights(readDays, readEndDate);

        const rows = (await Promise.all(execute.mock.results.map(({ value }) => value))).flat();
        const timingRows = rows.filter(
          (row): row is { database_elapsed_ms: number } => "database_elapsed_ms" in row,
        );
        expect(timingRows.length).toBeGreaterThan(0);
        const rawDatabaseDurationMs = Math.max(
          0,
          ...timingRows.map(({ database_elapsed_ms }) => database_elapsed_ms),
        );
        expect(info).toHaveBeenCalledWith("insights.nutrition_read", {
          event: "insights.nutrition_read",
          outcome: "success",
          durationMs: expect.any(Number),
          databaseDurationMs: Math.round(rawDatabaseDurationMs),
          dispatchOffsetMs: expect.any(Number),
          checkoutMs: expect.any(Number),
          heldMs: expect.any(Number),
          idleCount: expect.any(Number),
          waitingCount: expect.any(Number),
          ...(rawDatabaseDurationMs >= 750
            ? {
                postgresWaitCategory: expect.stringMatching(
                  /^(lock|io|lwlock|other_wait|no_reported_wait|unmatched|unavailable)$/,
                ),
              }
            : {}),
        });
      } finally {
        execute.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("does not repeatedly process unrelated accounts' rows for a bounded nutrition read", async () => {
    const plan = await explainNutritionDaily(context.db, TEST_USER_ID);

    // Rows handed to (or filtered out by) every scan node, summed over loops;
    // repeated global scans of the unrelated account's rows inflate this.
    let processedScanRows = 0;
    const visit = (node: ExplainNode): void => {
      if (node["Node Type"].endsWith("Scan")) {
        processedScanRows +=
          (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"];
      }
      for (const child of node.Plans ?? []) visit(child);
    };
    visit(plan);
    expect(processedScanRows).toBeLessThanOrEqual(MAX_PROCESSED_SCAN_ROWS);
  });

  it("bounds Recursive Union loops for owned entries with human record ledger rows", async () => {
    const entryCount = 40;
    const providerId = "insights-itemized";
    // Separate cloned database so this ledger cannot affect the other tests'
    // results regardless of execution order.
    const isolated = await setupTestDatabase();
    try {
      await isolated.db.execute(sql`
        INSERT INTO fitness.user_profile (id, name, email)
        VALUES (${RECURSIVE_USER_ID}, 'Recursive Union fixture user', 'insights-recursive-union@example.com')
      `);
      await isolated.db.execute(sql`
        INSERT INTO fitness.provider (id, name)
        VALUES (${providerId}, 'Insights Itemized')
        ON CONFLICT (id) DO NOTHING
      `);

      // 40 owned confirmed itemized entries, 40 identities, ONE shared change,
      // and 40 initial targets (no predecessor).
      await isolated.db.execute(sql`
        WITH entries AS (
          INSERT INTO fitness.food_entry (user_id, provider_id, external_id, date, nutrition_grain, food_name, confirmed)
          SELECT
            ${RECURSIVE_USER_ID}::uuid,
            ${providerId},
            'recursive-union-fixture-' || entry_number,
            DATE '2026-02-19' + (entry_number % ${days}),
            'itemized'::fitness.nutrition_entry_grain,
            'Fixture food ' || entry_number,
            true
          FROM generate_series(1, ${entryCount}) AS entry_number
          RETURNING id, external_id, provider_id
        ),
        identities AS (
          INSERT INTO fitness.human_record_identity (user_id, domain, namespace, source_key)
          SELECT
            ${RECURSIVE_USER_ID}::uuid,
            'nutrition.food',
            provider_id,
            'external:' || external_id
          FROM entries
          RETURNING id
        ),
        changes AS (
          INSERT INTO fitness.human_record_change (user_id, request_id, request_hash, kind, channel, schema_version)
          VALUES (${RECURSIVE_USER_ID}::uuid, gen_random_uuid(), repeat('a', 64), 'create', 'migration', 1)
          RETURNING id
        )
        INSERT INTO fitness.human_record_target (user_id, identity_id, change_id, deleted)
        SELECT ${RECURSIVE_USER_ID}::uuid, identities.id, changes.id, false
        FROM identities CROSS JOIN changes
      `);

      await isolated.db.execute(sql`
        INSERT INTO fitness.food_entry_nutrient (food_entry_id, nutrient_id, amount)
        SELECT id, nutrient.nutrient_id, nutrient.amount
        FROM fitness.food_entry
        CROSS JOIN (VALUES ('calories', 100), ('protein', 10)) AS nutrient(nutrient_id, amount)
        WHERE user_id = ${RECURSIVE_USER_ID}::uuid
      `);

      await isolated.db.execute(sql`ANALYZE fitness.food_entry`);
      await isolated.db.execute(sql`ANALYZE fitness.food_entry_nutrient`);
      await isolated.db.execute(sql`ANALYZE fitness.human_record_identity`);
      await isolated.db.execute(sql`ANALYZE fitness.human_record_change`);
      await isolated.db.execute(sql`ANALYZE fitness.human_record_target`);

      const plan = await explainNutritionDaily(isolated.db, RECURSIVE_USER_ID);

      // Sum Actual Loops over all Recursive Union nodes. The recursive CTEs in
      // v_human_record_field and v_human_record_visibility traverse the target
      // predecessor chain for each identity. Quadratic behavior (entries * targets)
      // indicates repeated work; linear behavior (targets) is expected.
      let totalRecursiveUnionLoops = 0;
      const visit = (node: ExplainNode): void => {
        if (node["Node Type"] === "Recursive Union") {
          totalRecursiveUnionLoops += node["Actual Loops"];
        }
        for (const child of node.Plans ?? []) visit(child);
      };
      visit(plan);

      // Target behavior is near 36 * targets plus small overhead. Before the fix,
      // work scales as 27 * entries * targets (43,200 for 40 entries/targets).
      // Use generous headroom: 36 * targets + 2000 overhead allowance.
      const maxLoops = 36 * entryCount + 2000;
      expect(totalRecursiveUnionLoops).toBeLessThanOrEqual(maxLoops);
    } finally {
      await isolated.cleanup();
    }
  });
});
