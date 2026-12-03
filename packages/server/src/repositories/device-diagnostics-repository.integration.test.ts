import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClickHouseClientFromEnv } from "../../../../src/db/clickhouse.ts";
import { buildClickHouseBootstrapStatementsForNativeMetricStream } from "../../../../src/db/clickhouse-metric-stream-bootstrap.ts";
import { createMigration as createMetricStreamDayChange } from "../../../../src/db/clickhouse-migrations/0068_provider_metric_stream_daily_counts.ts";
import { createMigration as createSensorCoverageMigration } from "../../../../src/db/clickhouse-migrations/0134_sensor_coverage_source_day.ts";
import {
  ACCOUNT_ERASURE_FENCE_TABLE,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
} from "../../../../src/metric-stream/clickhouse-table.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import { DeviceDiagnosticsRepository } from "./device-diagnostics-repository.ts";
import type { MetricStreamClickHouseReader } from "./heart-rate-repository.ts";

const client = createClickHouseClientFromEnv();
const userId = randomUUID();
const otherUserId = randomUUID();
const deviceId = randomUUID();
const deletedId = randomUUID();
const sourceDayTable = "analytics.sensor_coverage_source_day";
const fullAccess: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };
const reader: MetricStreamClickHouseReader = {
  async query(schema, query, params) {
    const result = await client.query({ query, query_params: params, format: "JSONEachRow" });
    return (await result.json()).map((row) => schema.parse(row));
  },
};

function sample(values: Record<string, unknown>) {
  return {
    id: randomUUID(),
    user_id: userId,
    device_id: deviceId,
    provider_id: "whoop_ble",
    channel: "heart_rate",
    scalar: 70,
    vector: [],
    point: "",
    metadata: "null",
    recorded_at: "2026-11-01 08:01:15.000",
    ingested_at: "2026-11-01 08:09:00.000",
    version: 1,
    is_deleted: 0,
    ...values,
  };
}

describe("DeviceDiagnosticsRepository (ClickHouse)", () => {
  beforeAll(async () => {
    for (const query of [
      ...buildClickHouseBootstrapStatementsForNativeMetricStream(""),
      ...createMetricStreamDayChange().statements,
      ...createSensorCoverageMigration().statements,
    ]) {
      await client.command({ query });
    }
    if (!client.insert) throw new Error("ClickHouse integration tests require inserts");
    await client.insert({
      table: METRIC_STREAM_TABLE,
      format: "JSONEachRow",
      values: [
        sample({}),
        sample({ recorded_at: "2026-11-01 08:01:51.000", ingested_at: "2026-11-01 09:05:00.000" }),
        sample({ provider_id: "apple_health", device_id: "Apple Watch" }),
        sample({ user_id: otherUserId, provider_id: "other_account" }),
        sample({ id: deletedId, recorded_at: "2026-11-01 08:02:15.000" }),
        sample({
          id: deletedId,
          recorded_at: "2026-11-01 08:02:15.000",
          is_deleted: 1,
          version: 2,
        }),
        sample({
          provider_id: "apple_motion",
          channel: "accel",
          scalar: null,
          vector: [0, 0, 0],
          metadata: '{"motionDeviceType":"whoop"}',
        }),
      ],
    });
    await client.insert({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      format: "JSONEachRow",
      values: [
        sample({
          provider_id: "apple_motion",
          channel: "imu",
          scalar: null,
          metadata: '{"motionDeviceType":"whoop"}',
          recorded_at: "2026-11-01 09:01:15.000",
          ingested_at: "2026-11-03 11:00:00.000",
        }),
      ],
    });
    const snapshotTime = "2100-01-01 00:00:00.000000000";
    const heartRateSource = {
      device_id: deviceId,
      channel: "heart_rate",
      motion_device_type: "",
      generation: 0,
      first_recorded: "2026-11-01 08:01:15.000000",
      last_recorded: "2026-11-01 08:01:51.000000",
      first_processed: "2026-11-01 08:09:00.000000000",
    };
    await client.insert({
      table: sourceDayTable,
      format: "JSONEachRow",
      values: [
        {
          provider_id: "whoop_ble",
          sources: [heartRateSource],
        },
        {
          provider_id: "apple_health",
          sources: [
            {
              ...heartRateSource,
              device_id: "Apple Watch",
              last_recorded: heartRateSource.first_recorded,
            },
          ],
        },
        {
          provider_id: "apple_motion",
          sources: [
            {
              device_id: deviceId,
              channel: "imu",
              motion_device_type: "whoop",
              generation: 0,
              first_recorded: "2026-11-01 09:01:15.000000",
              last_recorded: "2026-11-01 09:01:15.000000",
              first_processed: "2026-11-03 11:00:00.000000000",
            },
          ],
        },
      ].map((row) => ({
        ...row,
        user_id: userId,
        recorded_date: "2026-11-01",
        source_changed_at: snapshotTime,
        refresh_version: 1,
        refreshed_at: snapshotTime,
      })),
    });
  }, 120_000);

  afterAll(async () => {
    for (const table of [
      METRIC_STREAM_TABLE,
      MOTION_SAMPLE_EVIDENCE_TABLE,
      sourceDayTable,
      "analytics.metric_stream_day_change",
      "analytics.motion_sample_day_change",
    ]) {
      await client.command({
        query: `ALTER TABLE ${table} DELETE WHERE user_id IN {userIds:Array(UUID)} SETTINGS mutations_sync = 1`,
        query_params: { userIds: [userId, otherUserId] },
      });
    }
    await client.close?.();
  });

  it("separates sources, keeps a verified device together and distinguishes incomplete motion history", async () => {
    const repository = new DeviceDiagnosticsRepository(
      reader,
      userId,
      "America/Los_Angeles",
      fullAccess,
    );
    const coverage = await repository.dailyCoverage("2026-11-01", new Date("2026-11-05T00:00:00Z"));
    expect(coverage.dayStart).toBe("2026-11-01T07:00:00.000Z");
    expect(coverage.dayEnd).toBe("2026-11-02T08:00:00.000Z");
    expect(coverage.tracks).toHaveLength(3);
    const heartRate = coverage.tracks.find((track) => track.providerId === "whoop_ble");
    const motion = coverage.tracks.find((track) => track.signal === "motion");
    expect(heartRate?.deviceKey).toBeTruthy();
    expect(motion?.deviceKey).toBe(heartRate?.deviceKey);
    expect(heartRate?.intervals.filter((interval) => interval.status === "recorded")).toEqual([
      {
        start: "2026-11-01T08:01:00.000Z",
        end: "2026-11-01T08:02:00.000Z",
        status: "recorded",
        processedFrom: "2026-11-01T08:09:00.000Z",
        processedThrough: "2026-11-01T09:05:00.000Z",
      },
    ]);
    expect(motion?.intervals.map((interval) => [interval.status, interval.start])).toEqual([
      ["unavailable", "2026-11-01T07:00:00.000Z"],
      ["recorded", "2026-11-01T08:01:00.000Z"],
      ["unavailable", "2026-11-01T08:02:00.000Z"],
      ["recorded", "2026-11-01T09:01:00.000Z"],
      ["unavailable", "2026-11-01T09:02:00.000Z"],
    ]);
  });

  it("keeps known sources on a silent day and omits later and inaccessible signals", async () => {
    const now = new Date("2026-11-06T00:00:00Z");
    const repository = new DeviceDiagnosticsRepository(reader, userId, "UTC", fullAccess);
    expect((await repository.dailyCoverage("2026-10-31", now)).tracks).toEqual([]);
    const quietDay = await repository.dailyCoverage("2026-11-04", now);
    expect(quietDay.tracks).toHaveLength(3);
    for (const track of quietDay.tracks) {
      expect(track.intervals.map((interval) => interval.status)).toEqual(["noSamples"]);
    }
    const limited = new DeviceDiagnosticsRepository(reader, userId, "UTC", {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-11-02",
      endDateExclusive: "2026-11-07",
    });
    expect((await limited.dailyCoverage("2026-11-04", now)).tracks).toEqual([]);
  });

  it("marks older source history as pending after its evidence changes", async () => {
    await client.command({
      query: `INSERT INTO analytics.metric_stream_day_change (user_id, provider_id, recorded_date, changed_at)
        VALUES ({userId:UUID}, 'apple_health', '2026-11-01', '2101-01-01 00:00:00.000000000')`,
      query_params: { userId },
    });
    const repository = new DeviceDiagnosticsRepository(reader, userId, "UTC", fullAccess);
    const coverage = await repository.dailyCoverage("2026-11-04", new Date("2026-11-06T00:00:00Z"));
    expect(coverage).toMatchObject({ historyPending: true });
    expect(coverage.tracks.map((track) => track.providerId)).not.toContain("apple_health");
  });

  it("does not pair two providers using the legacy generic WHOOP label", async () => {
    if (!client.insert) throw new Error("ClickHouse integration tests require inserts");
    await client.insert({
      table: METRIC_STREAM_TABLE,
      format: "JSONEachRow",
      values: [sample({ device_id: "WHOOP Strap", recorded_at: "2026-11-05 09:02:10.000" })],
    });
    await client.insert({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      format: "JSONEachRow",
      values: [
        sample({
          device_id: "WHOOP Strap",
          provider_id: "apple_motion",
          channel: "imu",
          scalar: null,
          metadata: '{"motionDeviceType":"whoop"}',
          recorded_at: "2026-11-05 09:02:10.000",
          ingested_at: "2026-11-05 09:04:00.000",
        }),
      ],
    });
    const repository = new DeviceDiagnosticsRepository(reader, userId, "UTC", fullAccess);
    const coverage = await repository.dailyCoverage("2026-11-05", new Date("2026-11-06T00:00:00Z"));
    const recorded = coverage.tracks.filter((track) =>
      track.intervals.some((interval) => interval.status === "recorded"),
    );
    expect(recorded).toHaveLength(2);
    expect(new Set(recorded.map((track) => track.deviceKey)).size).toBe(2);
  });

  it("keeps generated Zepp installation identifiers out of device labels", async () => {
    if (!client.insert) throw new Error("ClickHouse integration tests require inserts");
    await client.insert({
      table: METRIC_STREAM_TABLE,
      format: "JSONEachRow",
      values: [
        sample({
          provider_id: "amazfit-zepp",
          device_id: "zepp-workout:1796250000000-k7m1p3qx",
          channel: "accelerometer",
          scalar: null,
          vector: [1, 2, 3],
          recorded_at: "2026-11-05 09:02:10.000",
        }),
      ],
    });
    const repository = new DeviceDiagnosticsRepository(reader, userId, "UTC", fullAccess);
    const coverage = await repository.dailyCoverage("2026-11-05", new Date("2026-11-06T00:00:00Z"));
    expect(
      coverage.tracks.find((track) => track.providerId === "amazfit-zepp")?.deviceLabel,
    ).toBeNull();
  });

  it("hides samples and historical inventory as soon as account erasure is fenced", async () => {
    const repository = new DeviceDiagnosticsRepository(
      reader,
      userId,
      "America/Los_Angeles",
      fullAccess,
    );
    const now = new Date("2026-11-05T00:00:00Z");
    const dates = ["2026-11-01", "2026-11-02"];
    for (const date of dates) {
      expect((await repository.dailyCoverage(date, now)).tracks.length).toBeGreaterThan(0);
    }

    const userHash = createHash("sha256").update(userId).digest("hex");
    await client.command({
      query: `INSERT INTO ${ACCOUNT_ERASURE_FENCE_TABLE} (user_hash, erased_at)
        SELECT {userHash:String}, now64(9)`,
      query_params: { userHash },
    });
    try {
      for (const date of dates) {
        expect(await repository.dailyCoverage(date, now)).toMatchObject({
          date,
          historyPending: false,
          tracks: [],
        });
      }
    } finally {
      await client.command({
        query: `ALTER TABLE ${ACCOUNT_ERASURE_FENCE_TABLE} DELETE
          WHERE user_hash = {userHash:String} SETTINGS mutations_sync = 1`,
        query_params: { userHash },
      });
    }
  });
});
