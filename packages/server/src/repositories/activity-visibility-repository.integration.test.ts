import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { makeSensorStore } from "./activity-calendar-test-helpers.ts";
import { countActivityOriginCalls } from "./activity-origin-call-test-helpers.ts";
import { ActivityOverviewRepository } from "./activity-overview-repository.ts";
import { ActivityVisibilityRepository } from "./activity-visibility-repository.ts";

describe("activity visibility query work", () => {
  let context: TestContext;
  const visibleGroupId = randomUUID();
  const removedGroupId = randomUUID();
  const providerAbsentGroupId = randomUUID();
  const historyGroupId = randomUUID();
  const historyMemberId = randomUUID();
  const firstVisibleMemberId = randomUUID();
  const secondVisibleMemberId = randomUUID();
  const liveMemberId = randomUUID();
  const otherUserGroupId = randomUUID();
  const otherUserId = randomUUID();

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.provider(id, name)
      VALUES ('activity-query-test', 'Activity query test')`);
    await context.db.execute(sql`INSERT INTO fitness.user_profile(id, name)
      VALUES (${otherUserId}, 'Other user')`);
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
        started_at, ended_at, local_time_source, start_utc_offset_minutes, deleted_at, provider_absent_at)
      VALUES
        (${historyMemberId}, ${historyGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'history',
          'climbing', 'climbing', '2020-01-01T05:00:00Z', '2020-01-01T06:00:00Z', 'unknown', NULL, NULL, NULL),
        (${firstVisibleMemberId}, ${visibleGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'first',
          'climbing', 'climbing', '2026-11-16T05:00:00Z', '2026-11-16T06:00:00Z', 'provider_offset', -420, NULL, NULL),
        (${secondVisibleMemberId}, ${visibleGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'second',
          'climbing', 'climbing', '2026-11-16T05:10:00Z', '2026-11-16T05:50:00Z', 'provider_offset', -420, NULL, NULL),
        (${randomUUID()}, ${removedGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'removed',
          'climbing', 'climbing', '2026-11-15T05:00:00Z', '2026-11-15T06:00:00Z', 'unknown', NULL, now(), NULL),
        (${liveMemberId}, ${providerAbsentGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'live',
          'climbing', 'climbing', '2026-11-14T05:00:00Z', '2026-11-14T06:00:00Z', 'unknown', NULL, NULL, NULL),
        (${randomUUID()}, ${providerAbsentGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'absent',
          'climbing', 'climbing', '2026-11-14T05:00:00Z', '2026-11-14T06:00:00Z', 'unknown', NULL, NULL,
          '2026-11-15T00:00:00Z'),
        (${randomUUID()}, ${otherUserGroupId}, ${otherUserId}, 'activity-query-test', 'other',
          'climbing', 'climbing', '2026-11-15T05:00:00Z', '2026-11-15T06:00:00Z', 'unknown', NULL, NULL, NULL)`);
  });
  afterAll(async () => {
    await context.cleanup();
  });

  it("resolves visible group IDs without hydrating recording provenance", async () => {
    const repository = new ActivityVisibilityRepository(context.db, TEST_USER_ID, "UTC");
    const { result, calls } = await countActivityOriginCalls(context, () =>
      repository.resolveVisibleActivityIds([
        visibleGroupId,
        visibleGroupId,
        removedGroupId,
        otherUserGroupId,
      ]),
    );
    expect(result).toEqual(new Set([visibleGroupId]));
    expect(calls).toBe(0);
  });

  it("filters canonical IDs by the source date and entitlement without hydrating provenance", async () => {
    const repository = new ActivityVisibilityRepository(context.db, TEST_USER_ID, "UTC", {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-11-15",
      endDateExclusive: "2026-11-16",
    });
    const { result, calls } = await countActivityOriginCalls(context, () =>
      repository.filterToVisibleCanonicalActivities([
        { id: visibleGroupId },
        { id: removedGroupId },
        { id: otherUserGroupId },
      ]),
    );
    expect(result).toEqual([{ id: visibleGroupId }]);
    expect(calls).toBe(0);
  });

  it("lists the local-date range without hydrating provenance for historical groups", async () => {
    const repository = new ActivityVisibilityRepository(context.db, TEST_USER_ID, "UTC");
    const { result, calls } = await countActivityOriginCalls(context, () =>
      repository.listVisibleActivityIdsInRange("2026-11-15", "2026-11-16"),
    );
    expect(result).toEqual([visibleGroupId]);
    expect(calls).toBe(0);
  });

  it("ranks only this owner's live members and preserves all-history membership fingerprints", async () => {
    const executeSpy = vi.spyOn(context.db, "execute");
    try {
      const repository = new ActivityVisibilityRepository(context.db, TEST_USER_ID, "UTC");
      const rows = await repository.listVisibleActivityIdsWithMembershipKeys();
      expect(rows.map((row) => row.id).sort()).toEqual(
        [historyGroupId, visibleGroupId, providerAbsentGroupId].sort(),
      );
      const fingerprint = (groupId: string, memberIds: string[]) =>
        createHash("sha256")
          .update(`${groupId}:${memberIds.sort().join(",")}`, "utf8")
          .digest("hex");
      expect(rows.find((row) => row.id === historyGroupId)?.membershipKey).toBe(
        fingerprint(historyGroupId, [historyMemberId]),
      );
      expect(rows.find((row) => row.id === visibleGroupId)?.membershipKey).toBe(
        fingerprint(visibleGroupId, [firstVisibleMemberId, secondVisibleMemberId]),
      );
      expect(rows.find((row) => row.id === providerAbsentGroupId)?.membershipKey).toBe(
        fingerprint(providerAbsentGroupId, [liveMemberId]),
      );

      const query = executeSpy.mock.calls[0]?.[0];
      if (!query || typeof query === "string")
        throw new Error("Expected membership visibility SQL");
      const plan = await executeWithSchema(
        context.db,
        z.object({ "QUERY PLAN": z.string() }),
        sql`EXPLAIN (ANALYZE, TIMING OFF) ${query}`,
      );
      const lines = plan.map((row) => row["QUERY PLAN"].trim());
      const ranked = lines.indexOf("CTE ranked");
      expect(ranked).toBeGreaterThanOrEqual(0);
      expect(lines[ranked + 1]).toMatch(/actual rows=4(?:\.0+)? loops=1[)]/);
    } finally {
      executeSpy.mockRestore();
    }
  });

  it("applies limited entitlement to membership visibility", async () => {
    const repository = new ActivityVisibilityRepository(context.db, TEST_USER_ID, "UTC", {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-11-16",
      endDateExclusive: "2026-11-17",
    });
    const rows = await repository.listVisibleActivityIdsWithMembershipKeys();
    expect(rows.map((row) => row.id)).toEqual([visibleGroupId]);
  });

  it("reads visible activity IDs once for the overview windows", async () => {
    const executeSpy = vi.spyOn(context.db, "execute");
    try {
      const sensorStore = makeSensorStore([[], []]);
      const repository = new ActivityOverviewRepository(
        context.db,
        TEST_USER_ID,
        "UTC",
        sensorStore,
        {
          kind: "limited",
          paid: false,
          reason: "free_recent_week",
          startDate: "2026-11-14",
          endDateExclusive: "2026-11-16",
        },
      );
      await repository.getActivityOverview({ weeks: 1, endDate: "2026-11-21" });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const query = executeSpy.mock.calls[0]?.[0];
      if (!query || typeof query === "string") throw new Error("Expected overview SQL");
      const plan = await executeWithSchema(
        context.db,
        z.object({ "QUERY PLAN": z.string() }),
        sql`EXPLAIN (ANALYZE, TIMING OFF) ${query}`,
      );
      const lines = plan.map((row) => row["QUERY PLAN"].trim());
      const ranked = lines.indexOf("CTE ranked");
      expect(ranked).toBeGreaterThanOrEqual(0);
      // Only three live members in this owner's two candidate groups need ranking.
      expect(lines[ranked + 1]).toMatch(/actual rows=3(?:\.0+)? loops=1[)]/);
      expect(vi.mocked(sensorStore.query).mock.calls[0]?.[2]).toMatchObject({
        activityIds: [visibleGroupId, providerAbsentGroupId],
      });
      expect(vi.mocked(sensorStore.query).mock.calls[1]?.[2]).toMatchObject({
        activityIds: [visibleGroupId],
      });
    } finally {
      executeSpy.mockRestore();
    }
  });

  it("bounds overview groups by live local-date members before resolving their canonical start", async () => {
    const firstGroupId = randomUUID();
    const secondGroupId = randomUUID();
    const shiftedGroupId = randomUUID();
    const firstActivityId = randomUUID();
    const secondActivityId = randomUUID();
    const shiftedOlderActivityId = randomUUID();
    const shiftedLiveActivityId = randomUUID();
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type,
        started_at, ended_at, local_time_source, start_utc_offset_minutes, deleted_at, provider_absent_at)
      VALUES
        (${firstActivityId}, ${firstGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'window-first',
          'climbing', 'climbing', '2027-02-28T12:00:00Z', NULL, 'provider_offset', 840, NULL, NULL),
        (${secondActivityId}, ${secondGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'window-second',
          'climbing', 'climbing', '2027-03-15T03:00:00Z', NULL, 'provider_offset', -420, NULL, NULL),
        (${shiftedOlderActivityId}, ${shiftedGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'window-shifted-old',
          'climbing', 'climbing', '2027-02-01T12:00:00Z', NULL, 'unknown', NULL, NULL, NULL),
        (${shiftedLiveActivityId}, ${shiftedGroupId}, ${TEST_USER_ID}, 'activity-query-test', 'window-shifted-live',
          'climbing', 'climbing', '2027-03-12T12:00:00Z', NULL, 'unknown', NULL, NULL, NULL)`);

    const sensorStore = makeSensorStore([[], []]);
    const repository = new ActivityOverviewRepository(context.db, TEST_USER_ID, "UTC", sensorStore);
    await repository.getActivityOverview({ weeks: 1, endDate: "2027-03-14" });

    expect(vi.mocked(sensorStore.query).mock.calls[0]?.[2]).toMatchObject({
      activityIds: [secondGroupId, firstGroupId],
    });
    expect(vi.mocked(sensorStore.query).mock.calls[1]?.[2]).toMatchObject({
      activityIds: [secondGroupId],
    });
  });
});
