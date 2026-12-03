import { rotationWindowSeconds } from "@dofek/imu/replay";
import { deviceDisplayName } from "@dofek/providers/device-names";
import { providerLabel } from "@dofek/providers/providers";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  type AccessWindow,
  clickHouseAccessParams,
  clickHouseAccessPredicate,
} from "../billing/entitlement.ts";
import { maximumRotationReadings } from "../contracts/activity-sensor-rotation.ts";
import { buildRotationFrames, maximumRotationGapSeconds } from "../services/sensor-rotation.ts";
import type { ActivitySensorQueryStore, ActivitySensorWindow } from "./activity-sensor-types.ts";

const deviceSchema = z.object({
  sourceId: z.string(),
  providerId: z.string(),
  deviceId: z.string().nullable(),
  firstOffsetSeconds: z.number(),
});
const readingSchema = z.object({
  offsetSeconds: z.number(),
  channel: z.enum(["accel", "imu", "accelerometer", "gyroscope", "orientation"]),
  vector: z.array(z.number()),
  units: z.string(),
});

// Keep null distinct from all device IDs, including a literal '-' or an empty ID.
const sourceKey = "concat(hex(provider_id), ':', ifNull(hex(device_id), '-'))";
const startTime = "parseDateTime64BestEffort({startedAt:String}, 6, 'UTC')";
const endTime = "parseDateTime64BestEffort({endedAt:String}, 6, 'UTC')";
const units = "JSONExtractString(metadata, 'units')";
const elapsedSeconds = `dateDiff('microsecond', ${startTime}, recorded_at) / 1000000`;
const hasAcceleration = "arrayExists(value -> value != 0, arraySlice(vector, 1, 3))";
const canInitializePose = `channel != 'gyroscope' AND (channel != 'imu' OR ${hasAcceleration})`;

function duration(window: ActivitySensorWindow): number {
  if (!window.endedAt || window.providerType === "climbing_log") return 0;
  return Math.max(0, (Date.parse(window.endedAt) - Date.parse(window.startedAt)) / 1000);
}

export class ActivitySensorRotationRepository {
  readonly #store: ActivitySensorQueryStore;
  readonly #access: AccessWindow;
  readonly #timezone: string;

  constructor(store: ActivitySensorQueryStore, access: AccessWindow, timezone: string) {
    this.#store = store;
    this.#access = access;
    this.#timezone = timezone;
  }

  get #scope(): string {
    return `FROM analytics.sensor_motion_sample FINAL
      WHERE user_id = {userId:UUID}
        AND recorded_date BETWEEN toDate(${startTime}) AND toDate(${endTime})
        AND recorded_at BETWEEN ${startTime} AND ${endTime}
        AND (activity_id IS NULL OR activity_id IN {memberIds:Array(UUID)})
        AND _peerdb_is_deleted = 0
        AND arrayAll(value -> isFinite(value), vector)
        AND multiIf(
          channel = 'orientation', length(vector) = 4 AND arrayExists(value -> value != 0, vector),
          channel = 'imu', length(vector) = 6 AND arrayExists(value -> value != 0, vector),
          channel = 'accel', length(vector) = 3 AND arrayExists(value -> value != 0, vector),
          channel = 'accelerometer', length(vector) = 3 AND ${units} = 'cm/s²' AND arrayExists(value -> value != 0, vector),
          channel = 'gyroscope', length(vector) = 3 AND ${units} = 'deg/s',
          false
        )
        ${clickHouseAccessPredicate(this.#access, "recorded_at")}`;
  }

  #params(window: ActivitySensorWindow) {
    return {
      userId: window.userId,
      memberIds: window.memberActivityIds,
      startedAt: window.startedAt,
      endedAt: window.endedAt ?? window.startedAt,
      ...clickHouseAccessParams(this.#access, this.#timezone),
    };
  }

  async devices(window: ActivitySensorWindow) {
    const durationSeconds = duration(window);
    if (durationSeconds === 0) return { durationSeconds, devices: [] };
    const rows = await this.#store.query(
      deviceSchema,
      `SELECT ${sourceKey} AS sourceId, provider_id AS providerId, device_id AS deviceId,
          minIf(${elapsedSeconds}, ${canInitializePose}) AS firstOffsetSeconds
        ${this.#scope}
        GROUP BY provider_id, device_id
        HAVING countIf(${canInitializePose}) > 0
        ORDER BY device_id, provider_id`,
      this.#params(window),
    );
    return {
      durationSeconds,
      devices: rows.map(({ sourceId, providerId, deviceId, firstOffsetSeconds }) => ({
        sourceId,
        label: deviceId?.trim()
          ? deviceDisplayName(deviceId)
          : `${providerLabel(providerId)} · Unknown device`,
        firstOffsetSeconds,
      })),
    };
  }

  async replay(window: ActivitySensorWindow, sourceId: string, startOffsetSeconds: number) {
    const durationSeconds = duration(window);
    if (durationSeconds === 0 || startOffsetSeconds > durationSeconds) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a time within this activity." });
    }
    const endOffsetSeconds = Math.min(durationSeconds, startOffsetSeconds + rotationWindowSeconds);
    const rows = await this.#store.query(
      readingSchema,
      `SELECT ${elapsedSeconds} AS offsetSeconds, channel, vector, ${units} AS units
        ${this.#scope}
        AND ${sourceKey} = {sourceId:String}
        AND recorded_at BETWEEN subtractMilliseconds(
          addSeconds(${startTime}, {offset:UInt32}), ${maximumRotationGapSeconds * 1_000}
        )
          AND addSeconds(${startTime}, {offset:UInt32} + ${rotationWindowSeconds})
        ORDER BY recorded_at, channel, activity_id IS NULL, _peerdb_version DESC, id
        LIMIT 1 BY recorded_at, channel
        LIMIT ${maximumRotationReadings + 1}`,
      { ...this.#params(window), sourceId, offset: startOffsetSeconds },
    );
    if (rows.length > maximumRotationReadings) {
      throw new TRPCError({
        code: "PAYLOAD_TOO_LARGE",
        message: "This part of the activity contains too many motion readings to replay.",
      });
    }
    return {
      sourceId,
      startOffsetSeconds,
      endOffsetSeconds,
      frames: buildRotationFrames(rows, startOffsetSeconds, endOffsetSeconds),
    };
  }
}
