import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSensorMotionSampleTableSql } from "../../../../src/db/clickhouse-motion-sample.ts";
import { activity, activityMotionDelivery } from "../../../../src/db/schema/activity.ts";
import { userProfile } from "../../../../src/db/schema/reference.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { ensureProvider } from "../../../../src/db/tokens.ts";
import {
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
} from "../../../../src/metric-stream/clickhouse-table.ts";
import { activitySensorRotationRouter } from "./activity-sensor-rotation.ts";
import {
  createClickHouseTestActivitySensorReaderStore,
  getClickHouseTestClient,
} from "./clickhouse-integration-test-helpers.ts";
import { createTestCallerFactory } from "./test-helpers.ts";

const createCaller = createTestCallerFactory(activitySensorRotationRouter);
const providerId = "rotation-router-test";
const startedAt = new Date("2026-12-03T12:00:00Z");
const endedAt = new Date("2026-12-03T12:01:00Z");
const wristUuid = "9a6f2c10-1b2c-4d5e-8f60-000000000001";
const ankleUuid = "9a6f2c10-1b2c-4d5e-8f60-000000000002";

let testCtx: TestContext;
let sensorStore: Awaited<ReturnType<typeof createClickHouseTestActivitySensorReaderStore>>;

interface Scenario {
  userId: string;
  activityId: string;
}

beforeAll(async () => {
  testCtx = await setupTestDatabase();
  await ensureProvider(testCtx.db, providerId, "Rotation router test");
  sensorStore = await createClickHouseTestActivitySensorReaderStore(testCtx);
  await getClickHouseTestClient(testCtx).command({ query: buildSensorMotionSampleTableSql() });
}, 120_000);

afterAll(async () => {
  await testCtx?.cleanup();
});

async function createScenario(): Promise<Scenario> {
  const userId = randomUUID();
  await testCtx.db.insert(userProfile).values({ id: userId, name: "Rotation router user" });
  const [created] = await testCtx.db
    .insert(activity)
    .values({
      providerId,
      userId,
      externalId: randomUUID(),
      canonicalType: "cycling",
      providerType: "cycling",
      startedAt,
      endedAt,
    })
    .returning({ id: activity.id });
  if (!created) throw new Error("Expected rotation activity fixture");
  return { userId, activityId: created.id };
}

function callerFor(userId: string, signal?: AbortSignal) {
  return createCaller(
    {
      db: testCtx.db,
      userId,
      timezone: "UTC",
      accessWindow: { kind: "full", paid: true, reason: "paid_grant" },
      sensorStore,
    },
    { signal },
  );
}

const sensorRow = {
  channel: "orientation",
  vector: [1, 0, 0, 0],
  provider_id: "whoop_ble",
  device_id: wristUuid,
  metadata: "{}",
  activity_id: null,
  member_activity_id: null,
  source_external_id: null,
  source_type: "api",
  _peerdb_is_deleted: 0,
  _peerdb_version: 1,
  _peerdb_synced_at: "2026-12-03 12:01:00.000000000",
  refresh_version: 1,
  recorded_date: "2026-12-03",
  recorded_at: "2026-12-03 12:00:00.050000",
};

async function insertSensorRows(userId: string, rows: Record<string, unknown>[]) {
  await getClickHouseTestClient(testCtx).insert({
    table: "analytics.sensor_motion_sample",
    format: "JSONEachRow",
    clickhouse_settings: { date_time_input_format: "best_effort" },
    values: rows.map((row) => ({ ...sensorRow, user_id: userId, id: randomUUID(), ...row })),
  });
}

async function insertEvidence(
  scenario: Scenario,
  overrides: Partial<typeof activityMotionDelivery.$inferInsert>,
) {
  await testCtx.db.insert(activityMotionDelivery).values({
    userId: scenario.userId,
    activityId: scenario.activityId,
    providerId: "apple_motion",
    deviceId: wristUuid,
    sampleId: randomUUID(),
    recordedAt: new Date("2026-12-03T12:00:00.500Z"),
    operationRevision: 5n,
    generation: 0,
    deviceType: "whoop",
    deviceName: "Left strap",
    ...overrides,
  });
}

const deviceKey = (uuid: string) => JSON.stringify(["whoop_ble", uuid]);

describe("activity sensor rotation devices through the protected router", () => {
  it("advertises continuous replay and returns timeline frames only to the activity owner", async () => {
    const owner = await createScenario();
    const outsider = await createScenario();
    await insertSensorRows(owner.userId, [{ vector: [1, 0, 0, 1] }]);
    const caller = callerFor(owner.userId);
    const inventory = await caller.devices({ id: owner.activityId });
    expect(inventory.continuousReplay).toBe(true);
    const sourceId = inventory.devices[0]?.sourceId;
    if (!sourceId) throw new Error("Expected the activity owner's motion source");

    const input = { id: owner.activityId, sourceId };
    const page = await caller.timelinePage(input);
    expect(page.frames[1]?.pose).toMatchObject({ method: "recorded", headingDegrees: 90 });
    expect(page.frames.at(-1)?.offsetSeconds).toBe(60);
    expect(page.nextCursor).toBeNull();
    await expect(callerFor(outsider.userId).timelinePage(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      callerFor(owner.userId, AbortSignal.abort()).timelinePage(input),
    ).rejects.toMatchObject({ code: "CLIENT_CLOSED_REQUEST" });
  });

  it("keeps a raw upload processing until its projection reaches the evidence revision", async () => {
    const scenario = await createScenario();
    const sampleId = randomUUID();
    await insertSensorRows(scenario.userId, [
      { id: randomUUID(), device_id: wristUuid, provider_id: "whoop_ble" },
    ]);
    await insertEvidence(scenario, { sampleId });
    const caller = callerFor(scenario.userId);

    const pending = await caller.devices({ id: scenario.activityId });
    expect(pending.devices).toHaveLength(1);
    expect(pending.motionDevices).toEqual([
      {
        status: "processing",
        deviceKey: deviceKey(wristUuid),
        deviceName: "Left strap",
        deviceType: "whoop",
      },
    ]);

    await insertSensorRows(scenario.userId, [
      {
        id: sampleId,
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop","motionDeviceName":"Left strap"}',
        recorded_at: "2026-12-03 12:00:00.500000",
        refresh_version: 9,
      },
    ]);
    const olderRevision = await caller.devices({ id: scenario.activityId });
    expect(olderRevision.motionDevices).toEqual([
      expect.objectContaining({ status: "processing" }),
    ]);

    await insertSensorRows(scenario.userId, [
      {
        id: sampleId,
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop","motionDeviceName":"Left strap"}',
        recorded_at: "2026-12-03 12:00:00.500000",
        refresh_version: 11,
      },
    ]);
    const settled = await caller.devices({ id: scenario.activityId });
    const ready = settled.motionDevices?.[0];
    if (ready?.status !== "ready") throw new Error("Expected a ready motion device");
    expect(ready).toMatchObject({
      status: "ready",
      deviceKey: deviceKey(wristUuid),
      deviceName: "Left strap",
      deviceType: "whoop",
    });
    expect(ready).toMatchObject({ firstOffsetSeconds: expect.any(Number) });
    expect(settled.devices.map((device) => device.sourceId)).toContain(ready.sourceId);
  });

  it("settles on a tombstone but leaves the device without playable raw data", async () => {
    const scenario = await createScenario();
    const sampleId = randomUUID();
    await insertSensorRows(scenario.userId, [
      { id: randomUUID(), device_id: wristUuid, provider_id: "whoop_ble" },
      {
        id: sampleId,
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop"}',
        refresh_version: 11,
        recorded_at: "2026-12-03 12:00:00.500000",
      },
      {
        id: sampleId,
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop"}',
        refresh_version: 12,
        recorded_at: "2026-12-03 12:00:00.500000",
        _peerdb_is_deleted: 1,
      },
    ]);
    await insertEvidence(scenario, { sampleId });

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    expect(result.motionDevices).toEqual([
      expect.objectContaining({ status: "ready", deviceKey: deviceKey(wristUuid) }),
    ]);
    expect(result.motionDevices?.[0]).toMatchObject({ sourceId: expect.any(String) });
    expect(result.motionDevices?.some((device) => device.status === "processing")).toBe(false);
  });

  it("does not settle evidence from a sample on another device or a receipt outside the activity", async () => {
    const scenario = await createScenario();
    const sampleId = randomUUID();
    await insertSensorRows(scenario.userId, [
      { id: randomUUID(), device_id: wristUuid, provider_id: "whoop_ble" },
      {
        id: sampleId,
        device_id: ankleUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop"}',
        refresh_version: 99,
        recorded_at: "2026-12-03 12:00:00.500000",
      },
    ]);
    await insertEvidence(scenario, { sampleId });
    await insertEvidence(scenario, {
      deviceId: ankleUuid,
      recordedAt: new Date("2026-12-03T12:05:00Z"),
      deviceName: "Out of window",
    });

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    // The wrist evidence stays pending; the ankle sample is its own playable device.
    expect(result.motionDevices).toHaveLength(2);
    expect(result.motionDevices).toEqual(
      expect.arrayContaining([
        {
          status: "processing",
          deviceKey: deviceKey(wristUuid),
          deviceName: "Left strap",
          deviceType: "whoop",
        },
        // Tagged whoop with a valid BLE UUID resolves to the WHOOP alias key.
        expect.objectContaining({
          status: "ready",
          deviceKey: deviceKey(ankleUuid),
          deviceName: "WHOOP",
        }),
      ]),
    );
    expect(result.motionDevices?.some((device) => device.deviceName === "Out of window")).toBe(
      false,
    );
  });

  it("keeps the stored name when a settled projection arrives without one", async () => {
    const scenario = await createScenario();
    const sampleId = randomUUID();
    await insertSensorRows(scenario.userId, [
      {
        id: sampleId,
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop"}',
        refresh_version: 11,
        recorded_at: "2026-12-03 12:00:00.500000",
      },
    ]);
    await insertEvidence(scenario, { sampleId, deviceName: "Left strap" });

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    expect(result.motionDevices).toEqual([
      expect.objectContaining({
        status: "ready",
        deviceKey: deviceKey(wristUuid),
        deviceName: "Left strap",
        deviceType: "whoop",
      }),
    ]);
  });

  it("creates no motion slot from a settled tombstone with no playable raw data", async () => {
    const scenario = await createScenario();
    const sampleId = randomUUID();
    await insertSensorRows(scenario.userId, [
      {
        id: sampleId,
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"whoop"}',
        refresh_version: 12,
        recorded_at: "2026-12-03 12:00:00.500000",
        _peerdb_is_deleted: 1,
      },
    ]);
    await insertEvidence(scenario, { sampleId });

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    expect(result.motionDevices).toEqual([]);
  });

  it("uses the most recent tagged name for a device rather than the lexically largest", async () => {
    const scenario = await createScenario();
    await insertSensorRows(scenario.userId, [
      {
        id: randomUUID(),
        device_id: ankleUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"apple_watch","motionDeviceName":"Zed watch"}',
        recorded_at: "2026-12-03 12:00:00.100000",
      },
      {
        id: randomUUID(),
        device_id: ankleUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
        metadata: '{"motionDeviceType":"apple_watch","motionDeviceName":"Ankle watch"}',
        recorded_at: "2026-12-03 12:00:00.900000",
      },
    ]);

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    expect(result.motionDevices).toEqual([
      expect.objectContaining({
        status: "ready",
        deviceName: "Ankle watch",
        deviceType: "apple_watch",
      }),
    ]);
  });

  it("names unidentified devices neutrally and keeps equally named devices distinct", async () => {
    const scenario = await createScenario();
    await insertSensorRows(scenario.userId, [
      {
        id: randomUUID(),
        device_id: wristUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
      },
      {
        id: randomUUID(),
        device_id: ankleUuid,
        provider_id: "apple_motion",
        channel: "accel",
        vector: [0, 0, 1],
      },
    ]);

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    expect(result.motionDevices).toEqual([
      expect.objectContaining({
        status: "ready",
        deviceName: "Motion sensor",
        deviceType: "unknown",
      }),
      expect.objectContaining({
        status: "ready",
        deviceName: "Motion sensor",
        deviceType: "unknown",
      }),
    ]);
    expect(new Set(result.motionDevices?.map((device) => device.deviceKey)).size).toBe(2);
  });

  it("names a device from its newest receipt when receipts for one device disagree", async () => {
    const scenario = await createScenario();
    // The older receipt is inserted first, so an unordered read would return it first.
    await insertEvidence(scenario, {
      sampleId: randomUUID(),
      providerId: "apple_motion",
      operationRevision: 4n,
      deviceName: "Old strap",
    });
    await insertEvidence(scenario, {
      sampleId: randomUUID(),
      providerId: "whoop_ble",
      operationRevision: 5n,
      deviceName: "New strap",
    });

    const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
    expect(result.motionDevices).toEqual([
      {
        status: "processing",
        deviceKey: deviceKey(wristUuid),
        deviceName: "New strap",
        deviceType: "whoop",
      },
    ]);
  });

  describe("receipts after the live sink's scope exclusion", () => {
    // The sink writes the serving table before the narrow evidence table, so a receipt with no
    // same-or-newer serving row was excluded from serving and will never be projected.
    const receiptBase = {
      activity_id: null,
      channel: "imu",
      provider_id: "apple_motion",
      device_id: wristUuid,
      external_id: null,
      source_type: "api",
      scalar: null,
      vector: [],
      point: "",
      metadata: '{"motionDeviceType":"whoop"}',
      is_deleted: 0,
      version: 11,
      generation: 0,
      recorded_at: "2026-12-03 12:00:00.500000",
    };

    async function insertClickHouseRows(table: string, rows: Record<string, unknown>[]) {
      await getClickHouseTestClient(testCtx).insert({
        table,
        format: "JSONEachRow",
        clickhouse_settings: { date_time_input_format: "best_effort" },
        values: rows,
      });
    }

    it("settles a receipt that was excluded from serving after its activity was restored", async () => {
      const scenario = await createScenario();
      const sampleId = randomUUID();
      await insertEvidence(scenario, { sampleId, operationRevision: 5n });
      await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
        { ...receiptBase, id: sampleId, user_id: scenario.userId },
      ]);

      const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
      expect(result.motionDevices).toEqual([]);
    });

    it("does not treat an older serving revision as the same-or-newer receipt, and waits on it", async () => {
      const scenario = await createScenario();
      const sampleId = randomUUID();
      await insertEvidence(scenario, { sampleId, operationRevision: 5n });
      await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
        { ...receiptBase, id: sampleId, user_id: scenario.userId, version: 11 },
      ]);
      // The staged older revision is the device's newest staged row, so it is the awaited candidate.
      await insertClickHouseRows(METRIC_STREAM_TABLE, [
        {
          ...receiptBase,
          id: sampleId,
          user_id: scenario.userId,
          channel: "imu",
          vector: [0, 0, 1, 0, 0, 0],
          version: 9,
        },
      ]);
      const caller = callerFor(scenario.userId);

      const staged = await caller.devices({ id: scenario.activityId });
      expect(staged.motionDevices).toEqual([
        {
          status: "processing",
          deviceKey: deviceKey(wristUuid),
          deviceName: "Left strap",
          deviceType: "whoop",
        },
      ]);

      await insertSensorRows(scenario.userId, [
        {
          id: sampleId,
          device_id: wristUuid,
          provider_id: "apple_motion",
          channel: "accel",
          vector: [0, 0, 1],
          metadata: '{"motionDeviceType":"whoop"}',
          refresh_version: 9,
          recorded_at: "2026-12-03 12:00:00.500000",
        },
      ]);
      const projected = await caller.devices({ id: scenario.activityId });
      expect(projected.motionDevices).toEqual([
        expect.objectContaining({
          status: "ready",
          deviceKey: deviceKey(wristUuid),
          deviceName: "Left strap",
        }),
      ]);
    });

    it("keeps a consumed receipt waiting on an earlier staged chunk of its device after the tail is excluded", async () => {
      const scenario = await createScenario();
      const tailSampleId = randomUUID();
      const earlierSampleId = randomUUID();
      await insertEvidence(scenario, { sampleId: tailSampleId, operationRevision: 5n });
      await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
        { ...receiptBase, id: tailSampleId, user_id: scenario.userId, version: 11 },
      ]);
      await insertClickHouseRows(METRIC_STREAM_TABLE, [
        {
          ...receiptBase,
          id: earlierSampleId,
          user_id: scenario.userId,
          channel: "imu",
          vector: [0, 0, 1, 0, 0, 0],
          version: 9,
        },
      ]);
      const caller = callerFor(scenario.userId);

      const staged = await caller.devices({ id: scenario.activityId });
      expect(staged.motionDevices).toEqual([
        {
          status: "processing",
          deviceKey: deviceKey(wristUuid),
          deviceName: "Left strap",
          deviceType: "whoop",
        },
      ]);

      await insertSensorRows(scenario.userId, [
        {
          id: earlierSampleId,
          device_id: wristUuid,
          provider_id: "apple_motion",
          channel: "accel",
          vector: [0, 0, 1],
          metadata: '{"motionDeviceType":"whoop"}',
          refresh_version: 9,
          recorded_at: "2026-12-03 12:00:00.500000",
        },
      ]);
      const projected = await caller.devices({ id: scenario.activityId });
      expect(projected.motionDevices).toEqual([
        expect.objectContaining({ status: "ready", deviceKey: deviceKey(wristUuid) }),
      ]);
    });

    it("ranks staged chunks by numeric version, so version 10 outranks 9", async () => {
      const scenario = await createScenario();
      const tailSampleId = randomUUID();
      const olderSampleId = randomUUID();
      const newerSampleId = randomUUID();
      await insertEvidence(scenario, { sampleId: tailSampleId, operationRevision: 5n });
      await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
        { ...receiptBase, id: tailSampleId, user_id: scenario.userId, version: 11 },
      ]);
      await insertClickHouseRows(METRIC_STREAM_TABLE, [
        {
          ...receiptBase,
          id: olderSampleId,
          user_id: scenario.userId,
          vector: [0, 0, 1, 0, 0, 0],
          version: 9,
        },
        {
          ...receiptBase,
          id: newerSampleId,
          user_id: scenario.userId,
          vector: [0, 0, 1, 0, 0, 0],
          version: 10,
          recorded_at: "2026-12-03 12:00:00.700000",
        },
      ]);
      const caller = callerFor(scenario.userId);
      const processingWrist = {
        status: "processing",
        deviceKey: deviceKey(wristUuid),
        deviceName: "Left strap",
        deviceType: "whoop",
      };

      await insertSensorRows(scenario.userId, [
        {
          id: olderSampleId,
          device_id: wristUuid,
          provider_id: "apple_motion",
          channel: "accel",
          vector: [0, 0, 1],
          metadata: '{"motionDeviceType":"whoop"}',
          refresh_version: 9,
          recorded_at: "2026-12-03 12:00:00.500000",
        },
      ]);
      // A lexical sort would pick version 9 here and settle the tail while version 10 waits.
      const olderProjected = await caller.devices({ id: scenario.activityId });
      expect(olderProjected.motionDevices).toEqual([processingWrist]);

      await insertSensorRows(scenario.userId, [
        {
          id: newerSampleId,
          device_id: wristUuid,
          provider_id: "apple_motion",
          channel: "accel",
          vector: [0, 0, 1],
          metadata: '{"motionDeviceType":"whoop"}',
          refresh_version: 10,
          recorded_at: "2026-12-03 12:00:00.700000",
        },
      ]);
      const newerProjected = await caller.devices({ id: scenario.activityId });
      expect(newerProjected.motionDevices).toEqual([
        expect.objectContaining({ status: "ready", deviceKey: deviceKey(wristUuid) }),
      ]);
    });

    it("keeps a receipt processing until its own projected tombstone settles, despite an older live projection", async () => {
      const scenario = await createScenario();
      const earlierSampleId = randomUUID();
      const sampleId = randomUUID();
      // An earlier live chunk is already projected, so the device has a playable fallback.
      await insertSensorRows(scenario.userId, [
        {
          id: earlierSampleId,
          device_id: wristUuid,
          provider_id: "apple_motion",
          channel: "accel",
          vector: [0, 0, 1],
          metadata: '{"motionDeviceType":"whoop"}',
          refresh_version: 9,
          recorded_at: "2026-12-03 12:00:00.100000",
        },
      ]);
      await insertEvidence(scenario, { sampleId, operationRevision: 5n });
      await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
        { ...receiptBase, id: sampleId, user_id: scenario.userId, version: 11, is_deleted: 1 },
      ]);
      await insertClickHouseRows(METRIC_STREAM_TABLE, [
        {
          ...receiptBase,
          id: sampleId,
          user_id: scenario.userId,
          vector: [0, 0, 1, 0, 0, 0],
          version: 12,
          is_deleted: 1,
        },
      ]);
      const caller = callerFor(scenario.userId);

      const awaitingProjection = await caller.devices({ id: scenario.activityId });
      expect(awaitingProjection.motionDevices).toEqual([
        {
          status: "processing",
          deviceKey: deviceKey(wristUuid),
          deviceName: "Left strap",
          deviceType: "whoop",
        },
      ]);

      await insertSensorRows(scenario.userId, [
        {
          id: sampleId,
          device_id: wristUuid,
          provider_id: "apple_motion",
          channel: "accel",
          vector: [0, 0, 1],
          metadata: '{"motionDeviceType":"whoop"}',
          refresh_version: 12,
          recorded_at: "2026-12-03 12:00:00.500000",
          _peerdb_is_deleted: 1,
        },
      ]);
      // The projected tombstone settles the receipt; the earlier live chunk remains playable.
      const settled = await caller.devices({ id: scenario.activityId });
      expect(settled.motionDevices).toEqual([
        expect.objectContaining({ status: "ready", deviceKey: deviceKey(wristUuid) }),
      ]);
    });

    it.each([
      { name: "the same activity scope", liveActivityId: null },
      { name: "a different activity scope", liveActivityId: "scenario" },
    ])(
      "keeps an already projected receipt pending until a newer serving tombstone projects, in $name",
      async ({ liveActivityId }) => {
        const scenario = await createScenario();
        const sampleId = randomUUID();
        // Receipt revision 4 needs version 9. Versions 9 and 10 sort lexically wrong as text, since "9" > "10".
        await insertEvidence(scenario, { sampleId, operationRevision: 4n });
        const activityId = liveActivityId === null ? null : scenario.activityId;
        await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
          { ...receiptBase, id: sampleId, user_id: scenario.userId, version: 9 },
        ]);
        await insertClickHouseRows(METRIC_STREAM_TABLE, [
          {
            ...receiptBase,
            id: sampleId,
            user_id: scenario.userId,
            activity_id: activityId,
            vector: [0, 0, 1, 0, 0, 0],
            version: 9,
          },
        ]);
        await insertSensorRows(scenario.userId, [
          {
            id: sampleId,
            activity_id: activityId,
            device_id: wristUuid,
            provider_id: "apple_motion",
            channel: "accel",
            vector: [0, 0, 1],
            metadata: '{"motionDeviceType":"whoop"}',
            refresh_version: 9,
            recorded_at: "2026-12-03 12:00:00.500000",
          },
        ]);
        const caller = callerFor(scenario.userId);

        const projectedLive = await caller.devices({ id: scenario.activityId });
        expect(projectedLive.motionDevices).toEqual([
          expect.objectContaining({ status: "ready", deviceKey: deviceKey(wristUuid) }),
        ]);

        // A newer serving tombstone in the null scope supersedes the projected live row until it projects too.
        await insertClickHouseRows(METRIC_STREAM_TABLE, [
          {
            ...receiptBase,
            id: sampleId,
            user_id: scenario.userId,
            vector: [0, 0, 1, 0, 0, 0],
            version: 10,
            is_deleted: 1,
          },
        ]);
        const tombstoneAwaiting = await caller.devices({ id: scenario.activityId });
        expect(tombstoneAwaiting.motionDevices).toEqual([
          {
            status: "processing",
            deviceKey: deviceKey(wristUuid),
            deviceName: "Left strap",
            deviceType: "whoop",
          },
        ]);

        await insertSensorRows(scenario.userId, [
          {
            id: sampleId,
            device_id: wristUuid,
            provider_id: "apple_motion",
            channel: "accel",
            vector: [0, 0, 1],
            metadata: '{"motionDeviceType":"whoop"}',
            refresh_version: 10,
            recorded_at: "2026-12-03 12:00:00.500000",
            _peerdb_is_deleted: 1,
          },
        ]);
        const tombstoneProjected = await caller.devices({ id: scenario.activityId });
        expect(tombstoneProjected.motionDevices).toEqual([]);
      },
    );

    it("keeps a same-revision serving row waiting for projection as processing", async () => {
      const scenario = await createScenario();
      const sampleId = randomUUID();
      await insertEvidence(scenario, { sampleId, operationRevision: 5n });
      await insertClickHouseRows(MOTION_SAMPLE_EVIDENCE_TABLE, [
        { ...receiptBase, id: sampleId, user_id: scenario.userId, version: 11 },
      ]);
      await insertClickHouseRows(METRIC_STREAM_TABLE, [
        {
          ...receiptBase,
          id: sampleId,
          user_id: scenario.userId,
          channel: "accel",
          vector: [0, 0, 1],
          version: 11,
        },
      ]);

      const result = await callerFor(scenario.userId).devices({ id: scenario.activityId });
      expect(result.motionDevices).toEqual([
        {
          status: "processing",
          deviceKey: deviceKey(wristUuid),
          deviceName: "Left strap",
          deviceType: "whoop",
        },
      ]);
    });
  });
});
