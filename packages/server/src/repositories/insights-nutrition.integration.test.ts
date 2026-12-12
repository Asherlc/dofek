import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { nutritionRowSchema } from "../insights/schemas.ts";
import { InsightsRepository } from "./insights-repository.ts";

const OTHER_USER_ID = "00000000-0000-4000-8000-000000002060";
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
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: ExplainNode[];
}

const explainNodeSchema: z.ZodType<ExplainNode> = z.lazy(() =>
  z.object({
    "Node Type": z.string(),
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Rows Removed by Filter": z.number().optional(),
    Plans: z.array(explainNodeSchema).optional(),
  }),
);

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

  it("does not repeatedly process unrelated accounts' rows for a bounded nutrition read", async () => {
    const [result] = z
      .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: explainNodeSchema })) }))
      .parse(
        await context.db.execute(
          sql`EXPLAIN (ANALYZE, FORMAT JSON)
            SELECT date, calories, protein_g, carbs_g, fat_g, fiber_g, water_ml
            FROM fitness.v_nutrition_daily
            WHERE user_id = ${TEST_USER_ID}
              AND resolution_status = 'available'
              AND date > ${endDate}::date - ${days}::int
              AND date <= ${endDate}::date
            ORDER BY date ASC`,
        ),
      );
    const plan = result?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("PostgreSQL did not return an execution plan");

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
});
