import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { executeWithSchema } from "../../../../src/db/execute-with-schema.ts";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import { ActivityRepository, type ActivitySensorWindowRequests } from "./activity-repository.ts";

const OWNER = TEST_USER_ID;
const FOREIGN = "b0000000-0000-4000-8000-000000000001";
const GROUP = "b0000000-0000-4000-8000-000000000010";
const MEMBER = "b0000000-0000-4000-8000-000000000011";
const SECOND_MEMBER = "b0000000-0000-4000-8000-000000000012";
const ALIAS = "b0000000-0000-4000-8000-000000000013";
const DELETED_GROUP = "b0000000-0000-4000-8000-000000000014";
const DELETED_MEMBER = "b0000000-0000-4000-8000-000000000015";
const LIVE_MEMBER = "b0000000-0000-4000-8000-000000000016";
const ABSENT_GROUP = "b0000000-0000-4000-8000-000000000017";
const ABSENT_MEMBER = "b0000000-0000-4000-8000-000000000018";
const FOREIGN_GROUP = "b0000000-0000-4000-8000-000000000019";
const FOREIGN_MEMBER = "b0000000-0000-4000-8000-00000000001a";
const SUPERSEDED_GROUP = "b0000000-0000-4000-8000-000000000020";
const SUPERSEDED_REVISION = "b0000000-0000-4000-8000-000000000021";
const REVISION_GROUP = "b0000000-0000-4000-8000-000000000022";
const REVISION_MEMBER = "b0000000-0000-4000-8000-000000000023";

const fullAccess: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };
const insideWindow: AccessWindow = {
  kind: "limited",
  paid: false,
  reason: "free_recent_week",
  startDate: "2026-08-01",
  endDateExclusive: "2026-08-02",
};
const outsideWindow: AccessWindow = {
  kind: "limited",
  paid: false,
  reason: "free_recent_week",
  startDate: "2026-09-01",
  endDateExclusive: "2026-09-02",
};

function lookup(
  ctx: TestContext,
  id: string,
  userId = OWNER,
  accessWindow: AccessWindow = fullAccess,
) {
  return new ActivityRepository(
    ctx.db,
    userId,
    "UTC",
    accessWindow,
    undefined,
    new Map(),
  ).getActivityMemberIds(id);
}

describe("activity image member lookup", () => {
  let ctx: TestContext;

  function captureStatements() {
    const statements: SQL[] = [];
    const db = {
      execute: (query: SQL) => {
        statements.push(query);
        return ctx.db.execute(query);
      },
    };
    return { statements, db };
  }

  beforeAll(async () => {
    ctx = await setupTestDatabase();
    await ctx.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name) VALUES (${FOREIGN}, 'Image member lookup foreign owner')`,
    );
    await ctx.db.execute(
      sql`INSERT INTO fitness.provider (id, name)
        VALUES ('image_member_test', 'Image member test'), ('apple_health', 'Apple Health')
        ON CONFLICT (id) DO NOTHING`,
    );
    await ctx.db.execute(
      sql`INSERT INTO fitness.activity (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at)
        VALUES
        (${MEMBER}, ${GROUP}, ${OWNER}, 'image_member_test', 'owned-one', 'cycling', 'Ride', '2026-08-01T00:00:00Z', '2026-08-01T11:00:00Z'),
        (${SECOND_MEMBER}, ${GROUP}, ${OWNER}, 'image_member_test', 'owned-two', 'cycling', 'Ride', '2026-08-02T00:00:00Z', '2026-08-02T11:00:00Z'),
        (${LIVE_MEMBER}, ${DELETED_GROUP}, ${OWNER}, 'image_member_test', 'live-member', 'cycling', 'Ride', '2026-08-02T00:00:00Z', '2026-08-02T11:00:00Z'),
        (${DELETED_MEMBER}, ${DELETED_GROUP}, ${OWNER}, 'image_member_test', 'deleted-member', 'cycling', 'Ride', '2026-08-02T10:00:00Z', '2026-08-02T11:00:00Z'),
        (${FOREIGN_MEMBER}, ${FOREIGN_GROUP}, ${FOREIGN}, 'image_member_test', 'foreign-member', 'cycling', 'Ride', '2026-08-02T10:00:00Z', '2026-08-02T11:00:00Z')`,
    );
    await ctx.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = now() WHERE id = ${DELETED_MEMBER}`,
    );
    await ctx.db.execute(
      sql`INSERT INTO fitness.activity
        (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at, provider_absent_at)
        VALUES (${ABSENT_MEMBER}, ${ABSENT_GROUP}, ${OWNER}, 'image_member_test', 'absent-member', 'cycling', 'Ride', '2026-08-03T10:00:00Z', '2026-08-03T11:00:00Z', now())`,
    );
    await ctx.db.execute(
      sql`INSERT INTO fitness.activity_group (id, user_id) VALUES (${ALIAS}, ${OWNER})`,
    );
    await ctx.db.execute(
      sql`INSERT INTO fitness.activity_group_alias (alias_id, group_id, user_id, reason)
        VALUES (${ALIAS}, ${GROUP}, ${OWNER}, 'merge')`,
    );
    // Two HealthKit revisions of one workout in different groups: the lower
    // sync version must not keep its own group addressable.
    await ctx.db.execute(
      sql`INSERT INTO fitness.activity
        (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at, raw)
        VALUES
        (${SUPERSEDED_REVISION}, ${SUPERSEDED_GROUP}, ${OWNER}, 'apple_health', 'revision-v1', 'cycling', 'Workout', '2026-08-04T10:00:00Z', '2026-08-04T11:00:00Z',
           '{"metadata":{"HKMetadataKeySyncIdentifier":"image-member-revision","HKMetadataKeySyncVersion":"1"}}'::jsonb),
        (${REVISION_MEMBER}, ${REVISION_GROUP}, ${OWNER}, 'apple_health', 'revision-v2', 'cycling', 'Workout', '2026-08-04T10:00:00Z', '2026-08-04T11:00:00Z',
           '{"metadata":{"HKMetadataKeySyncIdentifier":"image-member-revision","HKMetadataKeySyncVersion":"2"}}'::jsonb)`,
    );
    await ctx.db.execute(
      sql`INSERT INTO fitness.activity (user_id, provider_id, external_id, canonical_type, provider_type, started_at)
        SELECT ${OWNER}::uuid, 'image_member_test', 'history-' || n, 'cycling', 'Ride', now() - n * interval '1 day'
        FROM generate_series(1, 500) AS history(n)`,
    );
    await ctx.db.execute(sql`ANALYZE fitness.activity`);
    await ctx.db.execute(sql`ANALYZE fitness.activity_group`);
  }, 120_000);

  afterAll(async () => {
    await ctx?.cleanup();
  });

  it("resolves owned group, member, and alias ids to the same member set", async () => {
    const expected = [MEMBER, SECOND_MEMBER];
    const group = await lookup(ctx, GROUP);
    expect(group).toEqual(expected);
    expect(await lookup(ctx, MEMBER)).toEqual(expected);
    expect(await lookup(ctx, SECOND_MEMBER)).toEqual(expected);
    expect(await lookup(ctx, ALIAS)).toEqual(expected);
  });

  it("keeps the live group member and hides an explicitly deleted member", async () => {
    expect(await lookup(ctx, DELETED_GROUP)).toEqual([LIVE_MEMBER]);
    expect(await lookup(ctx, DELETED_MEMBER)).toEqual([LIVE_MEMBER]);
  });

  it("returns null for provider-absent and foreign-owned activities", async () => {
    expect(await lookup(ctx, ABSENT_GROUP)).toBeNull();
    expect(await lookup(ctx, ABSENT_MEMBER)).toBeNull();
    expect(await lookup(ctx, FOREIGN_MEMBER)).toBeNull();
    expect(await lookup(ctx, FOREIGN_MEMBER, FOREIGN)).toEqual([FOREIGN_MEMBER]);
  });

  it("applies limited access boundaries to the member lookup", async () => {
    expect(await lookup(ctx, GROUP, OWNER, insideWindow)).toEqual([MEMBER, SECOND_MEMBER]);
    expect(
      await lookup(ctx, GROUP, OWNER, {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-08-01",
        endDateExclusive: "2026-08-03",
      }),
    ).toEqual([MEMBER, SECOND_MEMBER]);
    expect(
      await lookup(ctx, GROUP, OWNER, {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-08-02",
        endDateExclusive: "2026-08-03",
      }),
    ).toBeNull();
    expect(await lookup(ctx, DELETED_GROUP, OWNER, insideWindow)).toBeNull();
    expect(await lookup(ctx, GROUP, OWNER, outsideWindow)).toBeNull();
    expect(await lookup(ctx, MEMBER, OWNER, outsideWindow)).toBeNull();
  });

  it("does not expose a superseded Apple revision group across groups", async () => {
    expect(await lookup(ctx, REVISION_MEMBER)).toEqual([REVISION_MEMBER]);
    expect(await lookup(ctx, REVISION_GROUP)).toEqual([REVISION_MEMBER]);
    expect(await lookup(ctx, SUPERSEDED_REVISION)).toBeNull();
    expect(await lookup(ctx, SUPERSEDED_GROUP)).toBeNull();
  });

  it("shares concurrent image-first and sensor-window member lookups", async () => {
    const { statements, db } = captureStatements();
    const requests: ActivitySensorWindowRequests = new Map();
    const imageRepository = new ActivityRepository(
      db,
      OWNER,
      "UTC",
      fullAccess,
      undefined,
      requests,
    );
    const sensorRepository = new ActivityRepository(
      db,
      OWNER,
      "UTC",
      fullAccess,
      undefined,
      requests,
    );

    const [memberIds, sensorWindow] = await Promise.all([
      imageRepository.getActivityMemberIds(GROUP),
      sensorRepository.findSensorWindow(GROUP),
    ]);

    expect(memberIds).toEqual([MEMBER, SECOND_MEMBER]);
    expect(sensorWindow?.activityId).toBe(GROUP);
    expect(sensorWindow?.memberActivityIds).toEqual([MEMBER, SECOND_MEMBER]);
    expect(statements).toHaveLength(2);
    expect(requests.size).toBe(0);
  });

  it("reads only the requested group when the owner has 500 other activities", async () => {
    const { statements, db } = captureStatements();

    const repo = new ActivityRepository(db, OWNER, "UTC", fullAccess, undefined, new Map());
    const memberIds = await repo.getActivityMemberIds(GROUP);
    expect(memberIds).toEqual([MEMBER, SECOND_MEMBER]);

    const explainPlanRowSchema = z.object({
      "QUERY PLAN": z.array(z.object({ Plan: z.json() })).length(1),
    });

    expect(statements.length).toBeGreaterThan(0);
    for (const stmt of statements) {
      const [row] = await executeWithSchema(
        ctx.db,
        explainPlanRowSchema,
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${stmt}`,
      );
      const explain = row?.["QUERY PLAN"][0];
      const plan = explain?.Plan;
      if (!explain || typeof plan !== "object" || plan === null || Array.isArray(plan)) {
        throw new Error("Expected an executed PostgreSQL plan");
      }

      const nodes = [plan];
      let peakRows = 0;
      for (const node of nodes) {
        if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
        const loops = Number(node["Actual Loops"] ?? 0);
        const rows = Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0);
        peakRows = Math.max(peakRows, rows * loops);
        if (Array.isArray(node.Plans)) nodes.push(...node.Plans);
      }

      expect(peakRows).toBeLessThan(100);
    }
  });
});
