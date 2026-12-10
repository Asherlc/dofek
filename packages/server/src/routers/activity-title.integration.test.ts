import { queryCache } from "dofek/lib/cache";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createSession } from "../auth/session.ts";
import { createApp } from "../index.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { ActivityLocationSearchRepository } from "../repositories/activity-location-search-repository.ts";
import {
  createClickHouseTestActivitySensorReaderStore,
  getClickHouseTestClient,
} from "./clickhouse-integration-test-helpers.ts";

const titleCases = [
  { primaryName: null, expectedName: null, description: "has no title", day: "2026-10-26" },
  { primaryName: "", expectedName: null, description: "has an empty title", day: "2026-09-26" },
  {
    primaryName: "   ",
    expectedName: null,
    description: "has a whitespace-only title",
    day: "2026-08-26",
  },
  {
    primaryName: "Evening Run",
    expectedName: "Evening Run",
    description: "has a title",
    day: "2026-07-26",
  },
  {
    primaryName: "  Evening Run  ",
    expectedName: "  Evening Run  ",
    description: "has a title with surrounding whitespace",
    day: "2026-06-26",
  },
];

/** Stable per-case IDs so all cases can share one canonical projection build. */
function caseIds(index: number) {
  const suffix = String(index + 1).padStart(12, "0");
  return {
    groupId: `00000000-0000-4000-8000-${suffix}`,
    primaryId: `00000000-0000-4000-8001-${suffix}`,
    representativeId: `00000000-0000-4000-8002-${suffix}`,
  };
}

describe("Activity primary-source titles", () => {
  let context: TestContext;
  let server: ReturnType<import("express").Express["listen"]>;
  let baseUrl: string;
  let sessionCookie: string;
  let locationRepository: ActivityLocationSearchRepository;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name, user_id)
      VALUES ('apple_health', 'Apple Health', ${TEST_USER_ID}),
        ('whoop', 'WHOOP', ${TEST_USER_ID})
      ON CONFLICT DO NOTHING`);

    // Seed every case before initializing the projection once. Each case gets
    // a distinct started_at so the list assertion can page to its own row.
    for (const [index, testCase] of titleCases.entries()) {
      const { groupId, primaryId, representativeId } = caseIds(index);
      await context.db.execute(sql`INSERT INTO fitness.activity_group (id, user_id)
        VALUES (${groupId}::uuid, ${TEST_USER_ID})`);
      await context.db.execute(sql`INSERT INTO fitness.activity (
        id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
        started_at, ended_at, name, source_name, raw
      ) VALUES
        (${primaryId}::uuid, ${groupId}::uuid, ${TEST_USER_ID}, 'apple_health',
         ${`primary-title-watch-${index + 1}`}, 'running', 'running',
         ${`${testCase.day}T22:11:00Z`}, ${`${testCase.day}T22:52:00Z`},
         ${testCase.primaryName}, 'Asher’s Apple Watch', '{"sourceName":"Asher’s Apple Watch"}'),
        (${representativeId}::uuid, ${groupId}::uuid, ${TEST_USER_ID}, 'whoop',
         ${`secondary-title-whoop-${index + 1}`}, 'walking', 'walking',
         ${`${testCase.day}T22:11:00Z`}, ${`${testCase.day}T22:51:58Z`},
         '40 min 58 sec Walking', NULL, '{}')`);
    }

    // Canonical list rows are seeded directly into the reader fixture. Take the
    // title from PostgreSQL's v_activity so the list assertion actually checks
    // that primary-source title selection reached the serving projection.
    const projectedTitles = await executeWithSchema(
      context.db,
      z.object({ group_id: z.string(), name: z.string().nullable() }),
      sql`SELECT id::text AS group_id, name FROM fitness.v_activity
          WHERE user_id = ${TEST_USER_ID}::uuid`,
    );
    const nameByGroup = new Map(projectedTitles.map((row) => [row.group_id, row.name]));
    const sensorStore = await createClickHouseTestActivitySensorReaderStore(context);
    locationRepository = new ActivityLocationSearchRepository(
      context.db,
      TEST_USER_ID,
      "UTC",
      sensorStore,
      { kind: "full", paid: true, reason: "paid_grant" },
    );
    await getClickHouseTestClient(context).insert({
      table: "analytics.deduped_activities",
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
      values: titleCases.map((testCase, index) => {
        const { groupId, primaryId, representativeId } = caseIds(index);
        return {
          activity_id: groupId,
          user_id: TEST_USER_ID,
          canonical_type: "walking",
          primary_canonical_type: "running",
          provider_type: "walking",
          provider_id: "whoop",
          started_at: `${testCase.day}T22:11:00Z`,
          ended_at: `${testCase.day}T22:51:58Z`,
          name: nameByGroup.get(groupId) ?? testCase.expectedName,
          timezone: "UTC",
          local_time_source: "unknown",
          source_providers: ["apple_health", "whoop"],
          member_activity_ids: [primaryId, representativeId],
          active_member_activity_ids: [primaryId, representativeId],
        };
      }),
    });

    const session = await createSession(context.db, TEST_USER_ID);
    sessionCookie = `session=${session.sessionId}`;
    const app = createApp(context.db, sensorStore);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const address = server.address();
        if (typeof address !== "object" || address === null) {
          throw new Error("Activity title test server did not expose a port");
        }
        baseUrl = `http://localhost:${address.port}`;
        resolve();
      });
    });
  }, 60_000);

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await context?.cleanup();
  });

  it("filters PostgreSQL named locations by group type despite a different recording origin", async () => {
    const { groupId, primaryId } = caseIds(0);
    const areaId = "00000000-0000-4000-8003-000000000001";
    await context.db.execute(sql`INSERT INTO fitness.area (id, user_id, provider_id, name)
      VALUES (${areaId}, ${TEST_USER_ID}, 'apple_health', 'Origin conflict test area')`);
    await context.db.execute(sql`INSERT INTO fitness.climbing_log_entry
      (user_id, provider_id, activity_id, area_id, discipline)
      VALUES (${TEST_USER_ID}, 'apple_health', ${primaryId}, ${areaId}, 'rock_climbing')`);
    const projection = await executeWithSchema(
      context.db,
      z.object({ canonical_type: z.string(), primary_canonical_type: z.string() }),
      sql`SELECT canonical_type, primary_canonical_type FROM fitness.v_activity
          WHERE user_id = ${TEST_USER_ID}::uuid AND id = ${groupId}::uuid`,
    );
    expect(projection).toEqual([{ canonical_type: "walking", primary_canonical_type: "running" }]);
    const location = { kind: "name", name: "Origin conflict test area" } as const;
    await expect(
      locationRepository.findCandidates({ location, activityType: "walking", limit: 5 }),
    ).resolves.toEqual([expect.objectContaining({ id: groupId })]);
    await expect(
      locationRepository.findCandidates({ location, activityType: "running", limit: 5 }),
    ).resolves.toEqual([]);
  });

  it.each(titleCases.map((testCase, index) => ({ ...testCase, ...caseIds(index), index })))(
    "follows the resolved primary source when it $description",
    async ({
      primaryName: _primaryName,
      expectedName,
      groupId,
      primaryId,
      representativeId,
      index,
    }) => {
      await queryCache.invalidateAll();

      const projection = await executeWithSchema(
        context.db,
        z.object({
          representative_activity_id: z.string(),
          primary_activity_id: z.string(),
        }),
        sql`SELECT representative_activity_id::text, primary_activity_id::text
        FROM fitness.v_activity WHERE id = ${groupId}::uuid`,
      );
      expect(projection).toEqual([
        { representative_activity_id: representativeId, primary_activity_id: primaryId },
      ]);

      for (const activityId of [groupId, primaryId, representativeId]) {
        const response = await fetch(`${baseUrl}/api/trpc/activity.byId?batch=1`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: sessionCookie },
          body: JSON.stringify({ "0": { id: activityId } }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject([
          {
            result: {
              data: {
                id: groupId,
                name: expectedName,
                activityType: "walking",
                primaryActivityType: "running",
                sourceDecision: {
                  origin: {
                    status: "resolved",
                    memberActivityId: primaryId,
                    providerId: "apple_health",
                  },
                },
              },
            },
          },
        ]);
      }

      // All five canonical rows are in one projection; the list is ordered by
      // started_at DESC, so paging to this case's index isolates its row.
      const listResponse = await fetch(`${baseUrl}/api/trpc/activity.list?batch=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: sessionCookie },
        body: JSON.stringify({
          "0": { days: null, endDate: "2026-10-26", limit: 1, offset: index },
        }),
      });
      expect(listResponse.status).toBe(200);
      expect(await listResponse.json()).toMatchObject([
        {
          result: {
            data: {
              items: [
                {
                  id: groupId,
                  name: expectedName,
                  canonical_type: "walking",
                  primary_canonical_type: "running",
                },
              ],
            },
          },
        },
      ]);
    },
  );
});
