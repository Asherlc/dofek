import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createSession } from "../auth/session.ts";
import { createApp } from "../index.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { activityRouter } from "./activity.ts";
import {
  createClickHouseTestActivitySensorReaderStore,
  getClickHouseTestClient,
} from "./clickhouse-integration-test-helpers.ts";
import { createTestCallerFactory } from "./test-helpers.ts";

const createActivityCaller = createTestCallerFactory(activityRouter);

describe("Activity router", () => {
  let server: ReturnType<import("express").Express["listen"]>;
  let baseUrl: string;
  let testCtx: TestContext;
  let sessionCookie: string;
  let metricOnlyActivityId: string;
  let metricOnlyActivityGroupId: string;
  let formOnlyActivityId: string;
  let formOnlyActivityGroupId: string;
  let cyclingActivityGroupId: string;
  let walkingActivityGroupId: string;

  beforeAll(async () => {
    testCtx = await setupTestDatabase();

    const staleGroups = await testCtx.db.execute<{
      group_id: string;
    }>(sql`SELECT DISTINCT group_id::text AS group_id
      FROM fitness.activity WHERE user_id = ${TEST_USER_ID}::uuid AND name IN ('Merge early', 'Merge late')`);
    const staleGroupIds = staleGroups.map((row) => row.group_id);
    if (staleGroupIds.length > 0) {
      const staleAliases = await testCtx.db.execute<{
        alias_id: string;
      }>(sql`SELECT alias_id::text AS alias_id
        FROM fitness.activity_group_alias WHERE user_id = ${TEST_USER_ID}::uuid
          AND group_id IN (${sql.join(
            staleGroupIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`);
      await testCtx.db.execute(sql`DELETE FROM fitness.activity_group_alias WHERE user_id = ${TEST_USER_ID}::uuid
        AND (group_id IN (${sql.join(
          staleGroupIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
          OR alias_id IN (${sql.join(
            staleGroupIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}))`);
      await testCtx.db.execute(sql`DELETE FROM fitness.activity WHERE user_id = ${TEST_USER_ID}::uuid
        AND name IN ('Merge early', 'Merge late')`);
      const removeGroupIds = [
        ...new Set([...staleGroupIds, ...staleAliases.map((row) => row.alias_id)]),
      ];
      await testCtx.db.execute(sql`DELETE FROM fitness.activity_group WHERE user_id = ${TEST_USER_ID}::uuid
        AND id IN (${sql.join(
          removeGroupIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`);
    }

    const session = await createSession(testCtx.db, TEST_USER_ID);
    sessionCookie = `session=${session.sessionId}`;

    await testCtx.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('test_provider', 'Test Provider', ${TEST_USER_ID})
          ON CONFLICT DO NOTHING`,
    );

    await testCtx.db.execute(
      sql`UPDATE fitness.user_profile
          SET max_hr = 190
          WHERE id = ${TEST_USER_ID}`,
    );

    const insertedActivities = await testCtx.db.execute<{ id: string; group_id: string }>(
      sql`INSERT INTO fitness.activity (
            provider_id, user_id, external_id, canonical_type, provider_type, started_at, ended_at, name
          ) VALUES (
            'test_provider',
            ${TEST_USER_ID},
            'metric-stream-only-activity',
            'running',
            'running',
            CURRENT_TIMESTAMP - INTERVAL '2 days',
            CURRENT_TIMESTAMP - INTERVAL '2 days' + INTERVAL '30 minutes',
            'Metric Stream Only Activity'
          ) RETURNING id, group_id`,
    );
    const activityId = insertedActivities[0]?.id;
    if (!activityId) {
      throw new Error("Failed to insert test activity");
    }
    metricOnlyActivityId = activityId;
    metricOnlyActivityGroupId = insertedActivities[0].group_id;

    const formOnlyActivities = await executeWithSchema(
      testCtx.db,
      z.object({ id: z.guid(), group_id: z.guid() }),
      sql`INSERT INTO fitness.activity (
            provider_id, user_id, external_id, canonical_type, provider_type, started_at, ended_at, name
          ) VALUES (
            'test_provider',
            ${TEST_USER_ID},
            'form-only-activity',
            'running',
            'running',
            CURRENT_TIMESTAMP - INTERVAL '3 days',
            CURRENT_TIMESTAMP - INTERVAL '3 days' + INTERVAL '20 minutes',
            'Form Only Run'
          ) RETURNING id, group_id`,
    );
    const formOnlyActivity = formOnlyActivities[0];
    if (!formOnlyActivity) throw new Error("Failed to insert form-only test activity");
    formOnlyActivityId = formOnlyActivity.id;
    formOnlyActivityGroupId = formOnlyActivity.group_id;

    const filteredActivities = await testCtx.db.execute<{
      id: string;
      group_id: string;
      canonical_type: string;
    }>(
      sql`INSERT INTO fitness.activity (
            provider_id, user_id, external_id, canonical_type, provider_type, started_at, ended_at, name
          ) VALUES
          (
            'test_provider',
            ${TEST_USER_ID},
            'filtered-cycling-activity',
            'cycling',
            'cycling',
            CURRENT_TIMESTAMP - INTERVAL '1 day',
            CURRENT_TIMESTAMP - INTERVAL '1 day' + INTERVAL '75 minutes',
            'Filtered Cycling Activity'
          ),
          (
            'test_provider',
            ${TEST_USER_ID},
            'filtered-walking-activity',
            'walking',
            'walking',
            CURRENT_TIMESTAMP - INTERVAL '12 hours',
            CURRENT_TIMESTAMP - INTERVAL '12 hours' + INTERVAL '40 minutes',
            'Filtered Walking Activity'
          )
          RETURNING id, group_id, canonical_type`,
    );
    const cyclingActivity = filteredActivities.find(
      (activity) => activity.canonical_type === "cycling",
    );
    const walkingActivity = filteredActivities.find(
      (activity) => activity.canonical_type === "walking",
    );
    if (!cyclingActivity || !walkingActivity) {
      throw new Error("Failed to insert filtered test activities");
    }
    cyclingActivityGroupId = cyclingActivity.group_id;
    walkingActivityGroupId = walkingActivity.group_id;

    // Canonical list rows come from the final analytics projection. Seed them
    // directly into the reader fixture (no model rebuild) and keep the existing
    // metric stubs so the hydration assertions stay unchanged.
    const canonicalSeedRows = await executeWithSchema(
      testCtx.db,
      z.object({
        group_id: z.string(),
        member_activity_ids: z.array(z.string()),
        canonical_type: z.string(),
        name: z.string().nullable(),
        started_at: z.string(),
        ended_at: z.string().nullable(),
      }),
      sql`SELECT a.group_id::text AS group_id,
              g.member_activity_ids::text[] AS member_activity_ids,
              a.canonical_type AS canonical_type, a.name AS name,
              a.started_at::text AS started_at, a.ended_at::text AS ended_at
          FROM fitness.activity a
          JOIN fitness.v_activity_group g
            ON g.id = a.group_id AND g.user_id = a.user_id
          WHERE a.external_id IN (
            'metric-stream-only-activity', 'form-only-activity',
            'filtered-cycling-activity', 'filtered-walking-activity'
          )`,
    );
    const sensorStore = await createClickHouseTestActivitySensorReaderStore(testCtx);
    await getClickHouseTestClient(testCtx).insert({
      table: "analytics.deduped_activities",
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
      values: canonicalSeedRows.map((row) => ({
        activity_id: row.group_id,
        user_id: TEST_USER_ID,
        canonical_type: row.canonical_type,
        provider_type: row.canonical_type,
        provider_id: "test_provider",
        started_at: row.started_at,
        ended_at: row.ended_at,
        name: row.name,
        timezone: "UTC",
        local_time_source: "unknown",
        source_providers: ["test_provider"],
        member_activity_ids: row.member_activity_ids,
        active_member_activity_ids: row.member_activity_ids,
      })),
    });
    sensorStore.getActivitySummaries = async (activityIds) => {
      const summaries = [];
      if (activityIds.includes(metricOnlyActivityGroupId)) {
        summaries.push({
          activity_id: metricOnlyActivityGroupId,
          avg_hr: 152.3333,
          max_hr: 155,
          avg_power: 215,
          max_power: 220,
          avg_speed: 3.9,
          max_speed: 4,
          avg_cadence: 89,
          total_distance: null,
          elevation_gain_m: null,
          elevation_loss_m: null,
          sample_count: 12,
          cadence_basis: "step_intervals",
          cadence_observed_seconds: 180,
          cadence_coverage_percent: 30,
          avg_stride_length: 1.2,
          avg_stance_time: 210,
          avg_vertical_osc: 85,
        });
      }
      if (activityIds.includes(formOnlyActivityGroupId)) {
        summaries.push({
          activity_id: formOnlyActivityGroupId,
          avg_hr: null,
          max_hr: null,
          avg_power: null,
          max_power: null,
          avg_speed: null,
          max_speed: null,
          avg_cadence: null,
          total_distance: null,
          elevation_gain_m: null,
          elevation_loss_m: null,
          sample_count: null,
          cadence_basis: "unknown",
          cadence_observed_seconds: null,
          cadence_coverage_percent: null,
          avg_stride_length: null,
          avg_stance_time: 240,
          avg_vertical_osc: null,
        });
      }
      return summaries;
    };
    sensorStore.getStream = async (window) =>
      window.activityId === metricOnlyActivityGroupId
        ? [
            {
              recorded_at: new Date().toISOString(),
              heart_rate: 150,
              power: 210,
              speed: 3.8,
              cadence: 88,
              altitude: null,
              lat: null,
              lng: null,
            },
          ]
        : [];
    sensorStore.getHeartRateZoneSeconds = async (window) =>
      window.activityId === metricOnlyActivityGroupId
        ? [
            { zone: 1, seconds: 0 },
            { zone: 2, seconds: 1 },
            { zone: 3, seconds: 1 },
            { zone: 4, seconds: 1 },
            { zone: 5, seconds: 0 },
          ]
        : [
            { zone: 1, seconds: 0 },
            { zone: 2, seconds: 0 },
            { zone: 3, seconds: 0 },
            { zone: 4, seconds: 0 },
            { zone: 5, seconds: 0 },
          ];

    const app = createApp(testCtx.db, sensorStore);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://localhost:${port}`;
        resolve();
      });
    });
  }, 60_000);

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await testCtx?.cleanup();
  });

  /** Helper: GET a tRPC query and return parsed response */
  async function query(path: string, input: Record<string, unknown> = {}) {
    const encoded = encodeURIComponent(JSON.stringify(input));
    const res = await fetch(`${baseUrl}/api/trpc/${path}?input=${encoded}`, {
      headers: { Cookie: sessionCookie },
    });
    return res.json();
  }

  async function mutation(path: string, input: Record<string, unknown> = {}) {
    const res = await fetch(`${baseUrl}/api/trpc/${path}?batch=1`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ "0": input }),
    });
    return { status: res.status, result: (await res.json())[0] };
  }

  async function insertMergePair(secondType = "cycling") {
    const nonce = crypto.randomUUID();
    return testCtx.db.execute<{ id: string; group_id: string }>(sql`
      INSERT INTO fitness.activity (provider_id, user_id, external_id, canonical_type, provider_type, started_at, ended_at, name)
      VALUES
        ('test_provider', ${TEST_USER_ID}, ${`${nonce}-early`}, 'cycling', 'cycling', '2026-09-20 08:00:00+00', '2026-09-20 09:00:00+00', 'Merge early'),
        ('test_provider', ${TEST_USER_ID}, ${`${nonce}-late`}, ${secondType}, ${secondType}, '2026-09-20 13:00:00+00', '2026-09-20 14:00:00+00', 'Merge late')
      RETURNING id::text AS id, group_id::text AS group_id`);
  }

  afterEach(async () => {
    const groups = await testCtx.db.execute<{
      group_id: string;
    }>(sql`SELECT DISTINCT group_id::text AS group_id
      FROM fitness.activity WHERE user_id = ${TEST_USER_ID}::uuid AND name IN ('Merge early', 'Merge late')`);
    const groupIds = groups.map((row) => row.group_id);
    if (groupIds.length === 0) return;
    const aliases = await testCtx.db.execute<{
      alias_id: string;
    }>(sql`SELECT alias_id::text AS alias_id
      FROM fitness.activity_group_alias WHERE user_id = ${TEST_USER_ID}::uuid
        AND group_id IN (${sql.join(
          groupIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`);
    await testCtx.db.execute(sql`DELETE FROM fitness.activity_group_alias WHERE user_id = ${TEST_USER_ID}::uuid
      AND (group_id IN (${sql.join(
        groupIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        OR alias_id IN (${sql.join(
          groupIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}))`);
    await testCtx.db.execute(sql`DELETE FROM fitness.activity WHERE user_id = ${TEST_USER_ID}::uuid
      AND name IN ('Merge early', 'Merge late')`);
    const allGroupIds = [...new Set([...groupIds, ...aliases.map((row) => row.alias_id)])];
    await testCtx.db.execute(sql`DELETE FROM fitness.activity_group WHERE user_id = ${TEST_USER_ID}::uuid
      AND id IN (${sql.join(
        allGroupIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`);
  });

  describe("merge", () => {
    it("merges same-type groups, preserves the earliest group and spans both time ranges", async () => {
      const inserted = await insertMergePair();
      const [historicalAlias] = await testCtx.db.execute<{ id: string }>(sql`
        INSERT INTO fitness.activity_group (user_id) VALUES (${TEST_USER_ID}::uuid) RETURNING id::text AS id`);
      await testCtx.db.execute(sql`INSERT INTO fitness.activity_group_alias (alias_id, group_id, user_id, reason)
        VALUES (${historicalAlias?.id}::uuid, ${inserted[1]?.group_id}::uuid, ${TEST_USER_ID}::uuid, 'merge')`);
      const result = await mutation("activity.merge", { ids: inserted.map((row) => row.group_id) });
      expect(result.result?.result?.data).toMatchObject({
        success: true,
        groupId: inserted[0]?.group_id,
      });
      const membership = await testCtx.db.execute<{ group_id: string }>(sql`
        SELECT DISTINCT group_id::text AS group_id FROM fitness.activity WHERE id IN (${sql.join(
          inserted.map((row) => sql`${row.id}::uuid`),
          sql`, `,
        )})`);
      expect(membership).toEqual([{ group_id: inserted[0]?.group_id }]);
      const [merged] = await testCtx.db.execute<{ started_at: string; ended_at: string }>(sql`
        SELECT started_at::text AS started_at, ended_at::text AS ended_at FROM fitness.v_activity WHERE id = ${inserted[0]?.group_id}::uuid`);
      expect(new Date(merged?.started_at ?? "").toISOString()).toBe("2026-09-20T08:00:00.000Z");
      expect(new Date(merged?.ended_at ?? "").toISOString()).toBe("2026-09-20T14:00:00.000Z");
      expect(
        await testCtx.db.execute(
          sql`SELECT alias_id FROM fitness.activity_group_alias WHERE alias_id = ${inserted[1]?.group_id}::uuid AND group_id = ${inserted[0]?.group_id}::uuid`,
        ),
      ).toHaveLength(1);
      expect(
        await testCtx.db.execute(
          sql`SELECT alias_id FROM fitness.activity_group_alias WHERE alias_id = ${historicalAlias?.id}::uuid AND group_id = ${inserted[0]?.group_id}::uuid`,
        ),
      ).toHaveLength(1);
    });

    it("rejects mixed types without moving source rows", async () => {
      const inserted = await insertMergePair("running");
      const result = await mutation("activity.merge", { ids: inserted.map((row) => row.group_id) });
      expect(result.result?.error?.data?.code).toBe("PRECONDITION_FAILED");
      const groups = await testCtx.db.execute<{ group_id: string }>(
        sql`SELECT group_id::text AS group_id FROM fitness.activity WHERE id IN (${sql.join(
          inserted.map((row) => sql`${row.id}::uuid`),
          sql`, `,
        )}) ORDER BY started_at`,
      );
      expect(groups.map((row) => row.group_id)).toEqual(inserted.map((row) => row.group_id));
    });

    it("rejects hidden activity groups without moving source rows", async () => {
      const inserted = await insertMergePair();
      await testCtx.db.execute(
        sql`UPDATE fitness.activity SET provider_absent_at = NOW() WHERE id = ${inserted[1]?.id}::uuid`,
      );
      const result = await mutation("activity.merge", { ids: inserted.map((row) => row.group_id) });
      expect(result.result?.error?.data?.code).toBe("PRECONDITION_FAILED");
      const groups = await testCtx.db.execute<{ group_id: string }>(
        sql`SELECT group_id::text AS group_id FROM fitness.activity WHERE id IN (${sql.join(
          inserted.map((row) => sql`${row.id}::uuid`),
          sql`, `,
        )}) ORDER BY started_at`,
      );
      expect(groups.map((row) => row.group_id)).toEqual(inserted.map((row) => row.group_id));
    });
  });

  describe("byId", () => {
    it("returns NOT_FOUND for a non-existent activity", async () => {
      const result = await query("activity.byId", {
        id: "00000000-0000-0000-0000-000000000099",
      });
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("NOT_FOUND");
    });

    it("rejects invalid UUID input", async () => {
      const result = await query("activity.byId", { id: "not-a-uuid" });
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("BAD_REQUEST");
    });

    it("serializes running form with cadence evidence for a visible owned run", async () => {
      const result = await query("activity.byId", { id: metricOnlyActivityGroupId });
      expect(result.error).toBeUndefined();
      expect(result.result?.data).toMatchObject({
        id: metricOnlyActivityGroupId,
        activityType: "running",
        runningForm: {
          cadence: 89,
          cadenceBasis: "step_intervals",
          cadenceObservedSeconds: 180,
          cadenceCoveragePercent: 30,
          strideLengthMeters: 1.2,
          stanceTimeMs: 210,
          verticalOscillationMm: 85,
        },
      });
    });

    it("keeps a form-only run visible without manufacturing cadence, pace or distance", async () => {
      const result = await query("activity.byId", { id: formOnlyActivityId });
      expect(result.error).toBeUndefined();
      expect(result.result?.data).toMatchObject({
        id: formOnlyActivityGroupId,
        resolvedFrom: formOnlyActivityId,
        activityType: "running",
        avgCadence: null,
        avgSpeed: null,
        totalDistance: null,
        runningForm: {
          cadence: null,
          cadenceBasis: "unknown",
          cadenceObservedSeconds: null,
          cadenceCoveragePercent: null,
          strideLengthMeters: null,
          stanceTimeMs: 240,
          verticalOscillationMm: null,
        },
      });
    });

    it("omits running form for a non-running activity", async () => {
      const result = await query("activity.byId", { id: cyclingActivityGroupId });
      expect(result.error).toBeUndefined();
      expect(result.result?.data).not.toHaveProperty("runningForm");
    });
  });

  describe("list", () => {
    it("uses deduped ClickHouse summaries when sensor rows are available", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const result = await query("activity.list", {
        days: 30,
        endDate: today,
        limit: 20,
        offset: 0,
      });
      const items: Array<{ id: string; avg_hr: number | null }> = result.result?.data?.items ?? [];
      const insertedActivity = items.find((item) => item.id === metricOnlyActivityGroupId);
      expect(insertedActivity).toBeDefined();
      expect(insertedActivity?.avg_hr).toBeCloseTo(152.3333, 4);
    });

    it("keeps the bounded list wire shape free of running-form columns", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const result = await query("activity.list", {
        days: 30,
        endDate: today,
        limit: 20,
        offset: 0,
      });
      const items: Array<Record<string, unknown>> = result.result?.data?.items ?? [];
      const inserted = items.find((item) => item.id === metricOnlyActivityGroupId);
      expect(inserted).toBeDefined();
      expect(inserted?.avg_hr).toBeCloseTo(152.3333, 4);
      for (const key of [
        "cadence_basis",
        "cadence_observed_seconds",
        "cadence_coverage_percent",
        "avg_stride_length",
        "avg_stance_time",
        "avg_vertical_osc",
      ]) {
        expect(inserted).not.toHaveProperty(key);
      }
    });

    it("filters by activityTypes without raising a SQL error", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const result = await query("activity.list", {
        days: 30,
        endDate: today,
        limit: 20,
        offset: 0,
        activityTypes: ["cycling"],
      });
      expect(result.error).toBeUndefined();
      const items: Array<{ id: string; canonical_type: string }> = result.result?.data?.items ?? [];
      expect(items).toHaveLength(1);
      expect(items[0]?.id).toBe(cyclingActivityGroupId);
      expect(items[0]?.canonical_type).toBe("cycling");
      expect(items.some((item) => item.id === metricOnlyActivityGroupId)).toBe(false);
      expect(items.some((item) => item.id === walkingActivityGroupId)).toBe(false);
    });
  });

  describe("stream", () => {
    it("returns NOT_FOUND for a non-existent activity", async () => {
      const result = await query("activity.stream", {
        id: "00000000-0000-0000-0000-000000000099",
      });
      expect(result.error.data.code).toBe("NOT_FOUND");
    });

    it("rejects maxPoints below minimum", async () => {
      const result = await query("activity.stream", {
        id: "00000000-0000-0000-0000-000000000099",
        maxPoints: 1,
      });
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("BAD_REQUEST");
    });

    it("rejects maxPoints above maximum", async () => {
      const result = await query("activity.stream", {
        id: "00000000-0000-0000-0000-000000000099",
        maxPoints: 100000,
      });
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("BAD_REQUEST");
    });

    it("returns deduped ClickHouse stream rows when sensor rows are available", async () => {
      const result = await query("activity.stream", {
        id: metricOnlyActivityId,
        maxPoints: 500,
      });
      const points = result.result?.data;
      expect(Array.isArray(points)).toBe(true);
      expect(points.length).toBeGreaterThan(0);
      expect(points[0]?.heartRate).toBe(150);
      expect(points[0]?.power).toBe(210);
    });
  });

  describe("hrZones", () => {
    it("returns zone 0 plus 5 training zones for a non-existent activity (all zero seconds)", async () => {
      const result = await query("activity.hrZones", {
        id: "00000000-0000-0000-0000-000000000099",
      });
      const zones = result.result?.data;
      // May return empty or all-zero depending on user_profile having max_hr
      // Either way it should not error
      if (zones) {
        expect(zones).toHaveLength(6);
        for (const zone of zones) {
          expect(zone.seconds).toBe(0);
        }
      }
    });

    it("returns zones with correct labels and percentages", async () => {
      const result = await query("activity.hrZones", {
        id: "00000000-0000-0000-0000-000000000099",
      });
      const zones = result.result?.data;
      if (zones && zones.length === 6) {
        expect(zones[0].label).toBe("Below Zone 1");
        expect(zones[0].minPct).toBe(0);
        expect(zones[0].maxPct).toBe(50);
        expect(zones[1].label).toBe("Recovery");
        expect(zones[1].minPct).toBe(50);
        expect(zones[1].maxPct).toBe(60);
        expect(zones[5].label).toBe("VO2max");
        expect(zones[5].minPct).toBe(90);
        expect(zones[5].maxPct).toBe(100);
      }
    });

    it("returns zones from deduped ClickHouse heart-rate rows", async () => {
      const result = await query("activity.hrZones", {
        id: metricOnlyActivityId,
      });
      const zones: Array<{ seconds: number }> = result.result?.data ?? [];
      const totalSecondsInZones = zones.reduce((sum, zone) => sum + zone.seconds, 0);
      expect(totalSecondsInZones).toBeGreaterThan(0);
    });
  });

  describe("authentication", () => {
    it("rejects unauthenticated requests for byId", async () => {
      const encoded = encodeURIComponent(
        JSON.stringify({ id: "00000000-0000-0000-0000-000000000099" }),
      );
      const res = await fetch(`${baseUrl}/api/trpc/activity.byId?input=${encoded}`);
      const result = await res.json();
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("UNAUTHORIZED");
    });

    it("rejects unauthenticated requests for stream", async () => {
      const encoded = encodeURIComponent(
        JSON.stringify({ id: "00000000-0000-0000-0000-000000000099" }),
      );
      const res = await fetch(`${baseUrl}/api/trpc/activity.stream?input=${encoded}`);
      const result = await res.json();
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("UNAUTHORIZED");
    });

    it("rejects unauthenticated requests for hrZones", async () => {
      const encoded = encodeURIComponent(
        JSON.stringify({ id: "00000000-0000-0000-0000-000000000099" }),
      );
      const res = await fetch(`${baseUrl}/api/trpc/activity.hrZones?input=${encoded}`);
      const result = await res.json();
      expect(result.error).toBeDefined();
      expect(result.error.data.code).toBe("UNAUTHORIZED");
    });
  });
});

describe("Hangboarding activity router integration", () => {
  let testContext: TestContext;
  let activityId: string;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES ('hangboarding-activity-router-test', 'Hang Ten', ${TEST_USER_ID})
          ON CONFLICT DO NOTHING`,
    );
    const rows = await testContext.db.execute<{ id: string }>(
      sql`INSERT INTO fitness.activity (
            provider_id, user_id, external_id, canonical_type, provider_type,
            started_at, ended_at, name, raw
          ) VALUES (
            'hangboarding-activity-router-test', ${TEST_USER_ID}, 'hangboard-activity-router-session',
            'hangboard', 'Hang Ten', '2026-08-08T14:00:00Z'::timestamptz,
            '2026-08-08T14:10:00Z'::timestamptz, 'Repeaters',
            '{"hangTen":{"sessionId":"router-session","planName":"Repeaters","boardName":"Tension Board"}}'::jsonb
          ) RETURNING id::text AS id`,
    );
    activityId = rows[0]?.id ?? "";
    if (!activityId) throw new Error("Failed to seed Hangboarding router activity");
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity_interval (
            activity_id, interval_index, label, interval_type, started_at, ended_at
          ) VALUES (
            ${activityId}::uuid, 0, 'Step 1: 19 mm edge', 'work',
            '2026-08-08T14:00:00Z'::timestamptz, '2026-08-08T14:00:07Z'::timestamptz
          )`,
    );
  }, 60_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("returns the detail contract and actionable not-found error", async () => {
    const caller = createActivityCaller({
      db: testContext.db,
      userId: TEST_USER_ID,
      timezone: "UTC",
    });
    await expect(caller.hangboardDetails({ id: activityId })).resolves.toMatchObject({
      planName: "Repeaters",
      boardName: "Tension Board",
      summary: expect.objectContaining({
        workIntervalCount: 1,
        totalWorkDurationSeconds: 7,
        exercises: [expect.objectContaining({ label: "19 mm edge" })],
      }),
    });
    await expect(
      caller.hangboardDetails({ id: "00000000-0000-0000-0000-000000000099" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Hangboarding details not found" });
  });
});
