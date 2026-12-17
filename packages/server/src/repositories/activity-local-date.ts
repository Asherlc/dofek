import { type SQL, sql } from "drizzle-orm";

const AUTHORITATIVE_LOCAL_TIME_SOURCES = [
  "provider_timezone",
  "device_timezone",
  "user_home_timezone",
  "gps_timezone",
  "home_zone_fallback",
  "provider_offset",
  "device_offset",
] as const;

/**
 * Canonical activity date: use the source-resolved offset at the activity instant,
 * then fall back to the user's analysis timezone when source context is incomplete.
 */
export function postgresActivityLocalDate(activityAlias: SQL, analysisTimezone: string): SQL {
  return sql`CASE
    WHEN ${activityAlias}.local_time_source IN (${sql.join(
      AUTHORITATIVE_LOCAL_TIME_SOURCES.map((source) => sql`${source}`),
      sql`, `,
    )}) AND ${activityAlias}.start_utc_offset_minutes IS NOT NULL
      THEN ((${activityAlias}.started_at AT TIME ZONE 'UTC')
        + ${activityAlias}.start_utc_offset_minutes * INTERVAL '1 minute')::date
    ELSE (${activityAlias}.started_at AT TIME ZONE ${analysisTimezone})::date
  END`;
}

/** Equivalent ClickHouse expression; authoritative contexts store the resolved start offset. */
export function clickHouseActivityLocalDate(activityAlias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(activityAlias)) throw new Error("Invalid SQL alias");
  const sources = AUTHORITATIVE_LOCAL_TIME_SOURCES.map((source) => `'${source}'`).join(", ");
  return `if(
    has([${sources}], ${activityAlias}.local_time_source)
      AND isNotNull(${activityAlias}.start_utc_offset_minutes),
    toDate(addMinutes(
      toTimeZone(${activityAlias}.started_at, 'UTC'),
      toInt32(coalesce(${activityAlias}.start_utc_offset_minutes, 0))
    )),
    toDate(toTimeZone(${activityAlias}.started_at, {timezone:String}))
  )`;
}

/** Mountain Project exports a calendar date without a time; its stored midnight UTC is only a carrier. */
export function postgresActivityCalendarDate(activityAlias: SQL, analysisTimezone: string): SQL {
  return sql`CASE
    WHEN ${activityAlias}.provider_id = 'mountain-project'
      THEN (${activityAlias}.started_at AT TIME ZONE 'UTC')::date
    ELSE ${postgresActivityLocalDate(activityAlias, analysisTimezone)}
  END`;
}

export function clickHouseActivityCalendarDate(activityAlias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(activityAlias)) throw new Error("Invalid SQL alias");
  return `if(
    ${activityAlias}.provider_id = 'mountain-project',
    toDate(toTimeZone(${activityAlias}.started_at, 'UTC')),
    ${clickHouseActivityLocalDate(activityAlias)}
  )`;
}

export function postgresActivityDateIsAuthoritative(activityAlias: SQL): SQL {
  return sql`${activityAlias}.local_time_source IN (${sql.join(
    AUTHORITATIVE_LOCAL_TIME_SOURCES.map((source) => sql`${source}`),
    sql`, `,
  )}) AND ${activityAlias}.start_utc_offset_minutes IS NOT NULL`;
}

/** Potentially superseded revisions need the canonical view, so skip the direct lookup for rows with metadata. */
export function postgresActivityCalendarQueries(
  groupId: string,
  userId: string,
  analysisTimezone: string,
  accessPredicate: SQL,
): { single: SQL; grouped: SQL } {
  return {
    single: sql`SELECT a.group_id::text AS id, a.canonical_type::text AS canonical_type,
      (${postgresActivityCalendarDate(sql`a`, analysisTimezone)})::text AS displayed_date
    FROM fitness.activity a
    JOIN fitness.activity_group g ON g.id = a.group_id AND g.user_id = a.user_id
    WHERE a.group_id = ${groupId}::uuid AND a.user_id = ${userId}::uuid
      AND a.deleted_at IS NULL AND a.provider_absent_at IS NULL
      AND g.manual_merge_canonical_type IS NULL AND a.raw->'metadata' IS NULL
      ${accessPredicate}
      AND NOT EXISTS (
        SELECT 1 FROM fitness.activity other
        WHERE other.user_id = a.user_id AND other.group_id = a.group_id
          AND other.id <> a.id AND other.deleted_at IS NULL AND other.provider_absent_at IS NULL
        )`,
    grouped: sql`SELECT a.id::text AS id, a.canonical_type::text AS canonical_type,
      (${postgresActivityCalendarDate(sql`a`, analysisTimezone)})::text AS displayed_date
      FROM fitness.v_activity_group a
      WHERE a.id = ${groupId}::uuid AND a.user_id = ${userId}::uuid
      ${accessPredicate}`,
  };
}

export function clickHouseActivityDateIsAuthoritative(activityAlias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(activityAlias)) throw new Error("Invalid SQL alias");
  const sources = AUTHORITATIVE_LOCAL_TIME_SOURCES.map((source) => `'${source}'`).join(", ");
  return `has([${sources}], ${activityAlias}.local_time_source)
    AND isNotNull(${activityAlias}.start_utc_offset_minutes)`;
}
