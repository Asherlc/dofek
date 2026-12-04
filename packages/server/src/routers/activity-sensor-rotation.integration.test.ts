import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSensorMotionSampleTableSql } from "../../../../src/db/clickhouse-motion-sample.ts";
import { activity, activityMotionDelivery } from "../../../../src/db/schema/activity.ts";
import { userProfile } from "../../../../src/db/schema/reference.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { ensureProvider } from "../../../../src/db/tokens.ts";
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

function callerFor(userId: string) {
  return createCaller({
    db: testCtx.db,
    userId,
    timezone: "UTC",
    accessWindow: { kind: "full", paid: true, reason: "paid_grant" },
    sensorStore,
  });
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
});
