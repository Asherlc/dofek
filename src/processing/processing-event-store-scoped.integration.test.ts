import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { executeWithSchema, type SchemaExecutionDatabase } from "../db/typed-sql.ts";
import { listScopedProcessingOperations } from "./processing-event-store.ts";

interface QueryPlanNode {
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: QueryPlanNode[];
}

const queryPlanNodeSchema: z.ZodType<QueryPlanNode> = z.lazy(() =>
  z.object({
    "Relation Name": z.string().optional(),
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Rows Removed by Filter": z.number().optional(),
    Plans: z.array(queryPlanNodeSchema).optional(),
  }),
);
const explainPlanRowSchema = z.object({
  "QUERY PLAN": z.array(z.object({ Plan: queryPlanNodeSchema })).length(1),
});

function scannedOperationRows(plan: QueryPlanNode): number {
  const scannedRows =
    plan["Relation Name"] === "processing_operation"
      ? (plan["Actual Rows"] + (plan["Rows Removed by Filter"] ?? 0)) * plan["Actual Loops"]
      : 0;
  return (
    scannedRows +
    (plan.Plans ?? []).reduce((total, child) => total + scannedOperationRows(child), 0)
  );
}

describe("scoped processing operations (integration)", () => {
  const userId = "00000000-0000-4000-8000-000000001855";
  let testContext: TestContext;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${userId}, 'Scoped Performance User')`);
  }, 120_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("returns the registered provider name for an app upload", async () => {
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id,name) VALUES ('app-ext_scoped','Runner') ON CONFLICT DO NOTHING`,
    );
    await testContext.db.execute(sql`INSERT INTO fitness.processing_operation (user_id, provider_id, kind, dataset_keys)
      VALUES (${userId},'app-ext_scoped','file_import',ARRAY['activity']::text[])`);
    const operations = await listScopedProcessingOperations(testContext.db, {
      userId,
      providerId: "app-ext_scoped",
    });
    expect(operations[0]).toMatchObject({ providerId: "app-ext_scoped", providerName: "Runner" });
  });

  it("reads the 20 newest operations with ties without scanning all matching rows", async () => {
    // Timestamps tie in groups of three; ids increase with each entry, so the
    // newest-first order (created_at DESC, id DESC) is entry 10000 down to 9981.
    await testContext.db.execute(sql`
      INSERT INTO fitness.processing_operation
        (id, user_id, provider_id, kind, dataset_keys, created_at)
      SELECT ('00000000-0000-4000-8000-' || lpad(entry::text, 12, '0'))::uuid,
             ${userId}, 'scoped-performance-provider', 'provider_sync',
             ARRAY['activity']::text[],
             now() - (((10000 - entry) / 3) * INTERVAL '1 second')
      FROM generate_series(1, 10000) AS entry`);
    await testContext.db.execute(sql`ANALYZE fitness.processing_operation`);

    let scopedQuery: Parameters<TestContext["db"]["execute"]>[0] | undefined;
    const execute: TestContext["db"]["execute"] = (query) => {
      scopedQuery = query;
      return testContext.db.execute(query);
    };
    const database: SchemaExecutionDatabase = { execute };
    const operations = await listScopedProcessingOperations(database, {
      userId,
      providerId: "scoped-performance-provider",
      datasetKeys: ["activity"],
    });

    const expectedIds = Array.from(
      { length: 20 },
      (_, index) => `00000000-0000-4000-8000-${String(10000 - index).padStart(12, "0")}`,
    );
    expect(operations.map((operation) => operation.id)).toEqual(expectedIds);

    if (scopedQuery === undefined || typeof scopedQuery === "string") {
      throw new Error("Expected the scoped read to execute a parameterized query");
    }
    const [explained] = await executeWithSchema(
      testContext.db,
      explainPlanRowSchema,
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${scopedQuery}`,
    );
    const plan = explained?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("PostgreSQL did not return a scoped query plan");

    const scannedRows = scannedOperationRows(plan);
    expect(scannedRows).toBeGreaterThan(0);
    expect(
      scannedRows,
      `Reading 20 recent operations must not scan all matching operations: ${JSON.stringify(plan)}`,
    ).toBeLessThan(100);
  });
});
