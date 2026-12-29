import { TupleParam } from "@clickhouse/client";
import { rotationWindowSeconds } from "@dofek/imu/replay";
import { deviceDisplayName } from "@dofek/providers/device-names";
import { providerLabel } from "@dofek/providers/providers";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
} from "../../../../src/metric-stream/clickhouse-table.ts";
import {
  type AccessWindow,
  clickHouseAccessParams,
  clickHouseAccessPredicate,
} from "../billing/entitlement.ts";
import {
  maximumRotationReadings,
  type RotationTimelineCursor,
  rotationTimelinePageSeconds,
} from "../contracts/activity-sensor-rotation.ts";
import {
  buildMotionDevices,
  type MotionDevice,
  type MotionDeviceEvidence,
} from "../services/motion-devices.ts";
import {
  buildRotationFrames,
  createRotationFrameBuilder,
  maximumRotationGapSeconds,
} from "../services/sensor-rotation.ts";
import type { ActivityMotionEvidence } from "./activity-motion-evidence-repository.ts";
import {
  type ActivitySensorQueryStore,
  type ActivitySensorWindow,
  rotationDurationSeconds,
} from "./activity-sensor-types.ts";

const deviceSchema = z.object({
  sourceId: z.string(),
  providerId: z.string(),
  deviceId: z.string().nullable(),
  firstOffsetSeconds: z.number(),
  // ClickHouse serializes UInt64 counts as strings.
  rawRows: z.coerce.number().int().nonnegative(),
  motionDeviceType: z.string(),
  motionDeviceName: z.string(),
});
const projectedSampleSchema = z.object({
  sampleId: z.string(),
  providerId: z.string(),
  deviceId: z.string().nullable(),
  refreshVersion: z.string(),
});
// Receipts come from the sink's serving and evidence tables. ClickHouse serializes Int64 as text.
const receiptSchema = z.object({
  sampleId: z.string(),
  providerId: z.string(),
  deviceId: z.string().nullable(),
  version: z.string(),
  generation: z.string(),
});
const readingSchema = z.object({
  offsetSeconds: z.number(),
  channel: z.enum(["accel", "imu", "accelerometer", "gyroscope", "orientation"]),
  vector: z.array(z.number()),
  units: z.string(),
});
const timelineReadingSchema = readingSchema.extend({
  offsetMicroseconds: z.coerce.number().int().nonnegative(),
});

// Keep null distinct from all device IDs, including a literal '-' or an empty ID.
const sourceKey = "concat(hex(provider_id), ':', ifNull(hex(device_id), '-'))";
const startTime = "parseDateTime64BestEffort({startedAt:String}, 6, 'UTC')";
const endTime = "parseDateTime64BestEffort({endedAt:String}, 6, 'UTC')";
const units = "JSONExtractString(metadata, 'units')";
const elapsedMicroseconds = `dateDiff('microsecond', ${startTime}, recorded_at)`;
const elapsedSeconds = `${elapsedMicroseconds} / 1000000`;
const timelineLowerBound = `addMicroseconds(${startTime}, {afterMicroseconds:UInt64})`;
const timelineUpperBound = `addMicroseconds(${startTime}, {endMicroseconds:UInt64})`;
const hasAcceleration = "arrayExists(value -> value != 0, arraySlice(vector, 1, 3))";
const canInitializePose = `channel != 'gyroscope' AND (channel != 'imu' OR ${hasAcceleration})`;
const motionDeviceType = "JSONExtractString(metadata, 'motionDeviceType')";
const motionDeviceName = "JSONExtractString(metadata, 'motionDeviceName')";

function toMotionEvidence(item: ActivityMotionEvidence, pending: boolean): MotionDeviceEvidence {
  return {
    providerId: item.providerId,
    deviceId: item.deviceId,
    deviceType: item.deviceType,
    deviceName: item.deviceName,
    pending,
  };
}

/** A projected sample for the same device at or after the evidence revision has reached replay. */
function isSettled(
  item: ActivityMotionEvidence,
  projected: readonly z.infer<typeof projectedSampleSchema>[],
): boolean {
  const threshold = 2n * BigInt(item.operationRevision) + 1n;
  return projected.some(
    (row) =>
      row.sampleId === item.sampleId &&
      row.providerId === item.providerId &&
      row.deviceId === item.deviceId &&
      BigInt(row.refreshVersion) >= threshold,
  );
}

interface SampleIdentity {
  sampleId: string;
  providerId: string;
  deviceId: string | null;
}

function sameSample(row: SampleIdentity, item: SampleIdentity): boolean {
  return (
    row.sampleId === item.sampleId &&
    row.providerId === item.providerId &&
    row.deviceId === item.deviceId
  );
}

function itemKey(item: SampleIdentity): string {
  return JSON.stringify([item.sampleId, item.providerId, item.deviceId]);
}

/** The exact same-generation receipt at the evidence revision or newer; older rows do not count. */
function matchingReceipt(
  receipts: readonly z.infer<typeof receiptSchema>[],
  item: ActivityMotionEvidence,
): z.infer<typeof receiptSchema> | undefined {
  const threshold = 2n * BigInt(item.operationRevision) + 1n;
  return receipts.find(
    (row) =>
      sameSample(row, item) &&
      BigInt(row.generation) === BigInt(item.generation) &&
      BigInt(row.version) >= threshold,
  );
}

/** Whether a candidate's own projection has reached its serving version. */
function isProjectedAt(
  projected: readonly z.infer<typeof projectedSampleSchema>[],
  candidate: z.infer<typeof receiptSchema>,
): boolean {
  return projected.some(
    (row) => sameSample(row, candidate) && BigInt(row.refreshVersion) >= BigInt(candidate.version),
  );
}

/**
 * Pending while the sink has not consumed the receipt, or while a serving row waits for
 * projection. A consumed receipt with no serving row waits only on the earlier staged chunk for
 * its device, when one exists; otherwise the sink excluded it and it settles.
 */
function isPending(
  item: ActivityMotionEvidence,
  projected: readonly z.infer<typeof projectedSampleSchema>[],
  receipts: readonly z.infer<typeof receiptSchema>[],
  serving: readonly z.infer<typeof receiptSchema>[],
  stagedPending: ReadonlySet<string>,
): boolean {
  // A same-generation serving row at or above the receipt waits for its own version to project.
  const servingRow = matchingReceipt(serving, item);
  if (servingRow !== undefined) return !isProjectedAt(projected, servingRow);
  if (isSettled(item, projected)) return false;
  if (matchingReceipt(receipts, item) === undefined) return true;
  return stagedPending.has(itemKey(item));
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

  async devices(
    window: ActivitySensorWindow,
    evidence: readonly ActivityMotionEvidence[] = [],
  ): Promise<{
    durationSeconds: number;
    devices: { sourceId: string; label: string; firstOffsetSeconds: number }[];
    motionDevices: MotionDevice[];
  }> {
    const durationSeconds = rotationDurationSeconds(window);
    if (durationSeconds === 0) return { durationSeconds, devices: [], motionDevices: [] };
    // Evidence is read before inventory. A projection that completes mid-read can leave the
    // status processing for one extra poll; that is the intended behavior. The reverse order
    // could report ready from the stale 1 Hz source and stop polling before raw data is playable.
    const motionEvidence = await this.#evidenceStatus(window, evidence);
    // Motion writers repeat metadata per device; collapse it before JSON extraction. Nullable
    // initial offsets preserve the requirement that inventory has a pose-initializing sample.
    const rows = await this.#store.query(
      deviceSchema,
      `SELECT ${sourceKey} AS sourceId, provider_id AS providerId, device_id AS deviceId,
          min(initial) AS firstOffsetSeconds,
          sum(rawCount) AS rawRows,
          argMaxIf(${motionDeviceType}, latest, ${motionDeviceType} != '') AS motionDeviceType,
          argMaxIf(${motionDeviceName}, latest, ${motionDeviceName} != '') AS motionDeviceName
        FROM (
          SELECT provider_id, device_id, metadata,
              max(tuple(recorded_at, _peerdb_version)) AS latest,
              minOrNullIf(${elapsedSeconds}, ${canInitializePose}) AS initial,
              countIf(channel IN ('accel', 'accelerometer', 'imu') AND ${canInitializePose}) AS rawCount
            ${this.#scope}
            GROUP BY provider_id, device_id, metadata
        )
        GROUP BY provider_id, device_id
        HAVING firstOffsetSeconds IS NOT NULL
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
      motionDevices: buildMotionDevices(
        rows.map((row) => ({
          sourceId: row.sourceId,
          providerId: row.providerId,
          deviceId: row.deviceId,
          motionDeviceType: row.motionDeviceType === "" ? null : row.motionDeviceType,
          motionDeviceName: row.motionDeviceName === "" ? null : row.motionDeviceName,
          firstOffsetSeconds: row.firstOffsetSeconds,
          rawRows: row.rawRows,
        })),
        motionEvidence,
      ),
    };
  }

  /**
   * Read the projection first. Narrow evidence confirms consumption for receipts awaiting projection.
   * Check the latest serving version for every receipt before deciding whether it has settled.
   */
  async #evidenceStatus(
    window: ActivitySensorWindow,
    evidence: readonly ActivityMotionEvidence[],
  ): Promise<MotionDeviceEvidence[]> {
    if (evidence.length === 0 || window.memberActivityIds.length === 0) return [];
    const projected = await this.#projected(
      window,
      evidence.map((item) => item.sampleId),
    );
    const awaitingProjection = evidence.filter((item) => !isSettled(item, projected));
    const receipts =
      awaitingProjection.length > 0
        ? await this.#receipts(MOTION_SAMPLE_EVIDENCE_TABLE, window, awaitingProjection)
        : [];
    // A narrow tombstone still confirms consumption; only its serving row decides what waits.
    const consumed = awaitingProjection.filter(
      (item) => matchingReceipt(receipts, item) !== undefined,
    );
    // One serving read covers every evidence item, so a newer serving row can supersede a projection.
    const serving = await this.#receipts(METRIC_STREAM_TABLE, window, evidence);
    // Rare case: the sink served an earlier chunk, then excluded this receipt's tail. The earlier
    // chunk is the device's newest staged row, and the item waits only until that row projects.
    const excluded = consumed.filter((item) => matchingReceipt(serving, item) === undefined);
    const candidates = excluded.length > 0 ? await this.#stagedCandidates(window, excluded) : [];
    const candidateProjected =
      candidates.length > 0
        ? await this.#projected(
            window,
            candidates.map((candidate) => candidate.sampleId),
          )
        : [];
    const stagedPending = new Set(
      excluded
        .filter((item) => {
          const candidate = candidates.find(
            (row) =>
              row.providerId === item.providerId &&
              row.deviceId === item.deviceId &&
              BigInt(row.generation) === BigInt(item.generation),
          );
          return candidate !== undefined && !isProjectedAt(candidateProjected, candidate);
        })
        .map(itemKey),
    );
    return evidence.map((item) =>
      toMotionEvidence(item, isPending(item, projected, receipts, serving, stagedPending)),
    );
  }

  /** Projected rows for sample IDs in the window; versions are compared as BigInt by the caller. */
  async #projected(
    window: ActivitySensorWindow,
    sampleIds: readonly string[],
  ): Promise<z.infer<typeof projectedSampleSchema>[]> {
    return this.#store.query(
      projectedSampleSchema,
      `SELECT toString(id) AS sampleId, provider_id AS providerId, device_id AS deviceId,
          toString(refresh_version) AS refreshVersion
        FROM analytics.sensor_motion_sample FINAL
        WHERE user_id = {userId:UUID}
          AND id IN {sampleIds:Array(UUID)}
          AND recorded_date BETWEEN toDate(${startTime}) AND toDate(${endTime})
          AND recorded_at BETWEEN ${startTime} AND ${endTime}
          AND (activity_id IS NULL OR activity_id IN {memberIds:Array(UUID)})`,
      { ...this.#params(window), sampleIds },
    );
  }

  /** Latest exact-scope rows from a sink table; versions are compared as BigInt by the caller. */
  async #receipts(
    table: string,
    window: ActivitySensorWindow,
    items: readonly ActivityMotionEvidence[],
  ): Promise<z.infer<typeof receiptSchema>[]> {
    return this.#store.query(
      receiptSchema,
      `SELECT toString(id) AS sampleId, provider_id AS providerId, device_id AS deviceId,
          toString(version) AS version, toString(generation) AS generation
        FROM ${table} AS receipt FINAL
        WHERE receipt.user_id = {userId:UUID}
          AND receipt.id IN {sampleIds:Array(UUID)}
          AND receipt.recorded_at BETWEEN ${startTime} AND ${endTime}
          AND (receipt.activity_id IS NULL OR receipt.activity_id IN {memberIds:Array(UUID)})
          ${clickHouseAccessPredicate(this.#access, "receipt.recorded_at")}
        ORDER BY receipt.version DESC`,
      {
        ...this.#params(window),
        sampleIds: items.map((item) => item.sampleId),
      },
    );
  }

  /**
   * The newest live staged IMU row per provider and device, in the same window and scope. One row
   * per device keeps the query bounded to the rare excluded receipts.
   */
  async #stagedCandidates(
    window: ActivitySensorWindow,
    items: readonly ActivityMotionEvidence[],
  ): Promise<z.infer<typeof receiptSchema>[]> {
    // Qualified columns keep ORDER BY numeric: the text aliases would sort "9" after "10".
    return this.#store.query(
      receiptSchema,
      `SELECT toString(stream.id) AS sampleId, stream.provider_id AS providerId,
          stream.device_id AS deviceId, toString(stream.version) AS version,
          toString(stream.generation) AS generation
        FROM ${METRIC_STREAM_TABLE} AS stream FINAL
        WHERE stream.user_id = {userId:UUID}
          AND tuple(stream.provider_id, ifNull(stream.device_id, ''), stream.generation)
            IN {deviceKeys:Array(Tuple(String, String, UInt64))}
          AND stream.channel = 'imu'
          AND stream.is_deleted = 0
          AND stream.recorded_at BETWEEN ${startTime} AND ${endTime}
          AND (stream.activity_id IS NULL OR stream.activity_id IN {memberIds:Array(UUID)})
          ${clickHouseAccessPredicate(this.#access, "stream.recorded_at")}
        ORDER BY stream.generation DESC, stream.version DESC, stream.ingested_at DESC, stream.id
        LIMIT 1 BY stream.provider_id, ifNull(stream.device_id, ''), stream.generation`,
      {
        ...this.#params(window),
        deviceKeys: items.map(
          (item) => new TupleParam([item.providerId, item.deviceId, item.generation]),
        ),
      },
    );
  }

  async replay(window: ActivitySensorWindow, sourceId: string, startOffsetSeconds: number) {
    const durationSeconds = rotationDurationSeconds(window);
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

  async timelinePage(
    window: ActivitySensorWindow,
    sourceId: string,
    cursor: RotationTimelineCursor | undefined,
    abortSignal: AbortSignal | undefined,
  ) {
    const duration = rotationDurationSeconds(window);
    const start = cursor?.offsetSeconds ?? 0;
    if (start >= duration) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a time within this activity." });
    }
    const end = Math.min(duration, start + rotationTimelinePageSeconds);
    const builder = createRotationFrameBuilder(start, end, cursor?.state);
    const pageParams = {
      ...this.#params(window),
      sourceId,
      endMicroseconds: Math.round(end * 1_000_000),
    };
    let afterMicroseconds = Math.round(start * 1_000_000);
    let afterChannel: z.infer<typeof readingSchema>["channel"] | undefined;

    while (true) {
      abortSignal?.throwIfAborted();
      // A timeline page boundary consumes every channel at that timestamp. A raw paging
      // boundary may fall between channels, so resume with both parts of the ordered key.
      const after =
        afterChannel !== undefined
          ? `recorded_at >= ${timelineLowerBound}
            AND (recorded_at > ${timelineLowerBound} OR channel > {afterChannel:String})`
          : `recorded_at ${cursor ? ">" : ">="} ${timelineLowerBound}`;
      const rows = await this.#store.query(
        timelineReadingSchema,
        `SELECT ${elapsedSeconds} AS offsetSeconds, ${elapsedMicroseconds} AS offsetMicroseconds,
          channel, vector, ${units} AS units
          ${this.#scope}
          AND ${sourceKey} = {sourceId:String}
          AND ${after}
          AND recorded_at <= ${timelineUpperBound}
          ORDER BY recorded_at, channel, activity_id IS NULL, _peerdb_version DESC, id
          LIMIT 1 BY recorded_at, channel
          LIMIT ${maximumRotationReadings}`,
        { ...pageParams, afterMicroseconds, ...(afterChannel && { afterChannel }) },
        { abortSignal },
      );
      abortSignal?.throwIfAborted();
      for (const row of rows) builder.add(row);
      const last = rows.at(-1);
      if (!last || rows.length < maximumRotationReadings) break;
      afterMicroseconds = last.offsetMicroseconds;
      afterChannel = last.channel;
    }

    const { frames, state } = builder.finish();
    return { sourceId, frames, nextCursor: end < duration ? { offsetSeconds: end, state } : null };
  }
}
