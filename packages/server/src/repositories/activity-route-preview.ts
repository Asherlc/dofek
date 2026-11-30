import { z } from "zod";
import { type MapPreview, routeMapPreview } from "../lib/map-preview.ts";

const routePreviewPointRowSchema = z.object({
  activity_id: z.string(),
  lat: z.coerce.number(),
  lng: z.coerce.number(),
});

export type ActivityRoutePreview = MapPreview;

interface RoutePreviewSensorStore {
  query<TSchema extends z.ZodType>(
    schema: TSchema,
    query: string,
    params?: Record<string, unknown>,
  ): Promise<z.infer<TSchema>[]>;
}

const routePreviewMaxPoints = 96;
const activityMapReadinessRowSchema = z.object({
  activity_id: z.string(),
  status: z.enum(["processing", "awaiting_summary", "unavailable"]),
});
type ActivityMapReadinessStatus = z.infer<typeof activityMapReadinessRowSchema>["status"];

// The readiness query flattens groups to member slots and sends three parallel
// arrays. Bound each request by flattened rows so large canonical groups cannot
// exceed ClickHouse's form-field limit.
const activityMapReadinessChunkSize = 1_000;
const readinessRank: Record<ActivityMapReadinessStatus, number> = {
  processing: 2,
  awaiting_summary: 1,
  unavailable: 0,
};

export async function getActivityMapReadiness(
  sensorStore: RoutePreviewSensorStore,
  userId: string,
  activities: ReadonlyArray<{
    id: string;
    routeActivityId: string;
    memberActivityIds: readonly string[];
    activeMemberActivityIds?: readonly string[];
  }>,
): Promise<Map<string, ActivityMapReadinessStatus>> {
  // Canonical history reads only serve points from still-live members, so their
  // readiness must use the same active set. Record-level reads keep provenance
  // members because they can still surface an absent member's pending state.
  const historyScope = activities[0]?.activeMemberActivityIds !== undefined;
  const groupedMembers = activities
    .map((activity) => ({
      activity,
      memberActivityIds: activity.activeMemberActivityIds ?? activity.memberActivityIds,
    }))
    .filter((group) => group.memberActivityIds.length > 0);
  if (groupedMembers.length === 0) return new Map();

  // Keep every member of a canonical activity in one request so its readiness
  // cannot depend on where a chunk boundary lands.
  const chunks: (typeof groupedMembers)[] = [];
  let pending: typeof groupedMembers = [];
  let pendingMembers = 0;
  for (const group of groupedMembers) {
    if (
      pendingMembers + group.memberActivityIds.length > activityMapReadinessChunkSize &&
      pending.length > 0
    ) {
      chunks.push(pending);
      pending = [];
      pendingMembers = 0;
    }
    pending.push(group);
    pendingMembers += group.memberActivityIds.length;
  }
  if (pending.length > 0) chunks.push(pending);

  const readiness = new Map<string, ActivityMapReadinessStatus>();
  for (const chunk of chunks) {
    const members = chunk.flatMap(({ activity, memberActivityIds }) =>
      memberActivityIds.map((memberActivityId) => ({
        activityId: activity.id,
        routeActivityId: activity.routeActivityId,
        memberActivityId,
      })),
    );
    const rows = await sensorStore.query(
      activityMapReadinessRowSchema,
      `WITH activity_members AS (
        SELECT member.1 AS activity_id, member.2 AS route_activity_id, member.3 AS member_activity_id,
          {userId:UUID} AS user_id
        FROM (
          SELECT arrayJoin(arrayZip(
            {activityIds:Array(UUID)}, {routeActivityIds:Array(UUID)}, {memberActivityIds:Array(UUID)}
          )) AS member
        )
      ), source_state AS (
        SELECT activity_members.activity_id AS activity_id,
          activity_members.route_activity_id AS route_activity_id, max(changes.changed_at) AS changed_at
        FROM activity_members
        LEFT JOIN analytics.activity_location_member_change AS changes
          ON changes.member_activity_id = activity_members.member_activity_id
         AND changes.user_id = {userId:UUID}
        GROUP BY activity_members.activity_id, activity_members.route_activity_id
      ), route_state AS (
        SELECT activity_members.route_activity_id AS activity_id,
          max(location.source_refreshed_at) AS refreshed_at,
          countIf(location.is_deleted = 0 AND location.lat IS NOT NULL AND location.lng IS NOT NULL) AS gps_count
        FROM activity_members
        INNER JOIN analytics.activity_location_sample AS location FINAL
          ON location.activity_id = activity_members.route_activity_id
         AND location.user_id = activity_members.user_id
         ${historyScope ? "AND location.member_activity_id = activity_members.member_activity_id" : ""}
        GROUP BY activity_members.route_activity_id
      )
      SELECT toString(source_state.activity_id) AS activity_id,
        multiIf(
          source_state.changed_at > coalesce(route_state.refreshed_at, toDateTime64(0, 9, 'UTC')),
          'processing',
          route_state.gps_count > 0,
          'awaiting_summary',
          'unavailable'
        ) AS status
      FROM source_state
      LEFT JOIN route_state ON route_state.activity_id = source_state.route_activity_id`,
      {
        userId,
        activityIds: members.map((member) => member.activityId),
        routeActivityIds: members.map((member) => member.routeActivityId),
        memberActivityIds: members.map((member) => member.memberActivityId),
      },
    );
    // A group can be split across requests; a later chunk must not downgrade a
    // stronger status already observed for the same canonical activity.
    for (const row of rows) {
      const previous = readiness.get(row.activity_id);
      if (!previous || readinessRank[row.status] > readinessRank[previous]) {
        readiness.set(row.activity_id, row.status);
      }
    }
  }
  return readiness;
}

export interface HistoryRouteEntry {
  id: string;
  refreshVersion: string;
}

const historyRoutePreviewChunkSize = 1_000;

/**
 * History previews may only use points from still-live members of the exact
 * authorized canonical row. Versions are text so UInt64 survives JSON transport.
 */
const historyRoutePreviewSql = `WITH authorized AS (
    SELECT
      deduped.activity_id AS activity_id,
      deduped.user_id AS user_id,
      deduped.active_member_activity_ids AS active_member_activity_ids
    FROM analytics.deduped_activities AS deduped FINAL
    WHERE deduped.user_id = {userId:UUID}
      AND (deduped.activity_id, toString(deduped.refresh_version)) IN (
        arrayZip({activityIds:Array(UUID)}, {refreshVersions:Array(String)})
      )
      AND deduped.is_deleted = 0
  ), eligible_members AS (
    SELECT authorized.activity_id AS activity_id,
      authorized.user_id AS user_id, member
    FROM authorized
    ARRAY JOIN authorized.active_member_activity_ids AS member
  ), route_points AS (
    SELECT
      toString(location.activity_id) AS activity_id,
      location.recorded_at AS recorded_at,
      location.lat AS lat,
      location.lng AS lng,
      row_number() OVER (PARTITION BY location.activity_id ORDER BY location.recorded_at) AS point_index,
      count() OVER (PARTITION BY location.activity_id) AS point_count
    FROM analytics.activity_location_sample AS location FINAL
    INNER JOIN eligible_members
      ON eligible_members.activity_id = location.activity_id
     AND eligible_members.user_id = location.user_id
     AND eligible_members.member = location.member_activity_id
    WHERE location.user_id = {userId:UUID}
      AND location.is_deleted = 0
      AND location.lat IS NOT NULL
      AND location.lng IS NOT NULL
  )
  SELECT activity_id, lat, lng
  FROM route_points
  WHERE point_index = 1
    OR point_index = point_count
    OR modulo(
      point_index - 1,
      greatest(1, intDiv(point_count + {maxPoints:UInt64} - 1, {maxPoints:UInt64}))
    ) = 0
  ORDER BY activity_id, recorded_at`;

async function getHistoryRoutePreviews(
  sensorStore: RoutePreviewSensorStore,
  userId: string,
  entries: readonly HistoryRouteEntry[],
): Promise<Map<string, ActivityRoutePreview>> {
  const pointsByActivityId = new Map<string, { lat: number; lng: number }[]>();
  for (let index = 0; index < entries.length; index += historyRoutePreviewChunkSize) {
    const chunk = entries.slice(index, index + historyRoutePreviewChunkSize);
    const rows = await sensorStore.query(routePreviewPointRowSchema, historyRoutePreviewSql, {
      userId,
      activityIds: chunk.map((entry) => entry.id),
      refreshVersions: chunk.map((entry) => entry.refreshVersion ?? ""),
      maxPoints: routePreviewMaxPoints,
    });
    for (const row of rows) {
      const points = pointsByActivityId.get(row.activity_id) ?? [];
      points.push({ lat: row.lat, lng: row.lng });
      pointsByActivityId.set(row.activity_id, points);
    }
  }
  return new Map(
    Array.from(pointsByActivityId.entries()).map(([activityId, points]) => [
      activityId,
      routeMapPreview(points),
    ]),
  );
}

export async function getActivityRoutePreviews(
  sensorStore: RoutePreviewSensorStore,
  userId: string,
  activityIds: string[],
  historyEntries?: readonly HistoryRouteEntry[],
): Promise<Map<string, ActivityRoutePreview>> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) {
    return new Map();
  }
  if (historyEntries) {
    return getHistoryRoutePreviews(sensorStore, userId, historyEntries);
  }

  const rows = await sensorStore.query(
    routePreviewPointRowSchema,
    `WITH route_points AS (
        SELECT
          toString(activity_id) AS activity_id,
          recorded_at,
          lat,
          lng,
          row_number() OVER (PARTITION BY activity_id ORDER BY recorded_at) AS point_index,
          count() OVER (PARTITION BY activity_id) AS point_count
        FROM analytics.activity_location_sample AS location
        WHERE user_id = {userId:UUID}
          AND location.activity_id IN (
            SELECT arrayJoin(CAST({activityIds:Array(String)}, 'Array(UUID)'))
          )
          AND is_deleted = 0
          AND lat IS NOT NULL
          AND lng IS NOT NULL
      )
      SELECT
        activity_id,
        lat,
        lng
      FROM route_points
      WHERE point_index = 1
        OR point_index = point_count
        OR modulo(
          point_index - 1,
          greatest(1, intDiv(point_count + {maxPoints:UInt64} - 1, {maxPoints:UInt64}))
        ) = 0
      ORDER BY activity_id, recorded_at`,
    { activityIds: uniqueActivityIds, maxPoints: routePreviewMaxPoints, userId },
  );

  const pointsByActivityId = new Map<string, { lat: number; lng: number }[]>();
  for (const row of rows) {
    const points = pointsByActivityId.get(row.activity_id) ?? [];
    points.push({ lat: row.lat, lng: row.lng });
    pointsByActivityId.set(row.activity_id, points);
  }

  return new Map(
    Array.from(pointsByActivityId.entries()).map(([activityId, points]) => [
      activityId,
      routeMapPreview(points),
    ]),
  );
}
