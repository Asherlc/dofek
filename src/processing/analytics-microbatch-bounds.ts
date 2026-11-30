import { z } from "zod";
import {
  ALTITUDE,
  CADENCE,
  GRADE,
  GROUND_CONTACT_TIME,
  HEART_RATE,
  LEFT_PEDAL_SMOOTHNESS,
  LEFT_RIGHT_BALANCE,
  LEFT_TORQUE_EFFECTIVENESS,
  POWER,
  RIGHT_PEDAL_SMOOTHNESS,
  RIGHT_TORQUE_EFFECTIVENESS,
  SPEED,
  STANCE_TIME,
  STRIDE_LENGTH,
  VERTICAL_OSCILLATION,
} from "../db/sensor-channels.ts";

const activityScalarChannels = [
  HEART_RATE,
  POWER,
  SPEED,
  CADENCE,
  ALTITUDE,
  GRADE,
  LEFT_RIGHT_BALANCE,
  LEFT_TORQUE_EFFECTIVENESS,
  RIGHT_TORQUE_EFFECTIVENESS,
  LEFT_PEDAL_SMOOTHNESS,
  RIGHT_PEDAL_SMOOTHNESS,
  STANCE_TIME,
  VERTICAL_OSCILLATION,
  GROUND_CONTACT_TIME,
  STRIDE_LENGTH,
] as const;

const sourceBoundsRowsSchema = z.tuple([
  z.object({
    scalar_begin: z.string().date().nullable(),
  }),
]);

const replaySampleBoundsRowsSchema = z.tuple([
  z.object({
    sample_begin: z.string().date().nullable(),
  }),
]);

export interface AnalyticsMicrobatchBounds {
  sensor_scalar_sample_begin: string;
  deduped_sensor_begin: string;
  activity_sensor_sample_begin: string;
}

export interface AnalyticsMicrobatchQueryClient {
  query(options: { query: string; format: "JSONEachRow" }): Promise<{ json(): Promise<unknown> }>;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

export async function resolveAnalyticsMicrobatchBounds(
  clickHouse: AnalyticsMicrobatchQueryClient,
  now: Date = new Date(),
): Promise<AnalyticsMicrobatchBounds> {
  const scalarChannelList = activityScalarChannels.map(sqlStringLiteral).join(", ");
  const result = await clickHouse.query({
    query: `SELECT
  toString(minIfOrNull(toDate(ingested_at), channel IN (${scalarChannelList}))) AS scalar_begin
FROM ingest.metric_stream`,
    format: "JSONEachRow",
  });
  const [sourceBounds] = sourceBoundsRowsSchema.parse(await result.json());
  // Membership and activity-bound changes add no sensor timestamps. Replay only
  // published sample keys that no longer match the canonical active set or
  // window, so their fallback/tombstone logic runs without rescanning history
  // that has never produced a sample.
  const replayResult = await clickHouse.query({
    query: `SELECT toString(minIfOrNull(toDate(recorded_at), needs_replay)) AS sample_begin
FROM (
  SELECT
    published.recorded_at AS recorded_at,
    (published.member_activity_id IS NOT NULL
      AND NOT has(canonical.active_member_activity_ids, published.member_activity_id))
    OR published.recorded_at < canonical.started_at
    OR published.recorded_at > greatest(
      coalesce(canonical.ended_at, canonical.started_at + INTERVAL 12 HOUR),
      canonical.started_at
    ) AS needs_replay
  FROM analytics.activity_sensor_sample AS published FINAL
  INNER JOIN analytics.deduped_activities AS canonical FINAL
    ON canonical.activity_id = published.activity_id
   AND canonical.user_id = published.user_id
  WHERE published.is_deleted = 0 AND canonical.is_deleted = 0
)`,
    format: "JSONEachRow",
  });
  const [replayBounds] = replaySampleBoundsRowsSchema.parse(await replayResult.json());
  const currentUtcDay = now.toISOString().slice(0, 10);
  const scalarBegin = sourceBounds.scalar_begin ?? currentUtcDay;
  const sampleBegin = replayBounds.sample_begin;
  const activitySensorBegin =
    sampleBegin && sampleBegin < scalarBegin ? sampleBegin : scalarBegin;

  return {
    sensor_scalar_sample_begin: scalarBegin,
    deduped_sensor_begin: scalarBegin,
    activity_sensor_sample_begin: activitySensorBegin,
  };
}
