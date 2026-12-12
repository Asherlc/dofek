import { sql } from "drizzle-orm";
import { z } from "zod";
import type { ClickHouseClient } from "../db/clickhouse.ts";
import { executeWithSchema, type SchemaExecutionDatabase } from "../db/typed-sql.ts";

export interface WaitForPeerDbActivityDeletesOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export async function countActivePeerDbActivities(
  client: ClickHouseClient,
  activityIds: string[],
): Promise<number> {
  if (activityIds.length === 0) return 0;

  const rows = await client.query<{ active_count: string | number }>({
    query: `SELECT count() AS active_count
      FROM postgres_fitness.activity FINAL
      WHERE toString(id) IN {activityIds:Array(String)}
        AND _peerdb_is_deleted = 0
        AND coalesce(provider_absent_at, toDateTime64(0, 6, 'UTC')) = toDateTime64(0, 6, 'UTC')
        AND coalesce(deleted_at, toDateTime64(0, 6, 'UTC')) = toDateTime64(0, 6, 'UTC')`,
    format: "JSONEachRow",
    query_params: { activityIds },
  });
  const row = (await rows.json())[0];
  return Number(row?.active_count ?? 0);
}

export async function countProviderAbsentPeerDbActivities(
  client: ClickHouseClient,
  activityIds: string[],
): Promise<number> {
  if (activityIds.length === 0) return 0;

  const rows = await client.query<{ absent_count: string | number }>({
    query: `SELECT count() AS absent_count
      FROM postgres_fitness.activity FINAL
      WHERE toString(id) IN {activityIds:Array(String)}
        AND _peerdb_is_deleted = 0
        AND coalesce(provider_absent_at, toDateTime64(0, 6, 'UTC')) != toDateTime64(0, 6, 'UTC')`,
    format: "JSONEachRow",
    query_params: { activityIds },
  });
  const row = (await rows.json())[0];
  return Number(row?.absent_count ?? 0);
}

export async function waitForPeerDbActivityDeletes(
  client: ClickHouseClient,
  activityIds: string[],
  options: WaitForPeerDbActivityDeletesOptions = {},
): Promise<void> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) return;

  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const activeCount = await countActivePeerDbActivities(client, uniqueActivityIds);
    if (activeCount === 0) return;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(
    `Timed out waiting for PeerDB to reflect deletion of ${uniqueActivityIds.length} activities`,
  );
}

export async function waitForPeerDbActivityRestores(
  client: ClickHouseClient,
  activityIds: string[],
  options: WaitForPeerDbActivityDeletesOptions = {},
): Promise<void> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) return;

  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const absentCount = await countProviderAbsentPeerDbActivities(client, uniqueActivityIds);
    if (absentCount === 0) return;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(
    `Timed out waiting for PeerDB to reflect restoration of ${uniqueActivityIds.length} activities`,
  );
}

// PostgreSQL group_id is UUID NOT NULL; the ClickHouse mirror column is
// Nullable(UUID), so a null or zero-UUID mirrored group stays distinct from
// any real assignment instead of being normalized to a shared sentinel.
const currentMembershipRowSchema = z.object({ id: z.guid(), group_id: z.guid() });
const mirroredMembershipRowSchema = z.object({
  id: z.guid(),
  group_id: z.guid().nullable(),
});

export async function waitForPeerDbActivityMembership(
  client: ClickHouseClient,
  database: SchemaExecutionDatabase,
  userId: string,
  activityIds: string[],
  options: WaitForPeerDbActivityDeletesOptions = {},
): Promise<void> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) return;

  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const currentRows = await executeWithSchema(
      database,
      currentMembershipRowSchema,
      sql`
        SELECT id, group_id
        FROM fitness.activity
        WHERE user_id = ${userId}::uuid
          AND id = ANY(${sql.param(uniqueActivityIds)}::uuid[])
          AND provider_absent_at IS NULL
          AND deleted_at IS NULL
      `,
    );
    const mirrored = await client.query<z.infer<typeof mirroredMembershipRowSchema>>({
      query: `SELECT id, group_id
        FROM postgres_fitness.activity FINAL
        WHERE user_id = {userId:UUID}
          AND id IN {activityIds:Array(UUID)}
          AND _peerdb_is_deleted = 0
          AND coalesce(provider_absent_at, toDateTime64(0, 6, 'UTC')) = toDateTime64(0, 6, 'UTC')
          AND coalesce(deleted_at, toDateTime64(0, 6, 'UTC')) = toDateTime64(0, 6, 'UTC')`,
      format: "JSONEachRow",
      query_params: { userId, activityIds: uniqueActivityIds },
    });
    const mirroredRows = mirroredMembershipRowSchema.array().parse(await mirrored.json());
    const membershipKey = (row: { id: string; group_id: string | null }) =>
      `${row.id}\u0000${row.group_id}`;
    const currentMembership = new Set(currentRows.map(membershipKey));
    const mirroredMembership = new Set(mirroredRows.map(membershipKey));
    if (
      currentMembership.size === mirroredMembership.size &&
      [...currentMembership].every((key) => mirroredMembership.has(key))
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(
    `Timed out waiting for PeerDB to reflect activity membership for ${uniqueActivityIds.length} activities`,
  );
}

export async function countActivePeerDbProviderRows(
  client: ClickHouseClient,
  userId: string,
  providerId: string,
): Promise<number> {
  const rows = await client.query<{ active_count: string | number }>({
    query: `SELECT sum(active_count) AS active_count
      FROM (
        SELECT count() AS active_count FROM postgres_fitness.activity FINAL
          WHERE user_id = {userId:UUID} AND provider_id = {providerId:String} AND _peerdb_is_deleted = 0
        UNION ALL
        SELECT count() AS active_count FROM postgres_fitness.daily_metrics FINAL
          WHERE user_id = {userId:UUID} AND provider_id = {providerId:String} AND _peerdb_is_deleted = 0
        UNION ALL
        SELECT count() AS active_count FROM postgres_fitness.sleep_session FINAL
          WHERE user_id = {userId:UUID} AND provider_id = {providerId:String} AND _peerdb_is_deleted = 0
        UNION ALL
        SELECT count() AS active_count FROM (
          SELECT user_id, provider_id, _peerdb_is_deleted
          FROM postgres_fitness.food_entry FINAL
          WHERE id IN (SELECT id FROM postgres_fitness.food_entry WHERE user_id = {userId:UUID} AND provider_id = {providerId:String})
          ORDER BY _peerdb_version DESC
          LIMIT 1 BY id
        ) WHERE user_id = {userId:UUID} AND provider_id = {providerId:String} AND _peerdb_is_deleted = 0
        UNION ALL
        SELECT count() AS active_count FROM (
          SELECT user_id, provider_id, _peerdb_is_deleted
          FROM postgres_fitness.health_event FINAL
          WHERE id IN (SELECT id FROM postgres_fitness.health_event WHERE user_id = {userId:UUID} AND provider_id = {providerId:String})
          ORDER BY _peerdb_version DESC
          LIMIT 1 BY id
        ) WHERE user_id = {userId:UUID} AND provider_id = {providerId:String} AND _peerdb_is_deleted = 0
        UNION ALL
        SELECT count() AS active_count FROM (
          SELECT user_id, provider_id, _peerdb_is_deleted
          FROM postgres_fitness.clinical_record FINAL
          WHERE id IN (SELECT id FROM postgres_fitness.clinical_record WHERE user_id = {userId:UUID} AND provider_id = {providerId:String})
          ORDER BY _peerdb_version DESC
          LIMIT 1 BY id
        ) WHERE user_id = {userId:UUID} AND provider_id = {providerId:String} AND _peerdb_is_deleted = 0
      )`,
    format: "JSONEachRow",
    query_params: { userId, providerId },
  });
  const row = (await rows.json())[0];
  return Number(row?.active_count ?? 0);
}

export async function waitForPeerDbProviderDeletes(
  client: ClickHouseClient,
  userId: string,
  providerId: string,
  options: WaitForPeerDbActivityDeletesOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const activeCount = await countActivePeerDbProviderRows(client, userId, providerId);
    if (activeCount === 0) return;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(
    `Timed out waiting for PeerDB to reflect provider deletion for provider ${providerId}`,
  );
}
