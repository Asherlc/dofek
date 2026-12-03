import { sql } from "drizzle-orm";
import { z } from "zod";
import { executeWithSchema, type SchemaExecutionDatabase } from "../db/typed-sql.ts";
import type { MetricStreamRowEvent } from "./events.ts";

interface ActivityImuArchiveScope {
  userId: string;
  groupId: string;
}

const matchSchema = z.object({ position: z.number().int().nonnegative() });

/**
 * Keep full-rate continuous capture in the archive. The serving copy receives
 * readings within an owned activity, with any source activity ID intact.
 */
export async function selectActivityImuEvents<Event extends MetricStreamRowEvent>(
  database: SchemaExecutionDatabase,
  events: readonly Event[],
  scope?: ActivityImuArchiveScope,
): Promise<Set<Event>> {
  const readings = events.flatMap((event, position) =>
    event.channel === "imu" && (!scope || event.userId === scope.userId)
      ? [
          {
            position,
            user_id: event.userId,
            activity_id: event.activityId,
            recorded_at: event.recordedAt,
          },
        ]
      : [],
  );
  if (readings.length === 0) return new Set();

  const rows = await executeWithSchema(
    database,
    matchSchema,
    sql`
    WITH readings AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(readings)}::jsonb)
        AS reading(position integer, user_id uuid, activity_id uuid, recorded_at timestamptz)
    ), owner_bounds AS (
      SELECT user_id, min(recorded_at) AS first_reading, max(recorded_at) AS last_reading
      FROM readings GROUP BY user_id
    ), candidate_activities AS MATERIALIZED (
      SELECT activity.id, activity.user_id, activity.started_at, activity.ended_at
      FROM fitness.activity AS activity
      JOIN owner_bounds ON owner_bounds.user_id = activity.user_id
      WHERE activity.started_at <= owner_bounds.last_reading
        AND activity.ended_at >= owner_bounds.first_reading
        AND activity.ended_at > activity.started_at
        AND activity.provider_type <> 'climbing_log'
        AND activity.deleted_at IS NULL
        AND activity.provider_absent_at IS NULL
        ${scope ? sql`AND activity.group_id = ${scope.groupId}::uuid` : sql.empty()}
    )
    SELECT reading.position
    FROM readings AS reading
    WHERE EXISTS (
      SELECT FROM candidate_activities AS activity
      WHERE activity.user_id = reading.user_id
        AND (reading.activity_id IS NULL OR activity.id = reading.activity_id)
        AND reading.recorded_at BETWEEN activity.started_at AND activity.ended_at
    )
  `,
  );
  const matches = new Set<Event>();
  for (const { position } of rows) {
    const event = events[position];
    if (!event) throw new Error("Activity IMU lookup returned a position outside the event batch");
    matches.add(event);
  }
  return matches;
}
