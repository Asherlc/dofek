import { sql } from "drizzle-orm";
import { z } from "zod";
import { type Database, executeWithSchema } from "./typed-sql.ts";

const workSchema = z.object({ activityId: z.guid(), userId: z.guid(), revision: z.uuid() });
const activitySchema = z.object({
  activityId: z.guid(),
  userId: z.guid(),
  groupId: z.guid(),
  startedAt: z.string(),
  endedAt: z.string(),
});

export type ActivityImuWork = z.infer<typeof workSchema>;
export type ActivityImuWindow = z.infer<typeof activitySchema>;

export function listPendingActivityImuReconciliations(database: Database, limit: number) {
  return executeWithSchema(
    database,
    workSchema,
    sql`SELECT work.activity_id AS "activityId", activity.user_id AS "userId", work.revision
        FROM fitness.activity_imu_reconciliation_outbox AS work
        JOIN fitness.activity AS activity ON activity.id = work.activity_id
        ORDER BY work.last_attempted_at, work.activity_id
        LIMIT ${limit}`,
  );
}

export async function markActivityImuReconciliationAttempted(
  database: Database,
  work: ActivityImuWork,
) {
  const rows = await executeWithSchema(
    database,
    z.object({ activity_id: z.guid() }),
    sql`UPDATE fitness.activity_imu_reconciliation_outbox
        SET last_attempted_at = now()
        WHERE activity_id = ${work.activityId}::uuid AND revision = ${work.revision}::uuid
        RETURNING activity_id`,
  );
  return rows.length > 0;
}

export async function completeActivityImuReconciliation(
  database: Database,
  activityId: string,
  revision: string,
) {
  const rows = await executeWithSchema(
    database,
    z.object({ activity_id: z.guid() }),
    sql`DELETE FROM fitness.activity_imu_reconciliation_outbox
        WHERE activity_id = ${activityId}::uuid AND revision = ${revision}::uuid
        RETURNING activity_id`,
  );
  return rows.length > 0;
}

export async function fetchActivityImuWindow(
  database: Database,
  work: ActivityImuWork,
  forPublication = false,
) {
  const rows = await executeWithSchema(
    database,
    activitySchema,
    sql`SELECT activity.id AS "activityId", activity.user_id AS "userId",
          activity.group_id AS "groupId", activity.started_at::text AS "startedAt",
          activity.ended_at::text AS "endedAt"
        FROM fitness.activity AS activity
        JOIN fitness.activity_imu_reconciliation_outbox AS work ON work.activity_id = activity.id
        WHERE activity.id = ${work.activityId}::uuid AND work.revision = ${work.revision}::uuid
          AND activity.user_id = ${work.userId}::uuid
          AND activity.ended_at > activity.started_at
          AND activity.deleted_at IS NULL AND activity.provider_absent_at IS NULL
          AND activity.provider_type <> 'climbing_log'
        ${forPublication ? sql`FOR SHARE OF activity NOWAIT` : sql.empty()}`,
  );
  return rows[0] ?? null;
}

export async function readActivityImuProviderGenerations(database: Database, userId: string) {
  const rows = await executeWithSchema(
    database,
    z.object({
      provider_id: z.string(),
      current_generation: z.coerce.number().int().nonnegative(),
    }),
    sql`SELECT provider_id, current_generation
        FROM fitness.provider_data_generation WHERE user_id = ${userId}::uuid`,
  );
  return new Map(rows.map((row) => [row.provider_id, row.current_generation]));
}
