import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activity, activityMotionDelivery } from "../db/schema/activity.ts";
import { TEST_USER_ID } from "../db/schema/core.ts";
import { userProfile } from "../db/schema/reference.ts";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { ensureProvider } from "../db/tokens.ts";
import { recordActivityMotionDelivery } from "./activity-motion-delivery.ts";
import {
  createMetricStreamEvent,
  type MetricStreamEventV2,
  type MetricStreamRowInput,
} from "./events.ts";
import type { MetricStreamEventPublisher, MetricStreamPublishOptions } from "./publisher.ts";
import { writeMetricStreamRows } from "./write-metric-stream.ts";

const providerId = "activity-motion-delivery-test";
const otherUserId = "40000000-0000-4000-8000-000000000001";
const wristDeviceId = "wrist-device";
const ankleDeviceId = "ankle-device";

let context: TestContext;
let completedActivityId: string;
let otherCompletedActivityId: string;
let openActivityId: string;
let climbingActivityId: string;

beforeAll(async () => {
  context = await setupTestDatabase();
  await ensureProvider(context.db, providerId, "Activity motion delivery test");
  await context.db.insert(userProfile).values({ id: otherUserId, name: "Other motion user" });
  const [completed] = await context.db
    .insert(activity)
    .values({
      providerId,
      userId: TEST_USER_ID,
      externalId: randomUUID(),
      canonicalType: "cycling",
      providerType: "cycling",
      startedAt: new Date("2026-09-10T12:00:00Z"),
      endedAt: new Date("2026-09-10T13:00:00Z"),
    })
    .returning({ id: activity.id });
  const [otherCompleted] = await context.db
    .insert(activity)
    .values({
      providerId,
      userId: otherUserId,
      externalId: randomUUID(),
      canonicalType: "cycling",
      providerType: "cycling",
      startedAt: new Date("2026-09-10T12:00:00Z"),
      endedAt: new Date("2026-09-10T13:00:00Z"),
    })
    .returning({ id: activity.id });
  const [open] = await context.db
    .insert(activity)
    .values({
      providerId,
      userId: TEST_USER_ID,
      externalId: randomUUID(),
      canonicalType: "cycling",
      providerType: "cycling",
      startedAt: new Date("2026-09-10T14:00:00Z"),
      endedAt: null,
    })
    .returning({ id: activity.id });
  const [climbing] = await context.db
    .insert(activity)
    .values({
      providerId,
      userId: TEST_USER_ID,
      externalId: randomUUID(),
      canonicalType: "climbing",
      providerType: "climbing_log",
      startedAt: new Date("2026-09-10T15:00:00Z"),
      endedAt: new Date("2026-09-10T16:00:00Z"),
    })
    .returning({ id: activity.id });
  if (!completed || !otherCompleted || !open || !climbing) {
    throw new Error("Expected activity motion delivery fixtures");
  }
  completedActivityId = completed.id;
  otherCompletedActivityId = otherCompleted.id;
  openActivityId = open.id;
  climbingActivityId = climbing.id;
}, 120_000);

afterAll(async () => {
  await context?.cleanup();
});

function motionRow(overrides: Partial<MetricStreamRowInput>): MetricStreamRowInput {
  return {
    recordedAt: "2026-09-10T12:10:00.000Z",
    userId: TEST_USER_ID,
    providerId,
    externalId: `motion:${randomUUID()}`,
    deviceId: wristDeviceId,
    sourceType: "api",
    channel: "imu",
    vector: [0, 0, 1],
    metadata: { motionDeviceType: "whoop", motionDeviceName: "Left strap" },
    ...overrides,
  };
}

function createRecordingPublisher(): {
  publisher: MetricStreamEventPublisher;
  published: MetricStreamEventV2[];
} {
  const published: MetricStreamEventV2[] = [];
  return {
    published,
    publisher: {
      publishRows: async (
        rows: readonly MetricStreamRowInput[],
        options: MetricStreamPublishOptions,
      ) => {
        const events = rows.map((row) => createMetricStreamEvent(row, options.operationRevision));
        published.push(...events);
        return events;
      },
    },
  };
}

async function evidenceFor(deviceId: string, activityId?: string) {
  return context.db
    .select()
    .from(activityMotionDelivery)
    .where(
      and(
        eq(activityMotionDelivery.providerId, providerId),
        eq(activityMotionDelivery.deviceId, deviceId),
        ...(activityId ? [eq(activityMotionDelivery.activityId, activityId)] : []),
      ),
    );
}

describe("activity motion delivery evidence (integration)", () => {
  it("records the last matching sample in publish order after publisher acknowledgment", async () => {
    const device = "publish-order-device";
    const { publisher, published } = createRecordingPublisher();

    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [
        motionRow({ deviceId: device, recordedAt: "2026-09-10T12:40:00.000Z" }),
        motionRow({ deviceId: device, recordedAt: "2026-09-10T12:10:00.000Z" }),
      ],
      trackActivityMotion: true,
      partitionKey: `motion-device:${TEST_USER_ID}:${providerId}:${device}`,
    });

    const [evidence] = await evidenceFor(device, completedActivityId);
    expect(evidence).toMatchObject({
      userId: TEST_USER_ID,
      activityId: completedActivityId,
      providerId,
      deviceId: device,
      sampleId: published[1]?.id,
      recordedAt: new Date("2026-09-10T12:10:00.000Z"),
      deviceType: "whoop",
      deviceName: "Left strap",
      generation: 0,
    });
    expect(evidence?.operationRevision).toBeGreaterThan(0n);
  });

  it("writes nothing when the publisher fails and does not expose evidence before acknowledgment", async () => {
    const device = "failed-publish-device";
    const failingPublisher: MetricStreamEventPublisher = {
      publishRows: async () => {
        expect(await evidenceFor(device)).toHaveLength(0);
        throw new Error("broker unavailable");
      },
    };

    await expect(
      writeMetricStreamRows({
        database: context.db,
        publisher: failingPublisher,
        rows: [motionRow({ deviceId: device })],
        trackActivityMotion: true,
      }),
    ).rejects.toThrow("broker unavailable");
    expect(await evidenceFor(device)).toHaveLength(0);
  });

  it("ignores samples outside owned completed non-climbing activities and wrong explicit attachments", async () => {
    const device = "membership-device";
    const { publisher } = createRecordingPublisher();

    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [
        motionRow({ deviceId: device, recordedAt: "2026-09-10T14:30:00.000Z" }),
        motionRow({ deviceId: device, recordedAt: "2026-09-10T15:30:00.000Z" }),
        motionRow({
          deviceId: device,
          recordedAt: "2026-09-10T12:30:00.000Z",
          activityId: openActivityId,
        }),
        motionRow({
          deviceId: device,
          recordedAt: "2026-09-10T15:30:00.000Z",
          activityId: climbingActivityId,
        }),
      ],
      trackActivityMotion: true,
    });

    expect(await evidenceFor(device)).toHaveLength(0);
  });

  it("keeps owners separate and attaches explicit activity membership only to that activity", async () => {
    const device = "owner-device";
    const { publisher } = createRecordingPublisher();

    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [
        motionRow({
          deviceId: device,
          recordedAt: "2026-09-10T12:30:00.000Z",
          activityId: completedActivityId,
        }),
      ],
      trackActivityMotion: true,
    });

    const rows = await evidenceFor(device);
    expect(rows.map((row) => row.activityId)).toEqual([completedActivityId]);
    expect(rows.map((row) => row.userId)).toEqual([TEST_USER_ID]);
    expect(
      await context.db
        .select()
        .from(activityMotionDelivery)
        .where(eq(activityMotionDelivery.activityId, otherCompletedActivityId)),
    ).toHaveLength(0);
  });

  it("keeps device names and types separate, including equally named devices", async () => {
    const { publisher } = createRecordingPublisher();

    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [
        motionRow({
          deviceId: wristDeviceId,
          recordedAt: "2026-09-10T12:20:00.000Z",
          metadata: { motionDeviceType: "whoop", motionDeviceName: "Left strap" },
        }),
        motionRow({
          deviceId: ankleDeviceId,
          recordedAt: "2026-09-10T12:21:00.000Z",
          metadata: { motionDeviceType: "amazfit", motionDeviceName: "Amazfit" },
        }),
        motionRow({
          deviceId: "second-left-strap",
          recordedAt: "2026-09-10T12:22:00.000Z",
          metadata: { motionDeviceType: "apple_watch" },
        }),
      ],
      trackActivityMotion: true,
    });

    const rows = await context.db
      .select()
      .from(activityMotionDelivery)
      .where(eq(activityMotionDelivery.activityId, completedActivityId));
    expect(
      rows
        .filter((row) => row.providerId === providerId)
        .map((row) => [row.deviceId, row.deviceType, row.deviceName])
        .sort(),
    ).toEqual(
      expect.arrayContaining([
        [wristDeviceId, "whoop", "Left strap"],
        [ankleDeviceId, "amazfit", "Amazfit"],
        ["second-left-strap", "apple_watch", null],
      ]),
    );
  });

  it("moves the marker forward on a newer revision and keeps one row across retries", async () => {
    const device = "retry-device";
    const { publisher, published } = createRecordingPublisher();
    const retriedRows = [motionRow({ deviceId: device, recordedAt: "2026-09-10T12:50:00.000Z" })];

    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [motionRow({ deviceId: device, recordedAt: "2026-09-10T12:10:00.000Z" })],
      trackActivityMotion: true,
    });
    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: retriedRows,
      trackActivityMotion: true,
    });
    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: retriedRows,
      trackActivityMotion: true,
    });

    const rows = await evidenceFor(device, completedActivityId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sampleId).toBe(published.at(-1)?.id);
    expect(rows[0]?.recordedAt).toEqual(new Date("2026-09-10T12:50:00.000Z"));
  });

  it("keeps a stored device name when a retry sends a blank, null, or empty optional name", async () => {
    const device = "blank-name-device";
    const { publisher } = createRecordingPublisher();
    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [motionRow({ deviceId: device, recordedAt: "2026-09-10T12:10:00.000Z" })],
      trackActivityMotion: true,
    });

    for (const blankName of ["   ", null, ""]) {
      await writeMetricStreamRows({
        database: context.db,
        publisher,
        rows: [
          motionRow({
            deviceId: device,
            recordedAt: "2026-09-10T12:20:00.000Z",
            metadata: { motionDeviceType: "whoop", motionDeviceName: blankName },
          }),
        ],
        trackActivityMotion: true,
      });
    }

    const [evidence] = await evidenceFor(device, completedActivityId);
    expect(evidence?.deviceName).toBe("Left strap");
  });

  it("keeps a known device name when a later same-generation upload omits it", async () => {
    const device = "omitted-name-device";
    const { publisher, published } = createRecordingPublisher();

    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [motionRow({ deviceId: device, recordedAt: "2026-09-10T12:10:00.000Z" })],
      trackActivityMotion: true,
    });
    await writeMetricStreamRows({
      database: context.db,
      publisher,
      rows: [
        motionRow({
          deviceId: device,
          recordedAt: "2026-09-10T12:50:00.000Z",
          metadata: { motionDeviceType: "whoop" },
        }),
      ],
      trackActivityMotion: true,
    });

    const [evidence] = await evidenceFor(device, completedActivityId);
    expect(evidence).toMatchObject({
      sampleId: published.at(-1)?.id,
      recordedAt: new Date("2026-09-10T12:50:00.000Z"),
      deviceType: "whoop",
      deviceName: "Left strap",
    });
  });

  it("rejects evidence whose user does not own the activity", async () => {
    await expect(
      context.db.insert(activityMotionDelivery).values({
        userId: otherUserId,
        activityId: completedActivityId,
        providerId,
        deviceId: "cross-owner-device",
        sampleId: randomUUID(),
        recordedAt: new Date("2026-09-10T12:10:00.000Z"),
        operationRevision: 1n,
        generation: 0,
        deviceType: "whoop",
        deviceName: null,
      }),
    ).rejects.toThrow();
  });

  it("does not move evidence back to an older revision or record a stale generation", async () => {
    const device = "stale-device";
    const newerEvent = createMetricStreamEvent(
      motionRow({ deviceId: device, recordedAt: "2026-09-10T12:45:00.000Z" }),
      "9000000000000000",
    );
    const olderEvent = createMetricStreamEvent(
      motionRow({ deviceId: device, recordedAt: "2026-09-10T12:05:00.000Z" }),
      "8000000000000000",
    );
    const staleGenerationEvent = createMetricStreamEvent(
      motionRow({
        deviceId: `${device}-stale`,
        recordedAt: "2026-09-10T12:06:00.000Z",
        generation: 7,
      }),
      "9000000000000001",
    );

    await recordActivityMotionDelivery(context.db, [newerEvent]);
    await recordActivityMotionDelivery(context.db, [olderEvent]);
    await recordActivityMotionDelivery(context.db, [staleGenerationEvent]);

    const [evidence] = await evidenceFor(device, completedActivityId);
    expect(evidence?.sampleId).toBe(newerEvent.id);
    expect(evidence?.operationRevision).toBe(9000000000000000n);
    expect(await evidenceFor(`${device}-stale`)).toHaveLength(0);
  });
});
