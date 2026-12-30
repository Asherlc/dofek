import { randomUUID } from "node:crypto";
import { closeAllQueueResources, getSyncQueue } from "dofek/jobs/queues";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { syncRouter } from "./sync.ts";
import { createTestCallerFactory } from "./test-helpers.ts";

/**
 * Test that raw SQL queries use schema-qualified table names.
 * Reproduces: "relation 'cardio_activity' does not exist" error
 * when the DB search_path doesn't include the 'fitness' schema.
 */
describe("countProviderRecords SQL", () => {
  let testCtx: TestContext;

  beforeAll(async () => {
    testCtx = await setupTestDatabase();
    // Reset search_path to only 'public' — simulates production where
    // the default search_path may not include 'fitness'
    await testCtx.db.execute(sql`SET search_path TO public`);
  });

  afterAll(async () => {
    await testCtx?.cleanup();
  });

  it("queries fitness-schema tables with explicit schema qualification", async () => {
    const providerId = "test-provider";
    const result = await testCtx.db.execute<{ total: string }>(sql`
      SELECT
        (SELECT count(*) FROM fitness.activity WHERE provider_id = ${providerId}) +
        (SELECT count(*) FROM fitness.daily_metrics WHERE provider_id = ${providerId}) +
        (SELECT count(*) FROM fitness.sleep_session WHERE provider_id = ${providerId}) +
        (SELECT count(*) FROM fitness.food_entry WHERE provider_id = ${providerId}) +
        (SELECT count(*) FROM fitness.health_event WHERE provider_id = ${providerId})
      AS total
    `);
    expect(Number(result[0]?.total ?? 0)).toBe(0);
  });
});

describe("triggerSync token lookup SQL", () => {
  let testCtx: TestContext;
  const testUserId = "00000000-0000-0000-0000-000000000099";

  beforeAll(async () => {
    testCtx = await setupTestDatabase();
    await testCtx.db.execute(sql`SET search_path TO public`);

    // Seed a user, two providers, and one oauth token
    await testCtx.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name) VALUES (${testUserId}, 'Test User')`,
    );
    await testCtx.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id) VALUES ('strava', 'Strava', ${testUserId})`,
    );
    await testCtx.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id) VALUES ('wahoo', 'Wahoo', ${testUserId})`,
    );
    await testCtx.db.execute(
      sql`INSERT INTO fitness.oauth_token (user_id, provider_id, access_token, expires_at)
          VALUES (${testUserId}, 'strava', 'tok', '2099-01-01T00:00:00Z')`,
    );
  });

  afterAll(async () => {
    await testCtx?.cleanup();
  });

  const tokenRowSchema = z.object({ provider_id: z.string() });

  it("returns only providers that have oauth tokens for the given user", async () => {
    const rows = await executeWithSchema(
      testCtx.db,
      tokenRowSchema,
      sql`SELECT DISTINCT ot.provider_id
          FROM fitness.oauth_token ot
          WHERE ot.user_id = ${testUserId}`,
    );
    expect(rows).toEqual([{ provider_id: "strava" }]);
  });

  it("returns empty when user has no tokens", async () => {
    const otherUserId = "00000000-0000-0000-0000-000000000098";
    await testCtx.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name) VALUES (${otherUserId}, 'Other')`,
    );
    await testCtx.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id) VALUES ('polar', 'Polar', ${otherUserId})`,
    );

    const rows = await executeWithSchema(
      testCtx.db,
      tokenRowSchema,
      sql`SELECT DISTINCT ot.provider_id
          FROM fitness.oauth_token ot
          WHERE ot.user_id = ${otherUserId}`,
    );
    expect(rows).toEqual([]);
  });
});

describe("sync router queue lifecycle integration", () => {
  let testContext: TestContext;
  const createCaller = createTestCallerFactory(syncRouter);

  beforeAll(async () => {
    testContext = await setupTestDatabase();
  });

  afterAll(async () => {
    await closeAllQueueResources();
    await testContext?.cleanup();
  });

  it.each(["syncStatus", "activeSyncs"] as const)(
    "%s reads a waiting shared queue job after queue resources close",
    async (route) => {
      const jobId = randomUUID();
      const sharedQueue = getSyncQueue();
      const caller = createCaller({ db: testContext.db, userId: TEST_USER_ID, timezone: "UTC" });
      try {
        expect(getSyncQueue()).toBe(sharedQueue);
        await sharedQueue.add("sync", { userId: TEST_USER_ID, providerId: "strava" }, { jobId });
        await closeAllQueueResources();
        const replacementQueue = getSyncQueue();
        expect(replacementQueue).not.toBe(sharedQueue);

        if (route === "syncStatus") {
          await expect(caller.syncStatus({ jobId })).resolves.toMatchObject({ status: "queued" });
        } else {
          await expect(caller.activeSyncs()).resolves.toContainEqual(
            expect.objectContaining({ jobId: `strava:${jobId}`, status: "queued" }),
          );
        }
        expect(getSyncQueue()).toBe(replacementQueue);
      } finally {
        await getSyncQueue().remove(jobId);
      }
    },
  );
});
