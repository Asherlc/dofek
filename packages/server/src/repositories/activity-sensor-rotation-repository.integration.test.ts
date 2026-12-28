import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createClickHouseClientFromEnv } from "../../../../src/db/clickhouse.ts";
import { buildSensorMotionSampleTableSql } from "../../../../src/db/clickhouse-motion-sample.ts";
import { maximumRotationReadings } from "../contracts/activity-sensor-rotation.ts";
import { ActivitySensorRotationRepository } from "./activity-sensor-rotation-repository.ts";
import type { ActivitySensorQueryStore } from "./activity-sensor-types.ts";

const database = `rotation_test_${randomUUID().replaceAll("-", "")}`;
const client = createClickHouseClientFromEnv();
const queryStore: ActivitySensorQueryStore = {
  async query(schema, query, queryParams) {
    const result = await client.query({
      query: query.replaceAll("analytics.sensor_motion_sample", `${database}.sensor_motion_sample`),
      query_params: queryParams,
      format: "JSONEachRow",
    });
    return (await result.json<unknown>()).map((row) => schema.parse(row));
  },
};
const userId = randomUUID();
const activityId = randomUUID();
const memberId = randomUUID();
const window = {
  userId,
  activityId,
  memberActivityIds: [memberId],
  startedAt: "2026-12-03T12:00:00Z",
  endedAt: "2026-12-03T12:01:00Z",
  providerType: null,
};
const base = {
  user_id: userId,
  recorded_at: "2026-12-03 12:00:00.050000",
  recorded_date: "2026-12-03",
  channel: "orientation",
  vector: [1, 0, 0, 0],
  provider_id: "whoop-ble",
  metadata: "{}",
  _peerdb_is_deleted: 0,
  _peerdb_version: 1,
  _peerdb_synced_at: "2026-12-03 12:01:00.000000000",
  refresh_version: 1,
};

beforeAll(async () => {
  await client.command({ query: `CREATE DATABASE ${database}` });
  await client.command({
    query: buildSensorMotionSampleTableSql().replace("analytics.", `${database}.`),
  });
  const removedSampleId = randomUUID();
  await client.insert({
    table: `${database}.sensor_motion_sample`,
    format: "JSONEachRow",
    values: [
      { ...base, id: randomUUID(), device_id: "Wrist" },
      {
        ...base,
        id: randomUUID(),
        device_id: "Wrist",
        channel: "imu",
        recorded_at: "2026-12-03 12:00:00.300000",
        vector: [0, 0, 1, 0, 0, Math.PI / 2],
      },
      {
        ...base,
        id: randomUUID(),
        device_id: "Wrist",
        channel: "imu",
        recorded_at: "2026-12-03 12:00:00.500000",
        vector: [0, 0, 0, 0, 0, Math.PI / 2],
      },
      {
        ...base,
        id: randomUUID(),
        device_id: "Gyro only",
        channel: "imu",
        vector: [0, 0, 0, 0, 0, Math.PI / 2],
      },
      {
        ...base,
        id: randomUUID(),
        device_id: "Wrist",
        recorded_at: "2026-12-03 12:01:00.000000",
        vector: [1, 0, 0, 1],
      },
      {
        ...base,
        id: randomUUID(),
        device_id: "Wrist",
        recorded_at: "2026-12-03 12:00:29.990000",
        vector: [1, 0, 0, 1],
      },
      {
        ...base,
        id: randomUUID(),
        device_id: "Ankle",
        activity_id: memberId,
        vector: [1, 0, 0, 1],
      },
      { ...base, id: randomUUID(), device_id: "Another user", user_id: randomUUID() },
      { ...base, id: randomUUID(), device_id: "Another activity", activity_id: randomUUID() },
      {
        ...base,
        id: randomUUID(),
        device_id: "Outside window",
        recorded_at: "2026-12-03 12:01:01.000000",
      },
      { ...base, id: randomUUID(), device_id: "Invalid", vector: [0, 0, 0, 0] },
      { ...base, id: removedSampleId, device_id: "Removed" },
      {
        ...base,
        id: removedSampleId,
        device_id: "Removed",
        _peerdb_is_deleted: 1,
        refresh_version: 2,
      },
    ],
  });
});

afterAll(async () => {
  await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
  await client.close();
});

it("limits inventory and replay to owned, overlapping, current device data", async () => {
  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const result = await repository.devices(window);
  expect(result.durationSeconds).toBe(60);
  expect(result.devices.map(({ label }) => label)).toEqual(["Ankle", "Wrist"]);
  expect(result.devices[0]?.firstOffsetSeconds).toBeCloseTo(0.05);
  const sourceId = result.devices[0]?.sourceId;
  if (!sourceId) throw new Error("Expected an ankle device");
  const replay = await repository.replay(window, sourceId, 0);
  expect(replay.frames[0]?.pose).toBeNull();
  expect(replay.frames[1]?.pose).toMatchObject({ method: "recorded", headingDegrees: 90 });
  expect(replay.frames[10]?.pose).toBeNull();
});

it("uses the latest in-window nonempty device name and type independently", async () => {
  const ownerWindow = { ...window, userId: randomUUID() };
  const deviceId = "Metadata test device";
  const sample = (recordedAt: string, motionDeviceType: string, motionDeviceName: string) => ({
    ...base,
    id: randomUUID(),
    user_id: ownerWindow.userId,
    provider_id: "synthetic-test",
    device_id: deviceId,
    recorded_at: recordedAt,
    metadata: JSON.stringify({ motionDeviceType, motionDeviceName }),
  });
  await client.insert({
    table: `${database}.sensor_motion_sample`,
    format: "JSONEachRow",
    values: [
      sample("2026-12-03 12:00:00.050000", "earlier-type", "Earlier name"),
      sample("2026-12-03 12:00:00.100000", "earlier-type", "Earlier name"),
      sample("2026-12-03 12:00:00.200000", "latest-type", ""),
      sample("2026-12-03 12:00:00.300000", "", "Latest name"),
      sample("2026-12-03 12:01:01.000000", "outside-type", "Outside name"),
    ],
  });

  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const result = await repository.devices(ownerWindow);

  expect(result.motionDevices).toEqual([
    expect.objectContaining({
      status: "ready",
      deviceName: "Latest name",
      deviceType: "latest-type",
    }),
  ]);
});

it("replays split Zepp motion channels and excludes readings with unsupported units", async () => {
  const zeppWindow = { ...window, userId: randomUUID() };
  const accelerometer = {
    ...base,
    user_id: zeppWindow.userId,
    provider_id: "amazfit-zepp",
    device_id: "Zepp test",
    channel: "accelerometer",
    vector: [0, 0, 981],
    metadata: '{"units":"cm/s²"}',
  };
  const gyroscope = {
    ...accelerometer,
    channel: "gyroscope",
    vector: [0, 0, 90],
    metadata: '{"units":"deg/s"}',
    recorded_at: "2026-12-03 12:00:00.100000",
  };
  await client.insert({
    table: `${database}.sensor_motion_sample`,
    format: "JSONEachRow",
    values: [
      { ...accelerometer, id: randomUUID() },
      {
        ...accelerometer,
        id: randomUUID(),
        device_id: "Invalid units",
        metadata: '{"units":"g"}',
      },
      // Unit checks must run before choosing a version at each timestamp.
      { ...accelerometer, id: randomUUID(), _peerdb_version: 2, metadata: "{}" },
      { ...gyroscope, id: randomUUID() },
      { ...gyroscope, id: randomUUID(), recorded_at: "2026-12-03 12:00:00.300000" },
      { ...gyroscope, id: randomUUID(), _peerdb_version: 2, metadata: '{"units":"rad/s"}' },
    ],
  });

  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const { devices } = await repository.devices(zeppWindow);
  expect(devices.map(({ label }) => label)).toEqual(["Zepp test"]);
  const device = devices[0];
  if (!device) throw new Error("Expected a Zepp device with valid motion data");
  expect(device.firstOffsetSeconds).toBeCloseTo(0.05);
  const replay = await repository.replay(zeppWindow, device.sourceId, 0);
  expect(replay.frames[3]?.pose).toMatchObject({ method: "estimated", headingDegrees: 18 });
});

it("excludes motion timestamps outside the account access window", async () => {
  const repository = new ActivitySensorRotationRepository(
    queryStore,
    {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-12-04",
      endDateExclusive: "2026-12-11",
    },
    "UTC",
  );
  expect((await repository.devices(window)).devices).toEqual([]);
});

it("retains gyroscope readings with zero acceleration once tilt is initialized", async () => {
  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const inventory = await repository.devices(window);
  const wrist = inventory.devices.find((device) => device.label === "Wrist");
  if (!wrist) throw new Error("Expected wrist");
  const replay = await repository.replay(window, wrist.sourceId, 0);

  expect(replay.frames[5]?.pose).toMatchObject({ method: "estimated", headingDegrees: 18 });
  expect(inventory.devices.map(({ label }) => label)).toEqual(["Ankle", "Wrist"]);
});

it("returns the final pose when requested exactly at the activity end", async () => {
  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const inventory = await repository.devices(window);
  const wrist = inventory.devices.find((device) => device.label === "Wrist");
  if (!wrist) throw new Error("Expected wrist");

  const replay = await repository.replay(window, wrist.sourceId, 60);
  expect(replay.frames).toEqual([
    expect.objectContaining({
      offsetSeconds: 60,
      pose: expect.objectContaining({ method: "recorded", headingDegrees: 90 }),
    }),
  ]);
});

it("carries fresh orientation into the next replay window through the normal gap cutoff", async () => {
  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const inventory = await repository.devices(window);
  const wrist = inventory.devices.find((device) => device.label === "Wrist");
  if (!wrist) throw new Error("Expected wrist");

  const replay = await repository.replay(window, wrist.sourceId, 30);
  expect(replay.frames[1]).toMatchObject({
    offsetSeconds: 30.1,
    pose: { method: "recorded", headingDegrees: 90 },
  });
  expect(replay.frames[2]?.pose).toMatchObject({ method: "recorded", headingDegrees: 90 });
  expect(replay.frames[3]?.pose).toBeNull();
});

it("replays a dense segment across raw read pages and continues heading across timeline pages", async () => {
  const extendedWindow = { ...window, endedAt: "2026-12-03T12:02:01.025Z" };
  const start = Date.parse(window.startedAt);
  const deviceId = "Dense rotation";
  const denseSampleCount = maximumRotationReadings + 5;
  const denseOffset = (index: number) => Math.floor((index * 20_000_000) / (denseSampleCount - 1));
  const sample = (elapsedMicroseconds: number) => ({
    ...base,
    id: randomUUID(),
    device_id: deviceId,
    recorded_at: new Date(start + Math.floor(elapsedMicroseconds / 1_000))
      .toISOString()
      .replace("Z", `${String(elapsedMicroseconds % 1_000).padStart(3, "0")}Z`),
    channel: "imu",
    vector: [0, 0, 1, 0, 0, Math.PI / 180],
  });
  await client.insert({
    table: `${database}.sensor_motion_sample`,
    format: "JSONEachRow",
    values: [
      ...Array.from({ length: denseSampleCount }, (_, index) => sample(denseOffset(index))),
      ...Array.from({ length: 1_010 }, (_, index) => sample(20_100_000 + 100_000 * index)),
      {
        ...sample(denseOffset(maximumRotationReadings - 1)),
        channel: "orientation",
        vector: [1, 0, 0, 1],
      },
    ],
  });
  const repository = new ActivitySensorRotationRepository(
    queryStore,
    { kind: "full", paid: true, reason: "paid_grant" },
    "UTC",
  );
  const device = (await repository.devices(extendedWindow)).devices.find(
    ({ label }) => label === deviceId,
  );
  if (!device) throw new Error("Expected dense motion device");

  const first = await repository.timelinePage(
    extendedWindow,
    device.sourceId,
    undefined,
    undefined,
  );
  expect(first.frames[200]?.pose).toMatchObject({ method: "recorded", headingDegrees: 90 });
  expect(first.frames.at(-1)).toMatchObject({
    offsetSeconds: 120,
    pose: { method: "estimated", headingDegrees: 120 },
  });
  if (!first.nextCursor) throw new Error("Expected the final timeline page");

  const last = await repository.timelinePage(
    extendedWindow,
    device.sourceId,
    first.nextCursor,
    undefined,
  );
  expect(last.frames[0]).toMatchObject({
    offsetSeconds: 120.1,
    pose: { method: "estimated", headingDegrees: 120 },
  });
  expect(last.frames.at(-1)?.offsetSeconds).toBe(121.025);
  expect(last.nextCursor).toBeNull();
});
