import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { persistClimbingLogEntries } from "../../../../src/db/climbing-log-sync.ts";
import { activity, activityGroup } from "../../../../src/db/schema/activity.ts";
import { provider, userProfile } from "../../../../src/db/schema/reference.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { ClimbingVolumeRepository } from "./climbing-volume-repository.ts";

const timezone = "America/Los_Angeles";
const evaluationTime = new Date("2026-11-17T02:00:00Z");
const recordingProvider = "climbing-volume-recording";
const secondProvider = "climbing-volume-second-source";
const logProvider = "climbing-volume-logs";

describe("ClimbingVolumeRepository", () => {
  let context: TestContext;
  let userId: string;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db
      .insert(provider)
      .values([recordingProvider, secondProvider, logProvider].map((id) => ({ id, name: id })));
  }, 60_000);

  beforeEach(async () => {
    userId = randomUUID();
    await context.db.insert(userProfile).values({ id: userId, name: "Climbing volume test" });
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  async function addActivity(
    startedAt: string,
    endedAt: string | null,
    overrides: Partial<typeof activity.$inferInsert> = {},
  ) {
    const owner = overrides.userId ?? userId;
    const groupId = overrides.groupId ?? randomUUID();
    await context.db
      .insert(activityGroup)
      .values({ id: groupId, userId: owner })
      .onConflictDoNothing();
    await context.db.insert(activity).values({
      userId: owner,
      groupId,
      externalId: randomUUID(),
      providerId: recordingProvider,
      canonicalType: "climbing",
      providerType: "climbing",
      startedAt: new Date(startedAt),
      endedAt: endedAt === null ? null : new Date(endedAt),
      ...overrides,
    });
    return groupId;
  }

  async function addBaseline() {
    // The first workout starts at midnight on the first baseline date, before DST ends.
    await addActivity("2026-10-13T07:00:00Z", "2026-10-13T13:00:00Z");
    // This workout crosses into the first recent date and belongs to the baseline by its start.
    await addActivity("2026-11-10T07:30:00Z", "2026-11-10T13:30:00Z");
  }

  async function addLog(
    date: string,
    count: number,
    input?: { providerId: string; activityId?: string; includeVScale?: boolean },
  ) {
    await persistClimbingLogEntries(context.db, {
      userId,
      providerId: input?.providerId ?? logProvider,
      entries: [
        {
          externalId: randomUUID(),
          ...(input?.activityId ? { activityId: input.activityId } : {}),
          climbedOn: date,
          discipline: "rock_climbing",
          climb: {
            externalId: "fixture-boulder",
            kind: "boulder",
            name: "Fixture boulder",
            publishedGrades: [
              { system: "font", value: "6B" },
              ...(input?.includeVScale ? [{ system: "v_scale" as const, value: "V4" }] : []),
            ],
            areas: [{ externalId: "fixture-gym", name: "Fixture gym" }],
          },
          attempts: Array.from({ length: count }, () => ({
            scope: "climb" as const,
            sourceCompleted: false,
          })),
        },
      ],
    });
  }

  function repository() {
    return new ClimbingVolumeRepository(context.db, userId, timezone);
  }

  const activeIncrease = {
    status: "increase",
    recentMinutes: 240,
    baselineMinutes: 180,
    increasePercent: expect.closeTo(100 / 3),
  };

  it("uses local start dates and counts only recorded climbing groups owned by the user", async () => {
    await addBaseline();
    const groupId = await addActivity("2026-11-16T19:00:00Z", "2026-11-16T23:00:00Z");
    await addActivity("2026-11-16T19:00:00Z", "2026-11-16T23:00:00Z", {
      groupId,
      providerId: secondProvider,
    });
    const log = { providerId: logProvider, providerType: "climbing_log" };
    await addActivity("2026-11-16T18:00:00Z", null, { ...log, groupId });
    await addActivity("2026-11-17T01:00:00Z", null, { ...log, groupId });
    const logOnlyGroupId = await addActivity("2026-11-12T18:00:00Z", null, log);
    await addActivity("2026-11-12T21:00:00Z", null, { ...log, groupId: logOnlyGroupId });
    await addActivity("2026-11-12T18:00:00Z", "2026-11-12T21:00:00Z", {
      groupId: logOnlyGroupId,
      providerAbsentAt: evaluationTime,
    });
    await addActivity("2026-10-13T06:59:59Z", "2026-10-13T17:00:00Z");
    await addActivity("2026-11-15T18:00:00Z", "2026-11-15T20:00:00Z", { canonicalType: "hiking" });
    await addActivity("2026-11-14T18:00:00Z", "2026-11-14T20:00:00Z", {
      canonicalType: "hangboard",
    });
    const otherUserId = randomUUID();
    await context.db.insert(userProfile).values({ id: otherUserId, name: "Another climber" });
    await addActivity("2026-11-12T19:00:00Z", "2026-11-12T23:00:00Z", { userId: otherUserId });

    expect(await repository().getIncrease(evaluationTime)).toEqual(activeIncrease);
  });

  it("updates after a workout completes and withholds a partially visible baseline", async () => {
    await addBaseline();
    await addActivity("2026-11-16T23:00:00Z", "2026-11-17T03:00:00Z");
    expect(await repository().getIncrease(evaluationTime)).toEqual({ status: "below_threshold" });
    const afterWorkout = new Date("2026-11-17T03:00:00Z");
    expect(await repository().getIncrease(afterWorkout)).toEqual(activeIncrease);

    const restricted = new ClimbingVolumeRepository(context.db, userId, timezone, {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-14",
      endDateExclusive: "2026-11-17",
    });
    expect(await restricted.getIncrease(afterWorkout)).toEqual({ status: "insufficient_data" });
  });

  it("withholds the comparison when a recorded workout has no end", async () => {
    await addBaseline();
    await addActivity("2026-11-16T19:00:00Z", "2026-11-16T23:00:00Z");
    await addActivity("2026-11-05T18:00:00Z", null);
    expect(await repository().getIncrease(evaluationTime)).toEqual({ status: "insufficient_data" });
  });

  it.each(["climbing", "hiking"] as const)(
    "deduplicates dated logs and counts missing attempts from a %s activity",
    async (activityType) => {
      await addLog("2026-10-13", 20);
      await addLog("2026-11-09", 20);
      const groupId = randomUUID();
      const first = randomUUID();
      const second = randomUUID();
      const starts = "2026-11-17T01:00:00Z";
      await addActivity(starts, null, { groupId, id: first });
      await addActivity(starts, null, { groupId, id: second, providerId: secondProvider });
      await addLog("2026-11-17", 20, {
        providerId: recordingProvider,
        activityId: first,
        includeVScale: activityType === "climbing",
      });
      await addLog("2026-11-17", 20, { providerId: secondProvider, activityId: second });
      const read = () => repository().getAttemptIncrease(evaluationTime);
      expect(await read()).toEqual({
        status: "increase",
        recentAttempts: 20,
        baselineAttempts: 10,
        increasePercent: 100,
      });
      const missingActivityId = randomUUID();
      await addActivity("2026-11-13T18:00:00Z", "2026-11-13T20:00:00Z", {
        id: missingActivityId,
        canonicalType: activityType,
      });
      if (activityType === "hiking") {
        await addLog("2026-11-13", 0, {
          providerId: recordingProvider,
          activityId: missingActivityId,
        });
      }
      expect(await read()).toEqual({ status: "insufficient_data" });
    },
  );

  it("ranks only the in-window attempt member once despite unrelated old history", async () => {
    const oldActivityId = randomUUID();
    const currentActivityId = randomUUID();
    await addActivity("2026-10-01T18:00:00Z", null, { id: oldActivityId });
    await addActivity("2026-11-16T18:00:00Z", null, { id: currentActivityId });
    await addLog("2026-10-13", 20);
    await addLog("2026-11-09", 20);
    await addLog("2026-10-01", 20, { providerId: recordingProvider, activityId: oldActivityId });
    await addLog("2026-11-16", 20, {
      providerId: recordingProvider,
      activityId: currentActivityId,
    });

    const restricted = new ClimbingVolumeRepository(context.db, userId, timezone, {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-14",
      endDateExclusive: "2026-11-17",
    });
    expect(await restricted.getAttemptIncrease(evaluationTime)).toEqual({
      status: "insufficient_data",
    });

    const executeSpy = vi.spyOn(context.db, "execute");
    try {
      expect(await repository().getAttemptIncrease(evaluationTime)).toEqual({
        status: "increase",
        recentAttempts: 20,
        baselineAttempts: 10,
        increasePercent: 100,
      });
      const query = executeSpy.mock.calls[0]?.[0];
      if (!query || typeof query === "string") throw new Error("Expected attempt increase SQL");
      const plan = await executeWithSchema(
        context.db,
        z.object({ "QUERY PLAN": z.string() }),
        sql`EXPLAIN (ANALYZE, TIMING OFF) ${query}`,
      );
      const lines = plan.map((row) => row["QUERY PLAN"].trim());
      // This CTE ranked is inside activity_groups_in_window in drizzle/_views/01_v_activity.sql, not ranked_observations.
      const rankedLines = lines.flatMap((line, index) =>
        line === "CTE ranked" ? [lines[index + 1]] : [],
      );
      expect(rankedLines).toEqual([expect.stringMatching(/actual rows=1(?:\.0+)? loops=1[)]/)]);
    } finally {
      executeSpy.mockRestore();
    }
  });
});
