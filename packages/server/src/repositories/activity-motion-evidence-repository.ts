import { sql } from "drizzle-orm";
import { z } from "zod";
import { type AccessWindow, dateAccessPredicate } from "../billing/entitlement.ts";
import { executeWithSchema, type SchemaExecutionDatabase } from "../lib/typed-sql.ts";
import { rotationDurationSeconds } from "./activity-sensor-rotation-repository.ts";
import type { ActivitySensorWindow } from "./activity-sensor-types.ts";

const evidenceRowSchema = z.object({
  sample_id: z.string(),
  provider_id: z.string(),
  device_id: z.string(),
  operation_revision: z.string(),
  generation: z.coerce.number().int().nonnegative(),
  device_type: z.string(),
  device_name: z.string().nullable(),
});

/** Latest accepted raw motion sample for one owned activity member and recording device. */
export interface ActivityMotionEvidence {
  sampleId: string;
  providerId: string;
  deviceId: string;
  /** Metric ingest operation revision as decimal text. */
  operationRevision: string;
  generation: number;
  deviceType: string;
  deviceName: string | null;
}

/**
 * Reads durable evidence for the window's members in one PostgreSQL call. Evidence from
 * superseded provider generations and outside the caller's access window is excluded.
 */
export async function readActivityMotionEvidence(
  database: SchemaExecutionDatabase,
  window: ActivitySensorWindow,
  access: AccessWindow,
  timezone: string,
): Promise<ActivityMotionEvidence[]> {
  const endedAt = window.endedAt;
  if (rotationDurationSeconds(window) === 0 || !endedAt || window.memberActivityIds.length === 0) {
    return [];
  }
  const memberIds = window.memberActivityIds.map((id) => sql`${id}::uuid`);
  const rows = await executeWithSchema(
    database,
    evidenceRowSchema,
    sql`SELECT delivery.sample_id::text AS sample_id, delivery.provider_id, delivery.device_id,
          delivery.operation_revision::text AS operation_revision, delivery.generation,
          delivery.device_type, delivery.device_name
        FROM fitness.activity_motion_delivery AS delivery
        LEFT JOIN fitness.provider_data_generation AS generation
          ON generation.user_id = delivery.user_id
          AND generation.provider_id = delivery.provider_id
        WHERE delivery.user_id = ${window.userId}::uuid
          AND delivery.activity_id IN (${sql.join(memberIds, sql`, `)})
          AND delivery.recorded_at >= ${window.startedAt}::timestamptz
          AND delivery.recorded_at <= ${endedAt}::timestamptz
          AND COALESCE(generation.current_generation, 0) = delivery.generation
          ${dateAccessPredicate(access, sql`((delivery.recorded_at AT TIME ZONE ${timezone})::date)`)}
        -- Newest revision first, so metadata resolves to the latest receipt. The key tie-breaks.
        ORDER BY delivery.operation_revision DESC, delivery.activity_id, delivery.provider_id,
          delivery.device_id`,
  );
  return rows.map((row) => ({
    sampleId: row.sample_id,
    providerId: row.provider_id,
    deviceId: row.device_id,
    operationRevision: row.operation_revision,
    generation: row.generation,
    deviceType: row.device_type,
    deviceName: row.device_name,
  }));
}
