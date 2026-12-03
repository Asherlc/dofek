import { providerLabel } from "@dofek/providers/providers";
import { z } from "zod";
import {
  ACCOUNT_ERASURE_FENCE_TABLE,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  PROVIDER_DATA_GENERATION_TABLE,
} from "../../../../src/metric-stream/clickhouse-table.ts";
import { getMotionDeviceType } from "../../../../src/metric-stream/events.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { DeviceDiagnosticsCoverage } from "../contracts/device-diagnostics.ts";
import { MAX_FUTURE_SAMPLE_SKEW_MS } from "../routers/sample-validation.ts";
import {
  buildDeviceDiagnosticsIntervals,
  deviceDiagnosticsDayBounds,
} from "./device-diagnostics-intervals.ts";
import type { MetricStreamClickHouseReader } from "./heart-rate-repository.ts";

const sourceSchema = z.object({
  provider_id: z.string(),
  device_id: z.string().nullable(),
  channel: z.enum(["heart_rate", "accel", "accelerometer", "gyroscope", "imu"]),
  motion_device_type: z.string(),
});

const inventorySchema = sourceSchema.extend({
  first_processed: z.coerce.number().int(),
});
const historySchema = z.object({
  observations: z.array(inventorySchema),
  pending: z.coerce.number().int().nonnegative(),
});

const minuteSchema = sourceSchema.extend({
  minute_start: z.coerce.number().int(),
  first_processed: z.coerce.number().int(),
  last_processed: z.coerce.number().int(),
});

type Source = z.infer<typeof sourceSchema>;
type Minute = { processedFromMs: number; processedThroughMs: number };
type Track = DeviceDiagnosticsCoverage["tracks"][number];

interface ObservedTrack {
  source: Source;
  archiveIndexStartedAt?: number;
  minutes: Map<number, Minute>;
}

const activeGenerations = `active_generations AS (
    SELECT provider_id, max(generation) AS generation
    FROM ${PROVIDER_DATA_GENERATION_TABLE}
    WHERE user_id = {userId:UUID}
    GROUP BY provider_id
  )`;
const liveOwner = `lower(hex(SHA256(toString({userId:UUID})))) NOT IN (
    SELECT user_hash FROM ${ACCOUNT_ERASURE_FENCE_TABLE} FINAL
  )`;
const selectedDayRange = `user_id = {userId:UUID} AND ${liveOwner}
  AND recorded_at >= parseDateTime64BestEffort({start:String})
  AND recorded_at < parseDateTime64BestEffort({end:String})`;

const selectedDayMinutes = `WITH ${activeGenerations}, candidates AS (
    SELECT provider_id, device_id, channel, recorded_at, ingested_at, generation,
      if(provider_id = 'apple_motion', JSONExtractString(metadata, 'motionDeviceType'), '') AS motion_device_type
    FROM ${METRIC_STREAM_TABLE} FINAL
    WHERE ${selectedDayRange}
      AND channel IN ('heart_rate', 'accel', 'accelerometer', 'gyroscope')
      AND is_deleted = 0
      AND if(channel = 'heart_rate', isFinite(scalar) AND scalar > 0, notEmpty(vector))
    UNION ALL
    SELECT provider_id, device_id, channel, recorded_at, ingested_at, generation,
      JSONExtractString(metadata, 'motionDeviceType') AS motion_device_type
    FROM ${MOTION_SAMPLE_EVIDENCE_TABLE} FINAL
    WHERE ${selectedDayRange} AND is_deleted = 0
  ), samples AS (
    SELECT candidates.provider_id AS provider_id, candidates.device_id AS device_id,
      candidates.channel AS channel, candidates.motion_device_type AS motion_device_type,
      candidates.recorded_at AS recorded_at, candidates.ingested_at AS ingested_at
    FROM candidates LEFT JOIN active_generations USING (provider_id)
    WHERE candidates.generation >= coalesce(active_generations.generation, 0)
  )
  SELECT provider_id, device_id, channel, motion_device_type,
    toUnixTimestamp64Milli(toDateTime64(toStartOfMinute(recorded_at, 'UTC'), 3)) AS minute_start,
    toUnixTimestamp64Milli(min(ingested_at)) AS first_processed,
    toUnixTimestamp64Milli(max(ingested_at)) AS last_processed
  FROM samples
  GROUP BY provider_id, device_id, channel, motion_device_type, minute_start`;

const inventoryDays = `user_id = {userId:UUID} AND ${liveOwner}
  AND recorded_date <= toDate(parseDateTime64BestEffort({dayStart:String}, 6, 'UTC') - INTERVAL 1 MICROSECOND)
  AND ({accessStart:Nullable(String)} IS NULL OR recorded_date >= toDate(parseDateTime64BestEffort({accessStart:Nullable(String)}, 6, 'UTC')))`;

const historicalInventory = `WITH ${activeGenerations}, changed_days AS (
    SELECT provider_id, recorded_date, max(changed_at) AS changed_at
    FROM (
      SELECT provider_id, recorded_date, changed_at FROM analytics.metric_stream_day_change WHERE ${inventoryDays}
      UNION ALL
      SELECT provider_id, recorded_date, changed_at FROM analytics.motion_sample_day_change WHERE ${inventoryDays}
    )
    GROUP BY provider_id, recorded_date
  ), snapshots AS (
    SELECT provider_id, recorded_date, sources, source_changed_at
    FROM analytics.sensor_coverage_source_day FINAL WHERE ${inventoryDays}
  ), pending_days AS (
    SELECT count() AS pending
    FROM changed_days LEFT JOIN snapshots USING (provider_id, recorded_date)
    WHERE changed_days.changed_at > coalesce(snapshots.source_changed_at, toDateTime64(0, 9, 'UTC'))
  ), current_days AS (
    SELECT coverage.provider_id AS provider_id, coverage.sources AS sources
    FROM snapshots AS coverage
    LEFT JOIN changed_days USING (provider_id, recorded_date)
    WHERE coverage.source_changed_at >= coalesce(changed_days.changed_at, toDateTime64(0, 9, 'UTC'))
  ), observations AS (
    SELECT provider_id, source.device_id AS device_id, source.channel AS channel,
      source.motion_device_type AS motion_device_type, source.generation AS generation,
      source.first_processed AS first_processed
    FROM current_days ARRAY JOIN sources AS source
    WHERE source.first_recorded < parseDateTime64BestEffort({dayStart:String})
      AND ({accessStart:Nullable(String)} IS NULL OR source.last_recorded >= parseDateTime64BestEffort({accessStart:Nullable(String)}))
  ), inventory AS (
    SELECT observations.provider_id AS provider_id, device_id, channel, motion_device_type,
      toUnixTimestamp64Milli(min(first_processed)) AS first_processed
    FROM observations LEFT JOIN active_generations USING (provider_id)
    WHERE observations.generation >= coalesce(active_generations.generation, 0)
    GROUP BY observations.provider_id, device_id, channel, motion_device_type
  )
  SELECT groupArray(CAST((provider_id, device_id, channel, motion_device_type, first_processed),
      'Tuple(provider_id String, device_id Nullable(String), channel String, motion_device_type String, first_processed Int64)')) AS observations,
    (SELECT pending FROM pending_days) AS pending
  FROM inventory`;

function trackSignal(source: Source): Track["signal"] {
  return source.channel === "heart_rate" ? "heartRate" : "motion";
}

function trackKey(source: Source): string {
  return JSON.stringify([source.provider_id, source.device_id, trackSignal(source)]);
}

function trackLabels(source: Source): Pick<Track, "deviceKey" | "deviceLabel" | "providerLabel"> {
  const motionType = getMotionDeviceType(source.motion_device_type);
  const isWhoopBluetooth = source.provider_id === "whoop_ble" || motionType === "whoop";
  const deviceId = source.device_id;
  const isPeripheralId = z.guid().safeParse(deviceId).success;
  const whoopPeripheralId =
    isWhoopBluetooth && isPeripheralId ? deviceId?.toLowerCase() : undefined;
  const deviceKey = JSON.stringify([
    whoopPeripheralId ? "whoop_ble" : source.provider_id,
    whoopPeripheralId ?? deviceId,
  ]);
  const knownMotionLabel =
    motionType === "apple_watch" ? "Apple Watch" : motionType === "iphone" ? "iPhone" : undefined;
  const opaqueIdentifier =
    deviceId !== null &&
    (isPeripheralId ||
      /^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(deviceId) ||
      /^[a-z_-]+:[\da-f:-]+$/i.test(deviceId) ||
      (source.provider_id === "amazfit-zepp" && /^[a-z_-]+:\d+-[a-z\d]+$/i.test(deviceId)));
  return {
    deviceKey,
    deviceLabel: isWhoopBluetooth
      ? "WHOOP"
      : (knownMotionLabel ?? (opaqueIdentifier ? null : source.device_id)),
    providerLabel:
      source.provider_id === "apple_motion" ? "Motion sync" : providerLabel(source.provider_id),
  };
}

function readTrack(tracks: Map<string, ObservedTrack>, row: Source): ObservedTrack {
  const key = trackKey(row);
  const existing = tracks.get(key);
  if (existing) {
    if (getMotionDeviceType(row.motion_device_type)) existing.source = row;
    return existing;
  }
  const track = { source: row, minutes: new Map<number, Minute>() };
  tracks.set(key, track);
  return track;
}

function noteArchiveIndexStart(
  track: ObservedTrack,
  row: Source & { first_processed: number },
): void {
  if (row.channel === "imu") {
    track.archiveIndexStartedAt = Math.min(
      track.archiveIndexStartedAt ?? Infinity,
      row.first_processed,
    );
  }
}

export class DeviceDiagnosticsRepository {
  readonly #reader: MetricStreamClickHouseReader;
  readonly #userId: string;
  readonly #timeZone: string;
  readonly #accessWindow: AccessWindow;

  constructor(
    reader: MetricStreamClickHouseReader,
    userId: string,
    timeZone: string,
    accessWindow: AccessWindow,
  ) {
    this.#reader = reader;
    this.#userId = userId;
    this.#timeZone = timeZone;
    this.#accessWindow = accessWindow;
  }

  async dailyCoverage(date: string, now = new Date()): Promise<DeviceDiagnosticsCoverage> {
    const { startMs, endMs } = deviceDiagnosticsDayBounds(date, this.#timeZone);
    const dayStart = new Date(startMs).toISOString();
    const dayEnd = new Date(endMs).toISOString();
    const nowMs = now.getTime();
    const day = { date, timeZone: this.#timeZone, dayStart, dayEnd };
    const window = this.#accessWindow;
    if (window.kind === "limited" && (date < window.startDate || date >= window.endDateExclusive)) {
      return { ...day, tracks: [] };
    }

    const sampleParams = {
      userId: this.#userId,
      end: new Date(Math.min(endMs, nowMs)).toISOString(),
    };
    const accessStart =
      window.kind === "limited"
        ? new Date(
            deviceDiagnosticsDayBounds(window.startDate, this.#timeZone).startMs,
          ).toISOString()
        : null;
    const [[history], minutes] = await Promise.all([
      accessStart === dayStart
        ? [{ observations: [], pending: 0 }]
        : this.#reader.query(historySchema, historicalInventory, {
            userId: this.#userId,
            dayStart,
            accessStart,
          }),
      this.#reader.query(minuteSchema, selectedDayMinutes, { ...sampleParams, start: dayStart }),
    ]);
    if (!history) throw new Error("ClickHouse did not return the device source inventory");

    const tracks = new Map<string, ObservedTrack>();
    for (const row of history.observations) {
      noteArchiveIndexStart(readTrack(tracks, row), row);
    }
    for (const row of minutes) {
      const track = readTrack(tracks, row);
      noteArchiveIndexStart(track, row);
      const prior = track.minutes.get(row.minute_start);
      track.minutes.set(row.minute_start, {
        processedFromMs: Math.min(prior?.processedFromMs ?? Infinity, row.first_processed),
        processedThroughMs: Math.max(prior?.processedThroughMs ?? -Infinity, row.last_processed),
      });
    }

    return {
      ...day,
      historyPending: history.pending > 0,
      tracks: [...tracks]
        .map(([key, track]) => {
          const source = track.source;
          const signal = trackSignal(source);
          const motionType = getMotionDeviceType(source.motion_device_type);
          const usesArchive =
            signal === "motion" &&
            (track.archiveIndexStartedAt !== undefined ||
              (source.provider_id === "apple_motion" &&
                motionType !== "apple_watch" &&
                motionType !== "iphone"));
          const unavailableBeforeMs = usesArchive
            ? (track.archiveIndexStartedAt ?? endMs) + MAX_FUTURE_SAMPLE_SKEW_MS
            : undefined;
          return {
            key,
            ...trackLabels(source),
            providerId: source.provider_id,
            signal,
            intervals: buildDeviceDiagnosticsIntervals({
              startMs,
              endMs,
              nowMs,
              unavailableBeforeMs,
              minutes: track.minutes,
            }),
          };
        })
        .sort(
          (left, right) =>
            (left.deviceLabel ?? left.providerLabel).localeCompare(
              right.deviceLabel ?? right.providerLabel,
            ) ||
            left.deviceKey.localeCompare(right.deviceKey) ||
            left.signal.localeCompare(right.signal),
        ),
    };
  }
}
