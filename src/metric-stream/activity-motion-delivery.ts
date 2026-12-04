import { sql } from "drizzle-orm";
import type { Database } from "../db/typed-sql.ts";
import type { MetricStreamEventV2 } from "./events.ts";

interface MotionDeviceMetadata {
  deviceType: string;
  deviceName: string | null;
}

export function createActivityMotionDevicePartitionKey(
  userId: string,
  providerId: string,
  deviceId: string,
): string {
  return `motion-device:${userId}:${providerId}:${deviceId}`;
}

function readMotionDeviceMetadata(event: MetricStreamEventV2): MotionDeviceMetadata {
  const metadata = event.metadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Activity motion delivery requires motion device metadata");
  }
  const deviceType = metadata.motionDeviceType;
  if (typeof deviceType !== "string" || deviceType.length === 0) {
    throw new Error("Activity motion delivery requires motionDeviceType metadata");
  }
  const deviceName = metadata.motionDeviceName;
  if (deviceName !== undefined && deviceName !== null && typeof deviceName !== "string") {
    throw new Error("Activity motion delivery motionDeviceName must be text");
  }
  // Treat blank names as absent so retries preserve the stored name.
  const trimmedName = typeof deviceName === "string" ? deviceName.trim() : "";
  return { deviceType, deviceName: trimmedName === "" ? null : trimmedName };
}

/**
 * Records the last published raw motion sample, in publish order, for each owned
 * completed non-climbing activity it falls in. Runs inside the caller's write fence
 * after the publisher acknowledges the events.
 */
export async function recordActivityMotionDelivery(
  database: Pick<Database, "execute">,
  events: readonly MetricStreamEventV2[],
): Promise<void> {
  if (events.length === 0) return;

  const readings = events.map((event, position) => {
    const device = readMotionDeviceMetadata(event);
    if (event.deviceId === null) {
      throw new Error("Activity motion delivery requires a device ID");
    }
    return {
      position,
      user_id: event.userId,
      provider_id: event.providerId,
      device_id: event.deviceId,
      activity_id: event.activityId ?? null,
      sample_id: event.id,
      recorded_at: event.recordedAt,
      generation: event.generation,
      operation_revision: event.operationRevision,
      device_type: device.deviceType,
      device_name: device.deviceName,
    };
  });

  await database.execute(
    sql`
    WITH readings AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(readings)}::jsonb) AS reading(
        position integer,
        user_id uuid,
        provider_id text,
        device_id text,
        activity_id uuid,
        sample_id uuid,
        recorded_at timestamptz,
        generation bigint,
        operation_revision bigint,
        device_type text,
        device_name text
      )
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
    ), matched AS (
      SELECT reading.*, activity.id AS member_activity_id
      FROM readings AS reading
      JOIN candidate_activities AS activity
        ON activity.user_id = reading.user_id
        AND (reading.activity_id IS NULL OR activity.id = reading.activity_id)
        AND reading.recorded_at BETWEEN activity.started_at AND activity.ended_at
      LEFT JOIN fitness.provider_data_generation AS generation
        ON generation.user_id = reading.user_id
        AND generation.provider_id = reading.provider_id
      WHERE COALESCE(generation.current_generation, 0) = reading.generation
    ), latest AS (
      SELECT DISTINCT ON (user_id, member_activity_id, provider_id, device_id) *
      FROM matched
      ORDER BY user_id, member_activity_id, provider_id, device_id, position DESC
    )
    INSERT INTO fitness.activity_motion_delivery (
      user_id, activity_id, provider_id, device_id, sample_id, recorded_at,
      operation_revision, generation, device_type, device_name
    )
    SELECT
      user_id, member_activity_id, provider_id, device_id, sample_id, recorded_at,
      operation_revision, generation, device_type, device_name
    FROM latest
    ON CONFLICT (user_id, activity_id, provider_id, device_id) DO UPDATE SET
      sample_id = EXCLUDED.sample_id,
      recorded_at = EXCLUDED.recorded_at,
      operation_revision = EXCLUDED.operation_revision,
      generation = EXCLUDED.generation,
      device_type = EXCLUDED.device_type,
      device_name = CASE
        WHEN EXCLUDED.generation = fitness.activity_motion_delivery.generation
          THEN COALESCE(EXCLUDED.device_name, fitness.activity_motion_delivery.device_name)
        ELSE EXCLUDED.device_name
      END
    WHERE (EXCLUDED.generation, EXCLUDED.operation_revision)
      > (fitness.activity_motion_delivery.generation, fitness.activity_motion_delivery.operation_revision)
  `,
  );
}
