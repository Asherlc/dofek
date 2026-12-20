import { CATALOGUE_LOCAL_AREA_METRES } from "@dofek/climbing-catalogue/matching";
import type { ClimbingFilters } from "@dofek/training/climbing-filters";
import {
  type ClimbingGradePreference,
  DEFAULT_CLIMBING_GRADE_PREFERENCE,
} from "@dofek/training/climbing-grades";
import { type SQL, sql } from "drizzle-orm";
import { postgresActivityCalendarDate } from "./activity-local-date.ts";
import { rockClimbingLogProjection } from "./climbing-rock-observations.ts";
export function canonicalClimbingLogCtes(
  range: number | { startDate?: string; endDate: string },
  filters: ClimbingFilters,
  preference: ClimbingGradePreference | null,
  userId: string,
  timezone: string,
  dateAccessPredicate: (date: SQL) => SQL,
  activityDate = postgresActivityCalendarDate(sql`a`, timezone),
) {
  const datePredicate = (date: SQL) =>
    typeof range === "number"
      ? sql`(${date}) > (NOW() AT TIME ZONE ${timezone})::date - ${range}::int AND (${date}) <= (NOW() AT TIME ZONE ${timezone})::date`
      : sql`(${date}) <= ${range.endDate}::date ${range.startDate === undefined ? sql`` : sql`AND (${date}) >= ${range.startDate}::date`}`;
  // Attempt totals use the climb's recorded identity independently of its display grade.
  const gradeIdentity = preference === null ? sql`` : sql`ce.grade_system, LOWER(BTRIM(ce.grade)),`;
  const projection = rockClimbingLogProjection(
    preference ?? DEFAULT_CLIMBING_GRADE_PREFERENCE,
    filters,
    sql`dated_log_entries`,
  );
  return sql`dated_log_entries AS (
        SELECT (${activityDate})::text AS session_date, a.id AS canonical_activity_id,
          a.name AS activity_name, ce.*
        FROM fitness.v_activity AS a JOIN fitness.v_climbing_log_entry AS ce ON ce.activity_id = ANY(a.member_activity_ids)
        WHERE a.user_id = ${userId} AND ce.user_id = ${userId}
          AND a.canonical_type IN ('climbing', 'hiking')
          AND ${datePredicate(activityDate)}
          ${dateAccessPredicate(activityDate)}
        UNION ALL
        SELECT ce.climbed_on::text AS session_date, NULL::uuid AS canonical_activity_id,
          NULL::text AS activity_name, ce.* FROM fitness.v_climbing_log_entry AS ce
        WHERE ce.user_id = ${userId} AND ce.activity_id IS NULL
          AND ${datePredicate(sql`ce.climbed_on`)}
          ${dateAccessPredicate(sql`ce.climbed_on`)}
      ), dated_logs AS (${projection}), outdoor_areas AS (
        SELECT DISTINCT canonical_activity_id, provider_id, area_path -> -1 ->> 'id' AS area_id,
          LOWER(BTRIM(area_path -> -1 ->> 'name')) AS wall,
          COALESCE(REGEXP_REPLACE(LOWER(BTRIM(area_path -> -2 ->> 'name')), ' park$', ''), '') AS parent,
          RADIANS((area_path -> -1 -> 'coordinates' ->> 'latitude')::float8) AS lat,
          RADIANS((area_path -> -1 -> 'coordinates' ->> 'longitude')::float8) AS lon
        FROM dated_logs WHERE canonical_activity_id IS NOT NULL AND setting = 'outdoor'
          AND area_path -> -1 ->> 'id' = climb_area_path -> -1 ->> 'id'
      ), area_matches AS (
        -- Compare all pairs, so an intermediate pin can't bridge distant walls.
        SELECT lhs.canonical_activity_id, lhs.wall, lhs.parent,
          BOOL_AND(lhs.lat IS NOT NULL AND rhs.lat IS NOT NULL) AS pinned,
          BOOL_AND((lhs.provider_id <> rhs.provider_id OR lhs.area_id = rhs.area_id)
            AND SIN((lhs.lat - rhs.lat) / 2)^2 + COS(lhs.lat) * COS(rhs.lat) * SIN((lhs.lon - rhs.lon) / 2)^2
              <= SIN(${CATALOGUE_LOCAL_AREA_METRES}::float8 / (2 * 6371000))^2) AS compatible
        FROM outdoor_areas lhs JOIN outdoor_areas rhs USING (canonical_activity_id, wall, parent)
        WHERE lhs.wall <> ''
        GROUP BY lhs.canonical_activity_id, lhs.wall, lhs.parent
      ), observations AS (
        SELECT ce.*, CASE WHEN ce.canonical_activity_id IS NOT NULL
          AND NULLIF(BTRIM(ce.climb_name), '') IS NOT NULL AND jsonb_array_length(ce.area_path) > 0
          AND (ce.attempt_scope = 'climb' OR ce.pitch_number IS NOT NULL)
          THEN jsonb_build_array(ce.canonical_activity_id, ce.session_date, ce.climb_kind,
            ${gradeIdentity} ce.attempt_scope, ce.pitch_number, ce.rope_method,
            ce.solo, ce.setting, REGEXP_REPLACE(LOWER(BTRIM(ce.climb_name)), '\\s+', ' ', 'g'),
            CASE WHEN matched.pinned AND NOT matched.compatible THEN to_jsonb(local.area_id)
              WHEN matched.pinned AND local.parent <> '' THEN jsonb_build_array(local.parent, local.wall)
              ELSE (SELECT jsonb_agg(LOWER(BTRIM(node->>'name')) ORDER BY position)
                FROM jsonb_array_elements(ce.area_path) WITH ORDINALITY AS location(node, position)) END,
            LOWER(BTRIM(ce.board->>'name')), ce.wall_angle, ce.route_protection,
            CASE WHEN ce.setting IS DISTINCT FROM 'outdoor' THEN ce.recorded_free_send END)
          ELSE jsonb_build_array(ce.id, ce.pitch_id, ce.unknown_pitch_attempt_id) END AS observation
        FROM dated_logs AS ce
        LEFT JOIN outdoor_areas local ON local.canonical_activity_id = ce.canonical_activity_id
          AND local.area_id = ce.area_path -> -1 ->> 'id'
        LEFT JOIN area_matches matched ON matched.canonical_activity_id = local.canonical_activity_id
          AND matched.wall = local.wall AND matched.parent = local.parent
      ), repeated_routes AS (
        SELECT DISTINCT observation FROM observations WHERE setting = 'outdoor'
        GROUP BY observation, provider_id HAVING COUNT(*) > 1
      ), laps AS (
        -- A provider may mirror just one of several laps. Pair only like results in that case.
        SELECT *, CASE WHEN observation IN (SELECT observation FROM repeated_routes)
          THEN recorded_free_send END AS lap_result
        FROM observations
      ), ranked_observations AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY observation, lap_result, provider_id
          ORDER BY recorded_attempt_count DESC, id) AS occurrence
        FROM laps
      ), paired_logs AS (
        SELECT *, BOOL_OR(recorded_free_send) OVER paired <> BOOL_AND(recorded_free_send) OVER paired AS disputed,
          CASE WHEN MIN(recorded_attempt_count) OVER paired = MAX(recorded_attempt_count) OVER paired
            THEN MAX(recorded_attempt_count) OVER paired END AS agreed_attempt_count
        FROM ranked_observations WINDOW paired AS (PARTITION BY observation, lap_result, occurrence)
      ), canonical_logs AS (
        SELECT DISTINCT ON (observation, lap_result, occurrence) *,
          CASE WHEN NOT COALESCE(disputed, false) THEN agreed_attempt_count END AS canonical_attempt_count,
          CASE WHEN disputed THEN 0 ELSE sends END AS canonical_sends
        FROM paired_logs
        ORDER BY observation, lap_result, occurrence, recorded_free_send NULLS LAST, provider_id, id
      )`;
}
