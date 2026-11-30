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

const pendingActivityBoundsRowsSchema = z.tuple([
  z.object({
    activity_begin: z.string().date().nullable(),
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
  // Membership and activity-bound changes add no sensor timestamps. Replay from
  // the earliest activity whose canonical version has not been published into
  // the summary yet, so its samples are rechecked for fallbacks and tombstones.
  const pendingActivityResult = await clickHouse.query({
    query: `SELECT toString(minIfOrNull(toDate(started_at), pending)) AS activity_begin
FROM (
  SELECT
    deduped.started_at AS started_at,
    deduped.refresh_version > coalesce(published.activity_source_refresh_version, toUInt64(0)) AS pending
  FROM analytics.deduped_activities AS deduped FINAL
  LEFT JOIN (
    SELECT
      activity_id,
      user_id,
      max(activity_source_refresh_version) AS activity_source_refresh_version
    FROM analytics.activity_summary_rows FINAL
    GROUP BY activity_id, user_id
  ) AS published
    ON published.activity_id = deduped.activity_id
   AND published.user_id = deduped.user_id
  WHERE deduped.is_deleted = 0
)`,
    format: "JSONEachRow",
  });
  const [pendingActivityBounds] = pendingActivityBoundsRowsSchema.parse(
    await pendingActivityResult.json(),
  );
  const currentUtcDay = now.toISOString().slice(0, 10);
  const scalarBegin = sourceBounds.scalar_begin ?? currentUtcDay;
  const activityBegin = pendingActivityBounds.activity_begin;
  const activitySensorBegin =
    activityBegin && activityBegin < scalarBegin ? activityBegin : scalarBegin;

  return {
    sensor_scalar_sample_begin: scalarBegin,
    deduped_sensor_begin: scalarBegin,
    activity_sensor_sample_begin: activitySensorBegin,
  };
}
