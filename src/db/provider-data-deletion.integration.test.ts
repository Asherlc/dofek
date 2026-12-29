import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bindProviderSourceAccount,
  createProviderDataDeletionRequest,
  findProviderDataDeletionRequest,
  getProviderDataGenerations,
  listPendingProviderDataDeletionRequests,
  markProviderDataDeletionCompleted,
  markProviderDataDeletionFailed,
} from "./provider-data-deletion.ts";
import { activity, activityMotionDelivery } from "./schema/activity.ts";
import { providerDataDeletionOutbox, providerDataGeneration } from "./schema/events.ts";
import { userProfile } from "./schema/reference.ts";
import { setupTestDatabase, type TestContext } from "./test-helpers.ts";
import { ensureProvider } from "./tokens.ts";

const firstUserId = "10000000-0000-4000-8000-000000000001";
const secondUserId = "20000000-0000-4000-8000-000000000001";
const deletionEventId = "30000000-0000-4000-8000-000000000001";

describe("provider data deletion persistence (integration)", () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.insert(userProfile).values([
      { id: firstUserId, name: "Generation Test User One" },
      { id: secondUserId, name: "Generation Test User Two" },
    ]);
    await context.db.insert(providerDataGeneration).values({
      currentGeneration: 4,
      providerId: "garmin",
      userId: firstUserId,
    });
    await context.db.insert(providerDataDeletionOutbox).values({
      eventId: deletionEventId,
      generation: 5,
      providerId: "garmin",
      status: "dispatched",
      userId: firstUserId,
    });
  }, 120_000);

  afterAll(async () => {
    await context?.cleanup();
  });

  it("loads existing and default provider generations in one batch", async () => {
    await expect(
      getProviderDataGenerations(context.db, [
        { providerId: "garmin", userId: firstUserId },
        { providerId: "coros", userId: secondUserId },
      ]),
    ).resolves.toEqual({
      generations: expect.arrayContaining([
        { generation: 4, providerId: "garmin", userId: firstUserId },
        { generation: 0, providerId: "coros", userId: secondUserId },
      ]),
      operationRevision: expect.stringMatching(/^[1-9]\d*$/),
    });
  });

  it("loads deletion status only for the owning user and provider", async () => {
    await expect(
      findProviderDataDeletionRequest(context.db, firstUserId, "garmin", deletionEventId),
    ).resolves.toEqual({
      eventId: deletionEventId,
      failureReason: null,
      generation: 5,
      providerId: "garmin",
      status: "dispatched",
      userId: firstUserId,
    });
    await expect(
      findProviderDataDeletionRequest(context.db, secondUserId, "garmin", deletionEventId),
    ).resolves.toBeNull();
  });

  it("persists terminal deletion failures after the queue job is gone", async () => {
    await markProviderDataDeletionFailed(
      context.db,
      deletionEventId,
      "ClickHouse rejected the deletion",
    );

    await expect(
      findProviderDataDeletionRequest(context.db, firstUserId, "garmin", deletionEventId),
    ).resolves.toEqual({
      eventId: deletionEventId,
      failureReason: "ClickHouse rejected the deletion",
      generation: 5,
      providerId: "garmin",
      status: "failed",
      userId: firstUserId,
    });
  });

  it("excludes pending requests owned by an account being erased", async () => {
    const fencedEventId = randomUUID();
    const visibleEventId = randomUUID();
    await createProviderDataDeletionRequest(context.db, firstUserId, "wahoo", fencedEventId);
    await createProviderDataDeletionRequest(context.db, secondUserId, "wahoo", visibleEventId);
    await context.db.execute(
      sql`INSERT INTO fitness.account_erasure_request (
            id,
            user_id,
            user_hash,
            user_hash_key_id,
            write_fence_hash,
            status_token_hash,
            replay_retained_until,
            completion_deadline
          )
          VALUES (
            ${randomUUID()}::uuid,
            ${firstUserId}::uuid,
            ${"1".repeat(64)},
            'test-key',
            ${"2".repeat(64)},
            ${"3".repeat(64)},
            now() + interval '7 days',
            now() + interval '30 days'
          )`,
    );

    const requests = await listPendingProviderDataDeletionRequests(context.db, 100);

    expect(requests.map((request) => request.eventId)).not.toContain(fencedEventId);
    expect(requests.map((request) => request.eventId)).toContain(visibleEventId);
  });
});

describe("provider source account binding (integration)", () => {
  let context: TestContext;
  const userId = "40000000-0000-4000-8000-000000000001";

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.insert(userProfile).values({ id: userId, name: "Binding User" });
  }, 120_000);

  afterAll(async () => {
    await context?.cleanup();
  });

  it("accepts the same account, rejects another until deletion completes, then accepts it", async () => {
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i1")).toBe(true);
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i1")).toBe(true);
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i2")).toBe(false);

    const eventId = randomUUID();
    await createProviderDataDeletionRequest(context.db, userId, "intervals.icu", eventId);
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i2")).toBe(false);

    await markProviderDataDeletionCompleted(context.db, eventId);
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i2")).toBe(true);
  });

  it("keeps a binding moved to a newer generation when a stale completion replays", async () => {
    const eventId = randomUUID();
    await createProviderDataDeletionRequest(context.db, userId, "intervals.icu", eventId);
    await markProviderDataDeletionCompleted(context.db, eventId);
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i3")).toBe(true);
    await context.db.execute(sql`UPDATE fitness.provider_data_deletion_outbox
      SET status = 'dispatched' WHERE event_id = ${eventId}::uuid`);
    await markProviderDataDeletionCompleted(context.db, eventId);
    expect(await bindProviderSourceAccount(context.db, userId, "intervals.icu", "i4")).toBe(false);
  });

  it("removes activity motion delivery evidence from older generations when a deletion advances the generation", async () => {
    const motionUserId = "50000000-0000-4000-8000-000000000001";
    const motionProviderId = "motion-erasure-test";
    await ensureProvider(context.db, motionProviderId, "Motion erasure test");
    await context.db.insert(userProfile).values({ id: motionUserId, name: "Motion erasure user" });
    const [motionActivity] = await context.db
      .insert(activity)
      .values({
        providerId: motionProviderId,
        userId: motionUserId,
        externalId: randomUUID(),
        canonicalType: "cycling",
        providerType: "cycling",
        startedAt: new Date("2026-09-10T12:00:00Z"),
        endedAt: new Date("2026-09-10T13:00:00Z"),
      })
      .returning({ id: activity.id });
    if (!motionActivity) throw new Error("Expected motion erasure activity fixture");
    await context.db.insert(activityMotionDelivery).values({
      userId: motionUserId,
      activityId: motionActivity.id,
      providerId: motionProviderId,
      deviceId: "wrist-device",
      sampleId: randomUUID(),
      recordedAt: new Date("2026-09-10T12:10:00Z"),
      operationRevision: 1n,
      generation: 0,
      deviceType: "whoop",
      deviceName: null,
    });

    // Retained controls: another owner, another provider, and the generation the deletion advances to.
    const otherOwnerId = "50000000-0000-4000-8000-000000000002";
    const otherProviderId = "motion-erasure-other-provider";
    await ensureProvider(context.db, otherProviderId, "Motion erasure other provider");
    await context.db
      .insert(userProfile)
      .values({ id: otherOwnerId, name: "Motion erasure other user" });
    const [otherOwnerActivity] = await context.db
      .insert(activity)
      .values({
        providerId: motionProviderId,
        userId: otherOwnerId,
        externalId: randomUUID(),
        canonicalType: "cycling",
        providerType: "cycling",
        startedAt: new Date("2026-09-10T12:00:00Z"),
        endedAt: new Date("2026-09-10T13:00:00Z"),
      })
      .returning({ id: activity.id });
    const [otherProviderActivity] = await context.db
      .insert(activity)
      .values({
        providerId: otherProviderId,
        userId: motionUserId,
        externalId: randomUUID(),
        canonicalType: "cycling",
        providerType: "cycling",
        startedAt: new Date("2026-09-10T12:00:00Z"),
        endedAt: new Date("2026-09-10T13:00:00Z"),
      })
      .returning({ id: activity.id });
    if (!otherOwnerActivity || !otherProviderActivity) {
      throw new Error("Expected retained control activity fixtures");
    }
    await context.db.insert(activityMotionDelivery).values([
      {
        userId: otherOwnerId,
        activityId: otherOwnerActivity.id,
        providerId: motionProviderId,
        deviceId: "wrist-device",
        sampleId: randomUUID(),
        recordedAt: new Date("2026-09-10T12:10:00Z"),
        operationRevision: 2n,
        generation: 0,
        deviceType: "whoop",
        deviceName: null,
      },
      {
        userId: motionUserId,
        activityId: otherProviderActivity.id,
        providerId: otherProviderId,
        deviceId: "wrist-device",
        sampleId: randomUUID(),
        recordedAt: new Date("2026-09-10T12:10:00Z"),
        operationRevision: 3n,
        generation: 0,
        deviceType: "whoop",
        deviceName: null,
      },
      {
        userId: motionUserId,
        activityId: motionActivity.id,
        providerId: motionProviderId,
        deviceId: "current-device",
        sampleId: randomUUID(),
        recordedAt: new Date("2026-09-10T12:20:00Z"),
        operationRevision: 4n,
        generation: 1,
        deviceType: "whoop",
        deviceName: null,
      },
    ]);

    await createProviderDataDeletionRequest(
      context.db,
      motionUserId,
      motionProviderId,
      randomUUID(),
    );

    await expect(
      context.db
        .select({
          providerId: activityMotionDelivery.providerId,
          deviceId: activityMotionDelivery.deviceId,
          generation: activityMotionDelivery.generation,
        })
        .from(activityMotionDelivery)
        .where(eq(activityMotionDelivery.userId, motionUserId)),
    ).resolves.toEqual([
      { providerId: otherProviderId, deviceId: "wrist-device", generation: 0 },
      { providerId: motionProviderId, deviceId: "current-device", generation: 1 },
    ]);
    await expect(
      context.db
        .select({
          providerId: activityMotionDelivery.providerId,
          generation: activityMotionDelivery.generation,
        })
        .from(activityMotionDelivery)
        .where(eq(activityMotionDelivery.userId, otherOwnerId)),
    ).resolves.toEqual([{ providerId: motionProviderId, generation: 0 }]);
  });
});
